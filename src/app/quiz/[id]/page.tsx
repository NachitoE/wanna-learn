"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function QuizPage() {
  return (
    <Suspense fallback={null}>
      <QuizPageInner />
    </Suspense>
  );
}

function QuizPageInner() {
  const params = useParams<{ id: string }>();
  const quizId = params.id;

  // Anything that is not a real quiz id is simply not found.
  if (!quizId || !UUID_RE.test(quizId)) return <QuizNotFound />;
  // key: navigating to another quiz must reset answers/results/hints/key.
  return <RealQuiz key={quizId} quizId={quizId} />;
}

function QuizNotFound() {
  const { t } = useLocale();
  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-10 text-center">
      <h1 className="text-2xl font-bold">{t.quizNotFound}</h1>
      <p className="mt-3 text-sm text-zinc-500">{t.noQuizzesYet}</p>
      <Link
        href="/"
        className="mt-8 inline-block rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
      >
        {t.subjects}
      </Link>
    </main>
  );
}

interface RealQuestion {
  id: string;
  tipo: string;
  enunciado: string;
  opciones: string[] | null;
  concepto: string | null;
  chunkIds: string[];
}

/**
 * Local hint labels (dictionaries.ts is owned elsewhere today).
 * Keyed by useLocale().locale.
 */
const HINT_LABELS = {
  en: {
    hint: "Hint",
    showHint: "Show hint",
    hideHint: "Hide hint",
    loadingHint: "Loading hint…",
    hintUnavailable: "No hint available for this question.",
  },
  es: {
    hint: "Pista",
    showHint: "Mostrar pista",
    hideHint: "Ocultar pista",
    loadingHint: "Cargando pista…",
    hintUnavailable: "Sin pista disponible para esta pregunta.",
  },
} as const;

interface AttemptResultItem {
  preguntaId: string;
  correct: boolean;
  method?: string;
  feedback?: string | null;
  concepto?: string | null;
  explicacion?: string | null;
  respuestaCorrecta?: unknown;
  userAnswer?: unknown;
}

interface AttemptResponse {
  ok?: boolean;
  intentoId?: string;
  scorePct?: number;
  results?: AttemptResultItem[];
  /** True when the server returned an already-recorded attempt (retry dedupe). */
  deduplicated?: boolean;
}

function normalizeOptions(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const options = value.map((v) => String(v));
  return options.length > 0 ? options : null;
}

function normalizeChunkIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  return [...new Set(ids)];
}

/**
 * Short excerpt of a source chunk: its first sentence when that fits in
 * ~240 chars, otherwise the first ~240 chars cut at a word boundary.
 * Only the user's own source material is shown here — never the answer key.
 */
function chunkExcerpt(contenido: string): string {
  const text = contenido.replace(/\s+/g, " ").trim();
  if (!text) return "";
  const firstSentence = text.match(/^[^.!?]{1,240}[.!?]/)?.[0]?.trim();
  if (firstSentence) return firstSentence;
  if (text.length <= 240) return text;
  const cut = text.slice(0, 240);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 120 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

function formatAnswer(value: unknown, trueLabel: string, falseLabel: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? trueLabel : falseLabel;
  if (Array.isArray(value)) return value.map((v) => formatAnswer(v, trueLabel, falseLabel)).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function quizStorageKey(quizId: string) {
  return `wl-quiz-answers:${quizId}`;
}

/** One idempotency key per attempt mounting; reused across submit retries. */
function newIdempotencyKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function firstUnansweredIndex(
  questions: RealQuestion[],
  answers: Record<string, string | boolean>,
): number {
  const idx = questions.findIndex((q) => {
    const value = answers[q.id];
    return value === undefined || value === "";
  });
  return idx === -1 ? Math.max(questions.length - 1, 0) : idx;
}

/**
 * Reads persisted progress from sessionStorage, keeping only answers whose
 * ids still exist in the loaded questions and clamping currentIndex.
 */
function readStoredQuizProgress(
  quizId: string,
  questions: RealQuestion[],
): { answers: Record<string, string | boolean>; currentIndex: number } | null {
  try {
    const raw = sessionStorage.getItem(quizStorageKey(quizId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      answers?: unknown;
      currentIndex?: unknown;
    } | null;
    if (!parsed || typeof parsed !== "object") return null;
    const rawAnswers = parsed.answers;
    if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
      return null;
    }
    const validIds = new Set(questions.map((q) => q.id));
    const answers: Record<string, string | boolean> = {};
    for (const [id, value] of Object.entries(rawAnswers)) {
      if (!validIds.has(id)) continue;
      if (typeof value === "string" || typeof value === "boolean") {
        answers[id] = value;
      }
    }
    const storedIndex =
      typeof parsed.currentIndex === "number" && Number.isFinite(parsed.currentIndex)
        ? Math.trunc(parsed.currentIndex)
        : 0;
    const currentIndex =
      questions.length > 0
        ? Math.min(Math.max(storedIndex, 0), questions.length - 1)
        : 0;
    return { answers, currentIndex };
  } catch {
    return null;
  }
}

/**
 * Real quiz player: loads preguntas WITHOUT `respuesta_correcta` (grading is
 * server-side), collects every answer, then submits once via
 * POST /api/quizzes/[id]/attempts and renders scorePct + per-question
 * feedback/explanation from that response.
 */
function RealQuiz({ quizId }: { quizId: string }) {
  const { t, locale } = useLocale();
  const hintLabels = HINT_LABELS[locale] ?? HINT_LABELS.en;
  const [questions, setQuestions] = useState<RealQuestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string | boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<"login" | "generic" | null>(null);
  const [result, setResult] = useState<AttemptResponse | null>(null);
  // Hint cache keyed by pregunta id; presence of the key means "already
  // fetched" (the value may be "" when no hint source was available).
  const [hints, setHints] = useState<Record<string, string>>({});
  const [hintLoading, setHintLoading] = useState<Record<string, boolean>>({});
  const [hintOpen, setHintOpen] = useState<Record<string, boolean>>({});
  const fetchingHintsRef = useRef<Set<string>>(new Set());
  // One idempotency key per mount: submit retries reuse it (server dedupes);
  // reset to a fresh key only after a successful submit.
  const idempotencyKeyRef = useRef<string | null>(null);
  if (idempotencyKeyRef.current === null) {
    idempotencyKeyRef.current = newIdempotencyKey();
  }
  // Index to scroll to after restoring persisted progress (consumed once).
  const pendingScrollIndexRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      if (!isSupabaseConfigured) {
        if (!cancelled) {
          setLoadError(true);
          setLoading(false);
        }
        return;
      }
      try {
        const supabase = createClient();
        const { data, error } = await supabase
          .from("preguntas")
          .select("id,tipo,enunciado,opciones,orden,concepto,chunk_ids")
          .eq("quiz_id", quizId)
          .order("orden", { ascending: true });
        if (error) throw error;
        const rows = (data ?? []) as unknown as Array<{
          id: string;
          tipo: string;
          enunciado: string;
          opciones: unknown;
          concepto: string | null;
          chunk_ids: unknown;
        }>;
        if (!cancelled) {
          const loadedQuestions = rows.map((row) => ({
            id: row.id,
            tipo: row.tipo,
            enunciado: row.enunciado,
            opciones: normalizeOptions(row.opciones),
            concepto: typeof row.concepto === "string" ? row.concepto : null,
            chunkIds: normalizeChunkIds(row.chunk_ids),
          }));
          // Restore persisted progress (ids validated against loaded questions).
          const stored = readStoredQuizProgress(quizId, loadedQuestions);
          if (stored) {
            setAnswers(stored.answers);
            pendingScrollIndexRef.current = stored.currentIndex;
          }
          setQuestions(loadedQuestions);
        }
      } catch {
        if (!cancelled) setLoadError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [quizId]);

  // Persist answers + current index on change (sessionStorage survives a
  // reload or in-tab navigation, not a new tab). Skipped while loading (so
  // stored progress is never wiped before restore) and after submit.
  useEffect(() => {
    if (loading || result || questions.length === 0) return;
    try {
      const currentIndex = firstUnansweredIndex(questions, answers);
      sessionStorage.setItem(
        quizStorageKey(quizId),
        JSON.stringify({ answers, currentIndex }),
      );
    } catch {
      // Storage unavailable/full: progress simply stays in memory.
    }
  }, [answers, questions, loading, result, quizId]);

  // Resume where the user left off: scroll once to the restored question.
  useEffect(() => {
    const index = pendingScrollIndexRef.current;
    if (index === null || questions.length === 0 || result) return;
    pendingScrollIndexRef.current = null;
    if (index > 0) {
      const target = questions[Math.min(index, questions.length - 1)];
      document
        .getElementById(`question-${target.id}`)
        ?.scrollIntoView({ block: "start" });
    }
  }, [questions, result]);

  const resultById = useMemo(() => {
    const map = new Map<string, AttemptResultItem>();
    for (const item of result?.results ?? []) map.set(item.preguntaId, item);
    return map;
  }, [result]);

  const answeredCount = questions.filter((q) => {
    const value = answers[q.id];
    return value !== undefined && value !== "";
  }).length;
  const allAnswered = questions.length > 0 && answeredCount === questions.length;

  const typeLabelFor = (tipo: string) =>
    tipo === "mcq" ? t.multipleChoice : tipo === "vf" ? t.trueFalse : t.fillBlank;

  /**
   * NotebookLM-style hint: shows a short excerpt of the first cited source
   * chunk (the user's own material, fetched via the browser client under
   * RLS) — or the question's `concepto` when no chunk is available.
   * Never touches `respuesta_correcta` / accepted answers. Successful
   * fetches are cached in state; a FAILED fetch is not cached, so closing
   * and reopening the hint retries it (the `concepto` fallback is shown
   * from the question itself in the meantime).
   */
  const toggleHint = async (question: RealQuestion) => {
    if (hintOpen[question.id]) {
      setHintOpen((prev) => ({ ...prev, [question.id]: false }));
      return;
    }
    setHintOpen((prev) => ({ ...prev, [question.id]: true }));
    if (question.id in hints || fetchingHintsRef.current.has(question.id)) return;

    fetchingHintsRef.current.add(question.id);
    setHintLoading((prev) => ({ ...prev, [question.id]: true }));
    const clearHintCacheEntry = () =>
      setHints((prev) => {
        if (!(question.id in prev)) return prev;
        const next = { ...prev };
        delete next[question.id];
        return next;
      });
    try {
      let text = question.concepto?.trim() ?? "";
      let fetchFailed = false;
      if (question.chunkIds.length > 0 && isSupabaseConfigured) {
        try {
          const supabase = createClient();
          const { data, error } = await supabase
            .from("chunks")
            .select("id,contenido")
            .in("id", question.chunkIds);
          if (error) throw error;
          if (data) {
            const byId = new Map(data.map((row) => [row.id, row.contenido]));
            for (const chunkId of question.chunkIds) {
              const contenido = byId.get(chunkId);
              if (typeof contenido === "string" && contenido.trim()) {
                text = chunkExcerpt(contenido);
                break;
              }
            }
          }
        } catch {
          // Fetch failed: show `concepto` via the render fallback, but do
          // not cache the failure — reopening the hint must retry.
          fetchFailed = true;
        }
      }
      if (fetchFailed) {
        clearHintCacheEntry();
      } else {
        setHints((prev) => ({ ...prev, [question.id]: text }));
      }
    } catch {
      // Unexpected failure: never cache a failed fetch as an empty hint.
      clearHintCacheEntry();
    } finally {
      fetchingHintsRef.current.delete(question.id);
      setHintLoading((prev) => ({ ...prev, [question.id]: false }));
    }
  };

  const submit = async () => {
    if (submitting || result) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch(`/api/quizzes/${quizId}/attempts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answers: questions.map((q) => ({
            preguntaId: q.id,
            answer: answers[q.id] ?? null,
          })),
          idempotencyKey: idempotencyKeyRef.current,
        }),
      });
      let data: AttemptResponse = {};
      try {
        data = (await res.json()) as AttemptResponse;
      } catch {
        // status mapping below still applies
      }
      if (res.status === 401) {
        setSubmitError("login");
        return;
      }
      if (!res.ok || !Array.isArray(data.results)) {
        setSubmitError("generic");
        return;
      }
      // Successful submit (fresh or deduplicated): clear persisted progress
      // and rotate the key so the next attempt cycle inserts a new intento.
      try {
        sessionStorage.removeItem(quizStorageKey(quizId));
      } catch {
        // Storage unavailable: nothing persisted to clear.
      }
      idempotencyKeyRef.current = newIdempotencyKey();
      setResult(data);
    } catch {
      setSubmitError("generic");
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8">
        <p className="text-sm text-zinc-500">{t.loading}</p>
      </main>
    );
  }

  if (loadError) {
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8 text-center">
        <p className="text-sm font-medium">{t.quizLoadError}</p>
        <Link
          href="/"
          className="mt-6 inline-block rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {t.subjects}
        </Link>
      </main>
    );
  }

  if (questions.length === 0) {
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8 text-center">
        <p className="text-sm font-medium">{t.quizEmpty}</p>
        <Link
          href="/"
          className="mt-6 inline-block rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {t.subjects}
        </Link>
      </main>
    );
  }

  if (result) {
    const correctCount = (result.results ?? []).filter((r) => r.correct).length;
    const scorePct =
      result.scorePct ??
      Math.round((correctCount / questions.length) * 10000) / 100;
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-10">
        <div className="text-center">
          <h1 className="text-2xl font-bold">{t.yourScore}</h1>
          <p className="mt-4 text-5xl font-bold">{scorePct}%</p>
          <p className="mt-2 text-sm text-zinc-500">
            {correctCount}/{questions.length}
          </p>
        </div>

        <div className="mt-8 space-y-3">
          {questions.map((question, i) => {
            const item = resultById.get(question.id);
            const correct = item?.correct ?? false;
            const yourAnswer = formatAnswer(
              item?.userAnswer ?? answers[question.id],
              t.trueLabel,
              t.falseLabel,
            );
            const correctAnswer =
              item?.respuestaCorrecta !== null && item?.respuestaCorrecta !== undefined
                ? formatAnswer(item.respuestaCorrecta, t.trueLabel, t.falseLabel)
                : "";
            return (
              <section
                key={question.id}
                className={`rounded-md border p-3 text-sm ${
                  correct
                    ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950"
                    : "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-zinc-500">
                    {t.progress} {i + 1} {t.of} {questions.length} · {typeLabelFor(question.tipo)}
                  </p>
                  <p className="font-semibold">{correct ? t.correct : t.incorrect}</p>
                </div>
                <p className="mt-2 font-medium">{question.enunciado}</p>
                <p className="mt-2">
                  <span className="font-medium">{t.yourAnswer}:</span> {yourAnswer || "____"}
                </p>
                {!correct && correctAnswer && (
                  <p className="mt-1">
                    <span className="font-medium">{t.correctAnswer}:</span> {correctAnswer}
                  </p>
                )}
                {item?.feedback && <p className="mt-1">{item.feedback}</p>}
                {item?.explicacion && (
                  <p className="mt-1">
                    <span className="font-medium">{t.explanation}:</span> {item.explicacion}
                  </p>
                )}
                {item?.concepto && (
                  <p className="mt-1 text-xs text-zinc-500">
                    {t.concept}: {item.concepto}
                  </p>
                )}
              </section>
            );
          })}
        </div>

        <div className="mt-8 text-center">
          <Link
            href="/"
            className="inline-block rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {t.subjects}
          </Link>
        </div>
      </main>
    );
  }

  const optionButtonClass = (selected: boolean) =>
    `block w-full rounded-md border px-3 py-2 text-left text-sm ${
      selected
        ? "border-blue-600 bg-blue-50 dark:bg-blue-950"
        : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
    }`;

  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8">
      <p className="text-xs text-zinc-500">
        {answeredCount}/{questions.length} {t.answered}
      </p>
      <div className="mt-2 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800">
        <div
          className="h-full rounded-full bg-blue-600 transition-all"
          style={{ width: `${(answeredCount / questions.length) * 100}%` }}
        />
      </div>

      <div className="mt-6 space-y-6">
        {questions.map((question, i) => {
          const answerValue = answers[question.id];
          const isAnswered = answerValue !== undefined && answerValue !== "";
          const isHintOpen = hintOpen[question.id] === true;
          const hintPanelId = `hint-${question.id}`;
          return (
          <section key={question.id} id={`question-${question.id}`}>
            <p className="text-xs text-zinc-500">
              {t.progress} {i + 1} {t.of} {questions.length} · {typeLabelFor(question.tipo)}
            </p>
            <h2 className="mt-2 text-base font-semibold">{question.enunciado}</h2>
            {(!isAnswered || isHintOpen) && (
              <div className="mt-2">
                <button
                  type="button"
                  onClick={() => void toggleHint(question)}
                  aria-expanded={isHintOpen}
                  aria-controls={hintPanelId}
                  className="text-xs font-medium text-zinc-500 underline underline-offset-2 hover:text-zinc-700 dark:hover:text-zinc-300"
                >
                  {isHintOpen ? hintLabels.hideHint : hintLabels.showHint}
                </button>
                {isHintOpen && (
                  <div
                    id={hintPanelId}
                    className="mt-2 rounded-md border border-zinc-300 bg-zinc-50 p-3 text-sm text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
                  >
                    <p className="text-xs font-semibold tracking-wide text-zinc-500 uppercase">
                      {hintLabels.hint}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap">
                      {hintLoading[question.id]
                        ? hintLabels.loadingHint
                        : hints[question.id] ||
                          question.concepto?.trim() ||
                          hintLabels.hintUnavailable}
                    </p>
                  </div>
                )}
              </div>
            )}
            <div className="mt-3 space-y-2">
              {question.tipo === "vf" ? (
                <>
                  <button
                    type="button"
                    onClick={() => setAnswers((a) => ({ ...a, [question.id]: true }))}
                    className={optionButtonClass(answers[question.id] === true)}
                  >
                    {t.trueLabel}
                  </button>
                  <button
                    type="button"
                    onClick={() => setAnswers((a) => ({ ...a, [question.id]: false }))}
                    className={optionButtonClass(answers[question.id] === false)}
                  >
                    {t.falseLabel}
                  </button>
                </>
              ) : question.opciones ? (
                question.opciones.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setAnswers((a) => ({ ...a, [question.id]: option }))}
                    className={optionButtonClass(answers[question.id] === option)}
                  >
                    {option}
                  </button>
                ))
              ) : (
                <input
                  value={typeof answers[question.id] === "string" ? (answers[question.id] as string) : ""}
                  onChange={(e) =>
                    setAnswers((a) => ({ ...a, [question.id]: e.target.value }))
                  }
                  placeholder="____"
                  className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
              )}
            </div>
          </section>
          );
        })}
      </div>

      {submitError && (
        <div
          role="alert"
          className="mt-6 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
        >
          <p>{submitError === "login" ? t.loginRequired : t.quizSubmitError}</p>
          {submitError === "login" && (
            <Link href="/login" className="mt-1 inline-block font-medium underline">
              {t.login}
            </Link>
          )}
        </div>
      )}

      <div className="mt-8">
        <button
          type="button"
          onClick={submit}
          disabled={!allAnswered || submitting}
          className="w-full rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white disabled:opacity-40 hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 sm:w-auto"
        >
          {submitting ? t.submitting : t.submitQuiz}
        </button>
      </div>
    </main>
  );
}
