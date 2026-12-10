"use client";

import { useLocale } from "./LocaleProvider";
import type { Locale } from "@/i18n/dictionaries";

const OPTIONS: Locale[] = ["en", "es"];

export function LocaleSwitch() {
  const { locale, setLocale } = useLocale();

  return (
    <div
      className="inline-flex overflow-hidden rounded-full border border-zinc-300 text-xs font-semibold dark:border-zinc-700"
      role="group"
      aria-label="Language / Idioma"
    >
      {OPTIONS.map((option) => (
        <button
          key={option}
          type="button"
          onClick={() => setLocale(option)}
          aria-pressed={locale === option}
          className={
            locale === option
              ? "bg-zinc-900 px-2.5 py-1 uppercase text-white dark:bg-zinc-100 dark:text-zinc-900"
              : "px-2.5 py-1 uppercase text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
          }
        >
          {option}
        </button>
      ))}
    </div>
  );
}
