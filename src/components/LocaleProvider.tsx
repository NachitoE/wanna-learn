"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { dictionaries, type Dictionary, type Locale } from "@/i18n/dictionaries";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

const STORAGE_KEY = "wl-locale";
const listeners = new Set<() => void>();

function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function getSnapshot(): Locale {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "es" ? "es" : "en";
  } catch {
    return "en";
  }
}

function getServerSnapshot(): Locale {
  return "en";
}

/** Persist + broadcast a locale change to external-store subscribers. */
function applyLocale(next: Locale) {
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // storage unavailable: still notify in-memory listeners
  }
  listeners.forEach((listener) => listener());
}

type LocaleContextValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Dictionary;
};

const LocaleContext = createContext<LocaleContextValue>({
  locale: "en",
  setLocale: () => {},
  t: dictionaries.en,
});

export function useLocale() {
  return useContext(LocaleContext);
}

export function LocaleProvider({ children }: { children: ReactNode }) {
  const locale = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  // Once the user switches manually, a later remote load must not override it.
  const manualRef = useRef(false);
  const appliedForRef = useRef<string | null>(null);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let cancelled = false;
    const supabase = createClient();

    const loadForUser = (userId: string) => {
      void (async () => {
        try {
          const { data: row, error } = await supabase
            .from("user_ai_config")
            .select("locale")
            .eq("user_id", userId)
            .maybeSingle();
          if (cancelled || error || manualRef.current) return;
          if (appliedForRef.current === userId) return;
          appliedForRef.current = userId;
          const remote = row?.locale;
          if (remote === "en" || remote === "es") applyLocale(remote);
        } catch {
          // No stored config / network hiccup: localStorage stays the fallback.
        }
      })();
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      const user = session?.user;
      if (user) {
        loadForUser(user.id);
      } else {
        appliedForRef.current = null;
      }
    });

    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (cancelled) return;
        const user = data.session?.user;
        if (user) loadForUser(user.id);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, []);

  const setLocale = useCallback((next: Locale) => {
    manualRef.current = true;
    applyLocale(next);
  }, []);

  return (
    <LocaleContext.Provider value={{ locale, setLocale, t: dictionaries[locale] }}>
      {children}
    </LocaleContext.Provider>
  );
}
