import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";

const SIGNED_URL_TTL_SECONDS = 3600;

function jsonError(status: number, error: string) {
  return NextResponse.json(
    { ok: false, error },
    { status, headers: { "Cache-Control": "private, no-store" } },
  );
}

/**
 * GET /api/sources/[id]/file
 *
 * Returns a short-lived signed URL for the fuente's original file in the
 * private `fuentes` Storage bucket (path `{user_id}/{materia_id}/fuentes/
 * {fuente_id}/{filename}`, stored in `fuentes.storage_path`), so the
 * Workspace can render the uploaded PDF/image/exam itself instead of only
 * its extracted text.
 *
 * Responses:
 * - 200 `{ ok: true, url, expiresIn: 3600, tipo, titulo }`
 * - 401 `{ ok: false, error: "unauthorized" }` unauthenticated
 * - 404 `{ ok: false, error: "fuente not found" }` not found / not owned,
 *   or `{ ok: false, error: "no original file" }` when the fuente has no
 *   `storage_path` (e.g. a local demo source or a text-only note)
 * - 500 `{ ok: false, error }` on a database / Storage failure
 */
export async function GET(
  _request: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  const { data: fuente, error: loadError } = await supabase
    .from("fuentes")
    .select("id,storage_path,tipo,titulo")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (loadError) return jsonError(500, loadError.message);
  if (!fuente) return jsonError(404, "fuente not found");
  if (!fuente.storage_path) return jsonError(404, "no original file");

  const { data: signed, error: signError } = await supabase.storage
    .from("fuentes")
    .createSignedUrl(fuente.storage_path, SIGNED_URL_TTL_SECONDS);
  if (signError) return jsonError(500, signError.message);
  if (!signed?.signedUrl) return jsonError(500, "could not create signed url");

  return NextResponse.json(
    {
      ok: true,
      url: signed.signedUrl,
      expiresIn: SIGNED_URL_TTL_SECONDS,
      tipo: fuente.tipo,
      titulo: fuente.titulo,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
