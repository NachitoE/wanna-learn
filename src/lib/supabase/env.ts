// Public Supabase env. Direct process.env references so Next.js inlines
// NEXT_PUBLIC_* values at build time. Missing values must not crash the
// build: callers fall back to placeholders and check isSupabaseConfigured.
export const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
export const supabaseAnonKey =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ?? "";

export const isSupabaseConfigured =
  supabaseUrl.length > 0 && supabaseAnonKey.length > 0;

const PLACEHOLDER_URL = "https://placeholder.supabase.co";
const PLACEHOLDER_KEY = "placeholder-anon-key";

export const supabaseUrlOrPlaceholder = isSupabaseConfigured
  ? supabaseUrl
  : PLACEHOLDER_URL;

export const supabaseAnonKeyOrPlaceholder = isSupabaseConfigured
  ? supabaseAnonKey
  : PLACEHOLDER_KEY;

export function getSupabasePublicConfig() {
  return {
    url: supabaseUrlOrPlaceholder,
    anonKey: supabaseAnonKeyOrPlaceholder,
    isConfigured: isSupabaseConfigured,
  };
}
