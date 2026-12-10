"use client";

import { useEffect, useState } from "react";
import { useLocale } from "@/components/LocaleProvider";
import { LocaleSwitch } from "@/components/LocaleSwitch";

const inputClass =
  "w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900";

interface SafeAiConfig {
  baseUrl: string | null;
  modeloChat: string | null;
  modeloVision: string | null;
  modeloEmbedding: string | null;
  embeddingDim: number | null;
  locale: string;
  hasApiKey: boolean;
}

interface ApiErrorBody {
  error?: string;
}

type PresetId = "custom" | "openrouter" | "openai";

const PROVIDER_PRESETS: Record<
  Exclude<PresetId, "custom">,
  {
    baseUrl: string;
    modeloChat: string;
    modeloVision: string;
    modeloEmbedding: string;
  }
> = {
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    modeloChat: "openai/gpt-4o-mini",
    modeloVision: "openai/gpt-4o-mini",
    modeloEmbedding: "openai/text-embedding-3-small",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    modeloChat: "gpt-4o-mini",
    modeloVision: "gpt-4o-mini",
    modeloEmbedding: "text-embedding-3-small",
  },
};

interface LocalCopy {
  presetLabel: string;
  presetCustom: string;
  presetHint: string;
  apiKeyHelp: string;
  apiKeySaved: string;
  testNote: string;
  testHintTimeout: string;
  testHintNetwork: string;
  testHintTokens: string;
  testHintApiKey: string;
}

// Local labels only: dictionaries.ts is owned elsewhere, so new copy lives here.
const LOCAL_COPY: Record<"en" | "es", LocalCopy> = {
  en: {
    presetLabel: "Provider preset",
    presetCustom: "Custom",
    presetHint:
      "Fills Base URL and models only. It does not test or save anything and does not change your API key — press Save when ready.",
    apiKeyHelp:
      "Stored encrypted on the server and never shown again. Leave blank to keep the saved key.",
    apiKeySaved: "A key is already saved.",
    testNote: "Test sends 1 small request.",
    testHintTimeout:
      "The provider took too long to answer. Wait and try once more, or switch to the OpenRouter preset model.",
    testHintNetwork:
      "Could not reach the provider. Check the Base URL and your connection, then try once more.",
    testHintTokens:
      "That model ran out of output tokens while reasoning. Use the OpenRouter preset (gpt-4o-mini) for chat.",
    testHintApiKey: "The API key was rejected. Check the key and save again.",
  },
  es: {
    presetLabel: "Preajuste del proveedor",
    presetCustom: "Personalizado",
    presetHint:
      "Solo completa la URL base y los modelos. No prueba ni guarda nada y no cambia tu clave API: presioná Guardar cuando estés listo.",
    apiKeyHelp:
      "Se guarda cifrada en el servidor y nunca vuelve a mostrarse. Dejala en blanco para conservar la clave guardada.",
    apiKeySaved: "Ya hay una clave guardada.",
    testNote: "Probar envía 1 solicitud pequeña.",
    testHintTimeout:
      "El proveedor tardó demasiado en responder. Esperá y probá una vez más, o cambiá al modelo preajustado de OpenRouter.",
    testHintNetwork:
      "No se pudo llegar al proveedor. Revisá la URL base y tu conexión, y probá una vez más.",
    testHintTokens:
      "Ese modelo se quedó sin tokens de salida mientras razonaba. Usá el preajuste de OpenRouter (gpt-4o-mini) para chat.",
    testHintApiKey: "La clave API fue rechazada. Revisá la clave y guardá de nuevo.",
  },
};

// Presentation only: pick one hint from the error text. No extra requests.
function getTestErrorHint(error: string, copy: LocalCopy): string | null {
  const message = error.toLowerCase();
  if (message.includes("timed out") || message.includes("timeout")) {
    return copy.testHintTimeout;
  }
  if (message.includes("401") || message.includes("403")) {
    return copy.testHintApiKey;
  }
  if (
    message.includes("max_output_tokens") ||
    message.includes("no content")
  ) {
    return copy.testHintTokens;
  }
  if (
    message.includes("failed") ||
    message.includes("econnreset") ||
    message.includes("enotfound") ||
    message.includes("fetch")
  ) {
    return copy.testHintNetwork;
  }
  return null;
}

async function readJson<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export default function SettingsPage() {
  const { t, locale } = useLocale();
  const copy = LOCAL_COPY[locale];

  const [preset, setPreset] = useState<PresetId>("custom");
  const [baseUrl, setBaseUrl] = useState("");
  const [modeloChat, setModeloChat] = useState("");
  const [modeloVision, setModeloVision] = useState("");
  const [modeloEmbedding, setModeloEmbedding] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [hasApiKey, setHasApiKey] = useState(false);

  const [unauthenticated, setUnauthenticated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const applyConfig = (config: SafeAiConfig) => {
    setBaseUrl(config.baseUrl ?? "");
    setModeloChat(config.modeloChat ?? "");
    setModeloVision(config.modeloVision ?? "");
    setModeloEmbedding(config.modeloEmbedding ?? "");
    setHasApiKey(config.hasApiKey);
  };

  // Form-fill convenience only: no fetch, no save, API key field untouched.
  const applyPreset = (next: PresetId) => {
    setPreset(next);
    if (next === "custom") return;
    const presetValues = PROVIDER_PRESETS[next];
    setBaseUrl(presetValues.baseUrl);
    setModeloChat(presetValues.modeloChat);
    setModeloVision(presetValues.modeloVision);
    setModeloEmbedding(presetValues.modeloEmbedding);
  };

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const res = await fetch("/api/ai-config");
        if (cancelled) return;
        if (res.status === 401) {
          setUnauthenticated(true);
          return;
        }
        const data = await readJson<SafeAiConfig & ApiErrorBody>(res);
        if (cancelled) return;
        if (!res.ok) {
          setLoadError(data?.error ?? `Request failed (${res.status}).`);
          return;
        }
        if (data) applyConfig(data);
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : "Request failed.");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
    // Load once on mount.
  }, []);

  const onSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const res = await fetch("/api/ai-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl,
          modeloChat,
          modeloVision,
          modeloEmbedding,
          locale,
          apiKey,
        }),
      });
      if (res.status === 401) {
        setUnauthenticated(true);
        return;
      }
      const data = await readJson<SafeAiConfig & ApiErrorBody>(res);
      if (!res.ok) {
        setSaveError(data?.error ?? `Request failed (${res.status}).`);
        return;
      }
      if (data) applyConfig(data);
      setApiKey("");
      setSaved(true);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Request failed.");
    } finally {
      setSaving(false);
    }
  };

  const onTest = async () => {
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    try {
      const res = await fetch("/api/ai-config/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl, modeloChat, apiKey }),
      });
      if (res.status === 401) {
        setUnauthenticated(true);
        return;
      }
      const data = await readJson<{ ok?: boolean; error?: string }>(res);
      if (data?.ok) {
        setTestResult(t.connectionOk);
      } else {
        setTestError(data?.error ?? `Request failed (${res.status}).`);
      }
    } catch (error) {
      setTestError(error instanceof Error ? error.message : "Request failed.");
    } finally {
      setTesting(false);
    }
  };

  const testHint = testError ? getTestErrorHint(testError, copy) : null;

  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8">
      <h1 className="text-2xl font-bold tracking-tight">{t.settingsTitle}</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t.settingsSubtitle}</p>

      {unauthenticated && (
        <p className="mt-4 rounded-md border border-zinc-200 p-3 text-sm dark:border-zinc-800">
          {t.loginTitle}: {t.loginSubtitle}
        </p>
      )}
      {loadError && (
        <p className="mt-4 text-sm text-red-600 dark:text-red-400">{loadError}</p>
      )}

      <form className="mt-6 space-y-4" onSubmit={onSave}>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{copy.presetLabel}</span>
          <select
            className={inputClass}
            value={preset}
            onChange={(e) => applyPreset(e.target.value as PresetId)}
          >
            <option value="custom">{copy.presetCustom}</option>
            <option value="openrouter">OpenRouter</option>
            <option value="openai">OpenAI</option>
          </select>
          <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">
            {copy.presetHint}
          </span>
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.baseUrl}</span>
          <input
            className={inputClass}
            placeholder="https://api.openai.com/v1"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.chatModel}</span>
          <input
            className={inputClass}
            placeholder="gpt-4o-mini"
            value={modeloChat}
            onChange={(e) => setModeloChat(e.target.value)}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.visionModel}</span>
          <input
            className={inputClass}
            placeholder="gpt-4o-mini"
            value={modeloVision}
            onChange={(e) => setModeloVision(e.target.value)}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.embeddingModel}</span>
          <input
            className={inputClass}
            placeholder="text-embedding-3-small"
            value={modeloEmbedding}
            onChange={(e) => setModeloEmbedding(e.target.value)}
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium">{t.apiKey}</span>
          <input
            type="password"
            className={inputClass}
            placeholder={hasApiKey ? "••••••••" : "sk-…"}
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <span className="mt-1 block text-xs text-zinc-500 dark:text-zinc-400">
            {copy.apiKeyHelp}
            {hasApiKey ? ` ${copy.apiKeySaved}` : ""}
          </span>
        </label>

        <div className="flex items-center justify-between rounded-md border border-zinc-200 p-3 dark:border-zinc-800">
          <div>
            <p className="text-sm font-medium">{t.language}</p>
            <p className="text-xs text-zinc-500">{t.languageHint}</p>
          </div>
          <LocaleSwitch />
        </div>

        {saveError && (
          <p className="text-sm text-red-600 dark:text-red-400">{saveError}</p>
        )}
        {saved && <span className="block text-xs text-emerald-600">{t.saved}</span>}

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={saving}
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {t.save}
          </button>
          <button
            type="button"
            onClick={onTest}
            disabled={testing}
            className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50 hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {testing ? t.testing : t.testConnection}
          </button>
          <span className="text-xs text-zinc-500 dark:text-zinc-400">
            {copy.testNote}
          </span>
        </div>
        {testResult && (
          <p className="text-xs text-emerald-600">{testResult}</p>
        )}
        {testError && (
          <div>
            <p className="text-xs text-red-600 dark:text-red-400">{testError}</p>
            {testHint && (
              <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
                {testHint}
              </p>
            )}
          </div>
        )}
      </form>
    </main>
  );
}
