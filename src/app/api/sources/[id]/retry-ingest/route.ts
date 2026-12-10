import { NextResponse } from "next/server";

import {
  loadStoredAiClient,
  type StoredAiClient,
} from "@/lib/ingest/ai-config";
import { chunkMarkdown } from "@/lib/ingest/chunking";
import type { DbClient } from "@/lib/ingest/db";
import {
  extractImageText,
  extractPdfText,
  sniffMimeType,
} from "@/lib/ingest/extract";
import {
  syncTagsWithMarkdown,
  tagListsEqual,
} from "@/lib/ingest/frontmatter-sync";
import { extractWikilinks } from "@/lib/ingest/parse";
import {
  ingestUploadedSource,
  markFuenteError,
  type IngestKind,
} from "@/lib/ingest/pipeline";
import { normalizeTags } from "@/lib/ingest/tags";
import { createClient } from "@/lib/supabase/server";
import type { TablesInsert, TablesUpdate } from "@/lib/supabase/types";

/** Fixed deployment dimension for `chunks.embedding vector(1536)` (SPEC §5). */
const EMBEDDING_DIM = 1536;
const EMBED_BATCH_SIZE = 32;
const INSERT_BATCH_SIZE = 100;
const FUENTE_KINDS: IngestKind[] = ["nota", "pdf", "imagen", "examen"];

type ChunkInsertRow = TablesInsert<"chunks">;

interface FuenteRow {
  id: string;
  titulo: string;
  tipo: string;
  md_content: string | null;
  extracted_md: string | null;
  storage_path: string | null;
  materia_id: string;
  tema_id: string | null;
  /** `tags` column (migration 000004); absent from generated types yet. */
  tags?: string[] | null;
}

function jsonError(
  status: number,
  error: string,
  extra?: Record<string, unknown>
) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

function errorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown error");
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}

/**
 * Text path (`nota` / `md_content` present, or `extracted_md` fallback):
 * a minimal duplicate of the chunk + embed core of
 * `POST /api/sources/[id]/reindex`. That logic lives inside a route
 * handler (not an importable lib), and this route must not edit it nor
 * call itself over HTTP, so the embed-before-delete / replace-chunks /
 * refresh-`nota_links` / tag-sync block is duplicated here (<150 lines).
 * Splitting it into a shared lib would be the follow-up refactor.
 *
 * Embeddings are computed *before* any row is deleted, so a provider
 * failure leaves the previous chunks untouched; a DB failure after the
 * delete leaves the fuente in `error` (visible + retryable), with no
 * snapshot restore (unlike reindex).
 *
 * @throws on chunk/embed/DB failures; the caller marks the fuente error.
 */
async function retryFromText(
  supabase: DbClient,
  userId: string,
  fuente: FuenteRow,
  text: string,
  stored: StoredAiClient
): Promise<number> {
  const modeloEmbedding = stored.row.modelo_embedding?.trim() || undefined;
  const chunks = chunkMarkdown(text);
  if (chunks.length === 0) {
    throw new Error("retry-ingest: markdown produced no chunks.");
  }

  const embeddings: number[][] = [];
  for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
    const batch = chunks.slice(i, i + EMBED_BATCH_SIZE).map((c) => c.content);
    const vectors = modeloEmbedding
      ? await stored.client.embed(batch, modeloEmbedding)
      : await stored.client.embed(batch);
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error(
        `retry-ingest: embedding provider returned ${vectors?.length ?? "no"} vectors for ${batch.length} chunks.`
      );
    }
    for (const vector of vectors) {
      if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM) {
        throw new Error(
          `retry-ingest: embedding dimension ${Array.isArray(vector) ? vector.length : "invalid"} does not match vector(${EMBEDDING_DIM}); pick a compatible embedding model (SPEC §5).`
        );
      }
    }
    embeddings.push(...vectors);
  }

  const { error: deleteChunksError } = await supabase
    .from("chunks")
    .delete()
    .eq("fuente_id", fuente.id);
  if (deleteChunksError) {
    throw new Error(
      `retry-ingest: failed to delete stale chunks: ${deleteChunksError.message}`
    );
  }

  const newChunkRows: ChunkInsertRow[] = chunks.map((chunk, j) => ({
    fuente_id: fuente.id,
    tema_id: fuente.tema_id ?? null,
    materia_id: fuente.materia_id,
    user_id: userId,
    contenido: chunk.content,
    orden: chunk.order,
    embedding_model: modeloEmbedding ?? null,
    embedding: JSON.stringify(embeddings[j]),
  }));
  for (let i = 0; i < newChunkRows.length; i += INSERT_BATCH_SIZE) {
    const { error } = await supabase
      .from("chunks")
      .insert(newChunkRows.slice(i, i + INSERT_BATCH_SIZE));
    if (error) {
      throw new Error(`retry-ingest: chunk insert failed: ${error.message}`);
    }
  }

  if (fuente.tipo === "nota") {
    const { error: deleteLinksError } = await supabase
      .from("nota_links")
      .delete()
      .eq("fuente_id", fuente.id);
    if (deleteLinksError) {
      throw new Error(
        `retry-ingest: failed to delete stale nota_links: ${deleteLinksError.message}`
      );
    }
    const targets = extractWikilinks(text);
    if (targets.length > 0) {
      const { error: linkInsertError } = await supabase
        .from("nota_links")
        .insert(
          targets.map((target) => ({
            fuente_id: fuente.id,
            user_id: userId,
            materia_id: fuente.materia_id,
            target_titulo_normalizado: target,
          }))
        );
      if (linkInsertError) {
        throw new Error(
          `retry-ingest: nota_links insert failed: ${linkInsertError.message}`
        );
      }
    }
  }

  // Best-effort tag sync (additive union, same as reindex): failures here
  // do not fail the retry — chunks/links are already correct.
  try {
    const existingTags = normalizeTags(fuente.tags ?? []);
    const tagSync = syncTagsWithMarkdown(existingTags, text);
    if (!tagListsEqual(tagSync.tags, existingTags)) {
      const { error: tagsError } = await supabase
        .from("fuentes")
        // `tags` column exists in the DB (migration 000004) but not in the
        // generated `Database` types yet — regen types.ts to drop casts.
        .update({ tags: tagSync.tags } as unknown as TablesUpdate<"fuentes">)
        .eq("id", fuente.id)
        .eq("user_id", userId);
      if (tagsError) throw new Error(tagsError.message);
    }
  } catch (error) {
    console.warn(
      `[retry-ingest] failed to sync tags for fuente ${fuente.id}: ${errorMessage(error)}`
    );
  }

  const { error: readyError } = await supabase
    .from("fuentes")
    .update({ estado_ingesta: "lista", error_ingesta: null })
    .eq("id", fuente.id)
    .eq("user_id", userId);
  if (readyError) {
    throw new Error(
      `retry-ingest: failed to mark fuente as lista: ${readyError.message}`
    );
  }

  return chunks.length;
}

/**
 * POST /api/sources/[id]/retry-ingest
 *
 * Retries a fuente's AI processing (the recovery path for fuentes left in
 * `estado_ingesta='error'`; see `GET /api/sources/failed`):
 *
 * - `tipo='nota'` or `md_content` present → re-chunk + re-embed from
 *   `md_content`, replacing chunks (and `nota_links` for notas) and
 *   syncing tags, equivalent to the reindex route.
 * - `storage_path` present (pdf/imagen/examen) → re-download the original
 *   from the private `fuentes` bucket, sniff the real mime, re-extract
 *   (PDF text layer or BYOK vision OCR), then
 *   `ingestUploadedSource(...)` chunks + embeds and marks `lista`.
 * - only `extracted_md` present → same text path over `extracted_md`.
 * - neither text nor storage → 400.
 *
 * Responses:
 * - 200 `{ ok: true, fuenteId, chunkCount }`
 * - 401 `{ ok: false, error: "unauthorized" }`, 404 fuente not found/not owned
 * - 400 `{ ok: false, error }` — nothing retryable stored for the fuente
 * - 503 `{ ok: false, error, fuenteId }` — AI (embedding/vision) not
 *   configured; `estado_ingesta` is left untouched (kept in `error`)
 * - 502 `{ ok: false, error, fuenteId }` — processing failed; the fuente
 *   is marked `estado_ingesta='error'` with `error_ingesta` set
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

  // `select("*")` so the not-yet-regenerated `Database` types (no `tags`
  // column yet) don't block reading the stored tags (same as reindex/PATCH).
  const { data: fuenteData, error: fuenteError } = await supabase
    .from("fuentes")
    .select("*")
    .eq("id", fuenteId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (fuenteError) return jsonError(500, fuenteError.message);
  const fuente = fuenteData as unknown as FuenteRow | null;
  if (!fuente) return jsonError(404, "fuente not found");

  // AI client first (like reindex): an incomplete BYOK config is a 503 and
  // leaves `estado_ingesta` untouched — the fuente stays in `error` and
  // can be retried once the user finishes configuring Settings.
  const stored = await loadStoredAiClient(supabase, user.id).catch(() => null);
  if (!stored) {
    return jsonError(
      503,
      "AI is not configured for this user (BYOK): set base_url, models and API key in Settings.",
      { fuenteId }
    );
  }
  if (!stored.row.modelo_embedding?.trim()) {
    return jsonError(
      503,
      "AI embedding model is not configured (modelo_embedding missing in user_ai_config).",
      { fuenteId }
    );
  }

  const mdContent = fuente.md_content?.trim() ? fuente.md_content : null;
  const extractedMd = fuente.extracted_md?.trim()
    ? fuente.extracted_md
    : null;

  try {
    // Text path: notas (and any fuente with stored `md_content`) retry
    // straight from the stored markdown, exactly like reindex.
    if (fuente.tipo === "nota" || mdContent) {
      if (!mdContent) {
        return jsonError(400, "fuente has no text content or storage file to retry");
      }
      const chunkCount = await retryFromText(
        supabase,
        user.id,
        fuente,
        mdContent,
        stored
      );
      return NextResponse.json({ ok: true, fuenteId, chunkCount });
    }

    // Storage path: re-download the original, re-extract, then run the
    // shared ingest tail (chunk + embed + mark `lista`).
    if (fuente.storage_path) {
      const { data: blob, error: downloadError } = await supabase.storage
        .from("fuentes")
        .download(fuente.storage_path);
      if (downloadError || !blob) {
        throw new Error(
          `retry-ingest: failed to download source file: ${downloadError?.message ?? "no data returned"}`
        );
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const mime = sniffMimeType(bytes);
      if (!mime) {
        throw new Error(
          "retry-ingest: stored file is not a supported PDF or image (magic-byte sniff failed)."
        );
      }

      let md: string;
      if (mime === "application/pdf") {
        md = await extractPdfText(bytes);
        if (!md.trim()) {
          throw new Error(
            "retry-ingest: PDF produced no extractable text (scanned/image-only PDF?). OCR fallback (Tesseract) is not included."
          );
        }
      } else {
        // Vision falls back to the chat model (client.ts), so either
        // configured model makes OCR usable — same check as upload.
        const visionUsable = Boolean(
          stored.row.modelo_vision?.trim() || stored.row.modelo_chat?.trim()
        );
        if (!visionUsable) {
          return jsonError(
            503,
            "AI vision is not configured for this user (BYOK): set a vision (or chat) model and API key in Settings to OCR images. Tesseract fallback is not included.",
            { fuenteId }
          );
        }
        md = await extractImageText(stored.client, bytes, mime);
      }

      const kind: IngestKind = (FUENTE_KINDS as string[]).includes(fuente.tipo)
        ? (fuente.tipo as IngestKind)
        : mime === "application/pdf"
          ? "pdf"
          : "imagen";
      const result = await ingestUploadedSource(supabase, stored.client, {
        fuenteId,
        userId: user.id,
        materiaId: fuente.materia_id,
        temaId: fuente.tema_id,
        kind,
        md,
        modeloEmbedding: stored.row.modelo_embedding,
      });
      return NextResponse.json({
        ok: true,
        fuenteId: result.fuenteId,
        chunkCount: result.chunkCount,
      });
    }

    // Last resort: text extracted by a previous attempt but no original.
    if (extractedMd) {
      const chunkCount = await retryFromText(
        supabase,
        user.id,
        fuente,
        extractedMd,
        stored
      );
      return NextResponse.json({ ok: true, fuenteId, chunkCount });
    }

    return jsonError(400, "fuente has no text content or storage file to retry");
  } catch (error) {
    // `ingestUploadedSource` already marks the fuente on its own failures;
    // marking again (truncated) makes download/extract/embed failures on
    // every path land in `estado_ingesta='error'` with the reason visible.
    const message = errorMessage(error);
    await markFuenteError(supabase, fuenteId, message).catch(() => undefined);
    return jsonError(502, message, { fuenteId });
  }
}
