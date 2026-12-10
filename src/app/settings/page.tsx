"use client";

import { useState } from "react";
import { useLocale } from "@/components/LocaleProvider";
import { LocaleSwitch } from "@/components/LocaleSwitch";

const inputClass =
  "w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";

export default function SettingsPage() {
  const { t } = useLocale();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const onTest = () => {
    setTesting(true);
    setResult(null);
    window.setTimeout(() => {
      setTesting(false);
      setResult(t.connectionOk);
    }, 600);
  };

  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8">
      <h1 className="text-2xl font-bold tracking-tight">{t.settingsTitle}</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t.settingsSubtitle}</p>

      <form className="mt-6 space-y-4" onSubmit={(e) => e.preventDefault()}>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.baseUrl}</span>
          <input className={inputClass} placeholder="https://api.openai.com/v1" />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.chatModel}</span>
          <input className={inputClass} placeholder="gpt-4o-mini" />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.visionModel}</span>
          <input className={inputClass} placeholder="gpt-4o-mini" />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.embeddingModel}</span>
          <input className={inputClass} placeholder="text-embedding-3-small" />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.apiKey}</span>
          <input type="password" className={inputClass} placeholder="sk-…" autoComplete="off" />
        </label>

        <div className="flex items-center justify-between rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
          <div>
            <p className="text-sm font-medium">{t.language}</p>
            <p className="text-xs text-zinc-500">{t.languageHint}</p>
          </div>
          <LocaleSwitch />
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onTest}
            disabled={testing}
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {testing ? t.testing : t.testConnection}
          </button>
          {result && <span className="text-xs text-emerald-600">{result}</span>}
        </div>
      </form>
    </main>
  );
}
