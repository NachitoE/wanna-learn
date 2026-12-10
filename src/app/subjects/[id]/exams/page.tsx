"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { useSubjects } from "@/lib/store";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";
import type { Locale } from "@/i18n/dictionaries";

/**
 * Exam-review page for one subject: lists the subject's `examen` sources,
 * runs POST /api/exams/analyze per source and renders the resulting items
 * editable (pregunta / respuestaUsuario / respuestaCorrecta / concepto /
 * temaTitulo / esCorrecta) until POST /api/exams/[id]/confirm persists them.
 * Deep links via `?analysisId=` load the stored analysis with
 * GET /api/exams/[id]. No list-analyses endpoint exists, so restored
 * analyses only come from that query param.
 */

// Labels with no dictionary key yet (dictionaries.ts is owned elsewhere):
// tiny local bilingual map keyed by the active locale.
const L = {
  analyze: { en: "Analyze", es: "Analizar" },
  analyzing: { en: "Analyzing…", es: "Analizando…" },
  reviewTitle: { en: "Review analysis", es: "Revisar análisis" },
  reviewSubtitle: {
    en: "Check and fix the extracted items before confirming. Only confirmed wrong answers feed your error patterns.",
    es: "Revisá y corregí los ítems extraídos antes de confirmar. Solo las respuestas incorrectas confirmadas alimentan tus patrones de error.",
  },
  question: { en: "Question", es: "Pregunta" },
  topic: { en: "Topic", es: "Tema" },
  verdict: { en: "Correct?", es: "¿Correcta?" },
  unknown: { en: "Unknown", es: "No sé" },
  pending: { en: "Pending review", es: "Pendiente de revisión" },
  confirmed: { en: "Confirmed", es: "Confirmado" },
  confirm: { en: "Confirm analysis", es: "Confirmar análisis" },
  confirming: { en: "Confirming…", es: "Confirmando…" },
  errorsCreated: { en: "Error patterns created", es: "Patrones de error creados" },
  noItems: {
    en: "This analysis has no items to review.",
    es: "Este análisis no tiene ítems para revisar.",
  },
  subjectNotFound: { en: "Subject not found.", es: "Materia no encontrada." },
  analysisNotFound: {
    en: "Exam analysis not found.",
    es: "Análisis de examen no encontrado.",
  },
  loadFailed: {
    en: "Could not load this analysis.",
    es: "No se pudo cargar este análisis.",
  },
  analyzeFailed: {
    en: "Exam analysis failed. Please try again.",
    es: "El análisis del examen falló. Probá de nuevo.",
  },
  confirmFailed: {
    en: "Could not confirm this analysis. Please try again.",
    es: "No se pudo confirmar este análisis. Probá de nuevo.",
  },
  alreadyConfirmed: {
    en: "This analysis was already confirmed.",
    es: "Este análisis ya estaba confirmado.",
  },
  invalidItems: {
    en: "Complete the question and the correct answer for every item before confirming.",
    es: "Completá la pregunta y la respuesta correcta de todos los ítems antes de confirmar.",
  },
} as const;

type LabKey = keyof typeof L;

interface EditableItem {
  pregunta: string;
  respuestaUsuario: string;
  respuestaCorrecta: string;
  concepto: string;
  temaTitulo: string;
  esCorrecta: boolean | null;
}

interface AnalysisState {
  id: string;
  fuenteId: string | null;
  estado: string;
  items: EditableItem[];
}

interface ExamApiError {
  kind: "login" | "ai" | "generic" | "notfound" | "already";
  message?: string;
}

const INPUT_CLS =
  "w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900 disabled:opacity-60";
const LABEL_CLS = "block text-xs font-medium text-zinc-500";
const PRIMARY_BTN =
  "rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300";
const GHOST_BTN =
  "rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-700 dark:hover:bg-zinc-900";

function textOrEmpty(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}

function parseEsCorrecta(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (["true", "verdadero", "correct", "correcto", "yes", "si", "sí", "1"].includes(normalized)) {
    return true;
  }
  if (["false", "falso", "incorrect", "incorrecto", "no", "0"].includes(normalized)) {
    return false;
  }
  return null;
}

/** Defensively parse stored/returned items (array, or `{items}` envelope). */
function parseItems(raw: unknown): EditableItem[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown })?.items)
      ? ((raw as { items: unknown[] }).items)
      : [];
  const out: EditableItem[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const rec = entry as Record<string, unknown>;
    const pregunta = textOrEmpty(
      rec.pregunta ?? rec.question ?? rec.enunciado ?? rec.prompt,
    );
    const respuestaCorrecta = textOrEmpty(
      rec.respuestaCorrecta ?? rec.correctAnswer ?? rec.answer,
    );
    if (!pregunta.trim() || !respuestaCorrecta.trim()) continue;
    out.push({
      pregunta,
      respuestaUsuario: textOrEmpty(
        rec.respuestaUsuario ?? rec.userAnswer ?? rec.respuesta,
      ),
      respuestaCorrecta,
      concepto: textOrEmpty(rec.concepto ?? rec.concept),
      temaTitulo: textOrEmpty(rec.temaTitulo ?? rec.tema ?? rec.topic),
      esCorrecta: parseEsCorrecta(rec.esCorrecta ?? rec.correct ?? rec.isCorrect),
    });
  }
  return out;
}

/** Payload shape expected by POST /api/exams/[id]/confirm (empty -> null). */
function toPayload(items: EditableItem[]) {
  const blank = (value: string): string | null => {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };
  return items.map((item) => ({
    pregunta: item.pregunta.trim(),
    respuestaUsuario: blank(item.respuestaUsuario),
    respuestaCorrecta: item.respuestaCorrecta.trim(),
    esCorrecta: item.esCorrecta,
    concepto: blank(item.concepto),
    temaTitulo: blank(item.temaTitulo),
  }));
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const data: unknown = await res.json();
    return typeof data === "object" && data !== null && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function errorFromStatus(
  status: number,
  data: Record<string, unknown>,
): ExamApiError {
  if (status === 401) return { kind: "login" };
  if (status === 503) return { kind: "ai" };
  if (status === 404) return { kind: "notfound" };
  if (status === 409) return { kind: "already" };
  return {
    kind: "generic",
    message: typeof data.error === "string" ? data.error : undefined,
  };
}

export default function SubjectExamsPage() {
  return (
    <Suspense fallback={null}>
      <SubjectExamsPageInner />
    </Suspense>
  );
}

function SubjectExamsPageInner() {
  const { t, locale } = useLocale();
  const lab = (key: LabKey): string => L[key][locale as Locale];
  const params = useParams<{ id: string }>();
  const subjectId = params.id;
  const searchParams = useSearchParams();
  const analysisIdParam = searchParams.get("analysisId");
  const router = useRouter();
  const { subjects } = useSubjects();

  const subject = subjects.find((s) => s.id === subjectId) ?? null;

  const examSources = useMemo(
    () =>
      subject
        ? subject.topics.flatMap((topic) =>
            topic.sources
              .filter((source) => source.kind === "exam")
              .map((source) => ({ ...source, topicTitle: topic.title })),
          )
        : [],
    [subject],
  );

  // useSubjects exposes no loading flag; mirror Home's auth gate so the
  // "not found" state is not flashed while the remote store is loading.
  const [storeReady, setStoreReady] = useState(!isSupabaseConfigured);
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let cancelled = false;
    createClient()
      .auth.getSession()
      .then(() => {
        if (!cancelled) setStoreReady(true);
      })
      .catch(() => {
        if (!cancelled) setStoreReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const [analysis, setAnalysis] = useState<AnalysisState | null>(null);
  const [origItems, setOrigItems] = useState<EditableItem[]>([]);
  const [analyzingId, setAnalyzingId] = useState<string | null>(null);
  const [analyzeErrors, setAnalyzeErrors] = useState<Record<string, ExamApiError>>({});
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState<ExamApiError | null>(null);
  const [confirmResult, setConfirmResult] = useState<number | null>(null);
  const [loadingAnalysis, setLoadingAnalysis] = useState(false);
  const [analysisError, setAnalysisError] = useState<ExamApiError | null>(null);
  const loadedAnalysisRef = useRef<string | null>(null);
  const reviewRef = useRef<HTMLElement | null>(null);

  // Deep link: ?analysisId=... loads the stored analysis (GET /api/exams/[id]).
  useEffect(() => {
    if (!analysisIdParam || loadedAnalysisRef.current === analysisIdParam) return;
    loadedAnalysisRef.current = analysisIdParam;
    let cancelled = false;
    setLoadingAnalysis(true);
    setAnalysisError(null);
    void (async () => {
      try {
        const res = await fetch(`/api/exams/${analysisIdParam}`);
        const data = await readJson(res);
        if (cancelled) return;
        const row = data.analysis as Record<string, unknown> | undefined;
        if (!res.ok || !row) {
          setAnalysisError(errorFromStatus(res.status, data));
          return;
        }
        const items = parseItems(row.items);
        setAnalysis({
          id: typeof row.id === "string" ? row.id : analysisIdParam,
          fuenteId: typeof row.fuente_id === "string" ? row.fuente_id : null,
          estado: typeof row.estado === "string" ? row.estado : "pendiente",
          items,
        });
        setOrigItems(items);
        setConfirmResult(null);
        setConfirmError(null);
      } catch {
        if (!cancelled) setAnalysisError({ kind: "generic" });
      } finally {
        if (!cancelled) setLoadingAnalysis(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [analysisIdParam]);

  const confirmed = analysis?.estado === "confirmado";
  const editingDisabled = !analysis || confirmed || confirming;
  const hasInvalidItems = (analysis?.items ?? []).some(
    (item) => !item.pregunta.trim() || !item.respuestaCorrecta.trim(),
  );
  const dirty =
    analysis !== null &&
    JSON.stringify(analysis.items) !== JSON.stringify(origItems);

  const updateItem = (index: number, patch: Partial<EditableItem>) => {
    setAnalysis((current) =>
      current
        ? {
            ...current,
            items: current.items.map((item, i) =>
              i === index ? { ...item, ...patch } : item,
            ),
          }
        : current,
    );
  };

  const analyze = async (fuenteId: string) => {
    if (analyzingId) return;
    setAnalyzingId(fuenteId);
    setAnalyzeErrors((prev) => {
      const next = { ...prev };
      delete next[fuenteId];
      return next;
    });
    try {
      const res = await fetch("/api/exams/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fuenteId, locale }),
      });
      const data = await readJson(res);
      if (!res.ok || typeof data.analysisId !== "string" || !Array.isArray(data.items)) {
        setAnalyzeErrors((prev) => ({
          ...prev,
          [fuenteId]: errorFromStatus(res.status, data),
        }));
        return;
      }
      const items = parseItems(data.items);
      loadedAnalysisRef.current = data.analysisId;
      setAnalysis({
        id: data.analysisId,
        fuenteId,
        estado: typeof data.estado === "string" ? data.estado : "pendiente",
        items,
      });
      setOrigItems(items);
      setConfirmResult(null);
      setConfirmError(null);
      setAnalysisError(null);
      router.replace(
        `/subjects/${subjectId}/exams?analysisId=${data.analysisId}`,
        { scroll: false },
      );
      requestAnimationFrame(() =>
        reviewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
    } catch {
      setAnalyzeErrors((prev) => ({
        ...prev,
        [fuenteId]: { kind: "generic" } satisfies ExamApiError,
      }));
    } finally {
      setAnalyzingId(null);
    }
  };

  const confirm = async () => {
    if (!analysis || confirmed || confirming || hasInvalidItems) return;
    setConfirming(true);
    setConfirmError(null);
    const payload = toPayload(analysis.items);
    try {
      const res = await fetch(`/api/exams/${analysis.id}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: payload }),
      });
      const data = await readJson(res);
      if (res.status === 409) {
        setAnalysis((current) =>
          current ? { ...current, estado: "confirmado" } : current,
        );
        setConfirmError({ kind: "already" });
        return;
      }
      if (!res.ok) {
        setConfirmError(errorFromStatus(res.status, data));
        return;
      }
      setAnalysis((current) =>
        current ? { ...current, estado: "confirmado" } : current,
      );
      setOrigItems(analysis.items);
      setConfirmResult(
        typeof data.erroresCreados === "number"
          ? data.erroresCreados
          : payload.filter((item) => item.esCorrecta === false).length,
      );
    } catch {
      setConfirmError({ kind: "generic" });
    } finally {
      setConfirming(false);
    }
  };

  const cancelEdits = () => {
    if (!analysis || confirmed) return;
    setAnalysis((current) =>
      current ? { ...current, items: origItems } : current,
    );
    setConfirmError(null);
  };

  const renderApiError = (error: ExamApiError, genericKey: LabKey) => (
    <div
      role="alert"
      className="mt-3 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
    >
      {error.kind === "login" && (
        <>
          <p>{t.loginRequired}</p>
          <Link href="/login" className="mt-1 inline-block font-medium underline">
            {t.login}
          </Link>
        </>
      )}
      {error.kind === "ai" && (
        <>
          <p>{t.quizGenAiNotConfigured}</p>
          <Link href="/settings" className="mt-1 inline-block font-medium underline">
            {t.settings}
          </Link>
        </>
      )}
      {error.kind === "notfound" && <p>{lab("analysisNotFound")}</p>}
      {error.kind === "already" && <p>{lab("alreadyConfirmed")}</p>}
      {error.kind === "generic" && <p>{error.message ?? lab(genericKey)}</p>}
    </div>
  );

  if (!subject && !storeReady && !analysisIdParam && !analysis) {
    return (
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">
        <p className="text-sm text-zinc-500">{t.loading}</p>
      </main>
    );
  }

  if (!subject && storeReady && !analysisIdParam && !analysis) {
    return (
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-10 text-center">
        <h1 className="text-2xl font-bold">{lab("subjectNotFound")}</h1>
        <Link
          href="/"
          className="mt-8 inline-block rounded-md bg-zinc-900 px-5 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
        >
          {t.subjects}
        </Link>
      </main>
    );
  }

  const analysisSourceTitle = analysis?.fuenteId
    ? (examSources.find((source) => source.id === analysis.fuenteId)?.title ??
      null)
    : null;

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">
      <Link
        href={`/subjects/${subjectId}`}
        className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
      >
        ← {subject?.name ?? t.subjects}
      </Link>
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-2xl font-bold tracking-tight">{t.examsSection}</h1>
        <Link
          href={`/subjects/${subjectId}/patterns`}
          className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400"
        >
          {t.patterns}
        </Link>
      </div>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
        {lab("reviewSubtitle")}
      </p>

      {subject && (
        <section className="mt-8">
          <h2 className="text-lg font-semibold">
            {t.sourceExam} · {t.sources}
          </h2>
          {examSources.length === 0 ? (
            <p className="mt-4 text-sm text-zinc-500">{t.noSourcesYet}</p>
          ) : (
            <div className="mt-4 space-y-3">
              {examSources.map((source) => {
                const sourceError = analyzeErrors[source.id];
                const busy = analyzingId === source.id;
                return (
                  <article
                    key={source.id}
                    className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h3 className="font-semibold">{source.title}</h3>
                        <p className="mt-1 text-xs text-zinc-500">
                          {source.topicTitle} · {t.sourceExam} ·{" "}
                          {source.status === "ready" ? t.ready : t.processing}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void analyze(source.id)}
                        disabled={analyzingId !== null}
                        className={PRIMARY_BTN}
                      >
                        {busy ? lab("analyzing") : lab("analyze")}
                      </button>
                    </div>
                    {sourceError &&
                      renderApiError(sourceError, "analyzeFailed")}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {(loadingAnalysis || analysisError || analysis) && (
        <section
          ref={reviewRef}
          className="mt-10 scroll-mt-6 border-t border-zinc-200 pt-8 dark:border-zinc-800"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-semibold">{lab("reviewTitle")}</h2>
            {analysisSourceTitle && (
              <span className="text-sm text-zinc-500">· {analysisSourceTitle}</span>
            )}
            {analysis && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                  confirmed
                    ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                    : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200"
                }`}
              >
                {confirmed
                  ? lab("confirmed")
                  : analysis.estado === "pendiente"
                    ? lab("pending")
                    : analysis.estado}
              </span>
            )}
          </div>

          {loadingAnalysis && (
            <p className="mt-4 text-sm text-zinc-500">{t.loading}</p>
          )}
          {analysisError && renderApiError(analysisError, "loadFailed")}

          {analysis && (
            <>
              {analysis.items.length === 0 ? (
                <p className="mt-4 text-sm text-zinc-500">{lab("noItems")}</p>
              ) : (
                <div className="mt-4 space-y-4">
                  {analysis.items.map((item, i) => (
                    <article
                      key={i}
                      className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
                    >
                      <p className="text-xs text-zinc-500">
                        {t.progress} {i + 1} {t.of} {analysis.items.length}
                        {item.esCorrecta === true && (
                          <span className="ml-2 font-semibold text-emerald-600 dark:text-emerald-400">
                            {t.correct}
                          </span>
                        )}
                        {item.esCorrecta === false && (
                          <span className="ml-2 font-semibold text-red-600 dark:text-red-400">
                            {t.incorrect}
                          </span>
                        )}
                      </p>
                      <div className="mt-3 grid gap-3 sm:grid-cols-2">
                        <div className="sm:col-span-2">
                          <label htmlFor={`item-${i}-pregunta`} className={LABEL_CLS}>
                            {lab("question")}
                          </label>
                          <textarea
                            id={`item-${i}-pregunta`}
                            rows={2}
                            value={item.pregunta}
                            disabled={editingDisabled}
                            onChange={(e) =>
                              updateItem(i, { pregunta: e.target.value })
                            }
                            className={`${INPUT_CLS} mt-1`}
                          />
                        </div>
                        <div>
                          <label htmlFor={`item-${i}-user`} className={LABEL_CLS}>
                            {t.yourAnswer}
                          </label>
                          <textarea
                            id={`item-${i}-user`}
                            rows={2}
                            value={item.respuestaUsuario}
                            disabled={editingDisabled}
                            onChange={(e) =>
                              updateItem(i, { respuestaUsuario: e.target.value })
                            }
                            className={`${INPUT_CLS} mt-1`}
                          />
                        </div>
                        <div>
                          <label htmlFor={`item-${i}-correct`} className={LABEL_CLS}>
                            {t.correctAnswer}
                          </label>
                          <textarea
                            id={`item-${i}-correct`}
                            rows={2}
                            value={item.respuestaCorrecta}
                            disabled={editingDisabled}
                            onChange={(e) =>
                              updateItem(i, { respuestaCorrecta: e.target.value })
                            }
                            className={`${INPUT_CLS} mt-1`}
                          />
                        </div>
                        <div>
                          <label htmlFor={`item-${i}-concept`} className={LABEL_CLS}>
                            {t.concept}
                          </label>
                          <input
                            id={`item-${i}-concept`}
                            type="text"
                            value={item.concepto}
                            disabled={editingDisabled}
                            onChange={(e) =>
                              updateItem(i, { concepto: e.target.value })
                            }
                            className={`${INPUT_CLS} mt-1`}
                          />
                        </div>
                        <div>
                          <label htmlFor={`item-${i}-topic`} className={LABEL_CLS}>
                            {lab("topic")}
                          </label>
                          <input
                            id={`item-${i}-topic`}
                            type="text"
                            value={item.temaTitulo}
                            disabled={editingDisabled}
                            onChange={(e) =>
                              updateItem(i, { temaTitulo: e.target.value })
                            }
                            className={`${INPUT_CLS} mt-1`}
                          />
                        </div>
                        <div>
                          <label htmlFor={`item-${i}-verdict`} className={LABEL_CLS}>
                            {lab("verdict")}
                          </label>
                          <select
                            id={`item-${i}-verdict`}
                            value={
                              item.esCorrecta === true
                                ? "true"
                                : item.esCorrecta === false
                                  ? "false"
                                  : "unknown"
                            }
                            disabled={editingDisabled}
                            onChange={(e) =>
                              updateItem(i, {
                                esCorrecta:
                                  e.target.value === "true"
                                    ? true
                                    : e.target.value === "false"
                                      ? false
                                      : null,
                              })
                            }
                            className={`${INPUT_CLS} mt-1`}
                          >
                            <option value="true">{t.trueLabel}</option>
                            <option value="false">{t.falseLabel}</option>
                            <option value="unknown">{lab("unknown")}</option>
                          </select>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}

              {confirmError && renderApiError(confirmError, "confirmFailed")}

              {confirmed ? (
                confirmResult !== null && (
                  <p className="mt-6 rounded-md border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200">
                    {lab("confirmed")} · {lab("errorsCreated")}: {confirmResult}
                  </p>
                )
              ) : (
                <>
                  {hasInvalidItems && (
                    <p className="mt-4 text-sm text-red-600 dark:text-red-400">
                      {lab("invalidItems")}
                    </p>
                  )}
                  <div className="mt-6 flex flex-wrap gap-3">
                    <button
                      type="button"
                      onClick={cancelEdits}
                      disabled={!dirty || confirming}
                      className={GHOST_BTN}
                    >
                      {t.cancel}
                    </button>
                    <button
                      type="button"
                      onClick={() => void confirm()}
                      disabled={
                        confirming ||
                        analysis.items.length === 0 ||
                        hasInvalidItems
                      }
                      className={PRIMARY_BTN}
                    >
                      {confirming ? lab("confirming") : lab("confirm")}
                    </button>
                  </div>
                </>
              )}
            </>
          )}
        </section>
      )}
    </main>
  );
}
