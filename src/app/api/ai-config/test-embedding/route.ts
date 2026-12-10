import { AiProviderError, createAiClient } from "@/lib/ai/client";
import { decryptApiKey } from "@/lib/ai/crypto";
import {
  getSafeAiConfig,
  getStoredEncryptedApiKey,
  requireAiConfigAuth,
} from "@/lib/data/ai-config";

const REQUIRED_EMBEDDING_DIM = 1536;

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
    text = error.bodyExcerpt ?? error.message;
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
  const bodyModeloEmbedding = optionalString(body, "modeloEmbedding");
  const bodyApiKey = optionalString(body, "apiKey");
  if (
    bodyBaseUrl === "invalid" ||
    bodyModeloEmbedding === "invalid" ||
    bodyApiKey === "invalid"
  ) {
    return Response.json(
      { error: "baseUrl, modeloEmbedding and apiKey must be strings." },
      { status: 400 },
    );
  }

  try {
    const stored = await getSafeAiConfig(auth.supabase, auth.userId);

    const baseUrl = bodyBaseUrl ?? stored.baseUrl;
    const modeloEmbedding = bodyModeloEmbedding ?? stored.modeloEmbedding;

    if (!modeloEmbedding) {
      return Response.json(
        { error: "embedding model required" },
        { status: 400 },
      );
    }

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

    if (!baseUrl || !apiKey) {
      return Response.json(
        {
          error:
            "baseUrl and an API key are required to test the embedding model.",
        },
        { status: 400 },
      );
    }

    try {
      const client = createAiClient({
        baseUrl,
        apiKey,
        modeloEmbedding,
      });
      // Exactly one provider request per call: this endpoint is manual-only
      // so it never burns the user's provider budget implicitly.
      const vectors = await client.embed(["ping"], modeloEmbedding);
      const dimensions = vectors[0]?.length;
      if (dimensions === undefined) {
        return Response.json({
          ok: false,
          error: "AI provider embeddings response contained no embedding.",
        });
      }
      if (dimensions !== REQUIRED_EMBEDDING_DIM) {
        return Response.json(
          {
            ok: false,
            error: `Embedding model '${modeloEmbedding}' returns ${dimensions} dimensions; Wanna Learn requires ${REQUIRED_EMBEDDING_DIM} (e.g. openai/text-embedding-3-small).`,
            dimensions,
          },
          { status: 422 },
        );
      }
      return Response.json({
        ok: true,
        dimensions: REQUIRED_EMBEDDING_DIM,
        model: modeloEmbedding,
      });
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
