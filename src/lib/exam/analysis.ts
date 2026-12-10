/**
 * Exam-attempt analysis (SPEC §10 / §13 criterio 6).
 *
 * Extracts a reviewable structure from the text of a taken exam (fuente
 * tipo `examen`): question, the student's answer, the correct answer,
 * whether it was right, and its concept/topic. The extraction is strict:
 * only what can be read from the text — nothing invented beyond it, and
 * items without a question or a correct answer are dropped.
 *
 * The result is stored as `pendiente` and only counts toward `errores`
 * after the user reviews and confirms it (see `/api/exams/[id]/confirm`).
 *
 * Pure-ish + injectable: the AI client is passed in (only its `chatJson`
 * is used), so this module is unit-testable offline with a fake client.
 */

import type { ChatMessage, Locale } from "../ai/types";
import type { Json } from "../supabase/types";

/**
 * Minimal structural slice of `AiClient` needed here, so any object with a
 * compatible `chatJson` (the real BYOK client or a test fake) qualifies.
 */
export interface ExamAnalysisAiClient {
  chatJson<T = unknown>(
    messages: ChatMessage[],
    opts?: {
      temperature?: number;
      model?: string;
      maxTokens?: number;
      timeoutMs?: number;
    }
  ): Promise<T>;
}

export type ExamAnalysisEstado = "pendiente" | "confirmado";

/** One extracted exam item, as persisted in `exam_analyses.items` (jsonb). */
export interface ExamAnalysisItem {
  pregunta: string;
  respuestaUsuario: string | null;
  respuestaCorrecta: string;
  esCorrecta: boolean | null;
  concepto: string | null;
  temaTitulo: string | null;
}

export interface ExamAnalysisRow {
  id: string;
  user_id: string;
  materia_id: string;
  fuente_id: string;
  items: Json;
  estado: ExamAnalysisEstado;
  created_at: string;
  updated_at: string;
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

function pickString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Coerce a scalar answer-ish value to text; null for objects/arrays/empty. */
function scalarToText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() ? value.trim() : null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return null;
}

function pickText(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    if (key in obj) {
      const text = scalarToText(obj[key]);
      if (text !== null) return text;
    }
  }
  return null;
}

function parseEsCorrecta(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");
  if (TRUE_WORDS.has(normalized)) return true;
  if (FALSE_WORDS.has(normalized)) return false;
  return null;
}

/**
 * Validate raw model output (or user-edited items on confirm) into canonical
 * {@link ExamAnalysisItem}s. Accepts the `{items:[...]}` envelope or a bare
 * array, plus common key aliases. Items missing `pregunta` or
 * `respuestaCorrecta` are dropped — never kept with an invented answer.
 */
export function validateExamItems(raw: unknown): ExamAnalysisItem[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items)
      : [];

  const out: ExamAnalysisItem[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;

    const pregunta = pickString(rec, "pregunta", "question", "enunciado", "prompt");
    if (!pregunta) continue;

    const respuestaCorrecta = pickText(
      rec,
      "respuestaCorrecta",
      "respuesta_correcta",
      "correctAnswer",
      "correct_answer",
      "answer"
    );
    if (!respuestaCorrecta) continue;

    out.push({
      pregunta,
      respuestaUsuario: pickText(
        rec,
        "respuestaUsuario",
        "respuesta_usuario",
        "userAnswer",
        "user_answer",
        "respuesta"
      ),
      respuestaCorrecta,
      esCorrecta: parseEsCorrecta(
        rec.esCorrecta ?? rec.es_correcta ?? rec.correct ?? rec.isCorrect
      ),
      concepto: pickText(rec, "concepto", "concept") ?? null,
      temaTitulo:
        pickText(rec, "temaTitulo", "tema_titulo", "tema", "topic") ?? null,
    });
  }
  return out;
}

/**
 * Normalize a tema title for matching (case/accents/punctuation-insensitive),
 * used to resolve an item's `temaTitulo` against `temas.titulo`.
 */
export function normalizeExamTitle(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildPrompt(examText: string, locale: Locale): {
  system: string;
  user: string;
} {
  const langName = locale === "es" ? "Spanish (es)" : "English (en)";

  const system = [
    "You extract the structure of a taken exam from its text. Reply with JSON only.",
    "STRICT GROUNDING RULE: extract ONLY what is literally present or unambiguously inferable from the exam text provided. Never invent questions, answers, topics or corrections that are not in the text. If the correct answer is not present in the text (correction marks, an answer key, or the marked correct option), omit that item entirely instead of guessing it. If handwriting/OCR is illegible, omit the item.",
    `Write "concepto" values in ${langName}; keep "pregunta", "respuestaUsuario" and "respuestaCorrecta" as they appear in the text.`,
    'Return exactly this JSON shape (no markdown fences, no extra keys): {"items":[{"pregunta":string,"respuestaUsuario":string|null,"respuestaCorrecta":string,"esCorrecta":boolean|null,"concepto":string|null,"temaTitulo":string|null}]}',
    'Rules:',
    '- "pregunta": the question statement exactly as asked in the exam.',
    '- "respuestaUsuario": what the student answered, as written in the text; null when no student answer is visible for that question.',
    '- "respuestaCorrecta": the correct answer only when it appears in the text (correction, answer key or marked correct option); never deduce it from outside knowledge.',
    '- "esCorrecta": true/false only when the text makes correctness clear (correction marks or by comparing respuestaUsuario against respuestaCorrecta); null when it cannot be determined from the text. Never guess.',
    '- "concepto": short label (2-6 words) naming the specific concept tested, grounded in the question itself; null if not inferable from the question.',
    '- "temaTitulo": the topic/section title only when the text explicitly shows one for that question; otherwise null. Never invent a topic title.',
    "Include one item per question found, in the order they appear in the text.",
  ].join("\n");

  const user = `Exam text:\n\n${examText}\n\nExtract the exam structure now as JSON only.`;
  return { system, user };
}

/**
 * Run the BYOK chat model over the extracted exam text and return the
 * validated items. Throws when the text is empty or the provider fails;
 * returns `[]` when no grounded item could be extracted.
 */
export async function analyzeExamText(
  aiClient: ExamAnalysisAiClient,
  examText: string,
  locale: Locale = "en"
): Promise<ExamAnalysisItem[]> {
  const text = examText?.trim() ?? "";
  if (!text) {
    throw new Error("analyzeExamText: exam text is empty.");
  }
  const lang: Locale = locale === "es" ? "es" : "en";

  const { system, user } = buildPrompt(text, lang);
  const raw = await aiClient.chatJson<unknown>(
    [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    { temperature: 0, maxTokens: 2048, timeoutMs: 45000 }
  );

  return validateExamItems(raw);
}
