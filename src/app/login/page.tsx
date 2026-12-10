"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";

const inputClass =
  "w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";

export default function LoginPage() {
  const { t } = useLocale();
  const router = useRouter();
  const [mode, setMode] = useState<"in" | "up">("in");

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center px-4 py-10">
      <h1 className="text-2xl font-bold tracking-tight">{t.loginTitle}</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t.loginSubtitle}</p>

      <form
        className="mt-6 space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          router.push("/");
        }}
      >
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.email}</span>
          <input type="email" required className={inputClass} placeholder="you@example.com" />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.password}</span>
          <input type="password" required className={inputClass} placeholder="••••••••" />
        </label>
        <button
          type="submit"
          className="w-full rounded-md bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {mode === "in" ? t.signIn : t.signUp}
        </button>
      </form>

      <button
        type="button"
        onClick={() => setMode(mode === "in" ? "up" : "in")}
        className="mt-4 text-sm text-blue-600 hover:underline dark:text-blue-400"
      >
        {mode === "in" ? t.signUp : t.login}
      </button>
    </main>
  );
}
