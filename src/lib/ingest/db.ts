import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../supabase/types";

/**
 * Typed-schema Supabase client for the ingestion/quiz backends.
 *
 * `Database` is generated from the live schema (see
 * `lib/supabase/types.ts`), so table operations infer their row/insert
 * types instead of resolving to `never`.
 */
export type DbClient = SupabaseClient<Database>;
