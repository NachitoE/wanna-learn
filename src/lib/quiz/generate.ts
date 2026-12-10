/**
 * Quiz generation (SPEC §7/§8, MVP synchronous).
 *
 * Retrieves grounded chunks (focus embedding + `match_chunks` RPC, or an
 * even sample across the selected fuentes/temas), asks the BYOK chat model
 * for strict-JSON questions citing chunk ids, validates every question
 * manually (invalid / uncited questions are dropped) and persists the quiz
 * plus its preguntas. If fewer valid questions come back than requested, the
 * ones that passed are still saved and the requested/got counts reported.
 *
 * Dependencies (Supabase + AI client) are injected for offline testability.
 */

import type { AiClient } from "../ai/client";
import type { Locale } from "../ai/types";
import type { DbClient } from "../ingest/db";
import type { Dificultad, Json, PreguntaTipo, QuizConfig } from "../supabase/types";
import {
  normalizeAnswer,
  normalizeQuestionType,
  type QuestionType,
} from "./grading";

export const QUESTION_TYPES: QuestionType[] = ["mcq", "vf", "fill"];

export interface QuizCounts {
  mcq: number;
  vf: number;
  fill: number;
}

export interface GenerateQuizInput {
  userId: string;
  materiaId: string;
  fuenteIds?: string[];
  temaIds?: string[];
  /** Per-type counts. Wins over `tipos`/`cantidadPorTipo` when both arrive. */
  counts?: Partial<Record<QuestionType, number>>;
  /** Enabled types (used with `cantidadPorTipo` or the default per-type count). */
  tipos?: QuestionType[];
  cantidadPorTipo?: Partial<Record<QuestionType, number>>;
  dificultad?: string | null;
  focus?: string | null;
  locale?: Locale;
  titulo?: string | null;
  /** Embedding model for the focus query (falls back to the client's model). */
  modeloEmbedding?: string | null;
  /** Chat model override (falls back to the client's model). */
  modeloChat?: string | null;
}

export interface GenerateQuizResult {
  quizId: string;
  questionCount: number;
  requested: number;
  got: number;
  /** Per-type requested vs obtained, for UI feedback ("material no alcanza"). */
  requestedByType: QuizCounts;
  gotByType: QuizCounts;
}

interface RetrievedChunk {
  id: string;
  fuente_id: string;
  tema_id: string | null;
  contenido: string;
  orden: number;
}

interface ValidatedQuestion {
  tipo: QuestionType;
  enunciado: string;
  opciones: Json | null;
  respuestaCorrecta: Json;
  aceptadas: Json | null;
  explicacion: string;
  concepto: string | null;
  chunkIds: string[];
  index: number;
}

type Db = DbClient;

const MAX_CHUNKS_IN_CONTEXT = 20;
const MAX_CHUNKS_FETCHED = 500;
const MAX_PER_TYPE = 20;
const DEFAULT_PER_TYPE = 5;
const MAX_CHUNK_CHARS_IN_PROMPT = 1800;

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function clampCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_PER_TYPE, Math.max(0, Math.floor(n)));
}

function asCountRecord(value: unknown): Partial<Record<QuestionType, number>> {
  const out: Partial<Record<QuestionType, number>> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  for (const tipo of QUESTION_TYPES) {
    const raw = (value as Record<string, unknown>)[tipo];
    if (raw !== undefined) out[tipo] = clampCount(raw);
  }
  return out;
}

function asTypeList(value: unknown): QuestionType[] {
  if (!Array.isArray(value)) return [];
  const out: QuestionType[] = [];
  for (const item of value) {
    try {
      const tipo = normalizeQuestionType(String(item));
      if (!out.includes(tipo)) out.push(tipo);
    } catch {
      // unknown type names are ignored here; strictness happens on counts
    }
  }
  return out;
}

/**
 * Normalize the flexible request shapes into per-type counts:
 * - `counts` / `tipos:{mcq:5,...}` (object) — counts per type (0 = disabled)
 * - `tipos:["mcq","vf"]` + `cantidadPorTipo:{mcq:5}` — listed types enabled
 * - `tipos:["mcq"]` alone — listed types at the default count (5)
 * - nothing — mcq × 5
 */
export function normalizeQuizCounts(input: {
  counts?: unknown;
  tipos?: unknown;
  cantidadPorTipo?: unknown;
  cantidad?: unknown;
  cantidad_por_tipo?: unknown;
}): { counts: QuizCounts; total: number } {
  const fromCounts = asCountRecord(input.counts);
  const fromCantidad =
    asCountRecord(input.cantidadPorTipo) ;
  const fromCantidadSnake = asCountRecord(input.cantidad_por_tipo);
  const perType =
    Object.keys(fromCantidad).length > 0 ? fromCantidad : fromCantidadSnake;

  const tiposObject = asCountRecord(input.tipos);
  const tiposList = asTypeList(input.tipos);

  const merged: Partial<Record<QuestionType, number>> = {
    ...tiposObject,
    ...perType,
    ...fromCounts,
  };

  if (tiposList.length > 0) {
    const scalar = clampCount(input.cantidad);
    for (const tipo of tiposList) {
      if (merged[tipo] === undefined) {
        merged[tipo] = scalar > 0 ? scalar : DEFAULT_PER_TYPE;
      }
    }
  }

  if (Object.keys(merged).length === 0) {
    merged.mcq = DEFAULT_PER_TYPE;
  }

  const counts: QuizCounts = {
    mcq: merged.mcq ?? 0,
    vf: merged.vf ?? 0,
    fill: merged.fill ?? 0,
  };
  return { counts, total: counts.mcq + counts.vf + counts.fill };
}

export function normalizeDificultad(value: unknown): Dificultad {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  const map: Record<string, Dificultad> = {
    facil: "facil",
    fácil: "facil",
    easy: "easy",
    estandar: "estandar",
    estándar: "estandar",
    standard: "standard",
    normal: "estandar",
    medio: "estandar",
    dificil: "dificil",
    difícil: "dificil",
    hard: "hard",
  };
  return map[raw] ?? "estandar";
}

function normalizeLocale(value: unknown, fallback: Locale = "en"): Locale {
  return value === "es" || value === "en" ? value : fallback;
}

/** Round-robin sample across fuentes so one source does not dominate. */
function evenlySampleChunks(chunks: RetrievedChunk[], max: number): RetrievedChunk[] {
  if (chunks.length <= max) return chunks;
  const byFuente = new Map<string, RetrievedChunk[]>();
  for (const chunk of chunks) {
    const list = byFuente.get(chunk.fuente_id) ?? [];
    list.push(chunk);
    byFuente.set(chunk.fuente_id, list);
  }
  const groups = [...byFuente.values()];
  const picked: RetrievedChunk[] = [];
  let round = 0;
  while (picked.length < max) {
    let progressed = false;
    for (const group of groups) {
      const next = group[round];
      if (next) {
        picked.push(next);
        progressed = true;
        if (picked.length >= max) break;
      }
    }
    if (!progressed) break;
    round++;
  }
  return picked;
}

async function fetchSampledChunks(
  supabase: Db,
  materiaId: string,
  fuenteIds: string[],
  temaIds: string[]
): Promise<RetrievedChunk[]> {
  let query = supabase
    .from("chunks")
    .select("id, fuente_id, tema_id, contenido, orden")
    .eq("materia_id", materiaId)
    .order("fuente_id", { ascending: true })
    .order("orden", { ascending: true })
    .limit(MAX_CHUNKS_FETCHED);

  if (fuenteIds.length > 0) query = query.in("fuente_id", fuenteIds);
  if (temaIds.length > 0) query = query.in("tema_id", temaIds);

  const { data, error } = await query;
  if (error) {
    throw new Error(`generateQuiz: failed to load chunks: ${error.message}`);
  }
  let chunks = (data ?? []) as RetrievedChunk[];

  // Nothing matched the selection -> fall back to every chunk of the materia.
  if (chunks.length === 0 && (fuenteIds.length > 0 || temaIds.length > 0)) {
    const { data: all, error: allError } = await supabase
      .from("chunks")
      .select("id, fuente_id, tema_id, contenido, orden")
      .eq("materia_id", materiaId)
      .order("fuente_id", { ascending: true })
      .order("orden", { ascending: true })
      .limit(MAX_CHUNKS_FETCHED);
    if (allError) {
      throw new Error(`generateQuiz: failed to load chunks: ${allError.message}`);
    }
    chunks = (all ?? []) as RetrievedChunk[];
  }

  return evenlySampleChunks(chunks, MAX_CHUNKS_IN_CONTEXT);
}

interface RpcMatchClient {
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
}

async function fetchFocusChunks(
  supabase: Db,
  aiClient: AiClient,
  input: GenerateQuizInput & { focus: string }
): Promise<RetrievedChunk[]> {
  const modeloEmbedding = input.modeloEmbedding?.trim() || undefined;
  const [vector] = modeloEmbedding
    ? await aiClient.embed([input.focus], modeloEmbedding)
    : await aiClient.embed([input.focus]);
  if (!vector || vector.length === 0) {
    throw new Error("generateQuiz: embedding provider returned no vector for the focus prompt.");
  }
  // Dimension check BEFORE the match_chunks RPC: chunks.embedding is
  // vector(1536), so a mismatched embedding model must fail loudly instead
  // of silently degrading to the even sample below. This throw is NOT caught
  // by the sampling fallback in this function (that fallback only covers RPC
  // errors / empty results) nor in generateQuiz, so it propagates to the
  // route, which returns it as a generation error ({ ok:false, error }).
  if (vector.length !== 1536) {
    throw new Error(
      `Embedding model returned ${vector.length} dimensions; expected 1536.`
    );
  }

  const rpcClient = supabase as unknown as RpcMatchClient;
  const { data, error } = await rpcClient.rpc("match_chunks", {
    query_embedding: JSON.stringify(vector),
    p_materia_id: input.materiaId,
    p_fuente_ids: input.fuenteIds && input.fuenteIds.length > 0 ? input.fuenteIds : null,
    p_tema_ids: input.temaIds && input.temaIds.length > 0 ? input.temaIds : null,
    p_match_count: MAX_CHUNKS_IN_CONTEXT,
  });
  if (error || !Array.isArray(data)) {
    // RPC not applied / provider hiccup: degrade to the even sample.
    return fetchSampledChunks(
      supabase,
      input.materiaId,
      input.fuenteIds ?? [],
      input.temaIds ?? []
    );
  }
  const chunks = data as RetrievedChunk[];
  if (chunks.length === 0) {
    return fetchSampledChunks(
      supabase,
      input.materiaId,
      input.fuenteIds ?? [],
      input.temaIds ?? []
    );
  }
  return chunks;
}

function difficultyInstruction(dificultad: Dificultad, locale: Locale): string {
  const level =
    dificultad === "easy" || dificultad === "facil"
      ? locale === "es"
        ? "fácil (definiciones y reconocimiento directo del material)"
        : "easy (definitions and direct recall from the material)"
      : dificultad === "hard" || dificultad === "dificil"
        ? locale === "es"
          ? "difícil (comparaciones, casos límite y aplicación dentro del material)"
          : "hard (comparisons, edge cases and application within the material)"
        : locale === "es"
          ? "estándar (comprensión y uso típico de los conceptos)"
          : "standard (comprehension and typical use of the concepts)";
  return level;
}

function buildPrompt(
  chunks: RetrievedChunk[],
  counts: QuizCounts,
  dificultad: Dificultad,
  focus: string | null,
  locale: Locale
): { system: string; user: string } {
  const langName = locale === "es" ? "Spanish (es)" : "English (en)";

  const system = [
    "You are a quiz generator for a study app. Reply with JSON only.",
    "STRICT GROUNDING RULE: base every question ONLY on the source passages provided by the user. Never use outside knowledge. If a passage does not support a question, do not invent one.",
    `Write every question, option, explanation and concept in ${langName}, even if the passages are in another language.`,
    'Return exactly this JSON shape (no markdown fences, no extra keys): {"questions":[{"type":"mcq"|"vf"|"fill","prompt":string,"options":string[]|null,"answer":string|boolean,"accepted":string[]|null,"explanation":string,"concept":string,"chunkIds":string[]}]}',
    "Rules per type:",
    '- mcq: "options" must be exactly 4 plausible options drawn from the material, "answer" must be the exact string of the one correct option.',
    '- vf: statement that is either clearly true or clearly false according to the passages; "answer" must be the boolean true or false; "options" must be null.',
    '- fill: "prompt" contains "____" where the missing term goes; "answer" is the missing term as it appears in the passages; "accepted" lists 1-4 valid variants/synonyms present in or directly equivalent to the material; "options" null.',
    '"chunkIds" is MANDATORY: list the id(s) of the passage(s) that support the question, copied verbatim from the provided ids. Questions without a valid citation will be discarded.',
    '"explanation": 1-3 sentences grounded in the cited passages. "concept": short label (2-6 words) naming the specific concept tested.',
    `Generate exactly: mcq=${counts.mcq}, vf=${counts.vf}, fill=${counts.fill}. If the passages cannot support that many questions of a type, generate only as many as the material supports (never pad with outside knowledge).`,
    `Difficulty: ${difficultyInstruction(dificultad, locale)}.`,
    focus
      ? `Focus prompt from the student (prioritize it, still grounded only in the passages): ${focus}`
      : "No focus prompt: cover the passages evenly.",
  ].join("\n");

  const passages = chunks
    .map((chunk, i) => {
      const content =
        chunk.contenido.length > MAX_CHUNK_CHARS_IN_PROMPT
          ? `${chunk.contenido.slice(0, MAX_CHUNK_CHARS_IN_PROMPT)}…`
          : chunk.contenido;
      return `[chunk ${i + 1}] (id: ${chunk.id})\n${content}`;
    })
    .join("\n\n---\n\n");

  const user = `Source passages:\n\n${passages}\n\nGenerate the quiz now as JSON only.`;
  return { system, user };
}

function toBooleanAnswer(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const n = normalizeAnswer(value);
    if (["true", "verdadero", "verdad", "v", "si", "yes", "correct", "correcto", "1"].includes(n)) {
      return true;
    }
    if (["false", "falso", "f", "no", "incorrect", "incorrecto", "0"].includes(n)) {
      return false;
    }
  }
  return undefined;
}

function pickString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/**
 * Manually validate raw model output. Drops anything malformed or uncited,
 * normalizes mcq answers to the exact option text, and caps each type at
 * the requested count.
 */
export function validateQuestions(
  raw: unknown,
  validChunkIds: Set<string>,
  counts: QuizCounts
): ValidatedQuestion[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { questions?: unknown })?.questions)
      ? ((raw as { questions: unknown[] }).questions)
      : [];

  const accepted: ValidatedQuestion[] = [];

  list.forEach((item, index) => {
    if (typeof item !== "object" || item === null) return;
    const q = item as Record<string, unknown>;

    let tipo: QuestionType;
    try {
      tipo = normalizeQuestionType(
        String(q.type ?? q.tipo ?? "")
      );
    } catch {
      return;
    }
    if (counts[tipo] <= 0) return;

    const enunciado = pickString(q, "prompt", "enunciado", "question", "text");
    if (!enunciado) return;

    const rawChunkIds = q.chunkIds ?? q.chunk_ids;
    if (!Array.isArray(rawChunkIds)) return;
    const chunkIds = rawChunkIds.filter(
      (id): id is string => typeof id === "string" && validChunkIds.has(id)
    );
    if (chunkIds.length === 0) return;

    const explicacion = pickString(q, "explanation", "explicacion", "feedback");
    const conceptoRaw = pickString(q, "concept", "concepto").trim();
    const concepto = conceptoRaw ? conceptoRaw : null;

    const rawAnswer = q.answer ?? q.respuesta_correcta ?? q.correctAnswer;
    if (rawAnswer === undefined || rawAnswer === null || rawAnswer === "") return;

    if (tipo === "mcq") {
      const rawOptions = q.options ?? q.opciones;
      if (!Array.isArray(rawOptions)) return;
      const opciones = rawOptions
        .map((o) => (typeof o === "string" ? o.trim() : String(o ?? "").trim()))
        .filter(Boolean);
      if (opciones.length < 2) return;
      // Canonicalize the answer to the exact option text when it matches.
      const answerNorm = normalizeAnswer(rawAnswer);
      const match = opciones.find((o) => normalizeAnswer(o) === answerNorm);
      const answerText =
        match ??
        (typeof rawAnswer === "string" && /^[a-dA-D]$/.test(rawAnswer.trim())
          ? opciones[rawAnswer.trim().toUpperCase().charCodeAt(0) - 65]
          : undefined);
      if (!answerText) return;
      accepted.push({
        tipo,
        enunciado,
        opciones,
        respuestaCorrecta: answerText,
        aceptadas: null,
        explicacion,
        concepto,
        chunkIds,
        index,
      });
      return;
    }

    if (tipo === "vf") {
      const answerBool = toBooleanAnswer(rawAnswer);
      if (answerBool === undefined) return;
      accepted.push({
        tipo,
        enunciado,
        opciones: null,
        respuestaCorrecta: answerBool,
        aceptadas: null,
        explicacion,
        concepto,
        chunkIds,
        index,
      });
      return;
    }

    // fill
    const answerText = typeof rawAnswer === "string" ? rawAnswer.trim() : String(rawAnswer).trim();
    if (!answerText) return;
    const rawAccepted = q.accepted ?? q.aceptadas;
    const aceptadas: string[] = Array.isArray(rawAccepted)
      ? rawAccepted.map((a) => String(a).trim()).filter(Boolean)
      : [];
    if (!aceptadas.some((a) => normalizeAnswer(a) === normalizeAnswer(answerText))) {
      aceptadas.unshift(answerText);
    }
    accepted.push({
      tipo,
      enunciado,
      opciones: null,
      respuestaCorrecta: answerText,
      aceptadas,
      explicacion,
      concepto,
      chunkIds,
      index,
    });
  });

  // Cap per type at the requested count, preserving original order.
  const perType: Record<QuestionType, number> = { mcq: 0, vf: 0, fill: 0 };
  const kept: ValidatedQuestion[] = [];
  for (const q of accepted) {
    if (perType[q.tipo] >= counts[q.tipo]) continue;
    perType[q.tipo]++;
    kept.push(q);
  }
  kept.sort((a, b) => a.index - b.index);
  return kept;
}

/**
 * Generate and persist a quiz synchronously (MVP). The quiz row is created
 * in estado `generando` first and flipped to `listo` (or `error`) at the end.
 *
 * @throws when there are no source chunks, the provider fails, or inputs are
 * invalid. A quiz with 0 valid questions is still persisted (estado `error`)
 * and returned with `got: 0` so the UI can explain the material is insufficient.
 */
export async function generateQuiz(
  supabase: Db,
  aiClient: AiClient,
  input: GenerateQuizInput
): Promise<GenerateQuizResult> {
  if (!input.materiaId) throw new Error("generateQuiz: materiaId is required.");
  if (!input.userId) throw new Error("generateQuiz: userId is required.");

  const locale = normalizeLocale(input.locale);
  const dificultad = normalizeDificultad(input.dificultad);
  const focus = input.focus?.trim() ? input.focus.trim() : null;

  const { counts } = normalizeQuizCounts({
    counts: input.counts,
    tipos: input.tipos,
    cantidadPorTipo: input.cantidadPorTipo,
  });
  const requested = counts.mcq + counts.vf + counts.fill;
  if (requested <= 0) {
    throw new Error("generateQuiz: at least one question type with count > 0 is required.");
  }

  const fuenteIds = (input.fuenteIds ?? []).filter((id) => UUID_RE.test(id));
  const temaIds = (input.temaIds ?? []).filter((id) => UUID_RE.test(id));

  const chunks = focus
    ? await fetchFocusChunks(supabase, aiClient, { ...input, focus, materiaId: input.materiaId })
    : await fetchSampledChunks(supabase, input.materiaId, fuenteIds, temaIds);

  if (chunks.length === 0) {
    throw new Error(
      "generateQuiz: no source chunks found for the selected materia/fuentes/temas; ingest material first."
    );
  }

  const config: QuizConfig = {
    tipos: QUESTION_TYPES.filter((t) => counts[t] > 0),
    cantidad_por_tipo: { ...counts },
    dificultad,
    ...(focus ? { focus } : {}),
  };

  const effectiveFuenteIds =
    fuenteIds.length > 0 ? fuenteIds : [...new Set(chunks.map((c) => c.fuente_id))];
  const effectiveTemaIds =
    temaIds.length > 0
      ? temaIds
      : [...new Set(chunks.map((c) => c.tema_id).filter((t): t is string => !!t))];

  const titulo =
    input.titulo?.trim() ||
    (focus ? focus.slice(0, 80) : locale === "es" ? "Quiz" : "Quiz");

  const { data: quiz, error: quizError } = await supabase
    .from("quizzes")
    .insert({
      user_id: input.userId,
      materia_id: input.materiaId,
      titulo,
      dificultad,
      idioma: locale,
      prompt_foco: focus,
      config,
      fuente_ids: effectiveFuenteIds,
      tema_ids: effectiveTemaIds,
      estado: "generando",
      error_generacion: null,
    })
    .select("id")
    .single();
  if (quizError || !quiz) {
    throw new Error(
      `generateQuiz: failed to create quiz row: ${quizError?.message ?? "no row returned"}`
    );
  }
  const quizId = quiz.id;

  const markQuizError = async (message: string) => {
    await supabase
      .from("quizzes")
      .update({ estado: "error", error_generacion: message.slice(0, 500) })
      .eq("id", quizId);
  };

  let rawQuestions: unknown;
  try {
    const { system, user } = buildPrompt(chunks, counts, dificultad, focus, locale);
    const model = input.modeloChat?.trim() || undefined;
    rawQuestions = await aiClient.chatJson<unknown>(
      [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      model
        ? { model, temperature: 0.2, maxTokens: 4096, timeoutMs: 45000 }
        : { temperature: 0.2, maxTokens: 4096, timeoutMs: 45000 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await markQuizError(message);
    throw error;
  }

  const validChunkIds = new Set(chunks.map((c) => c.id));
  const questions = validateQuestions(rawQuestions, validChunkIds, counts);

  const gotByType: QuizCounts = { mcq: 0, vf: 0, fill: 0 };
  for (const q of questions) gotByType[q.tipo]++;

  if (questions.length === 0) {
    await markQuizError(
      "The selected material does not support any grounded question (no valid cited questions were returned)."
    );
    return {
      quizId,
      questionCount: 0,
      requested,
      got: 0,
      requestedByType: counts,
      gotByType,
    };
  }

  const { error: preguntasError } = await supabase.from("preguntas").insert(
    questions.map((q, i) => ({
      quiz_id: quizId,
      user_id: input.userId,
      tipo: q.tipo as PreguntaTipo,
      enunciado: q.enunciado,
      opciones: q.opciones,
      respuesta_correcta: q.respuestaCorrecta,
      aceptadas: q.aceptadas,
      explicacion: q.explicacion || null,
      concepto: q.concepto,
      chunk_ids: q.chunkIds,
      orden: i,
    }))
  );
  if (preguntasError) {
    await markQuizError(`Failed to save questions: ${preguntasError.message}`);
    throw new Error(`generateQuiz: failed to insert preguntas: ${preguntasError.message}`);
  }

  const { error: readyError } = await supabase
    .from("quizzes")
    .update({ estado: "listo", error_generacion: null })
    .eq("id", quizId);
  if (readyError) {
    throw new Error(`generateQuiz: failed to mark quiz as listo: ${readyError.message}`);
  }

  return {
    quizId,
    questionCount: questions.length,
    requested,
    got: questions.length,
    requestedByType: counts,
    gotByType,
  };
}
