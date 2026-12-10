import { NextResponse } from "next/server";

import { createClient } from "@/lib/supabase/server";

/**
 * GET /api/sources/failed
 *
 * Lists the authenticated user's fuentes whose ingestion finished in
 * `estado_ingesta='error'`, most recently updated first, so AI-processing
 * failures are visible (and retryable via
 * `POST /api/sources/[id]/retry-ingest`).
 *
 * This static segment must win over the sibling `[id]` segment — Next.js
 * routes static segments ahead of dynamic ones, and the build route list
 * shows this as its own `/api/sources/failed` route.
 *
 * Responses:
 * - 200 `{ ok: true, sources: [{ id, titulo, tipo, estado_ingesta,
 *   error_ingesta, tema_id, materia_id, storagePath }] }`
 * - 401 `{ ok: false, error: "unauthorized" }`
 * - 500 `{ ok: false, error }` on a database failure
 */
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401 }
    );
  }

  const { data, error } = await supabase
    .from("fuentes")
    .select(
      "id,titulo,tipo,estado_ingesta,error_ingesta,tema_id,materia_id,storage_path"
    )
    .eq("user_id", user.id)
    .eq("estado_ingesta", "error")
    .order("updated_at", { ascending: false });

  if (error) {
    return NextResponse.json(
      { ok: false, error: error.message },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    sources: (data ?? []).map((row) => ({
      id: row.id,
      titulo: row.titulo,
      tipo: row.tipo,
      estado_ingesta: row.estado_ingesta,
      error_ingesta: row.error_ingesta,
      tema_id: row.tema_id,
      materia_id: row.materia_id,
      storagePath: row.storage_path,
    })),
  });
}
