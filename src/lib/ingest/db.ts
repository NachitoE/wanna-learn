import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Untyped-schema Supabase client for the ingestion/quiz backends.
 *
 * The hand-written `Database` types in `lib/supabase/types.ts` declare rows
 * as `interface`s, which lack the implicit index signature postgrest-js
 * requires (`GenericTable.Row extends Record<string, unknown>`); with the
 * installed postgrest-js every table operation on a `Database`-typed client
 * therefore resolves to `never`. Runtime behavior is identical — rows are
 * cast to the `*Row` types at each boundary instead.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DbClient = SupabaseClient<any, any, any>;
