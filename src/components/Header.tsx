"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useLocale } from "./LocaleProvider";
import { LocaleSwitch } from "./LocaleSwitch";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

export function Header() {
  const { t } = useLocale();
  const router = useRouter();
  const pathname = usePathname();
  const [userEmail, setUserEmail] = useState<string | null>(null);

  useEffect(() => {
    if (!isSupabaseConfigured) return;

    let active = true;
    const supabase = createClient();

    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (active) setUserEmail(data.session?.user?.email ?? null);
      })
      .catch(() => {
        if (active) setUserEmail(null);
      });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setUserEmail(session?.user?.email ?? null);
    });

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  // Inside a subject workspace the ribbon replaces the global header:
  // the workspace is edge-to-edge Obsidian-like. The root route ("/")
  // is the full-screen workspace manager, so the header is hidden there
  // as well; it stays on /login, /settings, /quiz, patterns, etc. The
  // "Subjects" link below points to "/" (the workspace manager).
  if (pathname === "/" || pathname?.startsWith("/subjects/")) return null;

  const handleSignOut = async () => {
    if (!isSupabaseConfigured) return;
    try {
      await createClient().auth.signOut();
    } catch {
      // Still refresh below so the UI re-syncs with the server session.
    }
    setUserEmail(null);
    router.refresh();
  };

  return (
    <header className="sticky top-0 z-10 border-b border-zinc-200 bg-white/90 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/90">
      <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-3">
        <Link href="/" className="flex items-baseline gap-2">
          <span className="text-lg font-bold tracking-tight">{t.appName}</span>
        </Link>
        <nav className="ml-auto flex items-center gap-3 text-sm">
          <Link href="/" className="hover:underline">{t.subjects}</Link>
          <Link href="/settings" className="hover:underline">{t.settings}</Link>
          {userEmail ? (
            <>
              <span className="hidden max-w-40 truncate text-zinc-500 sm:inline" title={userEmail}>
                {userEmail}
              </span>
              <button
                type="button"
                onClick={() => {
                  void handleSignOut();
                }}
                className="hover:underline"
              >
                {t.signOut}
              </button>
            </>
          ) : (
            <Link href="/login" className="hover:underline">{t.login}</Link>
          )}
          <LocaleSwitch />
        </nav>
      </div>
    </header>
  );
}
