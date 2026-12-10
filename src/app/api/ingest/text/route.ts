import { NextResponse } from "next/server";

import {
  AiConfigIncompleteError,
  requireStoredAiClient,
} from "@/lib/ingest/ai-config";
import { ingestTextSource, type IngestKind } from "@/lib/ingest/pipeline";
import { normalizeTags } from "@/lib/ingest/tags";
import { createClient } from "@/lib/supabase/server";

const KINDS: IngestKind[] = ["nota", "pdf", "imagen", "examen"];

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

/**
 * POST /api/ingest/text
 * Body: { materiaId, temaId?, tags?, title, md, kind? } (tags: string[])
 * Text/Markdown ingestion only (MVP): no PDF extraction in this round —
 * callers pass already-extracted markdown with kind pdf/imagen/examen.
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
  const md = typeof body.md === "string" ? body.md : "";
  const title = typeof body.title === "string" ? body.title : "";
  const temaId =
    typeof body.temaId === "string" && body.temaId ? body.temaId : null;
  const tags = Array.isArray(body.tags)
    ? normalizeTags(body.tags)
    : typeof body.tags === "string"
      ? normalizeTags(body.tags)
      : undefined;
  const kindRaw = typeof body.kind === "string" ? body.kind : "nota";
  const kind: IngestKind = (KINDS as string[]).includes(kindRaw)
    ? (kindRaw as IngestKind)
    : "nota";

  if (!materiaId) return jsonError(400, "materiaId is required");
  if (!md.trim()) return jsonError(400, "md content is required and must be non-empty");

  let stored;
  try {
    stored = await requireStoredAiClient(supabase, user.id, "embedding");
  } catch (error) {
    if (error instanceof AiConfigIncompleteError) {
      return jsonError(503, error.message);
    }
    throw error;
  }

  try {
    const result = await ingestTextSource(supabase, stored.client, {
      userId: user.id,
      materiaId,
      temaId,
      tags,
      title: title.trim() || "Untitled",
      kind,
      md,
      modeloEmbedding: stored.row.modelo_embedding,
    });
    return NextResponse.json(
      { ok: true, fuenteId: result.fuenteId, chunkCount: result.chunkCount },
      { status: 201 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "ingestion failed";
    return jsonError(502, message);
  }
}
