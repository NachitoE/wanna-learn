import { NextResponse } from "next/server";

import { sniffMimeType, type SniffedMime } from "@/lib/ingest/extract";
import { createClient } from "@/lib/supabase/server";

/** Image embed upload limit (same ceiling as image fuentes in SPEC §14). */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

const EXT_BY_MIME: Record<ImageMime, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

function jsonError(
  status: number,
  error: string,
  extra?: Record<string, unknown>
) {
  return NextResponse.json({ ok: false, error, ...extra }, { status });
}

/**
 * Sniff the real image mime from magic bytes (the declared `File.type` is
 * client-controlled). PNG/JPEG/WebP/GIF come from the shared `sniffMimeType`
 * helper (`SniffedMime`); the local GIF87a/GIF89a check below is a fallback
 * for helper builds without GIF. Anything else (including PDF/video)
 * returns `null`.
 */
function sniffImageMime(bytes: Uint8Array): ImageMime | null {
  const sniffed: SniffedMime | null = sniffMimeType(bytes);
  if (
    sniffed === "image/png" ||
    sniffed === "image/jpeg" ||
    sniffed === "image/webp" ||
    sniffed === "image/gif"
  ) {
    return sniffed;
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && // "G"
    bytes[1] === 0x49 && // "I"
    bytes[2] === 0x46 && // "F"
    bytes[3] === 0x38 && // "8"
    (bytes[4] === 0x37 || bytes[4] === 0x39) && // "7" | "9"
    bytes[5] === 0x61 // "a"
  ) {
    return "image/gif";
  }
  return null;
}

/**
 * Basename + whitelist-sanitized filename (mirrors the upload route), with
 * the extension forced to match the sniffed mime so the stored object name
 * never disagrees with its actual bytes.
 */
function sanitizeFilename(rawName: string, mime: ImageMime): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = base
    .replace(/[^\w.\-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  const stem = cleaned.replace(/\.[^.]*$/, "") || "image";
  const ext = EXT_BY_MIME[mime];
  return `${stem.slice(0, 120 - ext.length)}${ext}`;
}

/**
 * Markdown alt text: original filename without extension, with `[]()`
 * characters removed so the embed syntax stays well-formed.
 */
function altFromFilename(rawName: string): string {
  const base = rawName.split(/[\\/]/).pop()?.trim() ?? "";
  const stem = base.replace(/\.[^.]*$/, "");
  const alt = stem
    .replace(/[\[\]()]/g, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  return alt || "image";
}

/**
 * POST /api/ingest/embed — multipart/form-data image embed upload.
 *
 * Fields: `file` (required, PNG/JPEG/WebP/GIF image, ≤ 10 MB), `materiaId`
 * (required, must belong to the user). The image is stored in the `fuentes`
 * bucket at `{userId}/{materiaId}/embeds/{uuid}-{sanitizedFilename}` and a
 * ready-to-insert Obsidian-style markdown embed is returned for the cursor:
 *
 * - 201 `{ ok, path, markdown }` where `markdown` is `![alt](path)` and
 *   `alt` is the original filename without extension.
 * - 401 `{ ok:false, error:'unauthorized' }`
 * - 400 `{ ok:false, error }` — missing file/materiaId, or materiaId does
 *   not belong to the user
 * - 413 `{ ok:false, error }` — file exceeds the 10 MB limit
 * - 415 `{ ok:false, error }` — unsupported type (magic-byte sniffed)
 * - 502 `{ ok:false, error }` — storage upload failed
 *
 * No fuente row is created and no OCR/reindexing happens here: the caller
 * inserts `markdown` into the note, and embed OCR on note reindex is out of
 * scope for this endpoint.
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

  const file = form.get("file");
  if (!(file instanceof File)) {
    return jsonError(400, "file field is required and must be a file");
  }

  const materiaId =
    typeof form.get("materiaId") === "string"
      ? (form.get("materiaId") as string).trim()
      : "";
  if (!materiaId) return jsonError(400, "materiaId is required");
  if (file.size === 0) return jsonError(400, "file is empty");
  if (file.size > MAX_IMAGE_BYTES) {
    return jsonError(413, "file exceeds the 10 MB upload limit");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    return jsonError(413, "file exceeds the 10 MB upload limit");
  }

  // Sniffed mime wins over the client-declared File.type; only images
  // (PNG/JPEG/WebP/GIF) are accepted as embeds.
  const mime = sniffImageMime(bytes);
  if (!mime) {
    return jsonError(
      415,
      "unsupported file type: only PNG, JPEG, WebP and GIF images are accepted"
    );
  }

  // Ownership validation (mirror of the upload route): materiaId must
  // belong to the user. The lookup runs through the server (user-JWT)
  // client, so RLS already restricts it; the explicit user_id filter keeps
  // this correct even independent of policies.
  const { data: materia, error: materiaError } = await supabase
    .from("materias")
    .select("id")
    .eq("id", materiaId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (materiaError) return jsonError(500, materiaError.message);
  if (!materia) return jsonError(400, "materiaId does not belong to the user");

  const filename = sanitizeFilename(file.name, mime);
  const storagePath = `${user.id}/${materiaId}/embeds/${crypto.randomUUID()}-${filename}`;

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
    return jsonError(502, `storage upload failed: ${uploadError.message}`);
  }

  const markdown = `![${altFromFilename(file.name)}](${storagePath})`;
  return NextResponse.json({ ok: true, path: storagePath, markdown }, { status: 201 });
}
