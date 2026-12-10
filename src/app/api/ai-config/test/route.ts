import { AiProviderError, createAiClient } from "@/lib/ai/client";
import { decryptApiKey } from "@/lib/ai/crypto";
import {
  getSafeAiConfig,
  getStoredEncryptedApiKey,
  requireAiConfigAuth,
} from "@/lib/data/ai-config";

/**
 * Reasoning models (e.g. Muse Ember via OpenRouter) can take tens of
 * seconds to answer even a "ping" with 512 max tokens, so allow this route
 * up to 60s instead of the platform default. `maxDuration` remains a
 * supported route-segment config under Cache Components in Next 16
 * (see node_modules/next/dist/docs/.../route-segment-config/index.md —
 * unlike `dynamic`/`runtime`, it was not removed).
 *
 * Platform caveat: this value is a request to the deployment platform and
 * is subject to plan caps. With Vercel Fluid Compute (default for new
 * projects) the maxima are 300s on Hobby and 800s on Pro, so 60s fits both;
 * on legacy non-Fluid projects the caps are lower (Hobby historically
 * 10s default / 60s max), which may clamp the effective limit below the
 * 30s provider timeout used in POST below.
 * No automatic retry is performed here: a failing connection test must
 * stay visible instead of silently spending a second provider request.
 */
export const maxDuration = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Non-empty trimmed string field, or null when absent/empty. */
function optionalString(
  body: Record<string, unknown>,
  key: string,
): string | null | "invalid" {
  if (!(key in body) || body[key] === undefined || body[key] === null) {
    return null;
  }
  if (typeof body[key] !== "string") return "invalid";
  const trimmed = (body[key] as string).trim();
  return trimmed === "" ? null : trimmed;
}

function excerptError(error: unknown, apiKey?: string): string {
  let text: string;
  if (error instanceof AiProviderError) {
    // Network failures carry their sanitized detail (e.g. "ECONNRESET: ...")
    // in bodyExcerpt; prefer it, falling back to the full message only when
    // the excerpt is missing/blank. Trimming/truncation happens below.
    text = error.bodyExcerpt?.trim() ? error.bodyExcerpt : error.message;
  } else if (error instanceof Error) {
    text = error.message;
  } else {
    text = "AI provider request failed.";
  }
  // Defense in depth: the client already redacts, but never echo the key.
  if (apiKey) text = text.split(apiKey).join("[redacted]");
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 500 ? `${clean.slice(0, 500)}…` : clean;
}

export async function POST(request: Request) {
  const auth = await requireAiConfigAuth();
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await request.json();
    if (isRecord(parsed)) body = parsed;
  } catch {
    // Empty body is allowed: fall back to the stored configuration.
  }

  const bodyBaseUrl = optionalString(body, "baseUrl");
  const bodyModeloChat = optionalString(body, "modeloChat");
  const bodyApiKey = optionalString(body, "apiKey");
  if (bodyBaseUrl === "invalid" || bodyModeloChat === "invalid" || bodyApiKey === "invalid") {
    return Response.json(
      { error: "baseUrl, modeloChat and apiKey must be strings." },
      { status: 400 },
    );
  }

  try {
    const stored = await getSafeAiConfig(auth.supabase, auth.userId);

    const baseUrl = bodyBaseUrl ?? stored.baseUrl;
    const modeloChat = bodyModeloChat ?? stored.modeloChat;

    let apiKey: string | null = bodyApiKey;
    if (!apiKey) {
      const encrypted = await getStoredEncryptedApiKey(
        auth.supabase,
        auth.userId,
      );
      if (encrypted) {
        try {
          apiKey = decryptApiKey(encrypted.ciphertext, encrypted.iv);
        } catch {
          return Response.json(
            { error: "Stored API key could not be decrypted." },
            { status: 503 },
          );
        }
      }
    }

    if (!baseUrl || !modeloChat || !apiKey) {
      return Response.json(
        {
          error:
            "baseUrl, modeloChat and an API key are required to test the connection.",
        },
        { status: 400 },
      );
    }

    try {
      const client = createAiClient({ baseUrl, apiKey, modeloChat });
      await client.chatText([{ role: "user", content: "ping" }], {
        // Reasoning models can spend a tiny budget entirely on reasoning
        // tokens and return empty content; 512 leaves enough headroom while
        // still being a single small request.
        maxTokens: 512,
        timeoutMs: 30000,
      });
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ ok: false, error: excerptError(error, apiKey) });
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "AI configuration could not be loaded.";
    return Response.json({ error: message }, { status: 500 });
  }
}
