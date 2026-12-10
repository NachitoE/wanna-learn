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
  tags?: string[] | null;
}

/**
 * PATCH /api/sources/[id]
 * Body: { temaId?: string | null, tags?: string[] }
 *
 * Reassigns the fuente's tema and/or Obsidian-style tags. `null` temaId
 * clears the assignment; a provided temaId must belong to the same
 * materia (and user) as the fuente, otherwise 400. Omitted fields are
 * left untouched (an empty body is a no-op returning the current values).
 *
 * Responses:
 * - 200 `{ ok, id, temaId, tags }`
 * - 401 `{ ok:false, error }` unauthenticated, 404 fuente not found/not owned
 * - 400 invalid body / temaId not in the fuente's materia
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

  const nextTemaId = hasTemaId ? temaId : (fuente.tema_id ?? null);
  const nextTags = hasTags ? tags : normalizeTags(fuente.tags ?? []);

  if (hasTemaId || hasTags) {
    const { error: updateError } = await supabase
      .from("fuentes")
      .update({
        ...(hasTemaId ? { tema_id: nextTemaId } : {}),
        // `tags` column exists in the DB (migration 000004_fuentes_tags)
        // but not in the generated `Database` types yet — regen types.ts
        // to drop this cast.
        ...(hasTags ? { tags: nextTags } : {}),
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
  });
}
