/**
 * Ingestion pipeline (SPEC §6/§7): text sources and uploaded files share
 * the chunk + embed tail ({@link chunkEmbedFuente}).
 *
 * `ingestTextSource` inserts the `fuentes` row for an already-extracted
 * markdown text; `ingestUploadedSource` continues an existing row created
 * by the upload route once `extract.ts` has pulled the text out of the
 * binary file. Both derive `nota_links` from wikilinks (notes only),
 * chunk the markdown and embed every chunk with the user's BYOK embedding
 * model. Chunk inserts store the embedding as a stringified array
 * (pgvector text format `[0.1,0.2,...]`) for PostgREST.
 *
 * Dependencies (Supabase + AI client) are injected so the pipeline stays
 * unit-testable offline.
 *
 * Tag sync: both entry points union their caller-provided tags (the base
 * set) with the tags found in the markdown itself (YAML frontmatter
 * `tags:` + inline `#tokens`, via `./frontmatter-sync.ts`), so tags
 * edited inside the `.md` land in `fuentes.tags` on ingest/reindex
 * without ever dropping a caller/stored tag (additive union, cap 20).
 */

import type { AiClient } from "../ai/client";
import type {
  FuenteTipo,
  TablesInsert,
  TablesUpdate,
} from "../supabase/types";
import { chunkMarkdown, type MarkdownChunk } from "./chunking";
import type { DbClient } from "./db";
import {
  extractMarkdownTags,
  mergeTagsWithMarkdown,
  syncTagsWithMarkdown,
} from "./frontmatter-sync";
import { extractWikilinks } from "./parse";
import { normalizeTags } from "./tags";

export type IngestKind = FuenteTipo; // "nota" | "pdf" | "imagen" | "examen"

export interface IngestTextSourceInput {
  userId: string;
  materiaId: string;
  temaId?: string | null;
  /**
   * Obsidian-style tags for the fuente row; normalized via `normalizeTags`
   * and used as the base set: tags found in `md` (frontmatter + inline
   * `#tokens`) are unioned in, so omitting `tags` derives them from `md`.
   */
  tags?: string[];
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

export async function markFuenteError(
  supabase: Db,
  fuenteId: string,
  message: string
): Promise<void> {
  await supabase
    .from("fuentes")
    .update({ estado_ingesta: "error", error_ingesta: message })
    .eq("id", fuenteId);
}

interface ProcessFuenteInput {
  /** Error-message prefix, e.g. "ingestTextSource". */
  label: string;
  fuenteId: string;
  userId: string;
  materiaId: string;
  temaId?: string | null;
  /** When provided, also persist these (already normalized) tags on update. */
  tags?: string[];
  kind: IngestKind;
  md: string;
  modeloEmbedding?: string | null;
  /**
   * When true, persist `md` on the existing fuente row first
   * (`md_content` for notas, `extracted_md` otherwise) and reset its
   * estado to `procesando`. Uploaded sources need this; text sources
   * already wrote the column in their insert.
   */
  updateFuenteMd: boolean;
}

/**
 * Shared tail of both ingestion paths: optionally persist the markdown on
 * the fuente row, derive `nota_links` (notes only, best-effort), chunk,
 * embed in batches of {@link EMBED_BATCH_SIZE}, insert chunk rows and mark
 * the fuente `lista`.
 *
 * @throws on chunk/embedding failures after marking the fuente
 * `estado_ingesta='error'` with the reason.
 */
async function chunkEmbedFuente(
  supabase: Db,
  aiClient: AiClient,
  input: ProcessFuenteInput
): Promise<IngestTextSourceResult> {
  const { fuenteId, label, md } = input;
  const isNota = input.kind === "nota";
  const modeloEmbedding = input.modeloEmbedding?.trim() || undefined;

  if (input.updateFuenteMd) {
    const { error: updateError } = await supabase
      .from("fuentes")
      // `tags` exists in the DB (migration 000004_fuentes_tags) but is not
      // in the generated `Database` types yet — regen types.ts to drop casts.
      .update({
        ...(isNota ? { md_content: md } : { extracted_md: md }),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        estado_ingesta: "procesando",
        error_ingesta: null,
      } as unknown as TablesUpdate<"fuentes">)
      .eq("id", fuenteId);
    if (updateError) {
      const error = new Error(
        `${label}: failed to update fuente with extracted text: ${updateError.message}`
      );
      await markFuenteError(supabase, fuenteId, errorMessage(error));
      throw error;
    }
  }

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
      throw new Error(`${label}: markdown produced no chunks.`);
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
          `${label}: embedding provider returned ${vectors?.length ?? "no"} vectors for ${batch.length} chunks.`
        );
      }
      for (const vector of vectors) {
        if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM) {
          throw new Error(
            `${label}: embedding dimension ${Array.isArray(vector) ? vector.length : "invalid"} does not match vector(${EMBEDDING_DIM}); pick a compatible embedding model (SPEC §5).`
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
        throw new Error(`${label}: chunk insert failed: ${chunkError.message}`);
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
      `${label}: failed to mark fuente as lista: ${readyError.message}`
    );
  }

  return { fuenteId, chunkCount: chunks.length };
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
      // `tags` column: see cast note in `chunkEmbedFuente` (types regen pending).
      // Caller tags are the base set, unioned with the markdown's own
      // frontmatter/inline tags so `.md`-side edits reach the DB.
      tags: mergeTagsWithMarkdown(input.tags, md),
      tipo: input.kind,
      titulo: input.title?.trim() ? input.title : "Untitled",
      md_content: isNota ? md : null,
      extracted_md: isNota ? null : md,
      estado_ingesta: "procesando",
      error_ingesta: null,
    } as unknown as TablesInsert<"fuentes">)
    .select("id")
    .single();
  if (fuenteError || !fuente) {
    throw new Error(
      `ingestTextSource: failed to insert fuente: ${fuenteError?.message ?? "no row returned"}`
    );
  }
  const fuenteId = fuente.id;

  return chunkEmbedFuente(supabase, aiClient, {
    label: "ingestTextSource",
    fuenteId,
    userId: input.userId,
    materiaId: input.materiaId,
    temaId: input.temaId ?? null,
    kind: input.kind,
    md,
    modeloEmbedding,
    // The insert above already wrote md_content/extracted_md.
    updateFuenteMd: false,
  });
}

export interface IngestUploadedSourceInput {
  /** Id of the already-inserted `fuentes` row (estado `procesando`). */
  fuenteId: string;
  userId?: string;
  materiaId?: string;
  /** Omit (undefined) to read it from the fuente row; pass null explicitly for "no tema". */
  temaId?: string | null;
  /**
   * Obsidian-style tags; when provided (even `[]`) they are the base set
   * replacing the row's tags on update, unioned with the tags found in
   * `md` (frontmatter + inline `#tokens`). Omit to keep the tags stored
   * at insert time as the base set, still unioned with `md`'s tags (and
   * left completely untouched when `md` carries no tags).
   */
  tags?: string[];
  /** Fuente tipo; read from the row when omitted. */
  kind?: IngestKind;
  /** Text already extracted from the uploaded file (see `extract.ts`). */
  md: string;
  /** Embedding model name; falls back to the client's configured model. */
  modeloEmbedding?: string | null;
}

export type IngestUploadedSourceResult = IngestTextSourceResult;

/**
 * Ingest an uploaded file whose text was already extracted: persist it on
 * the existing fuente row (`extracted_md`, or `md_content` for notas),
 * chunk it and embed every chunk (shared tail with
 * {@link ingestTextSource}). The extracted text is written *before*
 * embedding, so it stays visible even if embedding config fails (SPEC §13).
 *
 * Missing `userId`/`materiaId`/`temaId`/`kind` are read from the row.
 *
 * @throws on validation problems and on chunk-embedding failures (after
 * marking the fuente row `estado_ingesta='error'` with the reason).
 */
export async function ingestUploadedSource(
  supabase: Db,
  aiClient: AiClient,
  input: IngestUploadedSourceInput
): Promise<IngestUploadedSourceResult> {
  const label = "ingestUploadedSource";
  const md = input.md ?? "";
  if (!input.fuenteId) {
    throw new Error(`${label}: fuenteId is required.`);
  }
  if (!md.trim()) {
    throw new Error(`${label}: extracted text is empty.`);
  }

  let { userId, materiaId, temaId, kind } = input;
  // Tags already stored on the row (base set when the caller omits
  // `tags`); captured whenever the row is loaded below. `tags` is not
  // in the generated `Database` types yet (migration 000004), hence
  // `select("*")` + cast, same as PATCH /api/sources/[id].
  let storedTags: string[] | undefined;
  if (!userId || !materiaId || !kind || temaId === undefined) {
    const { data: rowData, error: rowError } = await supabase
      .from("fuentes")
      .select("*")
      .eq("id", input.fuenteId)
      .single();
    if (rowError || !rowData) {
      throw new Error(
        `${label}: failed to load fuente ${input.fuenteId}: ${rowError?.message ?? "no row returned"}`
      );
    }
    const row = rowData as unknown as {
      user_id: string;
      materia_id: string;
      tema_id: string | null;
      tipo: IngestKind;
      tags?: string[] | null;
    };
    userId ??= row.user_id;
    materiaId ??= row.materia_id;
    if (temaId === undefined) temaId = row.tema_id ?? null;
    kind ??= row.tipo;
    storedTags = normalizeTags(row.tags ?? []);
  }
  if (!userId || !materiaId || !kind) {
    throw new Error(`${label}: userId, materiaId and kind are required.`);
  }

  // Tag sync (additive, never drops the base set):
  // - caller `tags` provided -> base set is the caller's, unioned with
  //   the markdown's frontmatter/inline tags;
  // - caller `tags` omitted + `md` has tags -> base set is whatever is
  //   already stored on the row, loaded best-effort if the row was not
  //   fetched above (a failed lookup must not sink the ingestion; the
  //   markdown tags are still stored);
  // - omitted + no markdown tags -> `undefined`, leaving the row's
  //   stored tags untouched (previous behavior).
  let effectiveTags: string[] | undefined;
  if (input.tags !== undefined) {
    effectiveTags = mergeTagsWithMarkdown(input.tags, md);
  } else if (extractMarkdownTags(md).length > 0) {
    if (storedTags === undefined) {
      const { data: tagsRowData } = await supabase
        .from("fuentes")
        .select("*")
        .eq("id", input.fuenteId)
        .maybeSingle();
      const tagsRow = tagsRowData as unknown as {
        tags?: string[] | null;
      } | null;
      storedTags = normalizeTags(tagsRow?.tags ?? []);
    }
    effectiveTags = syncTagsWithMarkdown(storedTags, md).tags;
  }

  return chunkEmbedFuente(supabase, aiClient, {
    label,
    fuenteId: input.fuenteId,
    userId,
    materiaId,
    temaId: temaId ?? null,
    tags: effectiveTags,
    kind,
    md,
    modeloEmbedding: input.modeloEmbedding?.trim() || undefined,
    updateFuenteMd: true,
  });
}
