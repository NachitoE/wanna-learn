"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useLocale } from "@/components/LocaleProvider";
import { getDemoQuestions } from "@/lib/mock-data";

function normalize(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ");
}

export default function QuizPage() {
  const { t, locale } = useLocale();
  const questions = useMemo(() => getDemoQuestions(locale), [locale]);
  const [index, setIndex] = useState(0);
  const [answer, setAnswer] = useState("");
  const [checked, setChecked] = useState<boolean | null>(null);
  const [score, setScore] = useState(0);
  const [done, setDone] = useState(false);

  const question = questions[index];
  const isLast = index === questions.length - 1;

  const check = () => {
    if (checked !== null || !question) return;
    const accepted = question.accepted ?? [question.answer];
    const ok = accepted.some((a) => normalize(a) === normalize(answer));
    setChecked(ok);
    if (ok) setScore((s) => s + 1);
  };

  const next = () => {
    if (isLast) {
      setDone(true);
      return;
    }
    setIndex((i) => i + 1);
    setAnswer("");
    setChecked(null);
  };

  if (done) {
    return (
      <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-10 text-center">
        <h1 className="text-2xl font-bold">{t.yourScore}</h1>
        <p className="mt-4 text-5xl font-bold">
          {score}/{questions.length}
        </p>
        <Link href="/" className="mt-8 inline-block rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900">
          {t.subjects}
        </Link>
      </main>
    );
  }

  if (!question) return null;

  const typeLabel = question.type === "mcq" ? t.multipleChoice : question.type === "vf" ? t.trueFalse : t.fillBlank;

  return (
    <main className="mx-auto w-full max-w-2xl flex-1 px-4 py-8">
      <p className="text-xs text-zinc-500">
        {t.progress} {index + 1} {t.of} {questions.length} · {typeLabel}
      </p>
      <div className="mt-2 h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800">
        <div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${((index + 1) / questions.length) * 100}%` }} />
      </div>

      <h1 className="mt-6 text-lg font-semibold">{question.prompt}</h1>

      <div className="mt-4 space-y-2">
        {question.options ? (
          question.options.map((option) => (
            <button
              key={option}
              type="button"
              disabled={checked !== null}
              onClick={() => setAnswer(option)}
              className={`block w-full rounded-md border px-3 py-2 text-left text-sm ${
                answer === option
                  ? "border-blue-600 bg-blue-50 dark:bg-blue-950"
                  : "border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-900"
              }`}
            >
              {option}
            </button>
          ))
        ) : (
          <input
            value={answer}
            disabled={checked !== null}
            onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && check()}
            placeholder="____"
            className="w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          />
        )}
      </div>

      {checked !== null && (
        <div className={`mt-5 rounded-md border p-3 text-sm ${checked ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950" : "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950"}`}>
          <p className="font-semibold">{checked ? t.correct : t.incorrect}</p>
          <p className="mt-1">
            <span className="font-medium">{t.explanation}:</span> {question.explanation}
          </p>
        </div>
      )}

      <div className="mt-6 flex gap-2">
        {checked === null ? (
          <button type="button" onClick={check} disabled={!answer} className="rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white disabled:opacity-40 hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900">
            {t.check}
          </button>
        ) : (
          <button type="button" onClick={next} className="rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900">
            {isLast ? t.finish : t.next}
          </button>
        )}
      </div>
    </main>
  );
}
