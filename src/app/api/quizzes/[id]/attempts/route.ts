import { NextResponse } from "next/server";

import { loadStoredAiClient } from "@/lib/ingest/ai-config";
import type { DbClient } from "@/lib/ingest/db";
import {
  gradeByRules,
  gradeFillHybrid,
  type GradeResult,
} from "@/lib/quiz/grading";
import type {
  Json,
  MetodoCorreccion,
  PreguntaRow,
  TablesInsert,
} from "@/lib/supabase/types";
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

interface ExistingIntento {
  id: string;
  quiz_id: string;
  puntaje_pct: number | null;
}

interface StoredRespuestaRow {
  pregunta_id: string;
  respuesta_usuario: Json | null;
  es_correcta: boolean | null;
  metodo_correccion: string | null;
  feedback: string | null;
  concepto: string | null;
}

// A concurrent first request may insert the intento before its respuestas;
// poll briefly so a deduplicated retry never receives empty results.
const IDEMPOTENCY_POLL_ATTEMPTS = 3;
const IDEMPOTENCY_POLL_MS = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function findIntentoByIdempotencyKey(
  db: DbClient,
  userId: string,
  idempotencyKey: string
): Promise<{ intento: ExistingIntento | null; error: string | null }> {
  const { data, error } = await db
    .from("intentos")
    .select("id, quiz_id, puntaje_pct")
    .eq("user_id", userId)
    // Column added by 20261010000006; generated types predate it.
    .eq("idempotency_key" as never, idempotencyKey)
    .maybeSingle();
  if (error) return { intento: null, error: error.message };
  return { intento: (data as ExistingIntento | null) ?? null, error: null };
}

/**
 * Rebuilds the exact response shape of a fresh insert from the persisted
 * intento + respuestas (preguntas supply explicacion/respuestaCorrecta),
 * flagged `deduplicated: true`. Inserts nothing.
 */

async function buildDeduplicatedResponse(
  db: DbClient,
  userId: string,
  intento: ExistingIntento,
  preguntas: PreguntaRow[]
) {
  let rows: StoredRespuestaRow[] = [];
  for (let attempt = 0; attempt < IDEMPOTENCY_POLL_ATTEMPTS; attempt++) {
    const { data, error } = await db
      .from("respuestas_intento")
      .select(
        "pregunta_id, respuesta_usuario, es_correcta, metodo_correccion, feedback, concepto"
      )
      .eq("intento_id", intento.id)
      .eq("user_id", userId);
    rows = (data ?? []) as StoredRespuestaRow[];
    if (error || rows.length >= preguntas.length) break;
    if (attempt < IDEMPOTENCY_POLL_ATTEMPTS - 1) await sleep(IDEMPOTENCY_POLL_MS);
  }

  const byPreguntaId = new Map(rows.map((r) => [r.pregunta_id, r]));
  const results = preguntas.map((pregunta) => {
    const row = byPreguntaId.get(pregunta.id);
    const correct = row?.es_correcta ?? false;
    const metodo = row?.metodo_correccion === "ia" ? "ia" : "regla";
    return {
      preguntaId: pregunta.id,
      correct,
      esCorrecta: correct,
      method: metodo,
      metodo,
      feedback: row?.feedback ?? null,
      concepto: row?.concepto ?? pregunta.concepto,
      explicacion: pregunta.explicacion,
      respuestaCorrecta: pregunta.respuesta_correcta,
      userAnswer: row?.respuesta_usuario ?? null,
    };
  });

  const correctCount = results.filter((r) => r.correct).length;
  const scorePct =
    intento.puntaje_pct != null
      ? Number(intento.puntaje_pct)
      : Math.round((correctCount / results.length) * 10000) / 100;

  return {
    ok: true as const,
    intentoId: intento.id,
    scorePct,
    results,
    deduplicated: true as const,
  };
}

/**
 * POST /api/quizzes/[id]/attempts
 * Body: { answers: [{ preguntaId, answer }], idempotencyKey?: string }
 *
 * Grading (SPEC §9): mcq/vf exact by rules; fill hybrid (normalized rules
 * first, BYOK judge as fallback when configured). Persists the intento,
 * every respuesta_intento (metodo `regla|ia`; `exacta` maps to `regla`) and
 * one `errores` row (origen `quiz`) per wrong answer.
 *
 * Idempotency: when `idempotencyKey` is provided, an existing intento for
 * (user_id, key) is returned as-is (`deduplicated: true`, HTTP 200) without
 * grading or inserting again — a lost response plus a manual retry, or a double-tab,
 * must not double-count errores. No key = legacy behavior (always inserts).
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

  const rawIdempotencyKey = body.idempotencyKey;
  let idempotencyKey: string | null = null;
  if (rawIdempotencyKey !== undefined && rawIdempotencyKey !== null) {
    if (typeof rawIdempotencyKey !== "string") {
      return jsonError(400, "idempotencyKey must be a string");
    }
    const trimmed = rawIdempotencyKey.trim();
    if (trimmed.length > 128) {
      return jsonError(400, "idempotencyKey is too long");
    }
    idempotencyKey = trimmed.length > 0 ? trimmed : null;
  }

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

  // Dedupe first: a retry with the same key returns the stored attempt
  // without grading (no AI-judge cost) or inserting anything new.
  if (idempotencyKey) {
    const { intento: existing, error: existingError } =
      await findIntentoByIdempotencyKey(db, user.id, idempotencyKey);
    if (existingError) {
      return jsonError(500, `failed to look up attempt: ${existingError}`);
    }
    if (existing) {
      if (existing.quiz_id !== quizId) {
        return jsonError(
          409,
          "idempotencyKey already used for a different quiz"
        );
      }
      return NextResponse.json(
        await buildDeduplicatedResponse(
          db,
          user.id,
          existing,
          preguntas as PreguntaRow[]
        ),
        { status: 200 }
      );
    }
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
  const intentoInsert = {
    quiz_id: quizId,
    user_id: user.id,
    puntaje_pct: scorePct,
    iniciado_en: now,
    finalizado_en: now,
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  };
  const { data: intento, error: intentoError } = await db
    .from("intentos")
    // Cast: generated Insert types predate idempotency_key (20261010000006).
    .insert(intentoInsert as unknown as TablesInsert<"intentos">)
    .select("id")
    .single();
  if (intentoError || !intento) {
    // Lost the race against a concurrent retry with the same key: refetch
    // the winner and return it deduplicated instead of erroring.
    const isUniqueViolation =
      intentoError?.code === "23505" ||
      intentoError?.message?.includes(
        "intentos_user_idempotency_key_unique"
      ) === true;
    if (idempotencyKey && isUniqueViolation) {
      const { intento: existing, error: existingError } =
        await findIntentoByIdempotencyKey(db, user.id, idempotencyKey);
      if (!existingError && existing) {
        if (existing.quiz_id !== quizId) {
          return jsonError(
            409,
            "idempotencyKey already used for a different quiz"
          );
        }
        return NextResponse.json(
          await buildDeduplicatedResponse(
            db,
            user.id,
            existing,
            preguntas as PreguntaRow[]
          ),
          { status: 200 }
        );
      }
    }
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
