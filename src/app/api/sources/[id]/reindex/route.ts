import { NextResponse } from "next/server";

import {
  AiConfigIncompleteError,
  requireStoredAiClient,
} from "@/lib/ingest/ai-config";
import { chunkMarkdown } from "@/lib/ingest/chunking";
import type { DbClient } from "@/lib/ingest/db";
import { extractWikilinks } from "@/lib/ingest/parse";
import { createClient } from "@/lib/supabase/server";
import type { TablesInsert } from "@/lib/supabase/types";

/** Fixed deployment dimension for `chunks.embedding vector(1536)` (SPEC §5). */
const EMBEDDING_DIM = 1536;
const EMBED_BATCH_SIZE = 32;
const INSERT_BATCH_SIZE = 100;

type ChunkInsertRow = TablesInsert<"chunks">;
type NotaLinkInsertRow = TablesInsert<"nota_links">;

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

function errorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown error");
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}

/** Best-effort: mark the fuente as error; never throws, so it cannot mask the original failure. */
async function markFuenteError(
  supabase: DbClient,
  fuenteId: string,
  message: string
): Promise<void> {
  try {
    await supabase
      .from("fuentes")
      .update({ estado_ingesta: "error", error_ingesta: errorMessage(message) })
      .eq("id", fuenteId);
  } catch {
    // Best-effort only.
  }
}

async function insertChunkRows(
  supabase: DbClient,
  rows: ChunkInsertRow[]
): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const { error } = await supabase
      .from("chunks")
      .insert(rows.slice(i, i + INSERT_BATCH_SIZE));
    if (error) {
      throw new Error(`reindex: chunk insert failed: ${error.message}`);
    }
  }
}

/**
 * Best-effort restore of a chunk snapshot: drop whatever is currently stored
 * for the fuente (e.g. a partially inserted new set) and re-insert the old
 * rows. Failures are swallowed — callers still mark the fuente `error`, which
 * is the signal that the stored chunks may be inconsistent.
 */
async function restoreChunks(
  supabase: DbClient,
  fuenteId: string,
  snapshot: ChunkInsertRow[]
): Promise<void> {
  try {
    const { error: deleteError } = await supabase
      .from("chunks")
      .delete()
      .eq("fuente_id", fuenteId);
    if (deleteError) return;
    await insertChunkRows(supabase, snapshot);
  } catch {
    // Best-effort restore.
  }
}

/** Best-effort restore of a `nota_links` snapshot (see {@link restoreChunks}). */
async function restoreNotaLinks(
  supabase: DbClient,
  fuenteId: string,
  snapshot: NotaLinkInsertRow[]
): Promise<void> {
  try {
    const { error: deleteError } = await supabase
      .from("nota_links")
      .delete()
      .eq("fuente_id", fuenteId);
    if (deleteError) return;
    for (let i = 0; i < snapshot.length; i += INSERT_BATCH_SIZE) {
      const { error } = await supabase
        .from("nota_links")
        .insert(snapshot.slice(i, i + INSERT_BATCH_SIZE));
      if (error) return;
    }
  } catch {
    // Best-effort restore.
  }
}

/**
 * POST /api/sources/[id]/reindex
 *
 * Rebuilds a fuente's chunks (and, for notas, its `nota_links`) from its
 * stored text (`md_content` for edited notes, falling back to
 * `extracted_md`). The stored markdown is the source of truth, so a failed
 * reindex is always retryable by calling this endpoint again.
 *
 * Limitation — no transaction in PostgREST: the delete + re-insert of chunks
 * (and links) cannot be atomic. Mitigations used here, in order: (1) embed
 * everything *before* touching the database, so provider failures leave the
 * old chunks untouched; (2) snapshot the old chunk/link rows before deleting
 * and attempt a best-effort restore if a later write fails; (3) mark the
 * fuente `estado_ingesta='error'` on failure so stale/inconsistent state is
 * visible. Readers can still briefly observe missing or partially replaced
 * chunks mid-request, and concurrent reindex calls for the same fuente are
 * not locked against each other (last writer wins).
 */
export async function POST(
  _request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: fuenteId } = await ctx.params;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  const { data: fuente, error: fuenteError } = await supabase
    .from("fuentes")
    .select("id,titulo,tipo,md_content,extracted_md,materia_id,tema_id")
    .eq("id", fuenteId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (fuenteError) return jsonError(500, fuenteError.message);
  if (!fuente) return jsonError(404, "fuente not found");

  const text = fuente.md_content ?? fuente.extracted_md ?? "";
  if (!text.trim()) {
    return jsonError(400, "fuente has no text content to reindex");
  }

  let stored: Awaited<ReturnType<typeof requireStoredAiClient>>;
  try {
    stored = await requireStoredAiClient(supabase, user.id, "embedding");
  } catch (error) {
    if (error instanceof AiConfigIncompleteError) {
      return jsonError(503, error.message);
    }
    throw error;
  }
  const modeloEmbedding = stored.row.modelo_embedding?.trim() || undefined;

  // Chunk first; embedding failures below mark the fuente `error` but leave
  // the previously stored chunks untouched (no delete has happened yet).
  let chunks: ReturnType<typeof chunkMarkdown>;
  try {
    chunks = chunkMarkdown(text);
    if (chunks.length === 0) {
      throw new Error("reindex: markdown produced no chunks.");
    }
  } catch (error) {
    const message = errorMessage(error);
    await markFuenteError(supabase, fuenteId, message);
    return jsonError(502, message);
  }

  const embeddings: number[][] = [];
  try {
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE).map((c) => c.content);
      const vectors = modeloEmbedding
        ? await stored.client.embed(batch, modeloEmbedding)
        : await stored.client.embed(batch);
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(
          `reindex: embedding provider returned ${vectors?.length ?? "no"} vectors for ${batch.length} chunks.`
        );
      }
      for (const vector of vectors) {
        if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM) {
          throw new Error(
            `reindex: embedding dimension ${Array.isArray(vector) ? vector.length : "invalid"} does not match vector(${EMBEDDING_DIM}); pick a compatible embedding model (SPEC §5).`
          );
        }
      }
      embeddings.push(...vectors);
    }
  } catch (error) {
    const message = errorMessage(error);
    await markFuenteError(supabase, fuenteId, message);
    return jsonError(502, message);
  }

  const newChunkRows: ChunkInsertRow[] = chunks.map((chunk, j) => ({
    fuente_id: fuenteId,
    tema_id: fuente.tema_id ?? null,
    materia_id: fuente.materia_id,
    user_id: user.id,
    contenido: chunk.content,
    orden: chunk.order,
    embedding_model: modeloEmbedding ?? null,
    embedding: JSON.stringify(embeddings[j]),
  }));

  // Snapshot current rows before any mutation so a failed replace can be
  // rolled back best-effort. If the snapshot itself fails, abort here —
  // nothing has been deleted yet.
  const { data: chunkSnapshot, error: chunkSnapshotError } = await supabase
    .from("chunks")
    .select(
      "fuente_id,tema_id,materia_id,user_id,contenido,orden,embedding_model,embedding"
    )
    .eq("fuente_id", fuenteId)
    .order("orden", { ascending: true });
  if (chunkSnapshotError) {
    const message = `reindex: failed to snapshot existing chunks: ${chunkSnapshotError.message}`;
    await markFuenteError(supabase, fuenteId, message);
    return jsonError(502, message);
  }
  const previousChunkRows: ChunkInsertRow[] = (chunkSnapshot ?? []).map(
    (row) => ({
      fuente_id: row.fuente_id,
      tema_id: row.tema_id ?? null,
      materia_id: row.materia_id,
      user_id: row.user_id,
      contenido: row.contenido,
      orden: row.orden,
      embedding_model: row.embedding_model ?? null,
      embedding: row.embedding ?? null,
    })
  );

  const isNota = fuente.tipo === "nota";
  let previousLinkRows: NotaLinkInsertRow[] = [];
  if (isNota) {
    const { data: linkSnapshot, error: linkSnapshotError } = await supabase
      .from("nota_links")
      .select("fuente_id,user_id,materia_id,target_titulo_normalizado")
      .eq("fuente_id", fuenteId);
    if (linkSnapshotError) {
      const message = `reindex: failed to snapshot existing nota_links: ${linkSnapshotError.message}`;
      await markFuenteError(supabase, fuenteId, message);
      return jsonError(502, message);
    }
    previousLinkRows = (linkSnapshot ?? []).map((row) => ({
      fuente_id: row.fuente_id,
      user_id: row.user_id,
      materia_id: row.materia_id,
      target_titulo_normalizado: row.target_titulo_normalizado,
    }));
  }

  // Replace chunks: delete stale rows, then insert the fresh set. If the
  // delete itself errors it is assumed not applied (single PostgREST
  // statement), so there is nothing to restore on that path.
  const { error: deleteChunksError } = await supabase
    .from("chunks")
    .delete()
    .eq("fuente_id", fuenteId);
  if (deleteChunksError) {
    const message = `reindex: failed to delete stale chunks: ${deleteChunksError.message}`;
    await markFuenteError(supabase, fuenteId, message);
    return jsonError(502, message);
  }

  try {
    await insertChunkRows(supabase, newChunkRows);
  } catch (error) {
    await restoreChunks(supabase, fuenteId, previousChunkRows);
    const message = errorMessage(error);
    await markFuenteError(supabase, fuenteId, message);
    return jsonError(502, message);
  }

  // Refresh wikilinks for notas (targets already normalized by
  // `extractWikilinks`). On failure, roll both links and chunks back to the
  // snapshots so the fuente is left in its pre-reindex state.
  if (isNota) {
    try {
      const { error: deleteLinksError } = await supabase
        .from("nota_links")
        .delete()
        .eq("fuente_id", fuenteId);
      if (deleteLinksError) {
        throw new Error(
          `reindex: failed to delete stale nota_links: ${deleteLinksError.message}`
        );
      }
      const targets = extractWikilinks(text);
      if (targets.length > 0) {
        const { error: linkInsertError } = await supabase
          .from("nota_links")
          .insert(
            targets.map((target) => ({
              fuente_id: fuenteId,
              user_id: user.id,
              materia_id: fuente.materia_id,
              target_titulo_normalizado: target,
            }))
          );
        if (linkInsertError) {
          throw new Error(
            `reindex: nota_links insert failed: ${linkInsertError.message}`
          );
        }
      }
    } catch (error) {
      await restoreNotaLinks(supabase, fuenteId, previousLinkRows);
      await restoreChunks(supabase, fuenteId, previousChunkRows);
      const message = errorMessage(error);
      await markFuenteError(supabase, fuenteId, message);
      return jsonError(502, message);
    }
  }

  const { error: readyError } = await supabase
    .from("fuentes")
    .update({ estado_ingesta: "lista", error_ingesta: null })
    .eq("id", fuenteId);
  if (readyError) {
    return jsonError(
      502,
      `reindex: failed to mark fuente as lista: ${readyError.message}`
    );
  }

  return NextResponse.json({
    ok: true,
    fuenteId,
    chunkCount: chunks.length,
  });
}
