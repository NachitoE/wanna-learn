import "server-only";

import { extractText, getDocumentProxy } from "unpdf";

import type { AiClient } from "../ai/client";
import type { VisionOptions } from "../ai/types";

/**
 * Binary-source text extraction for uploads (SPEC §6): native PDF text via
 * `unpdf`, OCR for images via the user's BYOK vision model.
 *
 * No Tesseract fallback here: when no vision-capable AI config exists the
 * caller surfaces a clear 503 instead of silently degrading (see the upload
 * route). Scanned PDFs without a text layer extract to an empty string and
 * are rejected by callers the same way.
 */

export type SniffedMime =
  | "application/pdf"
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "video/mp4"
  | "video/webm";

/** Vision callable shape (SPEC §12): an `AiClient` or a bare vision function. */
export type VisionFn = (
  imageBase64OrUrl: string,
  prompt: string,
  options?: string | VisionOptions
) => Promise<string>;

export type VisionSource = VisionFn | Pick<AiClient, "vision">;

/**
 * OCR prompt for image uploads. Language-neutral (EN/ES): the instruction is
 * written in English with the key Spanish terms spelled out, and the model
 * must reproduce the text in whatever language the image actually uses.
 */
export const IMAGE_OCR_PROMPT = [
  "Extract ALL visible text exactly as written in the image, word for word. (Extraé TODO el texto visible exactamente como está escrito, palabra por palabra.)",
  "Do not summarize, translate, explain, correct, or add anything that is not visible.",
  "Preserve the original structure: headings and their order (márcalos como encabezados), paragraphs, lists, and tables (reproduce tables row by row, keeping cell boundaries clear, e.g. Markdown tables when the layout allows).",
  "Keep numbers, names, and punctuation exactly as shown. If a passage is illegible, write [illegible] instead of guessing.",
  "Output only the extracted text, nothing else.",
].join("\n");

function toUint8Array(buf: Uint8Array | ArrayBuffer): Uint8Array {
  return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
}

/**
 * Sniff the real mime type from magic bytes (declared `File.type` is
 * client-controlled). Returns `null` for anything other than
 * PDF/PNG/JPEG/WebP/GIF/MP4/WebM.
 */
export function sniffMimeType(
  buf: Uint8Array | ArrayBuffer
): SniffedMime | null {
  const b = toUint8Array(buf);
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
    return "application/pdf"; // "%PDF-"
  }
  if (
    b.length >= 8 &&
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) {
    return "image/png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && // "RIFF"
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 // "WEBP"
  ) {
    return "image/webp";
  }
  if (
    b.length >= 6 &&
    b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && // "GIF8"
    (b[4] === 0x37 || b[4] === 0x39) && // "7" (GIF87a) | "9" (GIF89a)
    b[5] === 0x61 // "a"
  ) {
    return "image/gif";
  }
  if (
    b.length >= 8 &&
    b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 // "ftyp"
  ) {
    return "video/mp4";
  }
  if (
    b.length >= 4 &&
    b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 // EBML
  ) {
    return "video/webm";
  }
  return null;
}

/**
 * Extract the text layer of a PDF with `unpdf` (pages joined with blank
 * lines). Returns an empty string for scanned/image-only PDFs — callers
 * decide how to report that.
 *
 * @throws if the buffer is empty or `unpdf` cannot parse it as a PDF.
 */
export async function extractPdfText(
  buf: Uint8Array | ArrayBuffer
): Promise<string> {
  const bytes = toUint8Array(buf);
  if (bytes.length === 0) {
    throw new Error("extractPdfText: empty PDF buffer.");
  }
  const pdf = await getDocumentProxy(bytes);
  const result = await extractText(pdf, { mergePages: true });
  const textValue = result.text as unknown as string | string[];
  const text = Array.isArray(textValue) ? textValue.join("\n\n") : textValue;
  return text.trim();
}

/**
 * OCR an image with the user's vision model: base64-encodes the bytes and
 * sends them with {@link IMAGE_OCR_PROMPT}. `mime` is forwarded so providers
 * receive the right data-URL type; when omitted it is sniffed from the bytes.
 *
 * @throws if the buffer is empty, the mime is unsupported, or the vision
 * model returns no text.
 */
export async function extractImageText(
  aiClientVisionFn: VisionSource,
  buf: Uint8Array | ArrayBuffer,
  mime?: string | null
): Promise<string> {
  const bytes = toUint8Array(buf);
  if (bytes.length === 0) {
    throw new Error("extractImageText: empty image buffer.");
  }
  const resolvedMime = mime ?? sniffMimeType(bytes);
  if (
    resolvedMime !== "image/png" &&
    resolvedMime !== "image/jpeg" &&
    resolvedMime !== "image/webp" &&
    resolvedMime !== "image/gif"
  ) {
    throw new Error(
      `extractImageText: unsupported image mime "${resolvedMime ?? "unknown"}".`
    );
  }

  const base64 = Buffer.from(bytes).toString("base64");
  const vision: VisionFn =
    typeof aiClientVisionFn === "function"
      ? aiClientVisionFn
      : aiClientVisionFn.vision;
  const text = await vision(base64, IMAGE_OCR_PROMPT, {
    mimeType: resolvedMime,
  });
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) {
    throw new Error("extractImageText: vision model returned no text.");
  }
  return trimmed;
}
