"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { useSubjects } from "@/lib/store";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

/**
 * Root = workspace manager (Obsidian vault-manager style): a centered
 * panel lists every workspace as a compact row; clicking a row opens
 * that workspace (`/subjects/[id]`, edge-to-edge). There is no
 * auto-redirect into a single workspace here — the manager is the entry
 * screen, and it is also reachable from inside a workspace via the
 * ribbon switcher ("Manage workspaces").
 */
export default function HomePage() {
  const { t } = useLocale();
  const router = useRouter();
  const { subjects, addSubject, loading } = useSubjects();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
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

  if (isSupabaseConfigured && !authChecked) {
    return <main className="flex flex-1 items-center justify-center text-sm text-zinc-500">…</main>;
  }

  // Remote subjects still loading: don't flash the empty manager state
  // before the real list arrives.
  if (loading) {
    return <main className="flex flex-1 items-center justify-center text-sm text-zinc-500">…</main>;
  }

  const onCreate = (event: React.FormEvent) => {
    event.preventDefault();
    const clean = name.trim();
    if (!clean || creating) return;
    setCreating(true);
    void addSubject(clean)
      .then((newId) => {
        setName("");
        if (newId) router.push(`/subjects/${newId}`);
      })
      .finally(() => setCreating(false));
  };

  const q = query.trim().toLowerCase();
  const visible = q
    ? subjects.filter((s) => s.name.toLowerCase().includes(q))
    : subjects;

  return (
    <main className="flex flex-1 items-center justify-center px-4 py-10">
      {/* Vault-manager window */}
      <section className="w-full max-w-md rounded-md border border-zinc-300 bg-white shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
        <div className="flex items-center gap-2 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <h1 className="text-sm font-semibold">{t.subjects}</h1>
          <Link
            href="/settings"
            className="ml-auto text-[13px] text-zinc-500 hover:text-zinc-900 hover:underline dark:text-zinc-400 dark:hover:text-zinc-100"
          >
            {t.settings}
          </Link>
        </div>

        <div className="px-4 py-3">
          <label className="block">
            <span className="sr-only">{t.searchWorkspaces}</span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t.searchWorkspaces}
              className="w-full rounded-sm border border-zinc-300 px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
            />
          </label>
        </div>

        <ul className="max-h-[50vh] overflow-y-auto px-2 pb-2">
          {subjects.length === 0 ? (
            <li className="px-2 py-3 text-sm text-zinc-500">{t.noSubjects}</li>
          ) : visible.length === 0 ? (
            <li className="px-2 py-3 text-sm text-zinc-500">{t.noMatches}</li>
          ) : (
            visible.map((subject) => (
              <li key={subject.id}>
                <Link
                  href={`/subjects/${subject.id}`}
                  className="group flex items-center gap-2.5 rounded-sm px-2 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: subject.color }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-zinc-900 dark:text-zinc-50">
                      {subject.name}
                    </span>
                    <span className="block text-[11px] text-zinc-500 dark:text-zinc-400">
                      {subject.topics.length} {t.topics} ·{" "}
                      {subject.topics.reduce((acc, topic) => acc + topic.sources.length, 0)}{" "}
                      {t.sources}
                    </span>
                  </span>
                  <span className="shrink-0 text-[12px] font-medium text-blue-600 opacity-0 transition-opacity group-hover:opacity-100 dark:text-blue-400">
                    {t.openWorkspace}
                  </span>
                  <span aria-hidden="true" className="shrink-0 text-zinc-400">
                    ›
                  </span>
                </Link>
              </li>
            ))
          )}
        </ul>

        <form
          onSubmit={onCreate}
          className="flex items-center gap-2 border-t border-zinc-200 px-4 py-3 dark:border-zinc-800"
        >
          <label className="sr-only" htmlFor="manager-new-workspace">
            {t.newWorkspace}
          </label>
          <input
            id="manager-new-workspace"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t.subjectName}
            disabled={creating}
            className="min-w-0 flex-1 rounded-sm border border-zinc-300 px-2.5 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
          />
          <button
            type="submit"
            disabled={creating || !name.trim()}
            className="shrink-0 rounded-sm bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {t.newWorkspace}
          </button>
        </form>
      </section>
    </main>
  );
}
