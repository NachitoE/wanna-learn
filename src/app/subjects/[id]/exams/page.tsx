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

/** Exam entity vs attempt hierarchy: an exam is the entity (e.g. a
 *  midterm); attempts are the files sat for it. Internally an attempt
 *  source belongs to an exam via its `examen/<slug>` tag — users only
 *  see exam names and numbered attempts, never the raw tag. */
const EXAM_TAG_PREFIX = "examen/";
/** Exam paper (consigna) marker: the paper attached to an exam entity.
 *  A paper is NEVER an attempt and is never numbered/analyzed as one. */
const EXAM_PAPER_TAG = "rol/consigna";

function hasExamPaperTag(tags: readonly string[] | undefined): boolean {
  return (tags ?? []).some((tag) => tag.toLowerCase() === EXAM_PAPER_TAG);
}

/** Paper vs attempt, defensive across the store's `attempt` kind:
 *  kind `exam` WITH `rol/consigna` is the paper; kind `attempt`
 *  (or legacy kind `exam`) WITHOUT the tag is an attempt. The tag wins
 *  over kind so a paper can never surface as a numbered attempt. */
function isExamPaperSource(source: { kind: string; tags?: string[] }): boolean {
  const kind = source.kind as string;
  return (kind === "exam" || kind === "attempt") && hasExamPaperTag(source.tags);
}

function isExamAttemptSource(source: { kind: string; tags?: string[] }): boolean {
  const kind = source.kind as string;
  return (kind === "attempt" || kind === "exam") && !hasExamPaperTag(source.tags);
}

function slugifyExamName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function examSlugFromTags(tags: readonly string[] | undefined): string | null {
  const tag = (tags ?? []).find((t) => t.toLowerCase().startsWith(EXAM_TAG_PREFIX));
  if (!tag) return null;
  const slug = tag.slice(EXAM_TAG_PREFIX.length).trim().toLowerCase();
  return slug || null;
}

function prettifyExamSlug(slug: string): string {
  const spaced = slug.replace(/-/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : spaced;
}

/** Destination tipo for "Not an exam attempt": an image-looking title
 *  goes to Imagen, everything else to PDF. The server strips any
 *  `examen/*` tags in the same PATCH when no tags are sent. */
function tipoForNotAnExamAttempt(title: string | undefined): "pdf" | "imagen" {
  return /\.(png|jpe?g|webp)$/i.test((title ?? "").trim()) ? "imagen" : "pdf";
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
  const { subjects, refreshSubjects } = useSubjects();

  const subject = subjects.find((s) => s.id === subjectId) ?? null;

  const examSources = useMemo(
    () =>
      subject
        ? subject.topics.flatMap((topic) =>
            topic.sources
              .filter((source) => isExamPaperSource(source) || isExamAttemptSource(source))
              .map((source) => ({ ...source, topicTitle: topic.title })),
          )
        : [],
    [subject],
  );

  // Local tag overrides after an assign/remove PATCH: regroup instantly
  // from local state, then the store refresh reconciles with the DB.
  const [tagOverrides, setTagOverrides] = useState<Record<string, string[]>>({});
  // Ids reclassified out of `examen` (PATCH tipo ok): hidden locally at
  // once, then the store refresh reconciles their new kind from the DB.
  const [reclassifiedIds, setReclassifiedIds] = useState<Set<string>>(new Set());
  const [assignNames, setAssignNames] = useState<Record<string, string>>({});
  const [groupBusyId, setGroupBusyId] = useState<string | null>(null);
  const [groupErrors, setGroupErrors] = useState<Record<string, string>>({});

  const effectiveExamSources = useMemo(
    () =>
      examSources
        .filter((source) => !reclassifiedIds.has(source.id))
        .map((source) =>
          tagOverrides[source.id] ? { ...source, tags: tagOverrides[source.id] } : source,
        ),
    [examSources, tagOverrides, reclassifiedIds],
  );

  const existingExamSlugs = useMemo(
    () =>
      [
        ...new Set(
          effectiveExamSources.flatMap((source) => {
            const slug = examSlugFromTags(source.tags);
            return slug ? [slug] : [];
          }),
        ),
      ].sort(),
    [effectiveExamSources],
  );

  // Exams first (entities): each group shows its paper (`rol/consigna`,
  // unnumbered, no analyze action) in the header, then its attempts
  // numbered in store order below; unassigned last.
  const examGroups = useMemo(() => {
    const bySlug = new Map<string | null, typeof effectiveExamSources>();
    for (const source of effectiveExamSources) {
      const slug = examSlugFromTags(source.tags);
      const list = bySlug.get(slug) ?? [];
      list.push(source);
      bySlug.set(slug, list);
    }
    const split = (slug: string | null, sources: typeof effectiveExamSources) => ({
      slug,
      papers: sources.filter(isExamPaperSource),
      attempts: sources.filter(isExamAttemptSource),
    });
    const named = [...bySlug.entries()]
      .filter(([slug]) => slug !== null)
      .sort(([a], [b]) => (a as string).localeCompare(b as string));
    const groups = named.map(([slug, sources]) => split(slug, sources));
    const unassigned = bySlug.get(null);
    if (unassigned) groups.push(split(null, unassigned));
    return groups;
  }, [effectiveExamSources]);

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

  // Assign/remove an attempt's exam via PATCH tags (tema/kind untouched).
  // On success the local override regroups the attempt immediately and a
  // store refresh reconciles with the DB; on failure the attempt stays
  // put and a plain error shows on its card.
  const patchAttemptTags = async (
    source: { id: string; tags?: string[] },
    nextTags: string[],
  ) => {
    setGroupBusyId(source.id);
    setGroupErrors((prev) => {
      const next = { ...prev };
      delete next[source.id];
      return next;
    });
    try {
      const res = await fetch(`/api/sources/${source.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: nextTags }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setTagOverrides((prev) => ({ ...prev, [source.id]: nextTags }));
      void refreshSubjects().catch(() => undefined);
    } catch {
      setGroupErrors((prev) => ({ ...prev, [source.id]: t.examAssignFailed }));
    } finally {
      setGroupBusyId(null);
    }
  };

  const assignAttemptToExam = (source: { id: string; tags?: string[] }) => {
    const slug = slugifyExamName(assignNames[source.id] ?? "");
    if (!slug || groupBusyId) return;
    const current = (source.tags ?? []).filter(
      (tag) => !tag.toLowerCase().startsWith(EXAM_TAG_PREFIX),
    );
    setAssignNames((prev) => ({ ...prev, [source.id]: "" }));
    void patchAttemptTags(source, [...current, `${EXAM_TAG_PREFIX}${slug}`]);
  };

  // "Not an exam attempt": truly reclassify the fuente out of `examen`
  // (PATCH {tipo} only — the server strips `examen/*` tags in the same
  // update when no tags are sent), so it lands in PDFs/Media instead of
  // lingering as an unassigned exam attempt. Destination follows the
  // title extension: image -> `imagen`, otherwise `pdf`.
  const reclassifyNotAttempt = async (source: {
    id: string;
    title?: string;
    tags?: string[];
    kind?: string;
  }) => {
    // Papers are not attempts to reclassify here (their action is
    // hidden in the UI; this guards any stray call too).
    if (source.kind !== undefined && isExamPaperSource({ kind: source.kind, tags: source.tags })) {
      return;
    }
    if (hasExamPaperTag(source.tags)) return;
    if (groupBusyId) return;
    setGroupBusyId(source.id);
    setGroupErrors((prev) => {
      const next = { ...prev };
      delete next[source.id];
      return next;
    });
    try {
      const res = await fetch(`/api/sources/${source.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tipo: tipoForNotAnExamAttempt(source.title) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setReclassifiedIds((prev) => new Set(prev).add(source.id));
      setTagOverrides((prev) => {
        if (!prev[source.id]) return prev;
        const next = { ...prev };
        delete next[source.id];
        return next;
      });
      await refreshSubjects().catch(() => undefined);
    } catch {
      setGroupErrors((prev) => ({ ...prev, [source.id]: t.reclassifyFailed }));
    } finally {
      setGroupBusyId(null);
    }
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
            {t.examsSection}: {t.attemptsLabel}
          </h2>
          <datalist id="exam-name-options">
            {existingExamSlugs.map((slug) => (
              <option key={slug} value={slug}>
                {prettifyExamSlug(slug)}
              </option>
            ))}
          </datalist>
          {effectiveExamSources.length === 0 ? (
            <p className="mt-4 text-sm text-zinc-500">{t.noSourcesYet}</p>
          ) : (
            examGroups.map((group) => (
              <div key={group.slug ?? "__unassigned"} className="mt-6">
                <div className="flex flex-wrap items-baseline gap-2">
                  <h3 className="text-base font-semibold">
                    {group.slug ? prettifyExamSlug(group.slug) : t.unassignedExam}
                  </h3>
                  <span className="rounded-full bg-zinc-200/70 px-2 py-0.5 text-xs font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                    {t.attemptsCount.replace("{count}", String(group.attempts.length))}
                  </span>
                </div>
                {group.papers.length > 0 && (
                  <div className="mt-3 space-y-2">
                    {group.papers.map((paper) => (
                      <article
                        key={paper.id}
                        className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4 dark:border-zinc-800 dark:bg-zinc-900/40"
                      >
                        <div>
                          <p className="flex flex-wrap items-center gap-2">
                            <span className="rounded-full bg-zinc-900 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-white dark:bg-zinc-100 dark:text-zinc-900">
                              {t.examPaper}
                            </span>
                            <span className="font-semibold">{paper.title}</span>
                          </p>
                          <p className="mt-1 text-xs text-zinc-500">
                            {paper.topicTitle} ·{" "}
                            {paper.status === "error"
                              ? t.errorStatus
                              : paper.status === "ready"
                                ? t.ready
                                : t.processing}
                          </p>
                        </div>
                        <Link
                          href={`/subjects/${subjectId}`}
                          className={GHOST_BTN}
                        >
                          {t.openWorkspace}
                        </Link>
                      </article>
                    ))}
                  </div>
                )}
                {group.attempts.length === 0 ? (
                  <p className="mt-3 text-sm text-zinc-500">{t.noAttemptsYet}</p>
                ) : (
                <div className="mt-3 space-y-3">
                  {group.attempts.map((source, attemptIndex) => {
                    const sourceError = analyzeErrors[source.id];
                    const busy = analyzingId === source.id;
                    const statusText =
                      source.status === "error"
                        ? t.errorStatus
                        : source.status === "ready"
                          ? t.ready
                          : t.processing;
                    return (
                      <article
                        key={source.id}
                        className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div>
                            <h4 className="font-semibold">{source.title}</h4>
                            <p className="mt-1 text-xs text-zinc-500">
                              {t.attemptNumber.replace(
                                "{n}",
                                String(attemptIndex + 1),
                              )}{" "}
                              · {source.topicTitle} · {t.attemptLabel} · {statusText}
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
                        {!group.slug && (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <label
                              className="sr-only"
                              htmlFor={`assign-exam-${source.id}`}
                            >
                              {t.assignExam}: {source.title}
                            </label>
                            <input
                              id={`assign-exam-${source.id}`}
                              type="text"
                              list="exam-name-options"
                              value={assignNames[source.id] ?? ""}
                              placeholder={t.examNewPlaceholder}
                              disabled={groupBusyId === source.id}
                              onChange={(e) =>
                                setAssignNames((prev) => ({
                                  ...prev,
                                  [source.id]: e.target.value,
                                }))
                              }
                              className="min-w-[10rem] flex-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-900"
                            />
                            <button
                              type="button"
                              onClick={() => assignAttemptToExam(source)}
                              disabled={
                                groupBusyId !== null ||
                                !slugifyExamName(assignNames[source.id] ?? "")
                              }
                              className={GHOST_BTN}
                            >
                              {t.assignExam}
                            </button>
                          </div>
                        )}
                        {group.slug && (
                          <div className="mt-3">
                            <button
                              type="button"
                              onClick={() => void reclassifyNotAttempt(source)}
                              disabled={groupBusyId !== null}
                              className={GHOST_BTN}
                            >
                              {t.notAnExamAttempt}
                            </button>
                          </div>
                        )}
                        {groupErrors[source.id] && (
                          <p
                            role="alert"
                            className="mt-2 text-sm text-red-600 dark:text-red-400"
                          >
                            {groupErrors[source.id]}
                          </p>
                        )}
                        {sourceError &&
                          renderApiError(sourceError, "analyzeFailed")}
                      </article>
                    );
                  })}
                </div>
                )}
              </div>
            ))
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
