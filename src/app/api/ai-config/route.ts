import { encryptApiKey } from "@/lib/ai/crypto";
import {
  getSafeAiConfig,
  requireAiConfigAuth,
  upsertAiConfig,
  type SafeAiConfig,
} from "@/lib/data/ai-config";
import type { Locale } from "@/lib/supabase/types";

export const runtime = "nodejs";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses an optional string field.
 * - absent (undefined) -> { present: false }
 * - null / "" / whitespace -> { present: true, value: null } (clearable fields)
 * - non-string -> error
 */
function parseOptionalString(
  body: Record<string, unknown>,
  key: string,
): { present: boolean; value: string | null; error?: string } {
  if (!(key in body) || body[key] === undefined) {
    return { present: false, value: null };
  }
  const raw = body[key];
  if (raw === null) return { present: true, value: null };
  if (typeof raw !== "string") {
    return { present: true, value: null, error: `${key} must be a string.` };
  }
  const trimmed = raw.trim();
  return { present: true, value: trimmed === "" ? null : trimmed };
}

function dbErrorResponse(error: unknown): Response {
  const message =
    error instanceof Error ? error.message : "AI configuration could not be saved.";
  return Response.json({ error: message }, { status: 500 });
}

export async function GET() {
  const auth = await requireAiConfigAuth();
  if (!auth.ok) return auth.response;

  try {
    const config = await getSafeAiConfig(auth.supabase, auth.userId);
    return Response.json(config);
  } catch (error) {
    return dbErrorResponse(error);
  }
}

export async function POST(request: Request) {
  const auth = await requireAiConfigAuth();
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (!isRecord(body)) {
    return Response.json({ error: "Body must be a JSON object." }, { status: 400 });
  }

  // locale: optional, but when present must be en|es.
  let locale: Locale | undefined;
  if ("locale" in body && body.locale !== undefined) {
    if (body.locale !== "en" && body.locale !== "es") {
      return Response.json(
        { error: "locale must be \"en\" or \"es\"." },
        { status: 400 },
      );
    }
    locale = body.locale;
  }

  // baseUrl / modeloChat: non-empty when present.
  const baseUrlField = parseOptionalString(body, "baseUrl");
  if (baseUrlField.error) {
    return Response.json({ error: baseUrlField.error }, { status: 400 });
  }
  if (baseUrlField.present && !baseUrlField.value) {
    return Response.json(
      { error: "baseUrl must not be empty." },
      { status: 400 },
    );
  }

  const modeloChatField = parseOptionalString(body, "modeloChat");
  if (modeloChatField.error) {
    return Response.json({ error: modeloChatField.error }, { status: 400 });
  }
  if (modeloChatField.present && !modeloChatField.value) {
    return Response.json(
      { error: "modeloChat must not be empty." },
      { status: 400 },
    );
  }

  const modeloVisionField = parseOptionalString(body, "modeloVision");
  if (modeloVisionField.error) {
    return Response.json({ error: modeloVisionField.error }, { status: 400 });
  }

  const modeloEmbeddingField = parseOptionalString(body, "modeloEmbedding");
  if (modeloEmbeddingField.error) {
    return Response.json(
      { error: modeloEmbeddingField.error },
      { status: 400 },
    );
  }

  // apiKey: non-empty -> encrypt & replace; empty/absent -> keep stored cipher.
  let encryptedApiKey: { ciphertext: string; iv: string } | null = null;
  if ("apiKey" in body && body.apiKey !== undefined && body.apiKey !== null) {
    if (typeof body.apiKey !== "string") {
      return Response.json(
        { error: "apiKey must be a string." },
        { status: 400 },
      );
    }
    const plain = body.apiKey.trim();
    if (plain !== "") {
      try {
        encryptedApiKey = encryptApiKey(plain);
      } catch {
        return Response.json(
          { error: "API key encryption is not configured on the server." },
          { status: 503 },
        );
      }
    }
  }

  try {
    // Partial updates keep whatever is already stored for absent fields.
    const existing: SafeAiConfig = await getSafeAiConfig(
      auth.supabase,
      auth.userId,
    );

    await upsertAiConfig(auth.supabase, {
      userId: auth.userId,
      locale: locale ?? existing.locale,
      baseUrl: baseUrlField.present
        ? baseUrlField.value
        : existing.baseUrl,
      modeloChat: modeloChatField.present
        ? modeloChatField.value
        : existing.modeloChat,
      modeloVision: modeloVisionField.present
        ? modeloVisionField.value
        : existing.modeloVision,
      modeloEmbedding: modeloEmbeddingField.present
        ? modeloEmbeddingField.value
        : existing.modeloEmbedding,
      encryptedApiKey,
    });

    const config = await getSafeAiConfig(auth.supabase, auth.userId);
    return Response.json(config);
  } catch (error) {
    return dbErrorResponse(error);
  }
}
