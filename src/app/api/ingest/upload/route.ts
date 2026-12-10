import { NextResponse } from "next/server";

import { loadStoredAiClient } from "@/lib/ingest/ai-config";
import {
  extractImageText,
  extractPdfText,
  sniffMimeType,
  type SniffedMime,
} from "@/lib/ingest/extract";
import {
  ingestUploadedSource,
  markFuenteError,
  type IngestKind,
} from "@/lib/ingest/pipeline";
import { normalizeTags } from "@/lib/ingest/tags";
import { createClient } from "@/lib/supabase/server";
import type { TablesInsert } from "@/lib/supabase/types";

/** SPEC §14 upload limits. */
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_GIF_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
/** Absolute pre-read ceiling (largest category) so oversized bodies are
 *  rejected before being buffered in memory. */
const MAX_ANY_BYTES = MAX_PDF_BYTES;

const EXT_BY_MIME: Record<SniffedMime, string> = {
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

const UPLOAD_KINDS: Array<IngestKind | "intento"> = [
  "pdf",
  "imagen",
  "examen",
  "intento",
];

/**
 * Upload kind: the pipeline kinds plus `media` and `intento`.
 * `media` (MP4/WebM video, GIF) has no extractable text, so it is handled
 * entirely in this route and never reaches `ingestUploadedSource` (whose
 * `IngestKind` typing therefore stays unchanged).
 * `intento` (a student's attempt at an exam; `examen` stays the exam paper
 * itself / consigna) is a stored `fuentes.tipo`: explicit `kind=intento`
 * always wins for image/PDF mimes and then follows the exact `examen`
 * text-extraction + chunk/embed path. It is never auto-detected.
 */
type UploadKind = IngestKind | "media" | "intento";

function jsonError(
  status: number,
  error: string,
  extra?: Record<string, unknown>
) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

/** Basename + whitelist-sanitized filename, with a mime-based fallback. */
function sanitizeFilename(rawName: string, mime: SniffedMime): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = base
    .replace(/[^\w.\-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  if (!cleaned || !/\.[a-z0-9]{2,5}$/i.test(cleaned)) {
    const stem = cleaned.replace(/\.[^.]*$/, "") || "archivo";
    return `${stem}${EXT_BY_MIME[mime]}`;
  }
  return cleaned;
}

function titleFromFilename(filename: string): string {
  const stem = filename.replace(/\.[^.]*$/, "").replace(/[_-]+/g, " ").trim();
  return stem || "Untitled";
}

function looksLikeExam(text: string): boolean {
  return /examen|exam|parcial|final|test|quiz/i.test(text);
}

/**
 * POST /api/ingest/upload — multipart/form-data file upload (SPEC §6).
 *
 * Fields: `file` (required, PDF, PNG/JPEG/WebP/GIF image or MP4/WebM video),
 * `materiaId`
 * (required), `temaId?`, `tags?` (comma-separated and/or repeated `tags`
 * fields), `kind?` (`pdf`/`imagen`/`examen`/`intento`; auto-detected
 * from the sniffed mime + filename otherwise — auto-detection never
 * produces `intento`), `title?`.
 *
 * Flow: auth → size/mime validation → insert `fuentes` row
 * (`procesando`) → upload original to the `fuentes` Storage bucket →
 * extract text (PDF: `unpdf`; image: BYOK vision OCR) → chunk + embed.
 * `media` uploads (video/GIF) skip extraction/chunking: after the Storage
 * upload the row is marked `lista` directly (see below).
 * `intento` uploads follow the `examen` extraction/chunk/embed path
 * unchanged, but the stored `tipo` is `intento` (see kind mapping below).
 *
 * Responses:
 * - 201 `{ ok, fuenteId, chunkCount, extractedPreview, tipo }`
 * - 401/400/413/415 `{ ok:false, error }` (nothing persisted)
 * - 503 `{ ok:false, fuenteId, error }` — BYOK vision/embedding not
 *   configured; the fuente row is left in `error` (with the extracted
 *   text saved when extraction already succeeded).
 * - 502 `{ ok:false, fuenteId?, error }` — failure after the row was
 *   created; the row is marked `estado_ingesta='error'`.
 *
 * Note: no Tesseract fallback — images (and scanned PDFs) without a
 * vision-capable BYOK config cannot be OCR'd yet.
 */
export async function POST(request: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonError(400, "expected multipart/form-data body");
  }

  const materiaId =
    typeof form.get("materiaId") === "string"
      ? (form.get("materiaId") as string).trim()
      : "";
  const temaIdRaw = form.get("temaId");
  const temaId =
    typeof temaIdRaw === "string" && temaIdRaw.trim() ? temaIdRaw.trim() : null;
  const titleRaw = form.get("title");
  const titleField =
    typeof titleRaw === "string" && titleRaw.trim() ? titleRaw.trim() : null;
  const kindRaw = form.get("kind");
  // `tags`: comma-separated and/or repeated fields, normalized (see tags.ts).
  const tags = normalizeTags(form.getAll("tags"));

  const file = form.get("file");
  if (!(file instanceof File)) {
    return jsonError(400, "file field is required and must be a file");
  }
  if (!materiaId) return jsonError(400, "materiaId is required");
  if (file.size === 0) return jsonError(400, "file is empty");
  if (file.size > MAX_ANY_BYTES) {
    return jsonError(413, "file exceeds the 25 MB upload limit");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  // Sniffed mime wins over the client-declared File.type.
  const mime = sniffMimeType(bytes) ?? (file.type as SniffedMime);
  if (
    mime !== "application/pdf" &&
    mime !== "image/png" &&
    mime !== "image/jpeg" &&
    mime !== "image/webp" &&
    mime !== "image/gif" &&
    mime !== "video/mp4" &&
    mime !== "video/webm"
  ) {
    return jsonError(
      415,
      "unsupported file type: only PDF, PNG, JPEG, WebP, GIF, MP4 and WebM uploads are accepted"
    );
  }

  const isPdf = mime === "application/pdf";
  const isVideo = mime === "video/mp4" || mime === "video/webm";
  const isGif = mime === "image/gif";
  const maxBytes = isPdf
    ? MAX_PDF_BYTES
    : isVideo
      ? MAX_VIDEO_BYTES
      : isGif
        ? MAX_GIF_BYTES
        : MAX_IMAGE_BYTES;
  if (bytes.byteLength > maxBytes) {
    return jsonError(
      413,
      `file exceeds the ${
        isPdf ? "25 MB (PDF)" : isVideo ? "25 MB (video)" : "10 MB (image)"
      } upload limit`
    );
  }

  // Ownership validation (mirror of PATCH /api/sources/[id]): materiaId must
  // belong to the user, and temaId (when provided) must belong to that
  // materia + user. Lookups run through the server (user-JWT) client, so RLS
  // already restricts them to the user's own rows; the explicit user_id /
  // materia_id filters keep this correct even independent of policies.
  const { data: materia, error: materiaError } = await supabase
    .from("materias")
    .select("id")
    .eq("id", materiaId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (materiaError) return jsonError(500, materiaError.message);
  if (!materia) return jsonError(400, "materiaId does not belong to the user");

  if (temaId !== null) {
    const { data: tema, error: temaError } = await supabase
      .from("temas")
      .select("id")
      .eq("id", temaId)
      .eq("materia_id", materiaId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (temaError) return jsonError(500, temaError.message);
    if (!tema) {
      return jsonError(400, "temaId does not belong to the materia");
    }
  }

  const filename = sanitizeFilename(file.name, mime);
  const titulo = titleField ?? titleFromFilename(filename);

  // kind?: explicit value wins when compatible with the mime; otherwise
  // auto-detect (examen hint in filename/title → examen, SPEC §6/§10).
  // Auto-detection NEVER produces `intento` (a student's attempt is only
  // registered when the caller says so explicitly).
  const examHint = looksLikeExam(`${filename} ${titulo}`);
  const explicitKind =
    typeof kindRaw === "string" && (UPLOAD_KINDS as string[]).includes(kindRaw)
      ? (kindRaw as IngestKind | "intento")
      : null;
  // Kind mapping (mime sniffing always wins over the declared file fields):
  // - video (MP4/WebM) → `media`, ALWAYS: video is never `examen`/`intento`,
  //   even when given explicitly (media precedence unchanged).
  // - GIF → `media`, with two explicit exceptions: `intento` always wins
  //   for images (incl. GIF) and follows the examen OCR path below; `examen`
  //   only when kind=examen was explicit AND filename/title has an exam hint.
  // - PDF / static image (PNG/JPEG/WebP): explicit `intento` always wins
  //   (never auto `pdf`/`imagen`/`examen`/`media`); else explicit
  //   `pdf`/`imagen`/`examen` when mime-compatible; else auto-detect by
  //   exam hint (→ `examen`) or mime (→ `pdf`/`imagen`).
  const kind: UploadKind = isVideo
    ? "media"
    : isGif
      ? explicitKind === "intento"
        ? "intento"
        : explicitKind === "examen" && examHint
          ? "examen"
          : "media"
      : explicitKind === "intento"
        ? "intento"
        : explicitKind === "pdf" && isPdf
          ? "pdf"
          : explicitKind === "imagen" && !isPdf
            ? "imagen"
            : explicitKind === "examen"
              ? "examen"
              : isPdf
                ? examHint
                  ? "examen"
                  : "pdf"
                : examHint
                  ? "examen"
                  : "imagen";

  const fuenteId = crypto.randomUUID();
  const storagePath = `${user.id}/${materiaId}/fuentes/${fuenteId}/${filename}`;

  // Insert the fuente row first (id generated above so the Storage path
  // can embed it), then upload the original.
  const { error: insertError } = await supabase
    .from("fuentes")
    .insert({
      id: fuenteId,
      user_id: user.id,
      materia_id: materiaId,
      tema_id: temaId,
      // `tags` exists in the DB (migration 000004) but not in the generated
      // `Database` types yet — regen types.ts to drop this cast.
      tags,
      tipo: kind,
      titulo,
      storage_path: storagePath,
      md_content: null,
      extracted_md: null,
      estado_ingesta: "procesando",
      error_ingesta: null,
    } as unknown as TablesInsert<"fuentes">)
    .select("id")
    .single();
  if (insertError) {
    return jsonError(502, `failed to create fuente: ${insertError.message}`);
  }

  /** Mark the row error + build the post-insert failure response. */
  const failAfterInsert = async (status: number, message: string) => {
    await markFuenteError(supabase, fuenteId, message);
    return jsonError(status, message, { fuenteId });
  };

  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;
  const { error: uploadError } = await supabase.storage
    .from("fuentes")
    .upload(storagePath, new Blob([arrayBuffer], { type: mime }), {
      contentType: mime,
      upsert: false,
    });
  if (uploadError) {
    return failAfterInsert(
      502,
      `storage upload failed: ${uploadError.message}`
    );
  }

  // Media bypass: video/GIF have no extractable text, and the shared
  // pipeline (`ingestUploadedSource`) rejects empty md / zero chunks. So the
  // original stays in Storage, the row is marked `lista` directly with empty
  // `extracted_md` and chunkCount 0 — no PDF/vision extraction, no embedding
  // BYOK config required.
  if (kind === "media") {
    const { error: mediaUpdateError } = await supabase
      .from("fuentes")
      .update({
        extracted_md: "",
        estado_ingesta: "lista",
        error_ingesta: null,
      })
      .eq("id", fuenteId);
    if (mediaUpdateError) {
      return failAfterInsert(
        502,
        `failed to mark media fuente as lista: ${mediaUpdateError.message}`
      );
    }
    return NextResponse.json(
      {
        ok: true,
        fuenteId,
        chunkCount: 0,
        extractedPreview: "",
        tipo: kind,
      },
      { status: 201 }
    );
  }

  // BYOK client. `requireStoredAiClient` has no "vision" capability, and
  // vision falls back to the chat model (client.ts), so load once and
  // check the row ourselves.
  const stored = await loadStoredAiClient(supabase, user.id).catch(() => null);
  const visionUsable = Boolean(
    stored && (stored.row.modelo_vision?.trim() || stored.row.modelo_chat?.trim())
  );

  let extracted: string;
  try {
    if (isPdf) {
      extracted = await extractPdfText(bytes);
      if (!extracted) {
        return failAfterInsert(
          502,
          "PDF produced no extractable text (scanned/image-only PDF?). OCR fallback (Tesseract) is not included — upload a text-layer PDF or an image instead."
        );
      }
    } else {
      if (!stored || !visionUsable) {
        return failAfterInsert(
          503,
          "AI vision is not configured for this user (BYOK): set a vision (or chat) model and API key in Settings to OCR images. Tesseract fallback is not included."
        );
      }
      extracted = await extractImageText(stored.client, bytes, mime);
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "text extraction failed";
    return failAfterInsert(502, message);
  }

  if (!stored?.row.modelo_embedding?.trim()) {
    // Keep the extracted text visible even though ingestion cannot finish
    // (SPEC §13): persist it, then report the fuente as error.
    const message =
      "AI embedding model is not configured for this user (BYOK): set modelo_embedding and API key in Settings. The extracted text was saved on the fuente.";
    await supabase
      .from("fuentes")
      .update({
        extracted_md: extracted,
        estado_ingesta: "error",
        error_ingesta: message,
      })
      .eq("id", fuenteId);
    return jsonError(503, message, { fuenteId });
  }

  // `intento` shares the `examen` chunk/embed tail unchanged: the pipeline
  // is out of scope here and its `IngestKind` has no `intento` yet
  // (chunkEmbedFuente only special-cases `nota`), so map intento → examen
  // for this call only. The pipeline never rewrites `fuentes.tipo`, so the
  // row inserted above keeps its stored tipo `intento`.
  const pipelineKind: IngestKind = kind === "intento" ? "examen" : kind;

  try {
    const result = await ingestUploadedSource(supabase, stored.client, {
      fuenteId,
      userId: user.id,
      materiaId,
      temaId,
      tags,
      kind: pipelineKind,
      md: extracted,
      modeloEmbedding: stored.row.modelo_embedding,
    });
    return NextResponse.json(
      {
        ok: true,
        fuenteId: result.fuenteId,
        chunkCount: result.chunkCount,
        extractedPreview: extracted.slice(0, 500),
        tipo: kind,
      },
      { status: 201 }
    );
  } catch (error) {
    // ingestUploadedSource already marked the fuente as error.
    const message = error instanceof Error ? error.message : "ingestion failed";
    return jsonError(502, message, { fuenteId });
  }
}
