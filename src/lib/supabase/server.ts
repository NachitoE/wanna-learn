import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import {
  supabaseAnonKeyOrPlaceholder,
  supabaseUrlOrPlaceholder,
} from "./env";
import type { Database } from "./types";

/** Server Supabase client for Server Components, Route Handlers and
 *  Server Actions. Create a fresh client per request (per @supabase/ssr).
 *  In Next 16 `cookies()` is async. */
export async function createClient() {
  const cookieStore = await cookies();

  return createServerClient<Database>(
    supabaseUrlOrPlaceholder,
    supabaseAnonKeyOrPlaceholder,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options),
            );
          } catch {
            // Called from a Server Component (read-only cookies).
            // Session refresh is handled by middleware/proxy.
          }
        },
      },
    },
  );
}

export const createServerSupabaseClient = createClient;
