"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { useSubjects } from "@/lib/store";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

const WS_FLAG = "wl-root-workspace-redirected";

export default function HomePage() {
  const { t } = useLocale();
  const router = useRouter();
  const { subjects, addSubject } = useSubjects();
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
  // workspace of the first subject; later visits to "/" show the dashboard.
  useEffect(() => {
    if (!authChecked || subjects.length === 0) return;
    if (window.sessionStorage.getItem(WS_FLAG)) return;
    window.sessionStorage.setItem(WS_FLAG, "1");
    router.replace(`/subjects/${subjects[0].id}`);
  }, [authChecked, subjects, router]);

  if (isSupabaseConfigured && !authChecked) {
    return <main className="flex flex-1 items-center justify-center text-sm text-zinc-500">…</main>;
  }

  const onCreate = (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    addSubject(name);
    setName("");
  };

  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8">
      <h1 className="text-2xl font-bold tracking-tight">{t.dashboardTitle}</h1>
      <p className="mt-2 max-w-2xl text-sm text-zinc-600 dark:text-zinc-400">{t.dashboardSubtitle}</p>

      <form onSubmit={onCreate} className="mt-6 flex max-w-md gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t.subjectName}
          className="flex-1 rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
        />
        <button
          type="submit"
          className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          {t.newSubject}
        </button>
      </form>

      {subjects.length === 0 ? (
        <p className="mt-8 text-sm text-zinc-500">{t.noSubjects}</p>
      ) : (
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
      )}

    </main>
  );
}
