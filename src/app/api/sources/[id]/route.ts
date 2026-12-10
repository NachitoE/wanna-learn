import { NextResponse } from "next/server";

import { normalizeTags } from "@/lib/ingest/tags";
import { createClient } from "@/lib/supabase/server";
import type { TablesUpdate } from "@/lib/supabase/types";

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

interface FuenteWithTags {
  id: string;
  materia_id: string;
  user_id: string;
  tema_id: string | null;
  tipo?: string | null;
  tags?: string[] | null;
}

/** DB check set for `fuentes.tipo` (migrations 000000 + 000007 media + 000008 intento). */
const VALID_TIPOS = new Set([
  "nota",
  "pdf",
  "imagen",
  "examen",
  "media",
  "intento",
]);
const EXAM_TAG_PREFIX = "examen/";

/**
 * PATCH /api/sources/[id]
 * Body: { temaId?: string | null, tags?: string[], tipo?: string }
 *
 * Reassigns the fuente's tema, Obsidian-style tags and/or DB `tipo`
 * (`nota|pdf|imagen|examen|media|intento`; anything else is a plain 400).
 * `examen` is the exam paper itself (la consigna); `intento` is a student's
 * attempt at that exam. `null` temaId clears the assignment; a provided
 * temaId must belong to the same materia (and user) as the fuente,
 * otherwise 400. Omitted fields are left untouched (an empty body is a
 * no-op returning the current values).
 *
 * `tipo` reclassification tag rules (only when tipo actually CHANGES and
 * the body carries NO explicit `tags`; explicit tags always win as-is):
 * - to `nota`/`pdf`/`imagen`/`media`: `examen/*` tags are stripped in the
 *   same update (the fuente leaves the exam group).
 * - to `examen` (consigna): tags are kept intact — the consigna belongs
 *   to the same exam group, and the frontend adds a `rol/consigna`-style
 *   tag explicitly when needed. Assigning an exam group (`examen/<slug>`)
 *   stays the user's explicit action in the Exams UI, so such a fuente
 *   lands in the unassigned bucket until then.
 * - to `intento`: tags are kept intact — an attempt belongs to the same
 *   exam group, so existing `examen/*` tags (group membership) survive.
 * - Media is auto-assigned by file type at upload, never a manual
 *   destination: moving TO `media` is only allowed from `imagen`/`media`;
 *   notes (`nota`) can never become media (400), nor can pdf/examen/intento.
 *
 * When `tipo` is absent, tema/tags behavior is unchanged.
 *
 * Responses:
 * - 200 `{ ok, id, temaId, tags, tipo }`
 * - 401 `{ ok:false, error }` unauthenticated, 404 fuente not found/not owned
 * - 400 invalid body / temaId not in the fuente's materia / invalid tipo
 */
export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id } = await ctx.params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return jsonError(400, "body must be a JSON object");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonError(400, "invalid JSON body");
  }

  const hasTemaId = Object.prototype.hasOwnProperty.call(body, "temaId");
  const hasTags = Object.prototype.hasOwnProperty.call(body, "tags");
  const hasTipo = Object.prototype.hasOwnProperty.call(body, "tipo");

  // Load the fuente (own row only): `select("*")` so the not-yet-regenerated
  // `Database` types (no `tags` column yet) don't block reading it.
  const { data: fuenteData, error: loadError } = await supabase
    .from("fuentes")
    .select("*")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (loadError) return jsonError(500, loadError.message);
  const fuente = fuenteData as unknown as FuenteWithTags | null;
  if (!fuente) return jsonError(404, "fuente not found");

  let temaId: string | null | undefined;
  if (hasTemaId) {
    const rawTemaId = body.temaId;
    if (rawTemaId === null) {
      temaId = null;
    } else if (typeof rawTemaId === "string") {
      temaId = rawTemaId.trim() ? rawTemaId.trim() : null;
    } else {
      return jsonError(400, "temaId must be a string or null");
    }

    if (temaId !== null) {
      const { data: tema, error: temaError } = await supabase
        .from("temas")
        .select("id")
        .eq("id", temaId)
        .eq("materia_id", fuente.materia_id)
        .eq("user_id", user.id)
        .maybeSingle();
      if (temaError) return jsonError(500, temaError.message);
      if (!tema) {
        return jsonError(
          400,
          "temaId does not belong to the fuente's materia"
        );
      }
    }
  }

  let tags: string[] | undefined;
  if (hasTags) {
    if (
      !Array.isArray(body.tags) ||
      body.tags.some((tag) => typeof tag !== "string")
    ) {
      return jsonError(400, "tags must be an array of strings");
    }
    tags = normalizeTags(body.tags);
  }

  let tipo: string | undefined;
  if (hasTipo) {
    if (typeof body.tipo !== "string" || !VALID_TIPOS.has(body.tipo)) {
      return jsonError(
        400,
        "tipo must be one of nota|pdf|imagen|examen|media|intento"
      );
    }
    tipo = body.tipo;
    if (tipo === "media" && fuente.tipo !== "imagen" && fuente.tipo !== "media") {
      return jsonError(
        400,
        fuente.tipo === "nota"
          ? "Notes cannot be moved to Media."
          : "Only image or video files can be Media."
      );
    }
  }

  const currentTags = normalizeTags(fuente.tags ?? []);
  // Tag cleanup on reclassification (see JSDoc for the full rules):
  // changing tipo to anything other than `examen` (consigna) or `intento`
  // (a student's attempt — both belong to the same exam group) drops the
  // `examen/*` group tags in the same update, unless the caller sent
  // explicit tags, which win as-is. Moving to `examen` or `intento`
  // without explicit tags keeps tags intact (group membership preserved;
  // the frontend adds `rol/consigna` explicitly when needed).
  const stripExamTags =
    hasTipo &&
    tipo !== "examen" &&
    tipo !== "intento" &&
    tipo !== (fuente.tipo ?? null) &&
    !hasTags;
  const nextTemaId = hasTemaId ? temaId : (fuente.tema_id ?? null);
  const nextTipo = hasTipo ? tipo : (fuente.tipo ?? null);
  const nextTags = hasTags
    ? (tags as string[])
    : stripExamTags
      ? currentTags.filter((tag) => !tag.startsWith(EXAM_TAG_PREFIX))
      : currentTags;

  if (hasTemaId || hasTags || hasTipo || stripExamTags) {
    const { error: updateError } = await supabase
      .from("fuentes")
      .update({
        ...(hasTemaId ? { tema_id: nextTemaId } : {}),
        ...(hasTipo ? { tipo: nextTipo } : {}),
        // `tags` column exists in the DB (migration 000004_fuentes_tags)
        // but not in the generated `Database` types yet — regen types.ts
        // to drop this cast.
        ...(hasTags || stripExamTags ? { tags: nextTags } : {}),
      } as unknown as TablesUpdate<"fuentes">)
      .eq("id", fuente.id)
      .eq("user_id", user.id);
    if (updateError) return jsonError(500, updateError.message);
  }

  return NextResponse.json({
    ok: true,
    id: fuente.id,
    temaId: nextTemaId,
    tags: nextTags,
    tipo: nextTipo,
  });
}

/**
 * DELETE /api/sources/[id]
 *
 * Deletes the fuente's row (RLS: own rows only). The DB cascades remove
 * dependent rows (`chunks`, `nota_links`, `exam_analyses`). The original
 * file in the `fuentes` Storage bucket is cleaned up best-effort after the
 * row is gone: a Storage failure only logs a server-side warning and the
 * response still succeeds, with `storageRemoved: false` added.
 *
 * Responses:
 * - 200 `{ ok, id }` (`storageRemoved: false` only if Storage cleanup failed)
 * - 401 `{ ok:false, error }` unauthenticated, 404 fuente not found/not owned
 * - 500 `{ ok:false, error }` load/delete failure
 */
export async function DELETE(
  _request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id } = await ctx.params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  const { data: fuente, error: loadError } = await supabase
    .from("fuentes")
    .select("id,storage_path")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (loadError) return jsonError(500, loadError.message);
  if (!fuente) return jsonError(404, "fuente not found");

  const { error: deleteError } = await supabase
    .from("fuentes")
    .delete()
    .eq("id", fuente.id)
    .eq("user_id", user.id);
  if (deleteError) return jsonError(500, deleteError.message);

  let storageFailed = false;
  if (fuente.storage_path) {
    try {
      const { error: storageError } = await supabase.storage
        .from("fuentes")
        .remove([fuente.storage_path]);
      if (storageError) throw storageError;
    } catch (storageError) {
      storageFailed = true;
      console.warn(
        `[sources DELETE] Storage cleanup failed for fuente ${fuente.id} ` +
          `path=${fuente.storage_path}:`,
        storageError
      );
    }
  }

  return NextResponse.json({
    ok: true,
    id: fuente.id,
    ...(storageFailed ? { storageRemoved: false } : {}),
  });
}
