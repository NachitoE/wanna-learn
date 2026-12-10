import { NextResponse } from "next/server";

import {
  normalizeExamTitle,
  validateExamItems,
  type ExamAnalysisRow,
} from "@/lib/exam/analysis";
import { asExamDbClient } from "@/lib/exam/db";
import { createClient } from "@/lib/supabase/server";

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

/**
 * POST /api/exams/[id]/confirm
 * Body: { items? }  (optional user-edited items after review)
 *
 * Marks the analysis `confirmado` (persisting the edited items when sent)
 * and only then creates one `errores` row (origen `examen`, ref_id = the
 * analysis id) per item marked incorrect. `tema_id` is resolved by matching
 * the item's `temaTitulo` against `temas.titulo` within the same materia
 * (normalized); unresolved items get `tema_id = null`.
 */
export async function POST(
  request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: analysisId } = await ctx.params;

  const supabase = await createClient();
  const db = asExamDbClient(supabase);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  // Body is optional: an empty POST confirms the stored items as-is.
  let body: Record<string, unknown> = {};
  const rawBody = await request.text();
  if (rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return jsonError(400, "body must be a JSON object");
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonError(400, "invalid JSON body");
    }
  }

  const { data: analysisData, error: loadError } = await db
    .from("exam_analyses")
    .select("*")
    .eq("id", analysisId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (loadError) return jsonError(500, loadError.message);
  const analysis = analysisData as ExamAnalysisRow | null;
  if (!analysis) return jsonError(404, "exam analysis not found");
  if (analysis.estado !== "pendiente") {
    return jsonError(409, "exam analysis already confirmed");
  }

  // Edited items from the review UI win over the stored AI extraction.
  let items;
  if (body.items !== undefined) {
    if (!Array.isArray(body.items)) {
      return jsonError(400, "items must be an array when provided");
    }
    items = validateExamItems(body.items);
  } else {
    items = validateExamItems(analysis.items);
  }

  // Resolve tema_id by normalized title within the materia (when possible).
  const wrong = items.filter((item) => item.esCorrecta === false);
  const temaIdByTitle = new Map<string, string>();
  if (wrong.some((item) => item.temaTitulo)) {
    const { data: temaRows, error: temasError } = await db
      .from("temas")
      .select("id, titulo")
      .eq("materia_id", analysis.materia_id)
      .eq("user_id", user.id);
    if (temasError) return jsonError(500, temasError.message);
    const temas = (temaRows ?? []) as { id: string; titulo: string }[];
    for (const tema of temas) {
      const key = normalizeExamTitle(tema.titulo);
      if (key && !temaIdByTitle.has(key)) temaIdByTitle.set(key, tema.id);
    }
  }
  const temaIdFor = (temaTitulo: string | null): string | null => {
    if (!temaTitulo) return null;
    return temaIdByTitle.get(normalizeExamTitle(temaTitulo)) ?? null;
  };

  // Confirm first (guarded on estado so a double-confirm cannot double-count).
  const { data: confirmed, error: confirmError } = await db
    .from("exam_analyses")
    .update({ items, estado: "confirmado" })
    .eq("id", analysis.id)
    .eq("user_id", user.id)
    .eq("estado", "pendiente")
    .select("id, estado")
    .maybeSingle();
  if (confirmError) return jsonError(500, confirmError.message);
  if (!confirmed) {
    return jsonError(409, "exam analysis already confirmed");
  }

  // Only now — after review + confirmation — do errors count (SPEC §10).
  let erroresCreados = 0;
  if (wrong.length > 0) {
    const { data: insertedErrores, error: erroresError } = await db
      .from("errores")
      .insert(
        wrong.map((item) => ({
          user_id: user.id,
          materia_id: analysis.materia_id,
          tema_id: temaIdFor(item.temaTitulo),
          concepto: item.concepto,
          origen: "examen" as const,
          ref_id: analysis.id,
        }))
      )
      .select("id");
    if (erroresError) {
      return NextResponse.json(
        {
          ok: false,
          error: `analysis confirmed but error-pattern rows failed: ${erroresError.message}`,
          analysisId: analysis.id,
          estado: "confirmado" as const,
          erroresCreados: 0,
        },
        { status: 500 }
      );
    }
    erroresCreados =
      (insertedErrores as unknown[] | null)?.length ?? wrong.length;
  }

  return NextResponse.json({
    ok: true,
    analysisId: analysis.id,
    estado: "confirmado" as const,
    erroresCreados,
  });
}
