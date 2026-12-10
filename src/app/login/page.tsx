"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

const inputClass =
  "w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";

export default function LoginPage() {
  const { t } = useLocale();
  const router = useRouter();
  const [mode, setMode] = useState<"in" | "up">("in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [needsConfirmation, setNeedsConfirmation] = useState(false);

  // Coming back from the Supabase confirmation email lands here with a
  // session in the URL: enter the app instead of showing the form again.
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const supabase = createClient();
    supabase.auth.getSession().then(({ data }) => {
      if (data.session) {
        router.replace("/");
        router.refresh();
      }
    });
  }, [router]);

  const resendConfirmation = async () => {
    if (!email) return;
    const supabase = createClient();
    const { error: resendError } = await supabase.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: `${window.location.origin}/login` },
    });
    if (resendError) setError(resendError.message);
    else setNotice(t.confirmationSent);
  };

  const switchMode = () => {
    setMode(mode === "in" ? "up" : "in");
    setError(null);
    setNotice(null);
    setNeedsConfirmation(false);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setNotice(null);

    // Unconfigured Supabase: keep the previous unauthenticated demo flow.
    if (!isSupabaseConfigured) {
      router.push("/");
      return;
    }

    setPending(true);
    try {
      const supabase = createClient();
      if (mode === "in") {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email,
          password,
        });
        if (signInError) {
          if (signInError.message.toLowerCase().includes("not confirmed")) {
            setNeedsConfirmation(true);
            setError(t.emailNotConfirmed);
          } else {
            setError(signInError.message);
          }
          return;
        }
      } else {
        const { data, error: signUpError } = await supabase.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: `${window.location.origin}/login` },
        });
        if (signUpError) {
          setError(signUpError.message);
          return;
        }
        // Email confirmation pending: no session yet, do not enter the app.
        if (!data.session) {
          setNeedsConfirmation(true);
          setNotice(t.checkEmail);
          return;
        }
      }
      router.push("/");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.authError);
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center px-4 py-10">
      <h1 className="text-2xl font-bold tracking-tight">{t.loginTitle}</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t.loginSubtitle}</p>

      {!isSupabaseConfigured && (
        <p className="mt-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {t.authNotConfigured}
        </p>
      )}

      <form
        className="mt-6 space-y-3"
        onSubmit={(e) => {
          void handleSubmit(e);
        }}
      >
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.email}</span>
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={inputClass}
            placeholder="you@example.com"
            autoComplete="email"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.password}</span>
          <input
            type="password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputClass}
            placeholder="••••••••"
            autoComplete={mode === "in" ? "current-password" : "new-password"}
          />
        </label>

        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {notice && (
          <p className="text-sm text-emerald-600 dark:text-emerald-400">{notice}</p>
        )}

        {needsConfirmation && (
          <button
            type="button"
            onClick={() => void resendConfirmation()}
            className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            {t.resendConfirmation}
          </button>
        )}

        <button
          type="submit"
          disabled={pending}
          className="w-full rounded-md bg-zinc-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {mode === "in" ? t.signIn : t.signUp}
        </button>
      </form>

      <button
        type="button"
        onClick={switchMode}
        className="mt-4 text-sm text-blue-600 hover:underline dark:text-blue-400"
      >
        {mode === "in" ? t.signUp : t.login}
      </button>
    </main>
  );
}
