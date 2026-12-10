import { createBrowserClient } from "@supabase/ssr";
import {
  supabaseAnonKeyOrPlaceholder,
  supabaseUrlOrPlaceholder,
} from "./env";
import type { Database } from "./types";

/** Browser Supabase client (anon key + user session cookies). Safe to call
 *  even when env is unconfigured: falls back to a placeholder URL/key so
 *  the build does not crash (check isSupabaseConfigured to gate UI). */
export function createClient() {
  return createBrowserClient<Database>(
    supabaseUrlOrPlaceholder,
    supabaseAnonKeyOrPlaceholder,
  );
}

export const createBrowserSupabaseClient = createClient;
export default createClient;
