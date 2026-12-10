"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { useSubjects } from "@/lib/store";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

const WS_FLAG = "wl-root-workspace-redirected";
const LAST_SUBJECT_KEY = "wl-last-subject";

export default function HomePage() {
  const { t } = useLocale();
  const router = useRouter();
  const { subjects, addSubject, loading } = useSubjects();
  const [name, setName] = useState("");
  const [authChecked, setAuthChecked] = useState(!isSupabaseConfigured);

  // No session + Supabase configured -> login (no demo data shown).
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    createClient()
      .auth.getSession()
      .then(({ data }) => {
        if (!data.session) router.replace("/login");
        else setAuthChecked(true);
      });
  }, [router]);

  // First landing after login goes straight into the Obsidian-style
  // workspace of the last opened subject (or the first one); later
  // visits to "/" within the session show the dashboard cards.
  useEffect(() => {
    if (!authChecked || subjects.length === 0) return;
    if (window.sessionStorage.getItem(WS_FLAG)) return;
    window.sessionStorage.setItem(WS_FLAG, "1");
    let target = subjects[0];
    try {
      const remembered = window.localStorage.getItem(LAST_SUBJECT_KEY);
      const match = subjects.find((s) => s.id === remembered);
      if (match) target = match;
    } catch {
      // storage unavailable: first subject is the fallback
    }
    router.replace(`/subjects/${target.id}`);
  }, [authChecked, subjects, router]);

  if (isSupabaseConfigured && !authChecked) {
    return <main className="flex flex-1 items-center justify-center text-sm text-zinc-500">…</main>;
  }

  // Remote subjects still loading: "zero subjects" is not known yet, so
  // don't flash the empty shell before the real list arrives.
  if (loading) {
    return <main className="flex flex-1 items-center justify-center text-sm text-zinc-500">…</main>;
  }

  const onCreate = (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    addSubject(name);
    setName("");
  };

  const createForm = (id: string) => (
    <form onSubmit={onCreate} className="flex gap-2">
      <label className="sr-only" htmlFor={id}>{t.subjectName}</label>
      <input
        id={id}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t.subjectName}
        className="min-w-0 flex-1 rounded-sm border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
      />
      <button
        type="submit"
        className="shrink-0 rounded-sm bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
      >
        {t.newSubject}
      </button>
    </form>
  );

  // Zero subjects: an Obsidian-style empty vault shell (ribbon +
  // explorer sidebar with the create form) instead of the card dashboard.
  if (subjects.length === 0) {
    return (
      <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col px-2 pt-2 pb-0 sm:px-3">
        <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
          {/* Ribbon (decorative here: nothing to open yet, Settings works) */}
          <aside className="flex shrink-0 flex-row items-center gap-1 rounded-sm border border-zinc-200 bg-zinc-50 p-1 dark:border-zinc-800 dark:bg-zinc-900/60 lg:flex-col lg:items-stretch">
            <span
              title={t.sources}
              aria-label={t.sources}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm text-zinc-500 dark:text-zinc-400"
            >
              <RibbonIcon>
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </RibbonIcon>
            </span>
            <span
              title={t.subjects}
              aria-label={t.subjects}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm text-zinc-500 dark:text-zinc-400"
            >
              <RibbonIcon>
                <polygon points="12 2 2 7 12 12 22 7 12 2" />
                <polyline points="2 17 12 22 22 17" />
                <polyline points="2 12 12 17 22 12" />
              </RibbonIcon>
            </span>
            <div className="flex-1 lg:flex-none" />
            <Link
              href="/settings"
              title={t.settings}
              aria-label={t.settings}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-sm text-zinc-500 transition-colors hover:bg-zinc-200 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
            >
              <RibbonIcon>
                <line x1="4" y1="21" x2="4" y2="14" />
                <line x1="4" y1="10" x2="4" y2="3" />
                <line x1="12" y1="21" x2="12" y2="12" />
                <line x1="12" y1="8" x2="12" y2="3" />
                <line x1="20" y1="21" x2="20" y2="16" />
                <line x1="20" y1="12" x2="20" y2="3" />
                <line x1="1" y1="14" x2="7" y2="14" />
                <line x1="9" y1="8" x2="15" y2="8" />
                <line x1="17" y1="16" x2="23" y2="16" />
              </RibbonIcon>
            </Link>
          </aside>

          {/* Explorer sidebar: workspace (vault) list + create form */}
          <aside className="w-full shrink-0 rounded-sm border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900/40 lg:w-[260px]">
            <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
              {t.subjects}
            </p>
            <p className="mb-2 px-1 text-[11px] text-zinc-500">{t.noSubjects}</p>
            {createForm("empty-shell-subject-name")}
          </aside>

          {/* Center: empty editor surface */}
          <section className="min-w-0 flex-1 rounded-sm border border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900/40">
            <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
              <h1 className="text-lg font-semibold tracking-tight">{t.emptyWorkspaceTitle}</h1>
              <p className="max-w-md text-sm text-zinc-500">{t.emptyWorkspaceHint}</p>
              <div className="w-full max-w-sm">{createForm("empty-center-subject-name")}</div>
            </div>
          </section>
        </div>

        <footer className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-200 py-1.5 text-[11px] text-zinc-500 dark:border-zinc-800">
          <span>{t.newWorkspace}</span>
          <span className="ml-auto">{t.noSubjects}</span>
        </footer>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">
      <h1 className="text-2xl font-bold tracking-tight">{t.dashboardTitle}</h1>
      <p className="mt-2 max-w-2xl text-sm text-zinc-600 dark:text-zinc-400">{t.dashboardSubtitle}</p>

      <div className="mt-6 max-w-md">{createForm("dashboard-subject-name")}</div>

      <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {subjects.map((subject) => (
          <article
            key={subject.id}
            className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
          >
            <div className="flex items-center gap-2">
              <span className="h-3 w-3 rounded-full" style={{ backgroundColor: subject.color }} />
              <h2 className="font-semibold">{subject.name}</h2>
            </div>
            {subject.description && (
              <p className="mt-1 text-sm text-zinc-500">{subject.description}</p>
            )}
            <p className="mt-3 text-xs text-zinc-500">
              {subject.topics.length} {t.topics} ·{" "}
              {subject.topics.reduce((acc, topic) => acc + topic.sources.length, 0)} {t.sources}
            </p>
            <div className="mt-4 flex gap-3 text-sm">
              <Link href={`/subjects/${subject.id}`} className="font-medium text-blue-600 hover:underline dark:text-blue-400">
                {t.openWorkspace}
              </Link>
              <Link href={`/subjects/${subject.id}/patterns`} className="text-zinc-600 hover:underline dark:text-zinc-400">
                {t.patterns}
              </Link>
            </div>
          </article>
        ))}
      </div>
    </main>
  );
}

function RibbonIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[18px] w-[18px]"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}
