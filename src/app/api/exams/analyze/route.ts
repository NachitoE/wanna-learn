import { NextResponse } from "next/server";

import {
  AiConfigIncompleteError,
  requireStoredAiClient,
} from "@/lib/ingest/ai-config";
import type { DbClient } from "@/lib/ingest/db";
import { analyzeExamText } from "@/lib/exam/analysis";
import { asExamDbClient } from "@/lib/exam/db";
import type { Locale } from "@/lib/ai/types";
import type { FuenteRow } from "@/lib/supabase/types";
import { createClient } from "@/lib/supabase/server";

export const maxDuration = 60;

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

/**
 * POST /api/exams/analyze
 * Body: { fuenteId, locale? }
 *
 * Loads the fuente's extracted text (`extracted_md ?? md_content`), runs the
 * BYOK analysis and persists it as `exam_analyses` with estado `pendiente`.
 * Nothing counts toward `errores` until the user reviews and confirms the
 * analysis (SPEC §10: confirmación obligatoria).
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  // See lib/ingest/db.ts: query through the untyped alias (the hand-written
  // Database types resolve table ops to never with this postgrest-js).
  const db = supabase as unknown as DbClient;
  const examDb = asExamDbClient(supabase);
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

  const fuenteId =
    typeof body.fuenteId === "string"
      ? body.fuenteId
      : typeof body.fuente_id === "string"
        ? body.fuente_id
        : "";
  if (!fuenteId) return jsonError(400, "fuenteId is required");

  const locale: Locale | undefined =
    body.locale === "es" || body.locale === "en" ? body.locale : undefined;

  const { data: fuenteData, error: fuenteError } = await examDb
    .from("fuentes")
    .select("*")
    .eq("id", fuenteId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (fuenteError) return jsonError(500, fuenteError.message);
  const fuente = fuenteData as FuenteRow | null;
  if (!fuente) return jsonError(404, "fuente not found");

  const examText = (fuente.extracted_md ?? fuente.md_content ?? "").trim();
  if (!examText) {
    return jsonError(
      400,
      "fuente has no extracted text to analyze (extracted_md/md_content empty)"
    );
  }

  let stored;
  try {
    stored = await requireStoredAiClient(db, user.id, "chat");
  } catch (error) {
    if (error instanceof AiConfigIncompleteError) {
      return jsonError(503, error.message);
    }
    throw error;
  }

  let items;
  try {
    items = await analyzeExamText(
      stored.client,
      examText,
      locale ?? stored.locale
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "exam analysis failed";
    return jsonError(502, message);
  }

  const { data: insertedData, error: insertError } = await examDb
    .from("exam_analyses")
    .insert({
      user_id: user.id,
      materia_id: fuente.materia_id,
      fuente_id: fuente.id,
      items,
      estado: "pendiente",
    })
    .select("id, estado")
    .single();
  const inserted = insertedData as { id: string; estado: string } | null;
  if (insertError || !inserted) {
    return jsonError(
      500,
      `failed to save exam analysis: ${insertError?.message ?? "no row returned"}`
    );
  }

  return NextResponse.json(
    {
      ok: true,
      analysisId: inserted.id,
      items,
      estado: inserted.estado,
    },
    { status: 201 }
  );
}
