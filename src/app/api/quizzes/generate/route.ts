import { NextResponse } from "next/server";

import {
  AiConfigIncompleteError,
  requireStoredAiClient,
} from "@/lib/ingest/ai-config";
import {
  generateQuiz,
  normalizeQuizCounts,
  type GenerateQuizInput,
} from "@/lib/quiz/generate";
import type { Locale } from "@/lib/ai/types";
import { createClient } from "@/lib/supabase/server";

export const maxDuration = 60;

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && !!v);
}

/**
 * POST /api/quizzes/generate
 * Body: {
 *   materiaId, fuenteIds?, temaIds?,
 *   tipos?: { mcq?, vf?, fill? } | ("mcq"|"vf"|"fill")[],
 *   cantidadPorTipo?: { mcq?, vf?, fill? }, cantidad?: number,
 *   dificultad?, focus?, locale?, titulo?
 * }
 * Synchronous MVP: returns once the quiz is persisted (or `got: 0`).
 */
export async function POST(request: Request) {
  const supabase = await createClient();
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

  const materiaId = typeof body.materiaId === "string" ? body.materiaId : "";
  if (!materiaId) return jsonError(400, "materiaId is required");

  const focus =
    typeof body.focus === "string" && body.focus.trim() ? body.focus.trim() : null;
  const locale: Locale | undefined =
    body.locale === "es" || body.locale === "en" ? body.locale : undefined;

  let stored;
  try {
    stored = await requireStoredAiClient(supabase, user.id, "chat");
    if (focus && !stored.row.modelo_embedding?.trim()) {
      throw new AiConfigIncompleteError(
        "AI embedding model is not configured (modelo_embedding missing); a focus prompt needs embeddings, or generate without focus."
      );
    }
  } catch (error) {
    if (error instanceof AiConfigIncompleteError) {
      return jsonError(503, error.message);
    }
    throw error;
  }

  const { counts, total } = normalizeQuizCounts({
    counts: body.counts,
    tipos: body.tipos,
    cantidadPorTipo: body.cantidadPorTipo,
    cantidad_por_tipo: body.cantidad_por_tipo,
    cantidad: body.cantidad,
  });
  if (total <= 0) {
    return jsonError(400, "at least one question type with count > 0 is required");
  }

  const input: GenerateQuizInput = {
    userId: user.id,
    materiaId,
    fuenteIds: asStringArray(body.fuenteIds ?? body.fuente_ids),
    temaIds: asStringArray(body.temaIds ?? body.tema_ids),
    counts,
    dificultad: typeof body.dificultad === "string" ? body.dificultad : undefined,
    focus,
    locale: locale ?? stored.locale,
    titulo: typeof body.titulo === "string" ? body.titulo : typeof body.title === "string" ? body.title : undefined,
    modeloEmbedding: stored.row.modelo_embedding,
    modeloChat: stored.row.modelo_chat,
  };

  try {
    const result = await generateQuiz(supabase, stored.client, input);
    return NextResponse.json(
      {
        ok: true,
        quizId: result.quizId,
        questionCount: result.questionCount,
        requested: result.requested,
        got: result.got,
        requestedByType: result.requestedByType,
        gotByType: result.gotByType,
      },
      { status: 201 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "quiz generation failed";
    return jsonError(502, message);
  }
}
