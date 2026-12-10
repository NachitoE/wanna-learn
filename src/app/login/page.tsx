"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

const inputClass =
  "w-full rounded-lg border border-zinc-300 bg-white/70 px-3 py-2.5 text-sm shadow-sm transition placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/30 dark:border-zinc-700 dark:bg-zinc-900/70";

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
  // Guards synchronous double-submit (state updates are async) and tells
  // the mount effect below that an in-flight form submit owns navigation.
  const submittingRef = useRef(false);
  const resendingRef = useRef(false);

  // Coming back from the Supabase confirmation email lands here with a
  // session in the URL: enter the app instead of showing the form again.
  // `getSession()` alone can resolve before supabase-js finishes
  // processing the URL session (detectSessionInUrl), so also subscribe to
  // auth events and redirect once a session shows up either way. Without
  // a session nothing happens (no redirect loop on /login).
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const supabase = createClient();
    let cancelled = false;
    let redirected = false;

    const redirectOnce = (hasSession: boolean) => {
      if (cancelled || redirected || !hasSession) return;
      if (submittingRef.current) return;
      redirected = true;
      router.replace("/");
      router.refresh();
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      redirectOnce(session !== null);
    });

    supabase.auth.getSession().then(({ data }) => {
      redirectOnce(data.session !== null);
    });

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [router]);

  const resendConfirmation = async () => {
    if (!email || resendingRef.current) return;
    resendingRef.current = true;
    try {
      const supabase = createClient();
      const { error: resendError } = await supabase.auth.resend({
        type: "signup",
        email,
        options: { emailRedirectTo: `${window.location.origin}/login` },
      });
      if (resendError) setError(resendError.message);
      else setNotice(t.confirmationSent);
    } finally {
      resendingRef.current = false;
    }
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

    if (submittingRef.current) return;
    submittingRef.current = true;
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
      submittingRef.current = false;
      setPending(false);
    }
  };

  return (
    <main className="relative flex flex-1 items-center justify-center overflow-hidden px-4 py-10">
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div className="wl-animate-float absolute -left-24 top-1/4 h-72 w-72 rounded-full bg-blue-400/20 blur-3xl dark:bg-blue-500/10" />
        <div
          className="wl-animate-float absolute -right-24 bottom-1/4 h-80 w-80 rounded-full bg-violet-400/20 blur-3xl dark:bg-violet-500/10"
          style={{ animationDelay: "-5s" }}
        />
      </div>
      <section className="wl-animate-fade-up relative w-full max-w-sm rounded-2xl border border-zinc-200 bg-white/80 p-7 shadow-xl shadow-zinc-950/5 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/80">
      <div className="mb-5 flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-violet-600 text-lg font-bold text-white shadow-md">
        W
      </div>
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
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-blue-600 to-violet-600 px-4 py-2.5 text-sm font-medium text-white shadow-md shadow-blue-600/20 transition hover:scale-[1.01] hover:shadow-lg active:scale-[0.99] disabled:opacity-60 disabled:hover:scale-100"
        >
          {pending && (
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden />
          )}
          {mode === "in" ? t.signIn : t.signUp}
        </button>
      </form>

      <button
        type="button"
        onClick={switchMode}
        className="mt-5 w-full text-center text-sm font-medium text-blue-600 transition hover:text-blue-500 hover:underline dark:text-blue-400"
      >
        {mode === "in" ? t.signUp : t.login}
      </button>
      </section>
    </main>
  );
}
