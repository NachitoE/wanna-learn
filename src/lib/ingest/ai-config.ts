import "server-only";

import { createAiClient, type AiClient } from "../ai/client";
import { decryptApiKey } from "../ai/crypto";
import type { Locale } from "../ai/types";
import type { UserAiConfigRow } from "../supabase/types";
import type { DbClient } from "./db";

export class AiConfigIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiConfigIncompleteError";
  }
}

export interface StoredAiClient {
  client: AiClient;
  row: UserAiConfigRow;
  locale: Locale;
}

type Db = DbClient;

/**
 * Load the user's stored BYOK config from `user_ai_config`, decrypt the key
 * in memory and build an AI client (SPEC §5/§12).
 *
 * Returns `null` when the config is missing/incomplete or the key cannot be
 * decrypted — callers decide whether that is fatal (503) or degradable
 * (e.g. rule-only grading). Never logs or returns the plaintext key.
 */
export async function loadStoredAiClient(
  supabase: Db,
  userId: string
): Promise<StoredAiClient | null> {
  const { data, error } = await supabase
    .from("user_ai_config")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  const row = data as UserAiConfigRow | null;
  if (error || !row) return null;

  const baseUrl = row.base_url?.trim();
  if (!baseUrl) return null;
  if (!row.api_key_cifrada || !row.api_key_iv) return null;

  let apiKey: string;
  try {
    apiKey = decryptApiKey(row.api_key_cifrada, row.api_key_iv);
  } catch {
    return null;
  }
  if (!apiKey) return null;

  const locale: Locale = row.locale === "es" ? "es" : "en";
  const client = createAiClient({
    baseUrl,
    apiKey,
    modeloChat: row.modelo_chat ?? undefined,
    modeloVision: row.modelo_vision ?? undefined,
    modeloEmbedding: row.modelo_embedding ?? undefined,
    locale,
    embeddingDim: row.embedding_dim ?? undefined,
  });

  return { client, row, locale };
}

/**
 * Like {@link loadStoredAiClient} but throws {@link AiConfigIncompleteError}
 * when the config cannot serve the requested capability. `capability` is
 * `"chat"` (quiz generation / fill judging) or `"embedding"` (ingestion /
 * focus retrieval). Routes map this error to HTTP 503.
 */
export async function requireStoredAiClient(
  supabase: Db,
  userId: string,
  capability: "chat" | "embedding"
): Promise<StoredAiClient> {
  const stored = await loadStoredAiClient(supabase, userId);
  if (!stored) {
    throw new AiConfigIncompleteError(
      "AI is not configured for this user (BYOK): set base_url, models and API key in Settings."
    );
  }
  if (capability === "chat" && !stored.row.modelo_chat?.trim()) {
    throw new AiConfigIncompleteError(
      "AI chat model is not configured (modelo_chat missing in user_ai_config)."
    );
  }
  if (capability === "embedding" && !stored.row.modelo_embedding?.trim()) {
    throw new AiConfigIncompleteError(
      "AI embedding model is not configured (modelo_embedding missing in user_ai_config)."
    );
  }
  return stored;
}
