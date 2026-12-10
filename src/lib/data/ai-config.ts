import "server-only";

import { createClient } from "@/lib/supabase/server";
import { isSupabaseConfigured } from "@/lib/supabase/env";
import type { Locale } from "@/lib/supabase/types";

/**
 * Server-side DAL for `user_ai_config` (SPEC §4/§5/§12).
 *
 * The BYOK key is write-only from the browser's perspective: the safe shape
 * below never carries ciphertext, IV or plaintext. Ciphertext/IV are only
 * read (server-side, in memory) to decrypt for the connection test.
 */

export type SupabaseServerClient = Awaited<ReturnType<typeof createClient>>;

export interface SafeAiConfig {
  baseUrl: string | null;
  modeloChat: string | null;
  modeloVision: string | null;
  modeloEmbedding: string | null;
  embeddingDim: number | null;
  locale: Locale;
  hasApiKey: boolean;
}

export const DEFAULT_SAFE_AI_CONFIG: SafeAiConfig = {
  baseUrl: null,
  modeloChat: null,
  modeloVision: null,
  modeloEmbedding: null,
  embeddingDim: null,
  locale: "en",
  hasApiKey: false,
};

const SAFE_SELECT =
  "base_url, modelo_chat, modelo_vision, modelo_embedding, embedding_dim, locale";

// The hand-written `Database` generics resolve projected rows to `never`
// with the installed @supabase/supabase-js version, so query results are
// cast to these explicit row shapes at the DAL boundary (server-only file).
interface SafeAiConfigRow {
  base_url: string | null;
  modelo_chat: string | null;
  modelo_vision: string | null;
  modelo_embedding: string | null;
  embedding_dim: number | null;
  locale: Locale;
}

interface EncryptedApiKeyRow {
  api_key_cifrada: string | null;
  api_key_iv: string | null;
}

interface UpsertAiConfigRow {
  user_id: string;
  locale: Locale;
  base_url: string | null;
  modelo_chat: string | null;
  modelo_vision: string | null;
  modelo_embedding: string | null;
  embedding_dim: number;
  api_key_cifrada?: string;
  api_key_iv?: string;
}

export type AiConfigAuthResult =
  | { ok: true; supabase: SupabaseServerClient; userId: string }
  | { ok: false; response: Response };

/** 503 when Supabase env is unconfigured, 401 when unauthenticated. */
export async function requireAiConfigAuth(): Promise<AiConfigAuthResult> {
  if (!isSupabaseConfigured) {
    return {
      ok: false,
      response: Response.json(
        { error: "Supabase is not configured." },
        { status: 503 },
      ),
    };
  }

  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return {
      ok: false,
      response: Response.json(
        { error: "Unauthenticated." },
        { status: 401 },
      ),
    };
  }

  return { ok: true, supabase, userId: user.id };
}

/**
 * Whether a cipher is stored, without ever selecting the ciphertext value:
 * a HEAD/count query filtered on `api_key_cifrada IS NOT NULL` only.
 */
export async function hasStoredApiKey(
  supabase: SupabaseServerClient,
  userId: string,
): Promise<boolean> {
  const { count, error } = await supabase
    .from("user_ai_config")
    .select("user_id", { count: "exact", head: true })
    .eq("user_id", userId)
    .not("api_key_cifrada", "is", null);

  if (error) throw new Error(error.message);
  return (count ?? 0) > 0;
}

/** Safe config for the client. No row -> defaults (locale "en", no key). */
export async function getSafeAiConfig(
  supabase: SupabaseServerClient,
  userId: string,
): Promise<SafeAiConfig> {
  const { data, error } = await supabase
    .from("user_ai_config")
    .select(SAFE_SELECT)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  const row = data as unknown as SafeAiConfigRow | null;
  if (!row) return { ...DEFAULT_SAFE_AI_CONFIG };

  return {
    baseUrl: row.base_url,
    modeloChat: row.modelo_chat,
    modeloVision: row.modelo_vision,
    modeloEmbedding: row.modelo_embedding,
    embeddingDim: row.embedding_dim,
    locale: row.locale === "es" ? "es" : "en",
    hasApiKey: await hasStoredApiKey(supabase, userId),
  };
}

/**
 * Stored ciphertext+IV for server-side decryption only (connection test).
 * Never return this to the client.
 */
export async function getStoredEncryptedApiKey(
  supabase: SupabaseServerClient,
  userId: string,
): Promise<{ ciphertext: string; iv: string } | null> {
  const { data, error } = await supabase
    .from("user_ai_config")
    .select("api_key_cifrada, api_key_iv")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new Error(error.message);
  const row = data as unknown as EncryptedApiKeyRow | null;
  if (!row?.api_key_cifrada || !row.api_key_iv) return null;
  return { ciphertext: row.api_key_cifrada, iv: row.api_key_iv };
}

export type UpsertAiConfigInput = {
  userId: string;
  locale: Locale;
  baseUrl: string | null;
  modeloChat: string | null;
  modeloVision: string | null;
  modeloEmbedding: string | null;
  /** Present only when a new key was supplied; omitted = keep stored cipher. */
  encryptedApiKey?: { ciphertext: string; iv: string } | null;
};

/** Upsert on `user_id` (PK) with the v1 fixed embedding dimension (1536). */
export async function upsertAiConfig(
  supabase: SupabaseServerClient,
  input: UpsertAiConfigInput,
): Promise<void> {
  const payload: UpsertAiConfigRow = {
    user_id: input.userId,
    locale: input.locale,
    base_url: input.baseUrl,
    modelo_chat: input.modeloChat,
    modelo_vision: input.modeloVision,
    modelo_embedding: input.modeloEmbedding,
    embedding_dim: 1536,
    ...(input.encryptedApiKey
      ? {
          api_key_cifrada: input.encryptedApiKey.ciphertext,
          api_key_iv: input.encryptedApiKey.iv,
        }
      : {}),
  };

  const { error } = await supabase
    .from("user_ai_config")
    .upsert(payload as never, { onConflict: "user_id" });

  if (error) throw new Error(error.message);
}
