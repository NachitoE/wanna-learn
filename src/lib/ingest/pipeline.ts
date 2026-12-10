/**
 * Text-source ingestion pipeline (SPEC §6/§7, MVP: text/markdown only — no
 * PDF extraction this round).
 *
 * Inserts the `fuentes` row, derives `nota_links` from wikilinks, chunks the
 * markdown and embeds every chunk with the user's BYOK embedding model.
 * Chunk inserts store the embedding as a stringified array (pgvector text
 * format `[0.1,0.2,...]`) for PostgREST.
 *
 * Dependencies (Supabase + AI client) are injected so the pipeline stays
 * unit-testable offline.
 */

import type { AiClient } from "../ai/client";
import type { FuenteTipo } from "../supabase/types";
import { chunkMarkdown, type MarkdownChunk } from "./chunking";
import type { DbClient } from "./db";
import { extractWikilinks } from "./parse";

export type IngestKind = FuenteTipo; // "nota" | "pdf" | "imagen" | "examen"

export interface IngestTextSourceInput {
  userId: string;
  materiaId: string;
  temaId?: string | null;
  title: string;
  kind: IngestKind;
  /** Markdown text: the note body for `nota`, already-extracted text otherwise. */
  md: string;
  /** Embedding model name; falls back to the client's configured model. */
  modeloEmbedding?: string | null;
}

export interface IngestTextSourceResult {
  fuenteId: string;
  chunkCount: number;
}

type Db = DbClient;

/** Fixed deployment dimension for `chunks.embedding vector(1536)` (SPEC §5). */
const EMBEDDING_DIM = 1536;
const EMBED_BATCH_SIZE = 32;
const INSERT_BATCH_SIZE = 100;

function errorMessage(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error ?? "unknown error");
  return message.length > 500 ? `${message.slice(0, 500)}…` : message;
}

async function markFuenteError(
  supabase: Db,
  fuenteId: string,
  message: string
): Promise<void> {
  await supabase
    .from("fuentes")
    .update({ estado_ingesta: "error", error_ingesta: message })
    .eq("id", fuenteId);
}

/**
 * Ingest a text/markdown source end to end.
 *
 * @throws on validation problems and on chunk-embedding failures (after
 * marking the fuente row `estado_ingesta='error'` with the reason).
 */
export async function ingestTextSource(
  supabase: Db,
  aiClient: AiClient,
  input: IngestTextSourceInput
): Promise<IngestTextSourceResult> {
  const md = input.md ?? "";
  if (!md.trim()) {
    throw new Error("ingestTextSource: md content is empty.");
  }
  if (!input.materiaId) {
    throw new Error("ingestTextSource: materiaId is required.");
  }
  if (!input.userId) {
    throw new Error("ingestTextSource: userId is required.");
  }

  const isNota = input.kind === "nota";
  const modeloEmbedding = input.modeloEmbedding?.trim() || undefined;

  const { data: fuente, error: fuenteError } = await supabase
    .from("fuentes")
    .insert({
      user_id: input.userId,
      materia_id: input.materiaId,
      tema_id: input.temaId ?? null,
      tipo: input.kind,
      titulo: input.title?.trim() ? input.title : "Untitled",
      md_content: isNota ? md : null,
      extracted_md: isNota ? null : md,
      estado_ingesta: "procesando",
      error_ingesta: null,
    })
    .select("id")
    .single();
  if (fuenteError || !fuente) {
    throw new Error(
      `ingestTextSource: failed to insert fuente: ${fuenteError?.message ?? "no row returned"}`
    );
  }
  const fuenteId = fuente.id;

  // Wikilinks -> nota_links (notes only, SPEC §6). Best-effort: a link
  // insert failure must not sink an otherwise successful ingestion.
  if (isNota) {
    const targets = extractWikilinks(md);
    if (targets.length > 0) {
      await supabase.from("nota_links").insert(
        targets.map((target) => ({
          fuente_id: fuenteId,
          user_id: input.userId,
          materia_id: input.materiaId,
          target_titulo_normalizado: target,
        }))
      );
    }
  }

  let chunks: MarkdownChunk[];
  try {
    chunks = chunkMarkdown(md);
    if (chunks.length === 0) {
      throw new Error("ingestTextSource: markdown produced no chunks.");
    }
  } catch (error) {
    await markFuenteError(supabase, fuenteId, errorMessage(error));
    throw error;
  }

  // Embed in batches. Any failure (provider error, count/dimension mismatch)
  // marks the fuente as error and rethrows.
  const embeddings: number[][] = [];
  try {
    for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
      const batch = chunks.slice(i, i + EMBED_BATCH_SIZE).map((c) => c.content);
      const vectors = modeloEmbedding
        ? await aiClient.embed(batch, modeloEmbedding)
        : await aiClient.embed(batch);
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(
          `ingestTextSource: embedding provider returned ${vectors?.length ?? "no"} vectors for ${batch.length} chunks.`
        );
      }
      for (const vector of vectors) {
        if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM) {
          throw new Error(
            `ingestTextSource: embedding dimension ${Array.isArray(vector) ? vector.length : "invalid"} does not match vector(${EMBEDDING_DIM}); pick a compatible embedding model (SPEC §5).`
          );
        }
      }
      embeddings.push(...vectors);
    }
  } catch (error) {
    await markFuenteError(supabase, fuenteId, errorMessage(error));
    throw error;
  }

  // Insert chunk rows.
  try {
    for (let i = 0; i < chunks.length; i += INSERT_BATCH_SIZE) {
      const slice = chunks.slice(i, i + INSERT_BATCH_SIZE);
      const { error: chunkError } = await supabase.from("chunks").insert(
        slice.map((chunk, j) => ({
          fuente_id: fuenteId,
          tema_id: input.temaId ?? null,
          materia_id: input.materiaId,
          user_id: input.userId,
          contenido: chunk.content,
          orden: chunk.order,
          embedding_model: modeloEmbedding ?? null,
          embedding: JSON.stringify(embeddings[i + j]),
        }))
      );
      if (chunkError) {
        throw new Error(`ingestTextSource: chunk insert failed: ${chunkError.message}`);
      }
    }
  } catch (error) {
    await markFuenteError(supabase, fuenteId, errorMessage(error));
    throw error;
  }

  const { error: readyError } = await supabase
    .from("fuentes")
    .update({ estado_ingesta: "lista", error_ingesta: null })
    .eq("id", fuenteId);
  if (readyError) {
    throw new Error(
      `ingestTextSource: failed to mark fuente as lista: ${readyError.message}`
    );
  }

  return { fuenteId, chunkCount: chunks.length };
}
