/**
 * Quiz grading: rule-based normalization first, AI judge only as fallback
 * for fill answers (SPEC §9).
 *
 * Pure and injectable: the AI judge is passed in, never constructed here,
 * so grading is unit-testable without network or BYOK config.
 */

import type { JudgeFillResult, Locale } from "../ai/types";

export type QuestionType = "mcq" | "vf" | "fill";

/** Accepted aliases mapped to canonical SPEC types. */
export type QuestionTypeInput =
  | QuestionType
  | "multiple_choice"
  | "multiple-choice"
  | "true_false"
  | "true-false"
  | "verdadfalso"
  | "verdadero_falso"
  | "fill_in_the_blank"
  | "fill-in-the-blank"
  | "completar"
  | string;

export type GradeMethod = "regla" | "ia" | "exacta";

export interface GradeResult {
  correct: boolean;
  method: GradeMethod;
  feedback?: string;
}

/** Flexible question shape: accepts SPEC DB columns and camelCase aliases. */
export interface GradableQuestion {
  tipo?: unknown;
  type?: unknown;
  opciones?: unknown;
  options?: unknown;
  respuesta_correcta?: unknown;
  respuestaCorrecta?: unknown;
  correctAnswer?: unknown;
  correct_answer?: unknown;
  aceptadas?: unknown;
  accepted?: unknown;
  acceptedAnswers?: unknown;
  accepted_answers?: unknown;
  explicacion?: unknown;
  explanation?: unknown;
}

/** Judge function injected into {@link gradeFillHybrid}. */
export type FillJudge = (
  input: {
    correct: string;
    accepted: string[];
    userAnswer: string;
    explanation?: string;
    locale?: Locale;
  }
) => Promise<JudgeFillResult>;

/** Loose judge shape: a function or an object exposing `judgeFill`. */
export type FillJudgeLike = FillJudge | { judgeFill: FillJudge };

export interface GradeFillHybridOptions {
  locale?: Locale;
}

const TRUE_WORDS = new Set([
  "true",
  "verdadero",
  "verdad",
  "v",
  "correct",
  "correcto",
  "yes",
  "si",
  "1",
]);
const FALSE_WORDS = new Set([
  "false",
  "falso",
  "f",
  "incorrect",
  "incorrecto",
  "no",
  "0",
]);

const FEEDBACK: Record<Locale, { correct: string; incorrect: string }> = {
  en: { correct: "Correct.", incorrect: "Incorrect." },
  es: { correct: "Correcto.", incorrect: "Incorrecto." },
};

/**
 * Normalize an answer for comparison (SPEC §9): strip accents, lowercase,
 * drop punctuation (apostrophes removed, other separators become spaces),
 * trim, and collapse whitespace.
 */
export function normalizeAnswer(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    return value.map((v) => normalizeAnswer(v)).filter(Boolean).join(" ");
  }
  const str = String(value);
  return str
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’`´]/g, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeQuestionType(type: QuestionTypeInput): QuestionType {
  const normalized = normalizeAnswer(String(type));
  const compact = normalized.replace(/\s+/g, "_");
  if (compact === "mcq" || compact.startsWith("multiple")) return "mcq";
  if (
    compact === "vf" ||
    compact.startsWith("true") ||
    compact.startsWith("verdadero") ||
    compact.startsWith("verdad")
  ) {
    return "vf";
  }
  if (
    compact === "fill" ||
    compact.startsWith("fill_in") ||
    compact.startsWith("completar") ||
    compact.startsWith("open")
  ) {
    return "fill";
  }
  throw new TypeError(
    `gradeByRules: unknown question type "${String(type)}" (expected mcq | vf | fill).`
  );
}

function getCorrectAnswer(question: GradableQuestion): unknown {
  return (
    question.respuesta_correcta ??
    question.respuestaCorrecta ??
    question.correctAnswer ??
    question.correct_answer
  );
}

function getOptions(question: GradableQuestion): unknown[] | undefined {
  const options = question.opciones ?? question.options;
  return Array.isArray(options) ? options : undefined;
}

function getAccepted(question: GradableQuestion): string[] {
  const raw =
    question.aceptadas ??
    question.accepted ??
    question.acceptedAnswers ??
    question.accepted_answers;
  if (Array.isArray(raw)) return raw.map((v) => String(v));
  if (typeof raw === "string" && raw.trim()) return [raw];
  return [];
}

function toBooleanAnswer(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  const normalized = normalizeAnswer(value);
  if (TRUE_WORDS.has(normalized)) return true;
  if (FALSE_WORDS.has(normalized)) return false;
  return undefined;
}

function gradeMcq(userAnswer: unknown, question: GradableQuestion): boolean {
  const correct = getCorrectAnswer(question);
  const options = getOptions(question);
  const userNormalized = normalizeAnswer(userAnswer);
  const correctNormalized = normalizeAnswer(correct);

  if (userNormalized && userNormalized === correctNormalized) return true;

  // Numeric index into options: user picks option N, correct stores its text.
  if (typeof userAnswer === "number" && options) {
    const chosen = options[userAnswer];
    if (chosen !== undefined && normalizeAnswer(chosen) === correctNormalized) {
      return true;
    }
  }

  // Single letter (A/B/C/D) into options.
  if (
    typeof userAnswer === "string" &&
    /^[a-dA-D]$/.test(userAnswer.trim()) &&
    options
  ) {
    const idx = userAnswer.trim().toUpperCase().charCodeAt(0) - 65;
    const chosen = options[idx];
    if (chosen !== undefined && normalizeAnswer(chosen) === correctNormalized) {
      return true;
    }
  }

  // Correct stored as a letter, user answered with option text/index.
  if (typeof correct === "string" && /^[a-dA-D]$/.test(correct.trim()) && options) {
    const idx = correct.trim().toUpperCase().charCodeAt(0) - 65;
    const correctText = options[idx];
    if (correctText !== undefined) {
      if (userNormalized === normalizeAnswer(correctText)) return true;
      if (typeof userAnswer === "number" && userAnswer === idx) return true;
    }
    if (userNormalized === correct.trim().toLowerCase()) return true;
  }

  // Correct stored as numeric index, user answered with option text.
  if (typeof userAnswer === "string" && options && typeof correct === "number") {
    const chosen = options[correct];
    if (chosen !== undefined && userNormalized === normalizeAnswer(chosen)) {
      return true;
    }
  }

  return false;
}

function gradeVf(userAnswer: unknown, question: GradableQuestion): boolean {
  const correct = getCorrectAnswer(question);
  const userBool = toBooleanAnswer(userAnswer);
  const correctBool = toBooleanAnswer(correct);
  if (userBool !== undefined && correctBool !== undefined) {
    return userBool === correctBool;
  }
  return normalizeAnswer(userAnswer) === normalizeAnswer(correct);
}

function gradeFillRules(userAnswer: unknown, question: GradableQuestion): boolean {
  const userNormalized = normalizeAnswer(userAnswer);
  if (!userNormalized) return false;
  const candidates = [
    ...getAccepted(question),
    ...(typeof getCorrectAnswer(question) === "string"
      ? [getCorrectAnswer(question) as string]
      : []),
  ];
  return candidates.some(
    (candidate) => normalizeAnswer(candidate) === userNormalized
  );
}

/**
 * Grade by exact rules only (SPEC §9 step 1, and §8 exacta for mcq/vf).
 * - `mcq`/`vf` → method `exacta`
 * - `fill` → method `regla` (normalized match against `aceptadas`)
 */
export function gradeByRules(
  type: QuestionTypeInput,
  userAnswer: unknown,
  question: GradableQuestion
): GradeResult {
  const canonical = normalizeQuestionType(type);
  switch (canonical) {
    case "mcq":
      return { correct: gradeMcq(userAnswer, question), method: "exacta" };
    case "vf":
      return { correct: gradeVf(userAnswer, question), method: "exacta" };
    case "fill":
      return { correct: gradeFillRules(userAnswer, question), method: "regla" };
  }
}

function resolveJudge(
  judge?: FillJudgeLike | GradeFillHybridOptions | Locale | null
): { judgeFn?: FillJudge; locale: Locale } {
  let locale: Locale = "en";
  let judgeFn: FillJudge | undefined;

  const applyOpts = (opts: GradeFillHybridOptions | Locale) => {
    if (typeof opts === "string") locale = opts;
    else if (opts.locale) locale = opts.locale;
  };

  if (typeof judge === "function") {
    judgeFn = judge as FillJudge;
  } else if (judge && typeof judge === "object") {
    if ("judgeFill" in judge && typeof judge.judgeFill === "function") {
      judgeFn = (input) => judge.judgeFill(input);
    } else {
      applyOpts(judge as GradeFillHybridOptions);
    }
  } else if (typeof judge === "string") {
    applyOpts(judge);
  }
  return { judgeFn, locale };
}

/**
 * Hybrid fill grading (SPEC §9):
 * 1. Rules/normalization first → `method: "regla"`.
 * 2. If rules fail and a judge is injected → `method: "ia"`.
 * 3. MCQ/VF questions delegate to exact rules → `method: "exacta"`.
 *
 * The judge may be a `FillJudge` function, an AI client (`{ judgeFill }`),
 * omitted, or replaced by a locale (`"en" | "es"` / `{ locale }`).
 * Extra flexibility: `gradeFillHybrid(answer, question, judge, "es")` or
 * `gradeFillHybrid(answer, question, judge, { locale: "es" })`.
 * If the judge throws, the rule verdict (incorrect) is returned instead of
 * propagating — grading an attempt must not fail because the provider did.
 */
export async function gradeFillHybrid(
  userAnswer: string,
  question: GradableQuestion,
  aiJudge?: FillJudgeLike | GradeFillHybridOptions | Locale | null,
  localeOrOpts?: Locale | GradeFillHybridOptions
): Promise<GradeResult> {
  const { judgeFn, locale: judgeLocale } = resolveJudge(aiJudge);
  let locale = judgeLocale;
  if (typeof localeOrOpts === "string") locale = localeOrOpts;
  else if (localeOrOpts?.locale) locale = localeOrOpts.locale;

  const rawType = question.tipo ?? question.type;
  const canonicalType =
    rawType !== undefined && rawType !== null && String(rawType).trim()
      ? normalizeQuestionType(rawType as QuestionTypeInput)
      : "fill";

  if (canonicalType !== "fill") {
    const result = gradeByRules(canonicalType, userAnswer, question);
    return {
      ...result,
      feedback: result.correct ? FEEDBACK[locale].correct : FEEDBACK[locale].incorrect,
    };
  }

  const ruleResult = gradeByRules("fill", userAnswer, question);
  if (ruleResult.correct) {
    return {
      correct: true,
      method: "regla",
      feedback: FEEDBACK[locale].correct,
    };
  }

  if (!judgeFn) {
    return {
      correct: false,
      method: "regla",
      feedback: FEEDBACK[locale].incorrect,
    };
  }

  const correctAnswer = getCorrectAnswer(question);
  const explanation =
    typeof question.explicacion === "string"
      ? question.explicacion
      : typeof question.explanation === "string"
        ? question.explanation
        : undefined;

  try {
    const judged = await judgeFn({
      correct: typeof correctAnswer === "string" ? correctAnswer : String(correctAnswer ?? ""),
      accepted: getAccepted(question),
      userAnswer: String(userAnswer ?? ""),
      explanation,
      locale,
    });
    return {
      correct: judged.correct === true,
      method: "ia",
      feedback: judged.feedback || (judged.correct ? FEEDBACK[locale].correct : FEEDBACK[locale].incorrect),
    };
  } catch {
    return {
      correct: false,
      method: "regla",
      feedback: FEEDBACK[locale].incorrect,
    };
  }
}
