"use client";

import Link from "next/link";
import { useLocale } from "./LocaleProvider";
import { LocaleSwitch } from "./LocaleSwitch";

export function Header() {
  const { t } = useLocale();

  return (
    <header className="sticky top-0 z-10 border-b border-zinc-200 bg-white/90 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/90">
      <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-3">
        <Link href="/" className="flex items-baseline gap-2">
          <span className="text-lg font-bold tracking-tight">{t.appName}</span>
          <span className="hidden text-xs text-zinc-500 sm:inline">{t.tagline}</span>
        </Link>
        <nav className="ml-auto flex items-center gap-3 text-sm">
          <Link href="/" className="hover:underline">{t.subjects}</Link>
          <Link href="/settings" className="hover:underline">{t.settings}</Link>
          <Link href="/login" className="hover:underline">{t.login}</Link>
          <LocaleSwitch />
        </nav>
      </div>
    </header>
  );
}
