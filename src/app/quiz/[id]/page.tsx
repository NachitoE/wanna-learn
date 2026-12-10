"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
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
  return <RealQuiz quizId={quizId} />;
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
}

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
  intentoId?: string;
  scorePct?: number;
  results?: AttemptResultItem[];
}

function normalizeOptions(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const options = value.map((v) => String(v));
  return options.length > 0 ? options : null;
}

function formatAnswer(value: unknown, trueLabel: string, falseLabel: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? trueLabel : falseLabel;
  if (Array.isArray(value)) return value.map((v) => formatAnswer(v, trueLabel, falseLabel)).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Real quiz player: loads preguntas WITHOUT `respuesta_correcta` (grading is
 * server-side), collects every answer, then submits once via
 * POST /api/quizzes/[id]/attempts and renders scorePct + per-question
 * feedback/explanation from that response.
 */
function RealQuiz({ quizId }: { quizId: string }) {
  const { t } = useLocale();
  const [questions, setQuestions] = useState<RealQuestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string | boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<"login" | "generic" | null>(null);
  const [result, setResult] = useState<AttemptResponse | null>(null);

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
          .select("id,tipo,enunciado,opciones,orden")
          .eq("quiz_id", quizId)
          .order("orden", { ascending: true });
        if (error) throw error;
        const rows = (data ?? []) as unknown as Array<{
          id: string;
          tipo: string;
          enunciado: string;
          opciones: unknown;
        }>;
        if (!cancelled) {
          setQuestions(
            rows.map((row) => ({
              id: row.id,
              tipo: row.tipo,
              enunciado: row.enunciado,
              opciones: normalizeOptions(row.opciones),
            })),
          );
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
        {questions.map((question, i) => (
          <section key={question.id}>
            <p className="text-xs text-zinc-500">
              {t.progress} {i + 1} {t.of} {questions.length} · {typeLabelFor(question.tipo)}
            </p>
            <h2 className="mt-2 text-base font-semibold">{question.enunciado}</h2>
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
        ))}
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
