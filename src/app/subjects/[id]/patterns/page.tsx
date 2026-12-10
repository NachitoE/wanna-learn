"use client";

import { useLocale } from "@/components/LocaleProvider";
import { seedPatterns } from "@/lib/mock-data";

export default function PatternsPage() {
  const { t, locale } = useLocale();
  const fmt = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">
      <h1 className="text-2xl font-bold tracking-tight">{t.patterns}</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t.patternsSubtitle}</p>

      <div className="mt-6 overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-left text-sm">
          <thead className="bg-zinc-50 text-xs uppercase text-zinc-500 dark:bg-zinc-900">
            <tr>
              <th className="px-3 py-2">{t.concept}</th>
              <th className="px-3 py-2">{t.topics}</th>
              <th className="px-3 py-2">{t.occurrences}</th>
              <th className="px-3 py-2">{t.distinctAttempts}</th>
              <th className="px-3 py-2">{t.lastSeen}</th>
              <th className="px-3 py-2">{t.origin}</th>
            </tr>
          </thead>
          <tbody>
            {seedPatterns.map((row) => (
              <tr key={row.concept} className="border-t border-zinc-200 dark:border-zinc-800">
                <td className="px-3 py-2 font-medium">{row.concept}</td>
                <td className="px-3 py-2">{row.topic}</td>
                <td className="px-3 py-2">{row.occurrences}</td>
                <td className="px-3 py-2">{row.distinctAttempts}</td>
                <td className="px-3 py-2">{fmt.format(new Date(`${row.lastSeen}T12:00:00`))}</td>
                <td className="px-3 py-2">
                  {row.origins.map((origin) => (origin === "quiz" ? t.quiz : t.exam)).join(" + ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-4 text-xs text-zinc-400">{t.demoNote}</p>
    </main>
  );
}
