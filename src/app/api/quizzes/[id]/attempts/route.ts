import { NextResponse } from "next/server";

import { loadStoredAiClient } from "@/lib/ingest/ai-config";
import type { DbClient } from "@/lib/ingest/db";
import {
  gradeByRules,
  gradeFillHybrid,
  type GradeResult,
} from "@/lib/quiz/grading";
import type { Json, MetodoCorreccion, PreguntaRow } from "@/lib/supabase/types";
import { createClient } from "@/lib/supabase/server";

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

interface AnswerInput {
  preguntaId: string;
  answer: unknown;
}

function parseAnswers(body: Record<string, unknown>): AnswerInput[] | null {
  const raw = body.answers;
  if (!Array.isArray(raw)) return null;
  const out: AnswerInput[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const preguntaId =
      rec.preguntaId ?? rec.pregunta_id ?? rec.id;
    if (typeof preguntaId !== "string" || !preguntaId) continue;
    out.push({
      preguntaId,
      answer: rec.answer ?? rec.respuesta ?? rec.respuestaUsuario ?? null,
    });
  }
  return out;
}

/**
 * POST /api/quizzes/[id]/attempts
 * Body: { answers: [{ preguntaId, answer }] }
 *
 * Grading (SPEC §9): mcq/vf exact by rules; fill hybrid (normalized rules
 * first, BYOK judge as fallback when configured). Persists the intento,
 * every respuesta_intento (metodo `regla|ia`; `exacta` maps to `regla`) and
 * one `errores` row (origen `quiz`) per wrong answer.
 */
export async function POST(
  request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: quizId } = await ctx.params;

  const supabase = await createClient();
  // See lib/ingest/db.ts: the hand-written Database types resolve to never
  // with the installed postgrest-js, so query through the untyped alias.
  const db = supabase as unknown as DbClient;
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonError(400, "invalid JSON body");
  }

  const answers = parseAnswers(body);
  if (!answers) return jsonError(400, "answers array is required");

  const { data: quiz, error: quizError } = await db
    .from("quizzes")
    .select("id, materia_id, idioma")
    .eq("id", quizId)
    .maybeSingle();
  if (quizError) return jsonError(500, quizError.message);
  if (!quiz) return jsonError(404, "quiz not found");

  const { data: preguntas, error: preguntasError } = await db
    .from("preguntas")
    .select("*")
    .eq("quiz_id", quizId)
    .order("orden", { ascending: true });
  if (preguntasError) return jsonError(500, preguntasError.message);
  if (!preguntas || preguntas.length === 0) {
    return jsonError(400, "quiz has no questions");
  }

  const locale = quiz.idioma === "es" ? "es" : "en";
  const answerById = new Map(answers.map((a) => [a.preguntaId, a.answer]));

  // Optional BYOK judge for fill answers; degrade to rules-only without it.
  const stored = await loadStoredAiClient(db, user.id).catch(() => null);
  const aiJudge =
    stored && stored.row.modelo_chat?.trim() ? stored.client : null;

  interface Graded {
    pregunta: PreguntaRow;
    userAnswer: unknown;
    result: GradeResult;
    metodoDb: MetodoCorreccion;
  }

  const graded: Graded[] = [];
  for (const pregunta of preguntas as PreguntaRow[]) {
    const userAnswer = answerById.has(pregunta.id)
      ? answerById.get(pregunta.id)
      : null;

    let result: GradeResult;
    if (pregunta.tipo === "fill") {
      result = aiJudge
        ? await gradeFillHybrid(
            typeof userAnswer === "string" ? userAnswer : String(userAnswer ?? ""),
            pregunta,
            aiJudge,
            locale
          )
        : await gradeFillHybrid(
            typeof userAnswer === "string" ? userAnswer : String(userAnswer ?? ""),
            pregunta,
            { locale }
          );
    } else {
      result = gradeByRules(pregunta.tipo, userAnswer, pregunta);
    }

    graded.push({
      pregunta,
      userAnswer,
      result,
      metodoDb: result.method === "ia" ? "ia" : "regla",
    });
  }

  const correctCount = graded.filter((g) => g.result.correct).length;
  const scorePct =
    Math.round((correctCount / graded.length) * 10000) / 100;

  const now = new Date().toISOString();
  const { data: intento, error: intentoError } = await db
    .from("intentos")
    .insert({
      quiz_id: quizId,
      user_id: user.id,
      puntaje_pct: scorePct,
      iniciado_en: now,
      finalizado_en: now,
    })
    .select("id")
    .single();
  if (intentoError || !intento) {
    return jsonError(
      500,
      `failed to create attempt: ${intentoError?.message ?? "no row returned"}`
    );
  }

  const { data: respuestaRows, error: respuestasError } = await db
    .from("respuestas_intento")
    .insert(
      graded.map((g) => ({
        intento_id: intento.id,
        pregunta_id: g.pregunta.id,
        user_id: user.id,
        respuesta_usuario: (g.userAnswer ?? null) as Json,
        es_correcta: g.result.correct,
        metodo_correccion: g.metodoDb,
        feedback: g.result.feedback ?? null,
        concepto: g.pregunta.concepto,
      }))
    )
    .select("id, pregunta_id");
  if (respuestasError) {
    return jsonError(500, `failed to save answers: ${respuestasError.message}`);
  }

  const respuestaIdByPregunta = new Map<string, string>(
    (respuestaRows ?? []).map((r) => [r.pregunta_id, r.id])
  );

  // errores rows for wrong answers (SPEC §10). tema comes from the first
  // cited chunk that has one; materia from the quiz.
  const wrong = graded.filter((g) => !g.result.correct);
  if (wrong.length > 0) {
    const chunkIds = [
      ...new Set(wrong.flatMap((g) => g.pregunta.chunk_ids ?? [])),
    ];
    const temaByChunk = new Map<string, string | null>();
    if (chunkIds.length > 0) {
      const { data: chunkRows } = await db
        .from("chunks")
        .select("id, tema_id")
        .in("id", chunkIds);
      for (const row of chunkRows ?? []) {
        temaByChunk.set(row.id, row.tema_id);
      }
    }

    const temaFor = (pregunta: PreguntaRow): string | null => {
      for (const chunkId of pregunta.chunk_ids ?? []) {
        const temaId = temaByChunk.get(chunkId);
        if (temaId) return temaId;
      }
      return null;
    };

    const { error: erroresError } = await db.from("errores").insert(
      wrong.map((g) => ({
        user_id: user.id,
        materia_id: quiz.materia_id,
        tema_id: temaFor(g.pregunta),
        concepto: g.pregunta.concepto,
        origen: "quiz" as const,
        ref_id: respuestaIdByPregunta.get(g.pregunta.id) ?? null,
      }))
    );
    if (erroresError) {
      // The attempt is already saved; surface the failure but keep the
      // graded result usable — log via the response flag.
      return NextResponse.json(
        {
          ok: true,
          intentoId: intento.id,
          scorePct,
          results: graded.map((g) => serializeResult(g)),
          warning: `attempt saved but error-pattern rows failed: ${erroresError.message}`,
        },
        { status: 201 }
      );
    }
  }

  return NextResponse.json(
    {
      ok: true,
      intentoId: intento.id,
      scorePct,
      results: graded.map((g) => serializeResult(g)),
    },
    { status: 201 }
  );
}

function serializeResult(g: {
  pregunta: PreguntaRow;
  result: GradeResult;
  metodoDb: MetodoCorreccion;
  userAnswer: unknown;
}) {
  return {
    preguntaId: g.pregunta.id,
    correct: g.result.correct,
    esCorrecta: g.result.correct,
    method: g.metodoDb,
    metodo: g.metodoDb,
    feedback: g.result.feedback ?? null,
    concepto: g.pregunta.concepto,
    explicacion: g.pregunta.explicacion,
    respuestaCorrecta: g.pregunta.respuesta_correcta,
    userAnswer: g.userAnswer ?? null,
  };
}
