"use client";

import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useLocale } from "./LocaleProvider";
import { LiveMarkdownEditor } from "./LiveMarkdownEditor";
import { TIPO_BY_KIND, useSubjects } from "@/lib/store";
import type { Dictionary, Locale } from "@/i18n/dictionaries";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";
import { findBacklinks, type Source, type SourceKind } from "@/lib/mock-data";
import {
  extractInlineTags,
  normalizeTagList,
  parseFrontmatter,
  serializeFrontmatter,
  tagMatchesFilter,
  unionTags,
  type FrontmatterMeta,
} from "@/lib/md/frontmatter";

const KIND_KEYS: Record<
  SourceKind,
  | "sourceNote"
  | "sourcePdf"
  | "sourceImage"
  | "sourceExam"
  | "sourceMedia"
  | "sourceAttempt"
> = {
  note: "sourceNote",
  pdf: "sourcePdf",
  image: "sourceImage",
  exam: "sourceExam",
  media: "sourceMedia",
  attempt: "sourceAttempt",
};

type QuizTypeKey = "mcq" | "vf" | "fill";

/** Original-file viewer state per non-note source id (signed-URL fetch for
 *  GET /api/sources/[id]/file, cached only in this component's state). */
type SourceFileState =
  | { status: "loading" }
  | { status: "ok"; url: string; tipo: string; titulo: string }
  | { status: "missing" }
  | { status: "error"; error: string };

/** Tiny local bilingual labels for the original-file viewer (no dictionary
 *  key exists yet for these; indexed by `useLocale().locale`). */
const SOURCE_FILE_ERROR_NOTE: Record<Locale, string> = {
  en: "The extracted text (if any) is still available for generating quizzes.",
  es: "El texto extraído (si hay) sigue disponible para generar quizzes.",
};

/** Save-failure line (shown next to the Save button; the draft stays dirty
 *  so the user can retry — no dictionary key exists for it yet). */
const SAVE_ERROR_NOTE: Record<Locale, string> = {
  en: "Could not save. Your changes are still here.",
  es: "No se pudo guardar. Tus cambios siguen aquí.",
};

/** Unsaved-changes confirm popover labels (local; no dictionary keys yet). */
const UNSAVED_CHANGES_NOTE: Record<Locale, string> = {
  en: "Unsaved changes",
  es: "Cambios sin guardar",
};
const DISCARD_NOTE: Record<Locale, string> = {
  en: "Discard",
  es: "Descartar",
};
const KEEP_EDITING_NOTE: Record<Locale, string> = {
  en: "Keep editing",
  es: "Seguir editando",
};

/** Drop/paste-to-embed status lines next to the Save button (local maps;
 *  no dictionary keys yet). Errors never touch the draft. */
const EMBED_UPLOADING_NOTE: Record<Locale, string> = {
  en: "Uploading image…",
  es: "Subiendo imagen…",
};
const EMBED_INSERTED_NOTE: Record<Locale, string> = {
  en: "Image inserted",
  es: "Imagen insertada",
};
const EMBED_ERROR_NOTE: Record<Locale, string> = {
  en: "Could not insert the image. Your note was not changed.",
  es: "No se pudo insertar la imagen. Tu nota no cambió.",
};

/** Navigation blocked by a dirty draft until the user confirms discard. */
type PendingNav =
  | { kind: "open"; id: string }
  | { kind: "closeTab"; id: string }
  | { kind: "navigate"; href: string };

/** Explorer source-row context menu / delete-confirm popover (fixed-position). */
type CtxMenuState = { sourceId: string; x: number; y: number };
type ConfirmDeleteState = { sourceId: string; title: string; x: number; y: number };

const CTX_MENU_W = 176;
const CTX_MENU_H = 332;
const CONFIRM_W = 264;
const CONFIRM_H = 188;

/** Clamp a fixed-position popover origin so it stays inside the viewport. */
function clampMenuPos(x: number, y: number, w: number, h: number): { x: number; y: number } {
  if (typeof window === "undefined") return { x, y };
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - w - 8)),
    y: Math.max(8, Math.min(y, window.innerHeight - h - 8)),
  };
}

const RIBBON_BTN =
  "flex h-9 w-9 shrink-0 items-center justify-center rounded-sm text-zinc-500 transition-colors hover:bg-zinc-200 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100";
const RIBBON_BTN_ACTIVE =
  "bg-blue-600/15 text-blue-600 hover:bg-blue-600/20 dark:bg-blue-400/15 dark:text-blue-400 dark:hover:bg-blue-400/20";

const LAST_SUBJECT_KEY = "wl-last-subject";

/** Parse a tags input into the backend-normalized list (trim, strip `#`,
 *  lowercase, dedupe, cap). Shared by upload config and meta panels. */
function parseTagInput(value: string): string[] {
  return normalizeTagList(value);
}

/** Union of a note's tags: frontmatter `tags:` + inline `#tags` in the
 *  body + stored DB tags. `bodyOverride` is the full draft md (with
 *  frontmatter) while typing. */
function effectiveTags(source: Source, bodyOverride?: string): string[] {
  const parsed = parseFrontmatter(bodyOverride ?? source.body ?? "");
  return unionTags(normalizeTagList(parsed.meta.tags), extractInlineTags(parsed.body), source.tags);
}

/** Explorer filter: active tag (Obsidian nested inheritance: `inbox`
 *  also matches `inbox/to-read`) + free search. */
function sourceMatchesFilter(
  source: Source,
  activeTag: string | null,
  query: string,
): boolean {
  if (activeTag && !effectiveTags(source).some((tag) => tagMatchesFilter(tag, activeTag))) {
    return false;
  }
  const q = query.trim().toLowerCase();
  if (q && !source.title.toLowerCase().includes(q)) return false;
  return true;
}

/** Exam grouping key: a fuente belongs to the exam named by its
 *  `examen/<slug>` tag (set explicitly at upload time — an uploaded image
 *  is only an exam attempt when the user says so in the Exams section,
 *  never by detection). No separate DB entity: the tag is the group. */
const EXAM_TAG_PREFIX = "examen/";
/** Exam paper (consigna) marker: the paper attached to an exam entity.
 *  A paper is NEVER an attempt and is never numbered as one. */
const EXAM_PAPER_TAG = "rol/consigna";

function hasExamPaperTag(tags: readonly string[] | undefined): boolean {
  return (tags ?? []).some((tag) => tag.toLowerCase() === EXAM_PAPER_TAG);
}

/** Paper (consigna) vs attempt, defensive while the store's
 *  kind `attempt` <-> tipo `intento` mapping lands concurrently:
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

function isExamFamilySource(source: { kind: string; tags?: string[] }): boolean {
  return isExamPaperSource(source) || isExamAttemptSource(source);
}

type ExplorerTab = "topics" | "notes" | "pdfs" | "media" | "exams";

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

/** `final-2024` -> `Final 2024` (hyphens to spaces, first letter only). */
function prettifyExamSlug(slug: string): string {
  const spaced = slug.replace(/-/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : spaced;
}

/** Destination tipo for "Not an exam attempt": image-looking titles go
 *  to `imagen`, everything else to `pdf` (server strips `examen/*`). */
function tipoForNotAnExamAttempt(title: string): "pdf" | "imagen" {
  return /\.(png|jpe?g|webp)$/i.test(title.trim()) ? "imagen" : "pdf";
}

function titleFromFilename(filename: string): string {
  const stem = filename.replace(/\.[^.]*$/, "").replace(/[_-]+/g, " ").trim();
  return stem || filename;
}

const UPLOAD_ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp";
const UPLOAD_MIMES = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
const MEDIA_UPLOAD_ACCEPT = "image/*,video/mp4,video/webm,.gif";

/** Allowed file check per upload preset: exams/PDFs keep pdf+image; media
 *  takes images plus video (mp4/webm) and gif. Kind is decided server-side
 *  (auto for pdfs/media; forced examen only in the Exams preset). */
function isAllowedUpload(file: File, preset?: string): boolean {
  if (preset === "media") {
    return (
      file.type.startsWith("image/") ||
      file.type === "video/mp4" ||
      file.type === "video/webm" ||
      /\.(gif|mp4|webm|png|jpe?g|webp)$/i.test(file.name)
    );
  }
  return (
    UPLOAD_MIMES.includes(file.type) ||
    /\.(pdf|png|jpe?g|webp)$/i.test(file.name)
  );
}

const EMBED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"];

/** First dropped/pasted file that is an embeddable image (png/jpeg/webp). */
function firstEmbedImageFile(files: FileList | null | undefined): File | null {
  if (!files) return null;
  for (const file of Array.from(files)) {
    if (
      EMBED_IMAGE_MIMES.includes(file.type) ||
      /\.(png|jpe?g|webp)$/i.test(file.name)
    ) {
      return file;
    }
  }
  return null;
}

/**
 * Obsidian-style workspace frame. `subjectId` prop is the override used
 * by the root route ("/"), which has no `[id]` param; on
 * `/subjects/[id]` routes the param is the source of truth. Ribbon
 * switcher navigation always goes through `/subjects/[id]` routes.
 */
export function Workspace({ subjectId: subjectIdProp }: { subjectId?: string } = {}) {
  const { t, locale } = useLocale();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const subjectId = subjectIdProp ?? params.id;
  const {
    subjects,
    addSubject,
    updateSourceBody,
    createTopic,
    createSourceNote,
    updateSourceMeta,
    deleteSource,
    refreshSubjects,
  } = useSubjects();
  const subject = subjects.find((s) => s.id === subjectId) ?? subjects[0];

  const firstSource = subject?.topics.flatMap((topic) => topic.sources)[0];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const draftSourceIdRef = useRef<string | null>(null);
  const [savedMsg, setSavedMsg] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const savingDraftRef = useRef(false);
  const [saveError, setSaveError] = useState(false);
  const [pendingNav, setPendingNav] = useState<PendingNav | null>(null);
  const [embedStatus, setEmbedStatus] = useState<"idle" | "uploading" | "inserted" | "error">("idle");
  const embedInFlightRef = useRef(false);
  const [generatorOpen, setGeneratorOpen] = useState(false);
  const [selectedSources, setSelectedSources] = useState<Set<string>>(new Set());
  const [quizTypes, setQuizTypes] = useState<Record<QuizTypeKey, boolean>>({ mcq: true, vf: true, fill: true });
  const [quizCounts, setQuizCounts] = useState<Record<QuizTypeKey, number>>({ mcq: 3, vf: 3, fill: 3 });
  const [difficulty, setDifficulty] = useState<"easy" | "standard" | "hard">("standard");
  const [focus, setFocus] = useState("");
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<
    "login" | "ai" | "empty" | "noTypes" | "generic" | null
  >(null);
  const [genErrorDetail, setGenErrorDetail] = useState<string | null>(null);
  // Obsidian frame state (vault/workspace chrome)
  const [showExplorer, setShowExplorer] = useState(true);
  const [showWorkspaces, setShowWorkspaces] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [showBacklinks, setShowBacklinks] = useState(true);
  const [openTabIds, setOpenTabIds] = useState<string[]>([]);
  const [collapsedTopics, setCollapsedTopics] = useState<Set<string>>(new Set());
  const subjectIdRef = useRef<string | null>(null);
  // Explorer search + tag filter (Obsidian-style), create-note/topic rows.
  const [searchQuery, setSearchQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);
  // Explorer segmented tabs over the tema tree: by topic (default) or by
  // kind. Search/tag filter keep working inside every tab.
  const [explorerTab, setExplorerTab] = useState<ExplorerTab>("topics");
  // Workspace-wide file drop (authenticated only): overlay shown via a
  // dragenter/dragover counter (no flicker). A drop never uploads by
  // itself — it opens the matching upload section prefilled with the
  // file so the user confirms the config (examen + tema + tags) first.
  // Drops on the note editor are left to the editor's own embed handling.
  const [dropOverlayOpen, setDropOverlayOpen] = useState(false);
  const dragCounterRef = useRef(0);
  const [droppedUpload, setDroppedUpload] = useState<{
    file: File;
    preset: UploadPreset;
    nonce: number;
  } | null>(null);
  // Exam entity vs attempt hierarchy: an exam is its own entry (created
  // with just a name, no file); attempts are files uploaded into it.
  // Locally-created exams live here until an attempt carries their slug.
  const [localExamSlugs, setLocalExamSlugs] = useState<string[]>([]);
  const [newExamOpen, setNewExamOpen] = useState(false);
  const [newExamName, setNewExamName] = useState("");
  // "Upload attempt" from an exam row: opens the Exams config with that
  // exam preselected AND locked (not a free choice in that flow).
  const [forcedExam, setForcedExam] = useState<{
    slug: string;
    nonce: number;
    fileKind?: "paper" | "attempt";
  } | null>(null);
  const forcedNonceRef = useRef(0);
  // Exams tab STATUS chips only (no attempt subtypes): derived from
  // store fields alone — error attempts vs the rest. Analysis state
  // (pending review / confirmed) is not loaded in the Workspace, so
  // "not analyzed" here means no error and no analysis known in this
  // surface; no pending/confirmed counts are faked.
  const [examStatusFilter, setExamStatusFilter] = useState<
    "all" | "notAnalyzed" | "error"
  >("all");
  const [noteDraftTopicId, setNoteDraftTopicId] = useState<string | null>(null);
  const [noteTitle, setNoteTitle] = useState("");
  const [creatingNote, setCreatingNote] = useState(false);
  const [newTopicOpen, setNewTopicOpen] = useState(false);
  const [topicTitle, setTopicTitle] = useState("");
  const [creatingTopic, setCreatingTopic] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  // Source meta panel (tema + tags editing).
  const [metaTemaId, setMetaTemaId] = useState("");
  const [metaTagsInput, setMetaTagsInput] = useState("");
  const [metaSaving, setMetaSaving] = useState(false);
  const [metaSaved, setMetaSaved] = useState(false);
  const metaSourceIdRef = useRef<string | null>(null);
  // Note Properties (frontmatter view above the editor) + editor focus
  // right after creating a note.
  const [propsOpen, setPropsOpen] = useState(true);
  const [propsTagInput, setPropsTagInput] = useState("");
  const [pendingEditorFocusId, setPendingEditorFocusId] = useState<string | null>(null);
  const tagSyncRef = useRef<{ sourceId: string | null; sentKey: string }>({ sourceId: null, sentKey: "" });
  // Upload sections are enabled only with a session (the ingest API is
  // authenticated); anonymous users see a login hint instead.
  const [isAuthed, setIsAuthed] = useState(false);
  // Failed-ingestion warning banner (session-only dismissal) + retry state.
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [retryAiBlocked, setRetryAiBlocked] = useState(false);
  // Fallback failed list from GET /api/sources/failed, keyed by source id.
  // The store (fuentes.estado_ingesta) is primary; this only covers ids the
  // store snapshot missed an `error` state for.
  const [remoteFailed, setRemoteFailed] = useState<
    Record<string, { titulo: string; error: string | null; materiaId: string | null }>
  >({});
  // Original-file viewer (pdf/imagen/examen): signed URL per source id,
  // cached for this mount only (never persisted beyond component state).
  const [sourceFileById, setSourceFileById] = useState<Record<string, SourceFileState>>({});
  const sourceFileRequestedRef = useRef<Set<string>>(new Set());
  // Explorer row context menu (right-click / "···" button) + delete confirm.
  const [ctxMenu, setCtxMenu] = useState<CtxMenuState | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ConfirmDeleteState | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // Move-to reclassification (PATCH {tipo}): busy guards double-clicks;
  // the error stays inside the still-open context menu.
  const [moveBusyId, setMoveBusyId] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [prevSelectedIdForMenu, setPrevSelectedIdForMenu] = useState<string | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const sourceRowRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    let active = true;
    const supabase = createClient();
    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (active) setIsAuthed(Boolean(data.session?.user));
      })
      .catch(() => {
        if (active) setIsAuthed(false);
      });
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setIsAuthed(Boolean(session?.user));
    });
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  // Cross-check failed ingestions against GET /api/sources/failed on mount
  // (once authenticated). A 401/404/other failure is ignored — the store
  // mapping stays the primary source for the banner/explorer.
  useEffect(() => {
    if (!isAuthed) return;
    let active = true;
    void fetch("/api/sources/failed")
      .then(async (res) => {
        if (!active || !res.ok) return;
        const data = (await res.json().catch(() => null)) as {
          sources?: Array<{
            id?: string;
            titulo?: string;
            error_ingesta?: string | null;
            materia_id?: string | null;
          }>;
        } | null;
        if (!active || !data?.sources) return;
        const map: typeof remoteFailed = {};
        for (const source of data.sources) {
          if (!source?.id) continue;
          map[source.id] = {
            titulo: source.titulo ?? "",
            error: source.error_ingesta ?? null,
            materiaId: source.materia_id ?? null,
          };
        }
        if (Object.keys(map).length > 0) setRemoteFailed(map);
      })
      .catch(() => {
        // Endpoint unavailable/401: store data remains authoritative.
      });
    return () => {
      active = false;
    };
  }, [isAuthed]);

  const allSources = useMemo(
    () =>
      subject?.topics.flatMap((topic) =>
        topic.sources.map((s) => ({ ...s, topicTitle: topic.title, topicId: topic.id })),
      ) ?? [],
    [subject],
  );
  const selected = allSources.find((s) => s.id === (selectedId ?? firstSource?.id));
  // Dirty = the live draft differs from the persisted body. A failed save
  // rolls the store body back, so this stays true until a save succeeds.
  const isDirty =
    Boolean(selected) && draft !== null && draft !== (selected?.body ?? "");
  // Render-adjust (same pattern as the ctx-menu reset below): if the draft
  // becomes clean again (manual revert to the saved body), any pending
  // unsaved-changes prompt is obsolete.
  const [prevIsDirtyForNav, setPrevIsDirtyForNav] = useState(isDirty);
  if (isDirty !== prevIsDirtyForNav) {
    setPrevIsDirtyForNav(isDirty);
    if (!isDirty && pendingNav) setPendingNav(null);
  }
  const selectedFile = selected ? sourceFileById[selected.id] : undefined;
  // Real uploaded fuentes have UUID ids; local demo sources (e.g. "fn-pdf")
  // never hit the endpoint and keep the placeholder viewer below.
  const viewerSourceId =
    selected && selected.kind !== "note" && isUuid(selected.id) ? selected.id : null;

  // Fetch the signed URL for the selected non-note source's original file
  // (once per source id per mount; results cached in `sourceFileById`).
  useEffect(() => {
    if (!viewerSourceId || sourceFileRequestedRef.current.has(viewerSourceId)) return;
    const sourceId = viewerSourceId;
    sourceFileRequestedRef.current.add(sourceId);
    setSourceFileById((prev) =>
      prev[sourceId] ? prev : { ...prev, [sourceId]: { status: "loading" } },
    );
    void fetch(`/api/sources/${encodeURIComponent(sourceId)}/file`)
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as {
          ok?: boolean;
          url?: string;
          tipo?: string;
          titulo?: string;
          error?: string;
        } | null;
        if (res.status === 404) {
          // No original file (demo source / text-only fuente): placeholder.
          setSourceFileById((prev) => ({ ...prev, [sourceId]: { status: "missing" } }));
          return;
        }
        if (!res.ok || !data?.ok || !data.url) {
          // Allow a retry the next time this source is selected.
          sourceFileRequestedRef.current.delete(sourceId);
          setSourceFileById((prev) => ({
            ...prev,
            [sourceId]: { status: "error", error: data?.error ?? `HTTP ${res.status}` },
          }));
          return;
        }
        setSourceFileById((prev) => ({
          ...prev,
          [sourceId]: {
            status: "ok",
            url: data.url as string,
            tipo: data.tipo ?? "",
            titulo: data.titulo ?? "",
          },
        }));
      })
      .catch((err: unknown) => {
        sourceFileRequestedRef.current.delete(sourceId);
        setSourceFileById((prev) => ({
          ...prev,
          [sourceId]: {
            status: "error",
            error: err instanceof Error ? err.message : "network error",
          },
        }));
      });
  }, [viewerSourceId]);

  // Selection change (row/tab/backlink click, subject switch) closes the
  // context menu / confirm popover. Render-adjust pattern (React docs):
  // resetting state during render re-renders before commit, no effect needed.
  const selectedIdForMenu = selected?.id ?? null;
  if (selectedIdForMenu !== prevSelectedIdForMenu) {
    setPrevSelectedIdForMenu(selectedIdForMenu);
    if (ctxMenu || confirmDelete) {
      setCtxMenu(null);
      setConfirmDelete(null);
      setDeleteError(null);
      setMoveError(null);
    }
  }

  // Failed ingestion: store `error` state is primary; the /failed endpoint
  // map is only a fallback for ids the store snapshot missed.
  const isFailedSource = (s: Source): boolean =>
    s.status === "error" || Boolean(remoteFailed[s.id]);
  const failedErrorFor = (s: Source): string | null =>
    s.status === "error"
      ? (s.error ?? remoteFailed[s.id]?.error ?? null)
      : (remoteFailed[s.id]?.error ?? s.error ?? null);
  const failedSources = allSources.filter(isFailedSource);
  const statusLabelFor = (s: Source): string =>
    isFailedSource(s) ? t.errorStatus : s.status === "ready" ? t.ready : t.processing;

  // Switching materia = switching vault: drop the previous materia's tabs,
  // selection and workspace popover so only its context remains visible.
  // Declared before the draft effect so the draft re-inits from the new
  // materia's first source in the same commit.
  useEffect(() => {
    if (subject && subjectIdRef.current !== subject.id) {
      subjectIdRef.current = subject.id;
      setOpenTabIds([]);
      setSelectedId(null);
      setShowWorkspaces(false);
      setActiveTag(null);
      setSearchQuery("");
      setExplorerTab("topics");
      setExamStatusFilter("all");
      try {
        window.localStorage.setItem(LAST_SUBJECT_KEY, subject.id);
      } catch {
        // storage unavailable: root redirect falls back to first subject
      }
    }
  }, [subject]);

  // Initialize the draft from the selected source's body whenever the
  // selection changes (topic/source switch, backlink click, subject change).
  // The ref guard keeps store updates (e.g. after save) from clobbering typing.
  useEffect(() => {
    if (selected && draftSourceIdRef.current !== selected.id) {
      draftSourceIdRef.current = selected.id;
      setDraft(selected.body ?? "");
    }
  }, [selected]);

  // Warn on tab/window close or reload while the draft is unsaved. (SPA
  // navigation through <Link>s is covered by the click capture on <main>.)
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  // Meta panel fields re-init per selected source (same ref guard as the
  // draft, so saving meta/topic moves don't clobber in-progress typing).
  useEffect(() => {
    if (selected && metaSourceIdRef.current !== selected.id) {
      metaSourceIdRef.current = selected.id;
      setMetaTemaId(selected.topicId ?? "");
      setMetaTagsInput((selected.tags ?? []).join(", "));
      setMetaSaved(false);
    }
  }, [selected]);

  // Context-menu lifecycle: focus the first item on open; Cancel on confirm.
  useEffect(() => {
    if (!ctxMenu) return;
    ctxMenuRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [ctxMenu]);

  useEffect(() => {
    if (!confirmDelete) return;
    confirmRef.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [confirmDelete]);

  const ctxOpenId = confirmDelete?.sourceId ?? ctxMenu?.sourceId ?? null;
  useEffect(() => {
    if (!ctxMenu && !confirmDelete) return;
    const focusId = ctxOpenId;
    const close = (returnFocus: boolean) => {
      setCtxMenu(null);
      setConfirmDelete(null);
      setDeleteError(null);
      if (returnFocus && focusId) {
        sourceRowRefs.current.get(focusId)?.focus({ preventScroll: true });
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (ctxMenuRef.current?.contains(target) || confirmRef.current?.contains(target)) return;
      // Clicking the "···" trigger of the already-open row toggles it closed
      // via its onClick — don't close here first (that would reopen it).
      const trigger = (e.target as HTMLElement | null)?.closest?.("[data-ctx-trigger]");
      if (trigger && trigger.getAttribute("data-ctx-trigger") === focusId) return;
      close(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close(true);
    };
    const onScrollOrResize = () => close(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScrollOrResize, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
    // ctxOpenId derives from ctxMenu/confirmDelete; re-subscribe per target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctxMenu, confirmDelete]);

  // Debounced inline-tag sync (remote notes): ~800ms after typing settles,
  // newly appeared body `#tags` are PATCHed to the DB (union with
  // frontmatter + stored). Additive only; the body is never rewritten.
  useEffect(() => {
    if (!subject || !selected || selected.kind !== "note" || !isAuthed || !isUuid(selected.id)) return;
    if (draft === null) return;
    const timer = window.setTimeout(() => {
      const parsed = parseFrontmatter(draft);
      const inline = extractInlineTags(parsed.body);
      const stored = normalizeTagList(selected.tags);
      if (!inline.some((tag) => !stored.includes(tag))) return;
      const fmTags = normalizeTagList(parsed.meta.tags);
      const union = unionTags(fmTags, inline, stored);
      const key = union.join(",");
      if (tagSyncRef.current.sourceId === selected.id && tagSyncRef.current.sentKey === key) return;
      // Keep the .md canonical too: rewrite the frontmatter tags list
      // with the inline tags (Obsidian treats fm + inline as one set).
      const fmUnion = unionTags(fmTags, inline);
      if (fmUnion.join(",") !== fmTags.join(",")) {
        setDraft(serializeFrontmatter({ ...parsed.meta, tags: fmUnion }, parsed.body));
      }
      // Only mark the key as sent once the store confirms persistence; on
      // failure clear it so the next debounce retries the same union.
      const syncSourceId = selected.id;
      const syncSubjectId = subject.id;
      void (async () => {
        let ok = false;
        try {
          ok = await updateSourceMeta(syncSubjectId, syncSourceId, { tags: union });
        } catch {
          ok = false;
        }
        if (ok) {
          tagSyncRef.current = { sourceId: syncSourceId, sentKey: key };
        } else if (
          tagSyncRef.current.sourceId === syncSourceId ||
          tagSyncRef.current.sourceId === null
        ) {
          tagSyncRef.current = { sourceId: syncSourceId, sentKey: "" };
        }
      })();
    }, 800);
    return () => window.clearTimeout(timer);
    // draft drives timing; selected.tags re-read via closure on each run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, selected?.id, isAuthed]);

  // Cmd/Ctrl+N: start a new note in the selected source's topic (or the
  // first topic) and focus the inline title input (autofocused on mount).
  // Note: some browsers reserve Cmd/Ctrl+N for a new window and won't
  // deliver the event — the "+" button remains the reliable path there.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "n") return;
      e.preventDefault();
      const topic =
        subject?.topics.find((tp) => tp.id === selected?.topicId) ?? subject?.topics[0];
      if (!topic) return;
      setCollapsedTopics((prev) => {
        if (!prev.has(topic.id)) return prev;
        const next = new Set(prev);
        next.delete(topic.id);
        return next;
      });
      setCreateError(null);
      setNoteDraftTopicId(topic.id);
      setNoteTitle("");
      setShowExplorer(true);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [subject, selected]);

  // Workspace-wide drop (authenticated only): counter pattern so the
  // overlay does not flicker over child elements. Drops over the note
  // editor (`[data-note-editor]` marker or any TEXTAREA) are NOT hijacked
  // — the editor embeds those itself. A routed drop only prefills the
  // matching upload section; uploading still needs the user's confirm.
  useEffect(() => {
    if (!isAuthed) return;
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const isEditorTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      return Boolean(
        el?.closest?.("[data-note-editor]") || el?.tagName === "TEXTAREA",
      );
    };
    const resetDrag = () => {
      dragCounterRef.current = 0;
      setDropOverlayOpen(false);
    };
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e) || isEditorTarget(e.target)) return;
      dragCounterRef.current += 1;
      setDropOverlayOpen(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e) || isEditorTarget(e.target)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragCounterRef.current -= 1;
      if (dragCounterRef.current <= 0) resetDrag();
    };
    const onDrop = (e: DragEvent) => {
      const editorTarget = isEditorTarget(e.target);
      const file = e.dataTransfer?.files?.[0];
      resetDrag();
      if (editorTarget || !file) return;
      e.preventDefault();
      const targetEl = e.target as HTMLElement | null;
      const sectionPreset = targetEl
        ?.closest?.("[data-upload-section]")
        ?.getAttribute("data-upload-section");
      let preset: UploadPreset;
      if (sectionPreset === "exam" || sectionPreset === "pdfs" || sectionPreset === "media") {
        preset = sectionPreset;
      } else if (explorerTab === "exams") {
        preset = "exam";
      } else if (explorerTab === "media") {
        preset = "media";
      } else if (explorerTab === "pdfs") {
        preset = "pdfs";
      } else if (
        /\.(mp4|webm|gif)$/i.test(file.name) ||
        file.type.startsWith("video/")
      ) {
        preset = "media";
      } else {
        // Default is never "exam": an attempt is an exam only in Exams
        // context, where the user must also name the exam.
        preset = "pdfs";
      }
      if (!isAllowedUpload(file, preset)) return;
      setDroppedUpload({ file, preset, nonce: Date.now() });
      if (preset === "exam") setExplorerTab("exams");
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      resetDrag();
    };
  }, [isAuthed, explorerTab]);

  if (!subject) return <p className="p-8 text-sm">…</p>;

  const kindLabel = (kind: SourceKind) => t[KIND_KEYS[kind]];
  // Paper vs attempt label per source: a consigna must never read as an
  // attempt anywhere (topics tree, viewer header, meta panel).
  const kindLabelForSource = (s: { kind: SourceKind; tags?: string[] }) =>
    isExamPaperSource(s)
      ? t.examPaper
      : isExamAttemptSource(s)
        ? t.sourceAttempt
        : kindLabel(s.kind);
  const backlinks = selected ? findBacklinks(subject, selected.title) : [];

  const sourceById = new Map(allSources.map((s) => [s.id, s]));
  const validTabIds = openTabIds.filter((id) => sourceById.has(id));
  const displayedTabIds = validTabIds.length > 0 ? validTabIds : selected ? [selected.id] : [];

  const ctxMenuSource = ctxMenu ? sourceById.get(ctxMenu.sourceId) : undefined;

  // Context-menu "Move to" destinations (DB tipos via the store's
  // kind->tipo map). Media is NEVER a manual destination: it is an
  // automatic category assigned by file type on upload, so there is no
  // "Move to Media" item (and notes can never be moved there). The exam
  // family splits in two: "Exam paper (consigna)" (tipo examen +
  // rol/consigna tag) and "Exam attempt" (tipo intento, rol/consigna
  // stripped) — a paper is never presented as an attempt. `kind` stays
  // a plain string so this compiles before and after the store gains
  // the `attempt` kind.
  const moveTargets: {
    kind: string;
    tipo: string;
    label: string;
    examMode?: "paper" | "attempt";
  }[] = [
    { kind: "note", tipo: TIPO_BY_KIND.note, label: t.moveToNote },
    { kind: "pdf", tipo: TIPO_BY_KIND.pdf, label: t.moveToPdf },
    { kind: "image", tipo: TIPO_BY_KIND.image, label: t.moveToImage },
    { kind: "exam", tipo: "examen", label: t.moveToExamPaper, examMode: "paper" },
    { kind: "attempt", tipo: "intento", label: t.moveToAttempt, examMode: "attempt" },
  ];
  // Only real (UUID) fuentes can be reclassified via PATCH; local demo
  // sources keep the items present but disabled.
  const canReclassify = ctxMenuSource ? isUuid(ctxMenuSource.id) : false;

  // Existing exam groups (slugs from `examen/<slug>` tags) for the Exams
  // upload config select. Derived from stored tags only.
  const examGroupSlugs = [
    ...new Set([
      ...allSources.flatMap((s) => {
        const slug = examSlugFromTags(s.tags);
        return slug ? [slug] : [];
      }),
      ...localExamSlugs,
    ]),
  ].sort();

  // Explorer kind filter for the by-type tabs (topics shows everything;
  // exams renders its own grouped view instead of the tema tree).
  // Membership is by KIND only (tags never grant membership): Notas=note
  // ONLY; PDFs=pdf only; Media=media+image AUTOMATIC-only (assigned by
  // file type on upload — png/jpeg/webp/gif arrive as `image` or `media`
  // depending on the upload path, both belong; a `note` NEVER appears
  // there, even if its tags say media); Exams=exam kinds (exam
  // precedence: an `examen/<slug>` attempt uploaded as image/PDF is
  // kind=exam, so it never leaks into Media/PDFs).
  const matchesExplorerTab = (s: Source): boolean =>
    explorerTab === "topics" ||
    explorerTab === "exams" ||
    (explorerTab === "notes" && s.kind === "note") ||
    (explorerTab === "pdfs" && s.kind === "pdf") ||
    (explorerTab === "media" && (s.kind === "media" || s.kind === "image"));

  // Exams tab groups: by `examen/<slug>` tag, unassigned last. Each
  // group splits into its paper (`rol/consigna`, shown unnumbered in the
  // header) and its attempts (numbered in store order below it).
  const visibleExamSources = allSources.filter(
    (s) => isExamFamilySource(s) && sourceMatchesFilter(s, activeTag, searchQuery),
  );
  type ExamGroup = {
    slug: string | null;
    papers: typeof visibleExamSources;
    attempts: typeof visibleExamSources;
  };
  const examGroups: ExamGroup[] = (() => {
    const bySlug = new Map<string | null, typeof visibleExamSources>();
    for (const s of visibleExamSources) {
      const slug = examSlugFromTags(s.tags);
      const list = bySlug.get(slug) ?? [];
      list.push(s);
      bySlug.set(slug, list);
    }
    const split = (slug: string | null, sources: typeof visibleExamSources): ExamGroup => ({
      slug,
      papers: sources.filter(isExamPaperSource),
      attempts: sources
        .filter(isExamAttemptSource)
        .filter((s) =>
          examStatusFilter === "all"
            ? true
            : examStatusFilter === "error"
              ? isFailedSource(s)
              : !isFailedSource(s),
        ),
    });
    const named = [...bySlug.entries()]
      .filter(([slug]) => slug !== null)
      .sort(([a], [b]) => (a as string).localeCompare(b as string))
      .map(([slug, sources]) => split(slug, sources));
    // Exams created by name with no attempt yet still list as entities
    // (hidden while a search/tag filter is active).
    const localSlugs = activeTag || searchQuery.trim() ? [] : localExamSlugs;
    for (const slug of localSlugs) {
      if (!named.some((g) => g.slug === slug)) named.push({ slug, papers: [], attempts: [] });
    }
    named.sort((a, b) => (a.slug as string).localeCompare(b.slug as string));
    const unassigned = bySlug.get(null);
    if (unassigned) named.push(split(null, unassigned));
    // Under a status chip, groups with no matching attempt hide entirely
    // (a paper alone does not keep a group under an attempt filter).
    return examStatusFilter === "all"
      ? named
      : named.filter((g) => g.attempts.length > 0);
  })();

  const doOpenSource = (id: string) => {
    setSelectedId(id);
    setOpenTabIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
  };

  // Central guard: every navigation into another source goes through here
  // (explorer rows, context-menu Open, tabs, backlinks, failed-file banner,
  // upload completion, create-note), so a dirty draft prompts once, here.
  const openSource = (id: string) => {
    if (id !== selected?.id && isDirty) {
      setPendingNav({ kind: "open", id });
      return;
    }
    doOpenSource(id);
  };

  // Retry ingestion for one failed source. On success the store is refreshed
  // (banner/explorer derive from it) and any fallback entry for the id is
  // dropped so the stale endpoint snapshot cannot keep it flagged failed.
  const handleRetryIngest = async (sourceId: string) => {
    if (retryingId) return;
    setRetryingId(sourceId);
    setRetryError(null);
    setRetryAiBlocked(false);
    try {
      const res = await fetch(`/api/sources/${sourceId}/retry-ingest`, { method: "POST" });
      let data: { ok?: boolean; error?: string } = {};
      try {
        data = (await res.json()) as typeof data;
      } catch {
        // non-JSON body: status mapping below still applies
      }
      if (res.status === 503) {
        setRetryAiBlocked(true);
        return;
      }
      if (!res.ok || data.ok === false) {
        setRetryError(data.error ?? t.retryFailed);
        // A 502 marks the fuente with a fresh error_ingesta server-side;
        // refresh so the banner/explorer show the new message.
        await refreshSubjects().catch(() => undefined);
        return;
      }
      setRemoteFailed((prev) => {
        if (!prev[sourceId]) return prev;
        const next = { ...prev };
        delete next[sourceId];
        return next;
      });
      await refreshSubjects().catch(() => undefined);
    } catch {
      setRetryError(t.retryFailed);
    } finally {
      setRetryingId(null);
    }
  };

  const doCloseTab = (id: string) => {
    const remaining = displayedTabIds.filter((tabId) => tabId !== id);
    setOpenTabIds(remaining);
    if (selected?.id === id) {
      const index = displayedTabIds.indexOf(id);
      const next = remaining[index] ?? remaining[index - 1] ?? remaining[0];
      if (next) setSelectedId(next);
    }
  };

  // Closing the selected (dirty) tab would switch selection and lose the
  // draft — prompt first. Closing a background tab never touches the draft.
  const closeTab = (id: string) => {
    if (isDirty && selected?.id === id && displayedTabIds.length > 1) {
      setPendingNav({ kind: "closeTab", id });
      return;
    }
    doCloseTab(id);
  };

  // --- Explorer row context menu (right-click + "···" button) ---
  const openCtxMenuAt = (sourceId: string, clientX: number, clientY: number) => {
    const pos = clampMenuPos(clientX, clientY, CTX_MENU_W, CTX_MENU_H);
    setDeleteError(null);
    setMoveError(null);
    setMoveBusyId(null);
    setConfirmDelete(null);
    setCtxMenu({ sourceId, x: pos.x, y: pos.y });
  };

  const openCtxMenuFromButton = (sourceId: string, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    const pos = clampMenuPos(rect.right - CTX_MENU_W, rect.bottom + 4, CTX_MENU_W, CTX_MENU_H);
    setDeleteError(null);
    setMoveError(null);
    setMoveBusyId(null);
    setConfirmDelete(null);
    setCtxMenu({ sourceId, x: pos.x, y: pos.y });
  };

  const closeCtxMenu = (focusRow: boolean) => {
    const id = confirmDelete?.sourceId ?? ctxMenu?.sourceId;
    setCtxMenu(null);
    setConfirmDelete(null);
    setDeleteError(null);
    setMoveError(null);
    if (focusRow && id) sourceRowRefs.current.get(id)?.focus({ preventScroll: true });
  };

  // Reclassify a fuente to another DB `tipo` (PATCH {tipo} only; the
  // server strips `examen/*` tags when moving away from exams and leaves
  // tags untouched when moving TO exams). On success the cached
  // original-file viewer entry is dropped, the menu closes and a store
  // refresh re-filters the tabs immediately; on failure the menu stays
  // open with a plain error.
  const handleReclassifySource = async (sourceId: string, tipo: string, tags?: string[]) => {
    const src = sourceById.get(sourceId);
    if (!src || moveBusyId || !isUuid(sourceId)) return;
    if (tags !== undefined) {
      // Paper <-> attempt moves can keep the same tipo (legacy exam
      // attempt -> paper adds only the rol/consigna tag): no-op only
      // when the source already sits in exactly that state.
      if (tipo === "examen" && isExamPaperSource(src)) return;
      if (tipo === "intento" && isExamAttemptSource(src)) return;
    } else if (TIPO_BY_KIND[src.kind] === tipo) {
      return;
    }
    setMoveBusyId(sourceId);
    setMoveError(null);
    try {
      const res = await fetch(`/api/sources/${encodeURIComponent(sourceId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(tags !== undefined ? { tipo, tags } : { tipo }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      sourceFileRequestedRef.current.delete(sourceId);
      setSourceFileById((prev) => {
        if (!prev[sourceId]) return prev;
        const next = { ...prev };
        delete next[sourceId];
        return next;
      });
      closeCtxMenu(false);
      setMoveBusyId(null);
      await refreshSubjects().catch(() => undefined);
    } catch {
      setMoveBusyId(null);
      setMoveError(t.reclassifyFailed);
    }
  };

  // Move to "Exam paper (consigna)": tipo `examen` AND the rol/consigna
  // tag added explicitly, so the file renders as the exam's paper,
  // never as a numbered attempt.
  const handleMoveToExamPaper = (sourceId: string) => {
    const src = sourceById.get(sourceId);
    if (!src) return;
    const tags = normalizeTagList([...(src.tags ?? []), EXAM_PAPER_TAG]);
    void handleReclassifySource(sourceId, "examen", tags);
  };

  // Move to "Exam attempt": tipo `intento` with rol/consigna stripped
  // explicitly (any `examen/<slug>` group tag is kept).
  const handleMoveToExamAttempt = (sourceId: string) => {
    const src = sourceById.get(sourceId);
    if (!src) return;
    const tags = normalizeTagList(src.tags ?? []).filter(
      (tag) => tag.toLowerCase() !== EXAM_PAPER_TAG,
    );
    void handleReclassifySource(sourceId, "intento", tags);
  };

  // "Not an exam attempt": truly reclassify an ATTEMPT out of the exam
  // family (image-looking titles -> `imagen`, otherwise `pdf`), not just
  // drop the group tag. Papers never take this path.
  const handleNotAnExamAttempt = (sourceId: string) => {
    const src = sourceById.get(sourceId);
    if (!src || !isExamAttemptSource(src)) return;
    void handleReclassifySource(sourceId, tipoForNotAnExamAttempt(src.title));
  };

  // "New exam" is its own action (name only, no file): it establishes the
  // exam entry locally and immediately opens the attempt-upload config
  // with that exam preselected and locked.
  const handleCreateExam = () => {
    const slug = slugifyExamName(newExamName);
    if (!slug) return;
    setLocalExamSlugs((prev) => (prev.includes(slug) ? prev : [...prev, slug]));
    setNewExamOpen(false);
    setNewExamName("");
    forcedNonceRef.current += 1;
    setForcedExam({ slug, nonce: forcedNonceRef.current, fileKind: "attempt" });
  };

  const openUploadAttemptForExam = (slug: string) => {
    forcedNonceRef.current += 1;
    setForcedExam({ slug, nonce: forcedNonceRef.current, fileKind: "attempt" });
  };

  const openAttachExamPaperForExam = (slug: string) => {
    forcedNonceRef.current += 1;
    setForcedExam({ slug, nonce: forcedNonceRef.current, fileKind: "paper" });
  };

  const openDeleteConfirm = () => {
    if (!ctxMenu) return;
    const src = sourceById.get(ctxMenu.sourceId);
    if (!src) return;
    const pos = clampMenuPos(ctxMenu.x, ctxMenu.y, CONFIRM_W, CONFIRM_H);
    setDeleteError(null);
    setCtxMenu(null);
    setConfirmDelete({ sourceId: src.id, title: src.title, x: pos.x, y: pos.y });
  };

  const handleConfirmDelete = async () => {
    if (!confirmDelete || deletingId) return;
    const id = confirmDelete.sourceId;
    setDeletingId(id);
    setDeleteError(null);
    try {
      // Remote: DELETE + store refresh; local: localStorage persist. The
      // explorer re-renders from the store in both modes.
      await deleteSource(subject.id, id);
    } catch (err) {
      // Keep the popover open with the server message.
      setDeleteError(err instanceof Error && err.message ? err.message : t.deleteFailed);
      setDeletingId(null);
      return;
    }
    setDeletingId(null);
    setConfirmDelete(null);
    setCtxMenu(null);
    setDeleteError(null);
    // Close the deleted tab (mirrors closeTab, using the pre-delete
    // displayedTabIds snapshot) and fall back to the next/first source.
    const wasSelected = selected?.id === id;
    if (displayedTabIds.includes(id)) {
      const remaining = displayedTabIds.filter((tabId) => tabId !== id);
      setOpenTabIds(remaining);
      if (wasSelected) {
        const index = displayedTabIds.indexOf(id);
        const next = remaining[index] ?? remaining[index - 1] ?? remaining[0];
        const fallback = next ?? allSources.find((s) => s.id !== id)?.id ?? null;
        setSelectedId(fallback);
        if (fallback !== id) {
          draftSourceIdRef.current = null;
          metaSourceIdRef.current = null;
          if (!fallback) setDraft(null);
        }
      }
    } else if (wasSelected) {
      const fallback = allSources.find((s) => s.id !== id)?.id ?? null;
      setSelectedId(fallback);
      draftSourceIdRef.current = null;
      metaSourceIdRef.current = null;
      if (!fallback) setDraft(null);
    }
    setSelectedSources((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setRemoteFailed((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const toggleTopic = (id: string) => {
    setCollapsedTopics((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSource = (id: string) => {
    setSelectedSources((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const saveDraft = async () => {
    if (!selected || savingDraftRef.current) return;
    let md = draft ?? selected.body ?? "";
    // Inline #tags missing from the frontmatter are folded into it, so
    // the saved .md itself stays canonical (not just the DB tags).
    if (selected.kind === "note") {
      const parsed = parseFrontmatter(md);
      const fmTags = normalizeTagList(parsed.meta.tags);
      const fmUnion = unionTags(fmTags, extractInlineTags(parsed.body));
      if (fmUnion.join(",") !== fmTags.join(",")) {
        md = serializeFrontmatter({ ...parsed.meta, tags: fmUnion }, parsed.body);
        setDraft(md);
      }
    }
    savingDraftRef.current = true;
    setSavingDraft(true);
    setSaveError(false);
    setSavedMsg(false);
    try {
      // Awaited: `true` only when the body persist succeeded (the store
      // rolls back + returns false otherwise; reindex stays inside the
      // store's remote path, fire-and-forget as before).
      const ok = await updateSourceBody(subject.id, selected.id, md, subjects);
      if (!ok) {
        // Keep the draft exactly as typed (still dirty vs. the rolled-back
        // body) so the user can retry — never fake a save.
        setSaveError(true);
        return;
      }
      // Saving also syncs tags: inline #tags typed in the body join the
      // stored set (additive — removing a #tag never un-stores it).
      if (selected.kind === "note") {
        const parsed = parseFrontmatter(md);
        const union = unionTags(
          normalizeTagList(parsed.meta.tags),
          extractInlineTags(parsed.body),
          selected.tags,
        );
        if (union.join(",") !== normalizeTagList(selected.tags).join(",")) {
          try {
            await updateSourceMeta(subject.id, selected.id, { tags: union });
          } catch {
            // Body is saved; tag sync is best-effort here (the debounced
            // sync retries on the next typing pause).
          }
        }
      }
      setPendingNav(null);
      setSavedMsg(true);
      window.setTimeout(() => setSavedMsg(false), 2500);
    } catch {
      setSaveError(true);
    } finally {
      savingDraftRef.current = false;
      setSavingDraft(false);
    }
  };

  const toggleTagFilter = (tag: string) => {
    setActiveTag((prev) => (prev?.toLowerCase() === tag.toLowerCase() ? null : tag));
  };

  const expandTopic = (topicId: string) => {
    setCollapsedTopics((prev) => {
      if (!prev.has(topicId)) return prev;
      const next = new Set(prev);
      next.delete(topicId);
      return next;
    });
  };

  const handleCreateNote = async (topicId: string) => {
    const title = noteTitle.trim();
    // Empty Enter cancels the inline input (no buttons, no modal).
    if (!title) {
      setNoteDraftTopicId(null);
      setNoteTitle("");
      return;
    }
    if (creatingNote) return;
    setCreatingNote(true);
    setCreateError(null);
    try {
      const newId = await createSourceNote(subject.id, topicId, title);
      if (!newId) throw new Error("createSourceNote failed");
      await refreshSubjects().catch(() => undefined);
      expandTopic(topicId);
      setNoteDraftTopicId(null);
      setNoteTitle("");
      setPendingEditorFocusId(newId);
      openSource(newId);
    } catch {
      setCreateError(t.createFailed);
    } finally {
      setCreatingNote(false);
    }
  };

  const handleCreateTopic = async () => {
    const title = topicTitle.trim();
    if (!title) {
      setNewTopicOpen(false);
      setTopicTitle("");
      return;
    }
    if (creatingTopic) return;
    setCreatingTopic(true);
    setCreateError(null);
    try {
      const newId = await createTopic(subject.id, title);
      if (!newId) throw new Error("createTopic failed");
      await refreshSubjects().catch(() => undefined);
      if (newId) expandTopic(newId);
      setNewTopicOpen(false);
      setTopicTitle("");
    } catch {
      setCreateError(t.createFailed);
    } finally {
      setCreatingTopic(false);
    }
  };

  // --- Properties (frontmatter) editing for notes ---
  // The md draft is rewritten (serializeFrontmatter) and the DB is kept
  // in sync via updateSourceMeta (PATCH /api/sources/[id], optimistic).
  const rewriteFrontmatter = (mutate: (meta: FrontmatterMeta) => FrontmatterMeta) => {
    if (!selected || selected.kind !== "note") return null;
    const parsed = parseFrontmatter(draft ?? selected.body ?? "");
    setDraft(serializeFrontmatter(mutate({ ...parsed.meta }), parsed.body));
    return parsed;
  };

  const commitPropTags = (tokens: string[]) => {
    if (!selected) return;
    const added = normalizeTagList(tokens);
    if (added.length === 0) return;
    const parsed = rewriteFrontmatter((meta) => ({
      ...meta,
      tags: unionTags(normalizeTagList(meta.tags), added),
    }));
    if (!parsed) return;
    const inline = extractInlineTags(parsed.body);
    void updateSourceMeta(subject.id, selected.id, {
      tags: unionTags(normalizeTagList(parsed.meta.tags), added, inline, selected.tags),
    });
  };

  const removePropTag = (tag: string) => {
    if (!selected) return;
    const key = tag.toLowerCase();
    const parsed = rewriteFrontmatter((meta) => ({
      ...meta,
      tags: normalizeTagList(meta.tags).filter((t) => t !== key),
    }));
    if (!parsed) return;
    // DB follows the frontmatter (minus the removed tag); a tag that
    // still exists as an inline #tag in the body comes back via inline.
    void updateSourceMeta(subject.id, selected.id, {
      tags: unionTags(
        normalizeTagList(parsed.meta.tags).filter((t) => t !== key),
        extractInlineTags(parsed.body),
      ),
    });
  };

  const changePropTema = (topicId: string) => {
    if (!selected) return;
    const topic = subject.topics.find((tp) => tp.id === topicId);
    rewriteFrontmatter((meta) => {
      const next = { ...meta };
      if (topic) next.tema = topic.title;
      else delete next.tema;
      return next;
    });
    void updateSourceMeta(subject.id, selected.id, { temaId: topicId || null });
  };

  const handleSaveMeta = async () => {
    if (!selected || metaSaving) return;
    setMetaSaving(true);
    try {
      await updateSourceMeta(subject.id, selected.id, {
        temaId: metaTemaId || null,
        tags: parseTagInput(metaTagsInput),
      });
      setMetaSaved(true);
      window.setTimeout(() => setMetaSaved(false), 2500);
    } finally {
      setMetaSaving(false);
    }
  };

  const requestedTotal = (Object.keys(quizTypes) as QuizTypeKey[]).reduce(
    (sum, key) => sum + (quizTypes[key] ? quizCounts[key] : 0),
    0,
  );

  const generateQuiz = async () => {
    if (generating) return;
    setGenError(null);
    setGenErrorDetail(null);
    if (requestedTotal <= 0) {
      setGenError("noTypes");
      return;
    }
    // Unconfigured or anonymous generation is a login error, never a redirect.
    if (!isSupabaseConfigured || !isUuid(subject.id)) {
      setGenError("login");
      return;
    }
    setGenerating(true);
    try {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.user) {
        setGenError("login");
        return;
      }

      const fuenteIds = [...selectedSources].filter(isUuid);
      const temaIds = subject.topics
        .filter(
          (topic) =>
            isUuid(topic.id) &&
            topic.sources.some((source) => selectedSources.has(source.id)),
        )
        .map((topic) => topic.id);

      const res = await fetch("/api/quizzes/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          materiaId: subject.id,
          fuenteIds,
          temaIds,
          tipos: {
            mcq: quizTypes.mcq ? quizCounts.mcq : 0,
            vf: quizTypes.vf ? quizCounts.vf : 0,
            fill: quizTypes.fill ? quizCounts.fill : 0,
          },
          dificultad: difficulty,
          focus: focus.trim() || undefined,
          locale,
        }),
      });

      let data: { quizId?: string; questionCount?: number; got?: number; error?: string } = {};
      try {
        data = (await res.json()) as typeof data;
      } catch {
        // non-JSON error body: status mapping below still applies
      }

      if (res.status === 401) {
        setGenError("login");
        return;
      }
      if (res.status === 503) {
        setGenError("ai");
        if (data.error) setGenErrorDetail(data.error);
        return;
      }
      if (!res.ok) {
        setGenError("generic");
        if (data.error) setGenErrorDetail(data.error);
        return;
      }
      const got = data.questionCount ?? data.got ?? 0;
      if (!data.quizId || got <= 0) {
        setGenError("empty");
        return;
      }
      if (isDirty) {
        setPendingNav({ kind: "navigate", href: `/quiz/${data.quizId}` });
        return;
      }
      router.push(`/quiz/${data.quizId}`);
    } catch {
      setGenError("generic");
    } finally {
      setGenerating(false);
    }
  };

  // Properties (frontmatter) derivations for the selected note, from the
  // live draft: editable chips = frontmatter ∪ stored; inline-only tags
  // (body #tags not yet in either) render as a read-only sub-row.
  const noteParsed = parseFrontmatter(draft ?? selected?.body ?? "");
  const propEditableTags = unionTags(
    normalizeTagList(noteParsed.meta.tags),
    selected?.tags,
  );
  const propInlineOnlyTags = extractInlineTags(noteParsed.body).filter(
    (tag) => !propEditableTags.includes(tag),
  );

  // Discard the draft (reset to the persisted body) and run the navigation
  // that was blocked by the unsaved-changes prompt.
  const discardPendingNav = () => {
    if (!pendingNav) return;
    const nav = pendingNav;
    setPendingNav(null);
    setDraft(selected?.body ?? "");
    if (selected) draftSourceIdRef.current = selected.id;
    if (nav.kind === "open") doOpenSource(nav.id);
    else if (nav.kind === "closeTab") doCloseTab(nav.id);
    else router.push(nav.href);
  };

  const keepEditingPendingNav = () => setPendingNav(null);

  // Drop/paste-to-embed (wrapper-level only; LiveMarkdownEditor is not
  // edited). POSTs the first image file to /api/ingest/embed and splices
  // the returned markdown into the draft at the editor textarea caret.
  // The textarea is queried from the wrapper container (no ref into
  // LiveMarkdownEditor is available here).
  const insertEmbedImage = async (file: File, container: HTMLElement) => {
    if (!selected || embedInFlightRef.current) return;
    const sourceIdAtStart = selected.id;
    const subjectIdAtStart = subject.id;
    embedInFlightRef.current = true;
    setEmbedStatus("uploading");
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("materiaId", subjectIdAtStart);
      const res = await fetch("/api/ingest/embed", { method: "POST", body: form });
      let data: { ok?: boolean; path?: string; markdown?: string; error?: string } = {};
      try {
        data = (await res.json()) as typeof data;
      } catch {
        // non-JSON body: the res.ok/data.ok gate below still blocks insert
      }
      const markdown =
        res.ok && data.ok
          ? (data.markdown ??
            (data.path ? `![${titleFromFilename(file.name)}](${data.path})` : undefined))
          : undefined;
      if (!markdown) throw new Error(data.error ?? "embed failed");
      // The note (or its editor) changed while uploading: never splice
      // the markdown into a different note's draft.
      if (!container.isConnected || draftSourceIdRef.current !== sourceIdAtStart) {
        setEmbedStatus("idle");
        return;
      }
      const ta = container.querySelector<HTMLTextAreaElement>("textarea");
      const base = ta?.value ?? (draft ?? selected.body ?? "");
      let next: string;
      let caretAfter: number;
      if (ta && typeof ta.selectionStart === "number") {
        const start = Math.min(Math.max(ta.selectionStart, 0), base.length);
        const end = Math.min(Math.max(ta.selectionEnd ?? start, start), base.length);
        next = `${base.slice(0, start)}${markdown}${base.slice(end)}`;
        caretAfter = start + markdown.length;
      } else {
        next =
          base === "" || base.endsWith("\n") ? `${base}${markdown}` : `${base}\n${markdown}`;
        caretAfter = next.length;
      }
      setDraft(next);
      setSaveError(false);
      setSavedMsg(false);
      setEmbedStatus("inserted");
      window.setTimeout(() => {
        setEmbedStatus((prev) => (prev === "inserted" ? "idle" : prev));
      }, 2500);
      requestAnimationFrame(() => {
        const ta2 = container.querySelector<HTMLTextAreaElement>("textarea");
        if (!ta2) return;
        ta2.focus({ preventScroll: true });
        ta2.setSelectionRange(caretAfter, caretAfter);
      });
    } catch {
      setEmbedStatus("error");
    } finally {
      embedInFlightRef.current = false;
    }
  };

  const handleEditorDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    const file = firstEmbedImageFile(e.dataTransfer.files);
    if (!file) return;
    // Image drop onto the note: never let the browser open/navigate to the
    // file, and keep the workspace overlay from also claiming it.
    e.preventDefault();
    e.stopPropagation();
    void insertEmbedImage(file, e.currentTarget);
  };

  const handleEditorPaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
    const file = firstEmbedImageFile(e.clipboardData.files);
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    void insertEmbedImage(file, e.currentTarget);
  };

  const handleEditorDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    // Required for the drop event to fire on the editor at all; the drop
    // handler itself decides image (embed) vs. pass-through.
    if (Array.from(e.dataTransfer.types).includes("Files")) e.preventDefault();
  };

  // Central SPA-navigation guard for <Link>s (subject switcher, manage
  // workspaces, settings, patterns…): those bypass openSource entirely.
  // While dirty, swallow the click and prompt instead; external/hash
  // links are left alone.
  const handleMainClickCapture = (e: ReactMouseEvent<HTMLElement>) => {
    if (!isDirty) return;
    const anchor = (e.target as HTMLElement | null)?.closest?.("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("/")) return;
    e.preventDefault();
    e.stopPropagation();
    if (!pendingNav) setPendingNav({ kind: "navigate", href });
  };

  return (
    <main
      onClickCapture={handleMainClickCapture}
      className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col px-2 pt-2 pb-0 sm:px-3"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
        {/* Ribbon: far-left slim icon rail (Obsidian-style), top row on small screens */}
        <aside className="relative flex shrink-0 flex-row items-center gap-1 rounded-sm border border-zinc-200 bg-zinc-50 p-1 dark:border-zinc-800 dark:bg-zinc-900/60 lg:flex-col lg:items-stretch">
          <button
            type="button"
            onClick={() => setShowExplorer((v) => !v)}
            title={t.sources}
            aria-label={t.sources}
            aria-pressed={showExplorer}
            className={`${RIBBON_BTN} ${showExplorer ? RIBBON_BTN_ACTIVE : ""}`}
          >
            <RibbonIcon>
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
            </RibbonIcon>
          </button>
          <button
            type="button"
            onClick={() => setShowWorkspaces((v) => !v)}
            title={t.subjects}
            aria-label={t.subjects}
            aria-pressed={showWorkspaces}
            className={`${RIBBON_BTN} ${showWorkspaces ? RIBBON_BTN_ACTIVE : ""}`}
          >
            <RibbonIcon>
              <polygon points="12 2 2 7 12 12 22 7 12 2" />
              <polyline points="2 17 12 22 22 17" />
              <polyline points="2 12 12 17 22 12" />
            </RibbonIcon>
          </button>
          <button
            type="button"
            onClick={() => setGeneratorOpen((v) => !v)}
            title={t.generateQuiz}
            aria-label={t.generateQuiz}
            aria-pressed={generatorOpen}
            className={`${RIBBON_BTN} ${generatorOpen ? RIBBON_BTN_ACTIVE : ""}`}
          >
            <RibbonIcon>
              <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
            </RibbonIcon>
          </button>
          <Link
            href={`/subjects/${subject.id}/patterns`}
            title={t.patterns}
            aria-label={t.patterns}
            className={RIBBON_BTN}
          >
            <RibbonIcon>
              <line x1="18" y1="20" x2="18" y2="10" />
              <line x1="12" y1="20" x2="12" y2="4" />
              <line x1="6" y1="20" x2="6" y2="14" />
            </RibbonIcon>
          </Link>
          <div className="flex-1 lg:flex-none" />
          <Link href="/settings" title={t.settings} aria-label={t.settings} className={RIBBON_BTN}>
            <RibbonIcon>
              <line x1="4" y1="21" x2="4" y2="14" />
              <line x1="4" y1="10" x2="4" y2="3" />
              <line x1="12" y1="21" x2="12" y2="12" />
              <line x1="12" y1="8" x2="12" y2="3" />
              <line x1="20" y1="21" x2="20" y2="16" />
              <line x1="20" y1="12" x2="20" y2="3" />
              <line x1="1" y1="14" x2="7" y2="14" />
              <line x1="9" y1="8" x2="15" y2="8" />
              <line x1="17" y1="16" x2="23" y2="16" />
            </RibbonIcon>
          </Link>

          {/* Workspaces (materias) switcher popover */}
          {showWorkspaces && (
            <div className="absolute left-0 top-full z-30 mt-1 w-56 rounded-sm border border-zinc-200 bg-white p-1 shadow-lg dark:border-zinc-800 dark:bg-zinc-900 lg:left-full lg:top-0 lg:ml-2 lg:mt-0">
              <p className="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
                {t.subjects}
              </p>
              <Link
                href="/"
                onClick={() => setShowWorkspaces(false)}
                className="flex items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] font-medium text-blue-700 hover:bg-zinc-100 dark:text-blue-300 dark:hover:bg-zinc-800"
              >
                <span className="truncate">{t.manageWorkspaces}</span>
                <span aria-hidden="true" className="ml-auto text-xs text-zinc-400">
                  ›
                </span>
              </Link>
              {subjects.map((s) => (
                <Link
                  key={s.id}
                  href={`/subjects/${s.id}`}
                  onClick={() => setShowWorkspaces(false)}
                  className={`flex items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                    s.id === subject.id
                      ? "font-medium text-blue-700 dark:text-blue-300"
                      : "text-zinc-700 dark:text-zinc-300"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: s.color }}
                  />
                  <span className="truncate">{s.name}</span>
                  {s.id === subject.id && <span className="ml-auto text-xs">✓</span>}
                </Link>
              ))}
              {/* Create a workspace from the switcher and jump into it */}
              <form
                className="mt-1 flex items-center gap-1 border-t border-zinc-200 px-1 pt-2 dark:border-zinc-800"
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = newWorkspaceName.trim();
                  if (!name || creatingWorkspace) return;
                  setCreatingWorkspace(true);
                  void addSubject(name)
                    .then((newId) => {
                      setNewWorkspaceName("");
                      setShowWorkspaces(false);
                      if (newId) router.push(`/subjects/${newId}`);
                    })
                    .finally(() => setCreatingWorkspace(false));
                }}
              >
                <label className="sr-only" htmlFor="switcher-new-workspace">
                  {t.newWorkspace}
                </label>
                <input
                  id="switcher-new-workspace"
                  value={newWorkspaceName}
                  onChange={(e) => setNewWorkspaceName(e.target.value)}
                  placeholder={t.newWorkspace}
                  disabled={creatingWorkspace}
                  className="min-w-0 flex-1 rounded-sm border border-zinc-300 px-1.5 py-1 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
                />
                <button
                  type="submit"
                  disabled={creatingWorkspace || !newWorkspaceName.trim()}
                  aria-label={t.newWorkspace}
                  className="shrink-0 rounded-sm bg-zinc-900 px-2 py-1 text-[13px] font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                >
                  +
                </button>
              </form>
            </div>
          )}
        </aside>

        {/* File explorer: Tema > Fuentes of THIS materia only */}
        {showExplorer && (
          <aside className="order-3 w-full shrink-0 rounded-sm border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900/40 lg:order-2 lg:w-[260px]">
            <div className="flex items-center pr-0.5">
              <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
                {t.sources}
              </p>
              <button
                type="button"
                title={t.newTopic}
                aria-label={t.newTopic}
                aria-expanded={newTopicOpen}
                onClick={() => {
                  setCreateError(null);
                  setNewTopicOpen((v) => !v);
                  setTopicTitle("");
                }}
                className="ml-auto flex h-7 w-7 items-center justify-center rounded-sm text-base leading-none text-zinc-500 opacity-60 transition-opacity hover:bg-zinc-200 hover:text-zinc-900 hover:opacity-100 focus-visible:opacity-100 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              >
                +
              </button>
            </div>
            <h1 className="px-1 text-sm font-semibold">
              <Link href="/" title={t.manageWorkspaces} className="hover:underline">
                {subject.name}
              </Link>
            </h1>
            <p className="mb-2 px-1 text-[11px] text-zinc-500">{t.basedOnlyOn}</p>

            {/* New topic: inline input only (Enter creates, Esc/empty cancels) */}
            {newTopicOpen && (
              <form
                className="mb-1.5 flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCreateTopic();
                }}
              >
                <label className="sr-only" htmlFor="new-topic-title">{t.topicTitlePlaceholder}</label>
                <input
                  id="new-topic-title"
                  autoFocus
                  value={topicTitle}
                  onChange={(e) => setTopicTitle(e.target.value)}
                  placeholder={t.topicTitlePlaceholder}
                  disabled={creatingTopic}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setNewTopicOpen(false);
                      setTopicTitle("");
                    }
                  }}
                  className="min-w-0 flex-1 rounded-sm border border-zinc-300 px-1.5 py-1 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
                />
              </form>
            )}

            {/* Search + active tag filter (combined) */}
            <label className="mb-1 block px-0.5">
              <span className="sr-only">{t.searchSources}</span>
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t.searchSources}
                className="w-full rounded-sm border border-zinc-300 px-2 py-1 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
              />
            </label>
            {activeTag && (
              <div className="mb-1 flex items-center gap-1.5 px-1 text-[11px] text-zinc-500">
                <span>
                  {t.filterByTag}: <TagChip tag={activeTag} active onClick={() => setActiveTag(null)} />
                </span>
                <button
                  type="button"
                  onClick={() => setActiveTag(null)}
                  className="font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  {t.clearFilter}
                </button>
              </div>
            )}
            {createError && (
              <p role="alert" className="mb-1 px-1 text-[11px] text-red-600 dark:text-red-400">
                {createError}
              </p>
            )}

            {/* Segmented tabs over the tree: by tema (default) or by kind.
                Exams is grouped by exam, not by tema (below). */}
            <div
              role="tablist"
              aria-label={t.sources}
              className="mb-1.5 flex overflow-hidden rounded-sm border border-zinc-300 dark:border-zinc-700"
            >
              {(
                [
                  ["topics", t.topics],
                  ["notes", t.tabNotes],
                  ["pdfs", t.tabPdfs],
                  ["media", t.tabMedia],
                  ["exams", t.examsSection],
                ] as [ExplorerTab, string][]
              ).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={explorerTab === tab}
                  onClick={() => setExplorerTab(tab)}
                  className={`min-w-0 flex-1 px-1 py-1 text-[11px] font-medium leading-4 ${
                    explorerTab === tab
                      ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "bg-white text-zinc-600 hover:bg-zinc-100 dark:bg-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800"
                  }`}
                >
                  <span className="block truncate">{label}</span>
                </button>
              ))}
            </div>

            {explorerTab === "exams" ? (
              <div>
                {/* Exams are entities; attempts live inside each exam.
                    "New exam" only asks a name (no file) and then opens
                    the attempt-upload config preselected for it. */}
                <div className="mb-1.5 px-0.5">
                  <button
                    type="button"
                    onClick={() => setNewExamOpen((v) => !v)}
                    aria-expanded={newExamOpen}
                    className="w-full rounded-sm border border-zinc-300 px-2 py-1 text-left text-[12px] font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
                  >
                    + {t.newExam}
                  </button>
                  {newExamOpen && (
                    <form
                      className="mt-1 flex items-center gap-1"
                      onSubmit={(e) => {
                        e.preventDefault();
                        handleCreateExam();
                      }}
                    >
                      <label className="sr-only" htmlFor="new-exam-name">{t.exam}</label>
                      <input
                        id="new-exam-name"
                        autoFocus
                        value={newExamName}
                        onChange={(e) => setNewExamName(e.target.value)}
                        placeholder={t.examNewPlaceholder}
                        className="min-w-0 flex-1 rounded-sm border border-zinc-300 px-1.5 py-1 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
                      />
                      <button
                        type="submit"
                        disabled={!slugifyExamName(newExamName)}
                        aria-label={t.newExam}
                        className="shrink-0 rounded-sm bg-zinc-900 px-2 py-1 text-[13px] font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                      >
                        +
                      </button>
                    </form>
                  )}
                </div>
                <div className="mb-1.5 flex flex-wrap gap-1 px-0.5" role="group" aria-label={t.examsSection}>
                  {(
                    [
                      ["all", t.examStatusAll],
                      ["notAnalyzed", t.examStatusNotAnalyzed],
                      ["error", t.examStatusError],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={examStatusFilter === value}
                      onClick={() => setExamStatusFilter(value)}
                      className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        examStatusFilter === value
                          ? "bg-blue-600 text-white hover:bg-blue-500 dark:bg-blue-500 dark:text-zinc-950"
                          : "bg-zinc-200/70 text-zinc-600 hover:bg-zinc-300/70 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {examGroups.length === 0 ? (
                  <p className="px-1 py-1 text-[12px] text-zinc-500">
                    {examStatusFilter === "all" ? t.noSourcesYet : t.noAttemptsYet}
                  </p>
                ) : (
                  examGroups.map((group) => (
                    <div key={group.slug ?? "__unassigned"} className="mb-2">
                      <div className="flex items-center gap-1.5 px-1 py-0.5">
                        <p className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                          {group.slug ? prettifyExamSlug(group.slug) : t.unassignedExam}
                        </p>
                        <span className="shrink-0 rounded-full bg-zinc-200/70 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                          {t.attemptsCount.replace("{count}", String(group.attempts.length))}
                        </span>
                        {group.slug && (
                          <>
                            <button
                              type="button"
                              onClick={() => openAttachExamPaperForExam(group.slug as string)}
                              className="shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-600/10 hover:underline dark:text-blue-400"
                            >
                              {t.attachExamPaper}
                            </button>
                            <button
                              type="button"
                              onClick={() => openUploadAttemptForExam(group.slug as string)}
                              className="shrink-0 rounded-sm px-1.5 py-0.5 text-[11px] font-medium text-blue-600 hover:bg-blue-600/10 hover:underline dark:text-blue-400"
                            >
                              {t.uploadAttempt}
                            </button>
                          </>
                        )}
                      </div>
                      {group.papers.map((paper) => (
                        <div
                          key={paper.id}
                          className="ml-2"
                          onContextMenu={(e) => {
                            e.preventDefault();
                            openCtxMenuAt(paper.id, e.clientX, e.clientY);
                          }}
                        >
                          <button
                            type="button"
                            onClick={() => openSource(paper.id)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              openCtxMenuAt(paper.id, e.clientX, e.clientY);
                            }}
                            title={paper.title}
                            className={`flex w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-[13px] leading-5 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                              selected?.id === paper.id
                                ? "bg-blue-600/10 font-medium text-blue-700 dark:bg-blue-400/10 dark:text-blue-300"
                                : "text-zinc-700 dark:text-zinc-300"
                            }`}
                          >
                            <span className="shrink-0 rounded-full bg-zinc-900 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-white dark:bg-zinc-100 dark:text-zinc-900">
                              {t.examPaper}
                            </span>
                            <span className="min-w-0 flex-1 truncate" title={paper.title}>
                              {paper.title}
                            </span>
                            {isFailedSource(paper) && (
                              <span aria-hidden="true" className="shrink-0 text-[11px] leading-none text-red-600 dark:text-red-400">
                                ⚠
                              </span>
                            )}
                          </button>
                        </div>
                      ))}
                      {group.attempts.length === 0 ? (
                        <p className="ml-2 px-1.5 py-1 text-[12px] text-zinc-500">{t.noAttemptsYet}</p>
                      ) : (
                      <ul className="space-y-px border-l border-zinc-200 pl-2 ml-2 dark:border-zinc-800">
                        {group.attempts.map((source, attemptIndex) => {
                        const tags = effectiveTags(source);
                        const failed = isFailedSource(source);
                        const failedError = failed ? failedErrorFor(source) : null;
                        return (
                          <li
                            key={source.id}
                            className="py-px"
                            onContextMenu={(e) => {
                              e.preventDefault();
                              openCtxMenuAt(source.id, e.clientX, e.clientY);
                            }}
                          >
                            <div
                              className={`flex w-full items-center gap-0.5 rounded-sm px-1.5 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                                selected?.id === source.id
                                  ? "bg-blue-600/10 font-medium text-blue-700 dark:bg-blue-400/10 dark:text-blue-300"
                                  : "text-zinc-700 dark:text-zinc-300"
                              }`}
                            >
                              <button
                                type="button"
                                ref={(el) => {
                                  if (el) sourceRowRefs.current.set(source.id, el);
                                  else sourceRowRefs.current.delete(source.id);
                                }}
                                data-source-row={source.id}
                                onClick={() => openSource(source.id)}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  openCtxMenuAt(source.id, e.clientX, e.clientY);
                                }}
                                title={failed ? failedError ?? t.errorStatus : source.title}
                                className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] leading-5"
                              >
                                <span
                                  aria-hidden="true"
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    failed
                                      ? "bg-red-500"
                                      : source.status === "ready"
                                        ? "bg-emerald-500"
                                        : "bg-amber-400"
                                  }`}
                                />
                                <span className="flex min-w-0 flex-1 flex-col">
                                  <span className="flex min-w-0 items-center gap-1">
                                    <span className="truncate" title={source.title}>
                                      {source.title}
                                    </span>
                                    {failed && (
                                      <span
                                        aria-hidden="true"
                                        title={t.errorStatus}
                                        className="shrink-0 text-[11px] leading-none text-red-600 dark:text-red-400"
                                      >
                                        ⚠
                                      </span>
                                    )}
                                  </span>
                                  <span className="truncate text-[11px] font-normal leading-4 text-zinc-500 dark:text-zinc-400">
                                    {t.attemptNumber.replace("{n}", String(attemptIndex + 1))} ·{" "}
                                    {source.topicTitle} · {statusLabelFor(source)}
                                  </span>
                                  {failed && (
                                    <span
                                      title={failedError ?? undefined}
                                      className="truncate text-[11px] font-normal leading-4 text-red-600 dark:text-red-400"
                                    >
                                      {failedError ?? t.errorStatus}
                                    </span>
                                  )}
                                </span>
                              </button>
                              <button
                                type="button"
                                data-ctx-trigger={source.id}
                                aria-haspopup="menu"
                                aria-expanded={
                                  ctxMenu?.sourceId === source.id ||
                                  confirmDelete?.sourceId === source.id
                                }
                                aria-label={`${t.sourceActions}: ${source.title}`}
                                title={`${t.sourceActions}: ${source.title}`}
                                onClick={(e) => {
                                  if (
                                    ctxMenu?.sourceId === source.id &&
                                    !confirmDelete
                                  ) {
                                    closeCtxMenu(false);
                                  } else {
                                    openCtxMenuFromButton(source.id, e.currentTarget);
                                  }
                                }}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  openCtxMenuFromButton(source.id, e.currentTarget);
                                }}
                                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[13px] leading-none text-zinc-500 opacity-60 transition-opacity hover:bg-zinc-200 hover:text-zinc-900 hover:opacity-100 focus-visible:opacity-100 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                              >
                                ···
                              </button>
                            </div>
                            {tags.length > 0 && (
                              <div className="flex flex-wrap gap-1 px-1.5 pb-0.5 pt-px">
                                {tags.map((tag) => (
                                  <TagChip
                                    key={tag.toLowerCase()}
                                    tag={tag}
                                    active={activeTag !== null && tagMatchesFilter(tag, activeTag)}
                                    onClick={() => toggleTagFilter(tag)}
                                  />
                                ))}
                              </div>
                            )}
                          </li>
                        );
                      })}
                      </ul>
                      )}
                    </div>
                  ))
                )}
              </div>
            ) : (
              <>
            {subject.topics.map((topic) => {
              const filtering = Boolean(
                activeTag || searchQuery.trim() || explorerTab !== "topics",
              );
              const visibleSources = topic.sources.filter(
                (source) =>
                  matchesExplorerTab(source) &&
                  sourceMatchesFilter(source, activeTag, searchQuery),
              );
              const creatingHere = noteDraftTopicId === topic.id;
              if (filtering && visibleSources.length === 0 && !creatingHere) return null;
              const collapsed = !filtering && collapsedTopics.has(topic.id);
              return (
                <div key={topic.id} className="mb-1">
                  <div className="flex items-center gap-0.5 pr-0.5">
                    <button
                      type="button"
                      onClick={() => toggleTopic(topic.id)}
                      aria-expanded={!collapsed}
                      className="flex min-w-0 flex-1 items-center gap-1 rounded-sm px-1 py-1 text-left text-[11px] font-semibold uppercase tracking-wide text-zinc-500 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
                    >
                      <span className="text-[9px]">{collapsed ? "▸" : "▾"}</span>
                      <span className="truncate">{topic.title}</span>
                    </button>
                    <button
                      type="button"
                      title={`${t.newNote} — ${topic.title}`}
                      aria-label={`${t.newNote} — ${topic.title}`}
                      onClick={() => {
                        expandTopic(topic.id);
                        setCreateError(null);
                        setNoteDraftTopicId(creatingHere ? null : topic.id);
                        setNoteTitle("");
                      }}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-base leading-none text-zinc-500 opacity-60 transition-opacity hover:bg-zinc-200 hover:text-zinc-900 hover:opacity-100 focus-visible:opacity-100 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                    >
                      +
                    </button>
                  </div>
                  {creatingHere && (
                    <form
                      className="mb-1 ml-2 flex items-center gap-1 pl-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleCreateNote(topic.id);
                      }}
                    >
                      <label className="sr-only" htmlFor={`new-note-${topic.id}`}>{t.noteTitlePlaceholder}</label>
                      <input
                        id={`new-note-${topic.id}`}
                        autoFocus
                        value={noteTitle}
                        onChange={(e) => setNoteTitle(e.target.value)}
                        placeholder={t.noteTitlePlaceholder}
                        disabled={creatingNote}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setNoteDraftTopicId(null);
                            setNoteTitle("");
                          }
                        }}
                        className="min-w-0 flex-1 rounded-sm border border-zinc-300 px-1.5 py-1 text-[13px] dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </form>
                  )}
                  {!collapsed && (
                    <ul className="mb-1 ml-2 space-y-px border-l border-zinc-200 pl-2 dark:border-zinc-800">
                      {visibleSources.map((source: Source) => {
                        const tags = effectiveTags(source);
                        const failed = isFailedSource(source);
                        const failedError = failed ? failedErrorFor(source) : null;
                        return (
                          <li
                            key={source.id}
                            className="py-px"
                            onContextMenu={(e) => {
                              e.preventDefault();
                              openCtxMenuAt(source.id, e.clientX, e.clientY);
                            }}
                          >
                            <div
                              className={`flex w-full items-center gap-0.5 rounded-sm px-1.5 py-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${
                                selected?.id === source.id
                                  ? "bg-blue-600/10 font-medium text-blue-700 dark:bg-blue-400/10 dark:text-blue-300"
                                  : "text-zinc-700 dark:text-zinc-300"
                              }`}
                            >
                            <button
                              type="button"
                              ref={(el) => {
                                if (el) sourceRowRefs.current.set(source.id, el);
                                else sourceRowRefs.current.delete(source.id);
                              }}
                              data-source-row={source.id}
                              onClick={() => openSource(source.id)}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                openCtxMenuAt(source.id, e.clientX, e.clientY);
                              }}
                              title={failed ? failedError ?? t.errorStatus : source.title}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] leading-5"
                            >
                              <span
                                aria-hidden="true"
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  failed
                                    ? "bg-red-500"
                                    : source.status === "ready"
                                      ? "bg-emerald-500"
                                      : "bg-amber-400"
                                }`}
                              />
                              <span className="shrink-0 text-[10px] text-zinc-400">
                                {kindLabelForSource(source)}
                              </span>
                              <span className="flex min-w-0 flex-1 flex-col">
                                <span className="flex min-w-0 items-center gap-1">
                                  <span className="truncate" title={source.title}>
                                    {source.title}
                                  </span>
                                  {failed && (
                                    <span
                                      aria-hidden="true"
                                      title={t.errorStatus}
                                      className="shrink-0 text-[11px] leading-none text-red-600 dark:text-red-400"
                                    >
                                      ⚠
                                    </span>
                                  )}
                                </span>
                                {failed && (
                                  <span
                                    title={failedError ?? undefined}
                                    className="truncate text-[11px] font-normal leading-4 text-red-600 dark:text-red-400"
                                  >
                                    {failedError ?? t.errorStatus}
                                  </span>
                                )}
                              </span>
                            </button>
                            <button
                              type="button"
                              data-ctx-trigger={source.id}
                              aria-haspopup="menu"
                              aria-expanded={
                                ctxMenu?.sourceId === source.id ||
                                confirmDelete?.sourceId === source.id
                              }
                              aria-label={`${t.sourceActions}: ${source.title}`}
                              title={`${t.sourceActions}: ${source.title}`}
                              onClick={(e) => {
                                if (
                                  ctxMenu?.sourceId === source.id &&
                                  !confirmDelete
                                ) {
                                  closeCtxMenu(false);
                                } else {
                                  openCtxMenuFromButton(source.id, e.currentTarget);
                                }
                              }}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openCtxMenuFromButton(source.id, e.currentTarget);
                              }}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[13px] leading-none text-zinc-500 opacity-60 transition-opacity hover:bg-zinc-200 hover:text-zinc-900 hover:opacity-100 focus-visible:opacity-100 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                            >
                              ···
                            </button>
                            </div>
                            {tags.length > 0 && (
                              <div className="flex flex-wrap gap-1 px-1.5 pb-0.5 pt-px">
                                {tags.map((tag) => (
                                  <TagChip
                                    key={tag.toLowerCase()}
                                    tag={tag}
                                    active={activeTag !== null && tagMatchesFilter(tag, activeTag)}
                                    onClick={() => toggleTagFilter(tag)}
                                  />
                                ))}
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
              </>
            )}

            {/* Upload sections (collapsible, Obsidian-style) */}
            <UploadSection
              preset="exam"
              title={t.examsSection}
              subjectId={subject.id}
              topics={subject.topics}
              isAuthed={isAuthed}
              t={t}
              refreshSubjects={refreshSubjects}
              examGroupSlugs={examGroupSlugs}
              droppedFile={droppedUpload?.preset === "exam" ? droppedUpload : null}
              forcedExam={forcedExam}
              onUploaded={(id) => openSource(id)}
            />
            <UploadSection
              preset="pdfs"
              title={t.pdfsSection}
              subjectId={subject.id}
              topics={subject.topics}
              isAuthed={isAuthed}
              t={t}
              refreshSubjects={refreshSubjects}
              droppedFile={droppedUpload?.preset === "pdfs" ? droppedUpload : null}
              onUploaded={(id) => openSource(id)}
            />
            <UploadSection
              preset="media"
              title={t.tabMedia}
              subjectId={subject.id}
              topics={subject.topics}
              isAuthed={isAuthed}
              t={t}
              refreshSubjects={refreshSubjects}
              droppedFile={droppedUpload?.preset === "media" ? droppedUpload : null}
              onUploaded={(id) => openSource(id)}
            />
          </aside>
        )}

        {/* Center: tabbed editor surface */}
        <section className="order-2 min-w-0 flex-1 overflow-hidden rounded-sm border border-zinc-200 bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900/40 lg:order-3">
          {/* Failed-ingestion warning: only for the current materia, derived
              from the store (plus the /failed fallback map). Dismissal is
              session state only — no persistence. */}
          {!bannerDismissed && failedSources.length > 0 && (
            <div
              role="alert"
              className="border-b border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-900 dark:border-red-900 dark:bg-red-950/60 dark:text-red-100"
            >
              <div className="flex items-start gap-2">
                <p className="min-w-0 flex-1 font-medium">
                  <span aria-hidden="true" className="mr-1 text-red-600 dark:text-red-400">
                    ⚠
                  </span>
                  {t.failedFilesCount.replace("{count}", String(failedSources.length))}
                </p>
                <button
                  type="button"
                  onClick={() => setBannerDismissed(true)}
                  aria-label={t.dismiss}
                  title={t.dismiss}
                  className="shrink-0 rounded-sm px-1.5 leading-5 text-red-700 hover:bg-red-100 dark:text-red-300 dark:hover:bg-red-900/60"
                >
                  ×
                </button>
              </div>
              <ul className="mt-1 space-y-1">
                {failedSources.slice(0, 3).map((source) => {
                  const err = failedErrorFor(source);
                  return (
                    <li key={source.id} className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openSource(source.id)}
                        title={source.title}
                        className="min-w-0 max-w-[45%] truncate font-medium hover:underline"
                      >
                        {source.title}
                      </button>
                      {err && (
                        <span title={err} className="min-w-0 flex-1 truncate text-[12px] text-red-700 dark:text-red-300">
                          {err}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRetryIngest(source.id)}
                        disabled={retryingId !== null}
                        className="ml-auto shrink-0 rounded-sm bg-red-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-red-500 disabled:opacity-50 dark:bg-red-500 dark:hover:bg-red-400"
                      >
                        {retryingId === source.id ? t.retrying : t.retry}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {failedSources.length > 3 && (
                <p className="mt-1 text-[11px] text-red-700 dark:text-red-300">
                  +{failedSources.length - 3}
                </p>
              )}
              {retryAiBlocked && (
                <p className="mt-1.5 text-[12px]">
                  {t.retryAiNotConfigured}{" "}
                  <Link href="/settings" className="font-medium underline">
                    {t.settings}
                  </Link>
                </p>
              )}
              {!retryAiBlocked && retryError && (
                <p className="mt-1.5 text-[12px]">{retryError}</p>
              )}
            </div>
          )}
          {selected ? (
            <>
              {/* Open-file tabs */}
              <div className="flex items-stretch gap-px overflow-x-auto border-b border-zinc-200 bg-zinc-100/70 dark:border-zinc-800 dark:bg-zinc-900/70">
                {displayedTabIds.map((id) => {
                  const tab = sourceById.get(id);
                  if (!tab) return null;
                  const active = tab.id === selected.id;
                  return (
                    <div
                      key={tab.id}
                      className={`flex shrink-0 items-center gap-1.5 border-r border-zinc-200 py-1.5 pl-3 pr-1.5 text-[13px] dark:border-zinc-800 ${
                        active
                          ? "bg-white font-medium text-zinc-900 dark:bg-zinc-950 dark:text-zinc-50"
                          : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => openSource(tab.id)}
                        className="max-w-[180px] truncate"
                        title={tab.title}
                      >
                        {tab.title}
                      </button>
                      <button
                        type="button"
                        onClick={() => closeTab(tab.id)}
                        aria-label={tab.title}
                        title={tab.title}
                        className="rounded-sm px-1 leading-4 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>

              <div className="p-3">
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold">{selected.title}</h2>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] ${
                      isFailedSource(selected)
                        ? "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200"
                        : "bg-zinc-200/70 dark:bg-zinc-800"
                    }`}
                  >
                    {kindLabelForSource(selected)} · {statusLabelFor(selected)}
                  </span>
                  {isFailedSource(selected) && failedErrorFor(selected) && (
                    <span
                      title={failedErrorFor(selected) ?? undefined}
                      className="max-w-full truncate text-[11px] text-red-600 dark:text-red-400"
                    >
                      {failedErrorFor(selected)}
                    </span>
                  )}
                  {effectiveTags(selected, selected.kind === "note" ? draft ?? undefined : undefined).map((tag) => (
                    <TagChip
                      key={tag.toLowerCase()}
                      tag={tag}
                      active={activeTag !== null && tagMatchesFilter(tag, activeTag)}
                      onClick={() => toggleTagFilter(tag)}
                    />
                  ))}
                </div>

                {/* Unsaved-changes confirm (blocks navigation away from a
                    dirty draft; mirrors the delete-confirm popover style,
                    anchored inline under the editor header). */}
                {pendingNav && (
                  <div
                    role="dialog"
                    aria-label={UNSAVED_CHANGES_NOTE[locale]}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") keepEditingPendingNav();
                    }}
                    onContextMenu={(e) => e.preventDefault()}
                    className="mb-3 max-w-sm rounded-sm border border-zinc-200 bg-white p-3 shadow-lg dark:border-zinc-800 dark:bg-zinc-900"
                  >
                    <p className="text-[13px] font-medium">
                      {UNSAVED_CHANGES_NOTE[locale]}
                    </p>
                    <div className="mt-3 flex items-center justify-end gap-2">
                      <button
                        type="button"
                        autoFocus
                        onClick={keepEditingPendingNav}
                        className="rounded-sm border border-zinc-300 px-3 py-1.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      >
                        {KEEP_EDITING_NOTE[locale]}
                      </button>
                      <button
                        type="button"
                        onClick={discardPendingNav}
                        className="rounded-sm bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-red-500 dark:bg-red-500 dark:hover:bg-red-400"
                      >
                        {DISCARD_NOTE[locale]}
                      </button>
                    </div>
                  </div>
                )}

                {selected.kind === "note" ? (
                  <>
                    {/* Properties: frontmatter view, separated from the body.
                        Tags here rewrite the frontmatter in md_content and
                        PATCH the stored tags (both stay in sync). */}
                    <div className="mb-3 rounded-sm border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900/60">
                      <button
                        type="button"
                        onClick={() => setPropsOpen((v) => !v)}
                        aria-expanded={propsOpen}
                        className="flex w-full items-center justify-between rounded-sm px-3 py-1.5 text-left text-[12px] font-semibold text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      >
                        <span>{t.properties}</span>
                        <span className="text-[10px] text-zinc-400">{propsOpen ? "▾" : "▸"}</span>
                      </button>
                      {propsOpen && (
                        <div className="space-y-2 border-t border-zinc-200 px-3 py-2 text-[13px] dark:border-zinc-800">
                          <label className="grid grid-cols-[72px_1fr] items-center gap-2">
                            <span className="text-zinc-500">{t.uploadTopicLabel}</span>
                            <select
                              value={selected.topicId ?? ""}
                              onChange={(e) => changePropTema(e.target.value)}
                              className="w-full rounded-sm border border-zinc-300 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-900"
                            >
                              <option value="">{t.noTopic}</option>
                              {subject.topics.map((topic) => (
                                <option key={topic.id} value={topic.id}>
                                  {topic.title}
                                </option>
                              ))}
                            </select>
                          </label>
                          <div className="grid grid-cols-[72px_1fr] items-start gap-2">
                            <span className="pt-0.5 text-zinc-500">{t.tagsLabel}</span>
                            <div>
                              <div className="flex flex-wrap items-center gap-1">
                                {propEditableTags.map((tag) => (
                                  <span
                                    key={tag}
                                    className="inline-flex items-center gap-0.5 rounded-full bg-blue-600/10 py-0.5 pl-2 pr-1 text-[11px] text-blue-700 dark:bg-blue-400/10 dark:text-blue-300"
                                  >
                                    {tag}
                                    <button
                                      type="button"
                                      onClick={() => removePropTag(tag)}
                                      aria-label={`${t.removeTag}: ${tag}`}
                                      title={`${t.removeTag}: ${tag}`}
                                      className="rounded-full px-0.5 leading-none hover:bg-blue-600/20 dark:hover:bg-blue-400/20"
                                    >
                                      ×
                                    </button>
                                  </span>
                                ))}
                                {/* Obsidian Properties style: plain tags separated
                                    by commas, no `#` needed (a leading # is stripped
                                    by normalization). Backspace on empty removes
                                    the last chip. */}
                                <input
                                  value={propsTagInput}
                                  onChange={(e) => {
                                    const value = e.target.value;
                                    if (value.includes(",")) {
                                      const parts = value.split(",");
                                      commitPropTags(parts.slice(0, -1));
                                      setPropsTagInput(parts[parts.length - 1]);
                                    } else {
                                      setPropsTagInput(value);
                                    }
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      commitPropTags(propsTagInput.split(","));
                                      setPropsTagInput("");
                                    } else if (
                                      e.key === "Backspace" &&
                                      propsTagInput === "" &&
                                      propEditableTags.length > 0
                                    ) {
                                      e.preventDefault();
                                      removePropTag(propEditableTags[propEditableTags.length - 1]);
                                    }
                                  }}
                                  placeholder={t.uploadTagsPlaceholder}
                                  aria-label={t.tagsLabel}
                                  className="min-w-[7rem] flex-1 rounded-sm border border-zinc-300 px-1.5 py-0.5 text-[12px] dark:border-zinc-700 dark:bg-zinc-900"
                                />
                              </div>
                              {propInlineOnlyTags.length > 0 && (
                                <p className="mt-1 text-[11px] text-zinc-500">
                                  {t.tagsLabel} · {t.tagsFromNote}:{" "}
                                  {propInlineOnlyTags.map((tag) => `#${tag}`).join(" ")}
                                </p>
                              )}
                            </div>
                          </div>
                          <div className="grid grid-cols-[72px_1fr] items-center gap-2">
                            <span className="text-zinc-500">{t.metaKind}</span>
                            <span className="text-zinc-600 dark:text-zinc-300">
                              {kindLabelForSource(selected)}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                    {/* `data-note-editor`: drops inside here are note embeds,
                        not workspace uploads (the overlay must skip them). */}
                    <div
                      data-note-editor="true"
                      onDrop={handleEditorDrop}
                      onPaste={handleEditorPaste}
                      onDragOver={handleEditorDragOver}
                    >
                      <LiveMarkdownEditor
                        key={selected.id}
                        value={draft ?? selected.body ?? ""}
                        onChange={(value) => {
                          setDraft(value);
                          setSaveError(false);
                          setSavedMsg(false);
                        }}
                        ariaLabel={selected.title}
                        autoFocus={pendingEditorFocusId === selected.id}
                        hideFrontmatter={propsOpen}
                      />
                    </div>
                    <div className="mt-2 flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void saveDraft()}
                        disabled={savingDraft}
                        className="rounded-sm bg-zinc-900 px-4 py-2 text-[13px] font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                      >
                        {t.save}
                      </button>
                      {savedMsg && <span className="text-xs text-emerald-600">{t.saved}</span>}
                      {saveError && (
                        <span role="alert" className="text-xs text-red-600 dark:text-red-400">
                          {SAVE_ERROR_NOTE[locale]}
                        </span>
                      )}
                      {embedStatus === "uploading" && (
                        <span role="status" className="text-xs text-zinc-500">
                          {EMBED_UPLOADING_NOTE[locale]}
                        </span>
                      )}
                      {embedStatus === "inserted" && (
                        <span className="text-xs text-emerald-600">
                          {EMBED_INSERTED_NOTE[locale]}
                        </span>
                      )}
                      {embedStatus === "error" && (
                        <span role="alert" className="text-xs text-red-600 dark:text-red-400">
                          {EMBED_ERROR_NOTE[locale]}
                        </span>
                      )}
                    </div>
                  </>
                ) : selectedFile?.status === "ok" ? (
                  selected.kind === "pdf" ? (
                    <iframe
                      src={selectedFile.url}
                      title={selected.title}
                      className="h-[70vh] w-full rounded border"
                    />
                  ) : selected.kind === "media" &&
                    /\.(mp4|webm)$/i.test(selectedFile.titulo) ? (
                    <video
                      controls
                      src={selectedFile.url}
                      className="max-h-[70vh] w-full rounded border"
                    />
                  ) : (
                    /* eslint-disable-next-line @next/next/no-img-element -- signed Supabase URL; next/image is not configured for it */
                    <img
                      src={selectedFile.url}
                      alt={selected.title}
                      className="max-h-[70vh] w-auto rounded border"
                    />
                  )
                ) : selectedFile?.status === "error" ? (
                  <div
                    role="alert"
                    className="rounded-sm border border-red-300 bg-red-50 p-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
                  >
                    <p>{selectedFile.error}</p>
                    <p className="mt-1 opacity-80">{SOURCE_FILE_ERROR_NOTE[locale]}</p>
                  </div>
                ) : selectedFile?.status === "loading" ? (
                  <p className="text-[13px] text-zinc-500">{t.loading}</p>
                ) : (
                  <p className="rounded-sm border border-dashed border-zinc-300 p-4 text-[13px] text-zinc-500 dark:border-zinc-700">
                    {selected.title} — {kindLabelForSource(selected)}
                  </p>
                )}
              </div>
            </>
          ) : (
            <p className="p-3 text-[13px] text-zinc-500">{t.noSourcesYet}</p>
          )}
        </section>

        {/* Right sidebar: quiz generator + backlinks/meta, collapsible sections */}
        <aside className="order-4 w-full shrink-0 space-y-2 lg:w-[260px]">
          <div className="rounded-sm border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900/40">
            <button
              type="button"
              onClick={() => setGeneratorOpen((v) => !v)}
              aria-expanded={generatorOpen}
              className="flex w-full items-center justify-between rounded-sm px-1 py-0.5 text-left text-[13px] font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <span>{t.generateQuiz}</span>
              <span className="text-[10px] text-zinc-400">{generatorOpen ? "▾" : "▸"}</span>
            </button>
            {generatorOpen && (
              <div className="mt-2 space-y-3 px-1 text-[13px]">
                <fieldset>
                  <legend className="mb-1 font-medium">{t.selectSources}</legend>
                  {allSources.map((s) => (
                    <label key={s.id} className="flex items-center gap-2 py-0.5">
                      <input type="checkbox" checked={selectedSources.has(s.id)} onChange={() => toggleSource(s.id)} />
                      <span className="truncate">{s.title}</span>
                    </label>
                  ))}
                </fieldset>
                <fieldset>
                  <legend className="mb-1 font-medium">{t.questionTypes}</legend>
                  {([
                    ["mcq", t.multipleChoice],
                    ["vf", t.trueFalse],
                    ["fill", t.fillBlank],
                  ] as [QuizTypeKey, string][]).map(([key, label]) => (
                    <label key={key} className="flex items-center gap-2 py-0.5">
                      <input
                        type="checkbox"
                        checked={quizTypes[key]}
                        onChange={() => setQuizTypes((q) => ({ ...q, [key]: !q[key] }))}
                      />
                      <span className="flex-1">{label}</span>
                      <input
                        type="number"
                        min={0}
                        max={10}
                        value={quizCounts[key]}
                        disabled={!quizTypes[key]}
                        aria-label={`${label} (${t.countPerType})`}
                        onChange={(e) => {
                          const n = Number.parseInt(e.target.value, 10);
                          setQuizCounts((c) => ({
                            ...c,
                            [key]: Number.isNaN(n) ? 0 : Math.min(10, Math.max(0, n)),
                          }));
                        }}
                        className="w-14 rounded-sm border border-zinc-300 px-1.5 py-1 text-right dark:border-zinc-700 dark:bg-zinc-900"
                      />
                    </label>
                  ))}
                </fieldset>
                <label className="block">
                  <span className="mb-1 block font-medium">{t.difficulty}</span>
                  <select
                    value={difficulty}
                    onChange={(e) => setDifficulty(e.target.value as typeof difficulty)}
                    className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="easy">{t.easy}</option>
                    <option value="standard">{t.standard}</option>
                    <option value="hard">{t.hard}</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block font-medium">{t.focusPrompt}</span>
                  <input
                    value={focus}
                    onChange={(e) => setFocus(e.target.value)}
                    placeholder={t.focusPlaceholder}
                    className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </label>
                <button
                  type="button"
                  onClick={generateQuiz}
                  disabled={generating}
                  className="block w-full rounded-sm bg-blue-600 px-4 py-2 text-center font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                >
                  {generating
                    ? t.generating
                    : `${t.generateQuiz}: ${requestedTotal} ${t.questions}`}
                </button>
                {genError && (
                  <div
                    role="alert"
                    className="rounded-sm border border-red-300 bg-red-50 p-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
                  >
                    <p>
                      {genError === "login" && t.loginRequired}
                      {genError === "ai" && t.quizGenAiNotConfigured}
                      {genError === "empty" && t.quizGenEmpty}
                      {genError === "noTypes" && t.quizGenNoTypes}
                      {genError === "generic" && t.quizGenFailed}
                    </p>
                    {genError === "login" && (
                      <Link href="/login" className="mt-1 inline-block font-medium underline">
                        {t.login}
                      </Link>
                    )}
                    {genError === "ai" && (
                      <Link href="/settings" className="mt-1 inline-block font-medium underline">
                        {t.settings}
                      </Link>
                    )}
                    {genErrorDetail && <p className="mt-1 opacity-80">{genErrorDetail}</p>}
                  </div>
                )}
                <p className="text-xs text-zinc-500">{t.basedOnlyOn}</p>
              </div>
            )}
          </div>

          {/* Source details for NON-note sources only. Notes edit tema/tags
              in the Properties (frontmatter) block above the editor —
              one source of truth, no duplicate panel here. */}
          {selected && selected.kind !== "note" && (
            <div className="rounded-sm border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900/40">
              <p className="px-1 py-0.5 text-[13px] font-semibold">{t.sourceMeta}</p>
              <div className="mt-2 space-y-2 px-1 text-[13px]">
                <label className="block">
                  <span className="mb-1 block font-medium">{t.uploadTopicLabel}</span>
                  <select
                    value={metaTemaId}
                    onChange={(e) => setMetaTemaId(e.target.value)}
                    className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                  >
                    <option value="">{t.noTopic}</option>
                    {subject.topics.map((topic) => (
                      <option key={topic.id} value={topic.id}>
                        {topic.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block font-medium">{t.tagsLabel}</span>
                  <input
                    value={metaTagsInput}
                    onChange={(e) => setMetaTagsInput(e.target.value)}
                    placeholder={t.uploadTagsPlaceholder}
                    className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                  />
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSaveMeta()}
                    disabled={metaSaving}
                    className="rounded-sm bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    {t.save}
                  </button>
                  {metaSaved && <span className="text-xs text-emerald-600">{t.saved}</span>}
                </div>
              </div>
            </div>
          )}

          <div className="rounded-sm border border-zinc-200 bg-white p-2 dark:border-zinc-800 dark:bg-zinc-900/40">
            <button
              type="button"
              onClick={() => setShowBacklinks((v) => !v)}
              aria-expanded={showBacklinks}
              className="flex w-full items-center justify-between rounded-sm px-1 py-0.5 text-left text-[13px] font-semibold hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <span>{t.backlinks}</span>
              <span className="text-[10px] text-zinc-400">{showBacklinks ? "▾" : "▸"}</span>
            </button>
            {showBacklinks && (
              <div className="px-1 pt-1">
                {backlinks.length === 0 ? (
                  <p className="text-xs text-zinc-500">{t.noBacklinks}</p>
                ) : (
                  <ul className="space-y-1 text-[13px]">
                    {backlinks.map((source) => (
                      <li key={source.id}>
                        <button
                          type="button"
                          onClick={() => openSource(source.id)}
                          className="text-blue-600 hover:underline dark:text-blue-400"
                        >
                          {source.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {selected && (
                  <div className="mt-2 space-y-0.5 border-t border-zinc-200 pt-2 text-[11px] text-zinc-500 dark:border-zinc-800">
                    <p>
                      {t.topics}: {selected.topicTitle}
                    </p>
                    <p>
                      {kindLabelForSource(selected)} ·{" "}
                      {statusLabelFor(selected)}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* Status bar */}
      <footer className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-200 py-1.5 text-[11px] text-zinc-500 dark:border-zinc-800">
        <span className="flex items-center gap-1.5 font-medium text-zinc-700 dark:text-zinc-300">
          <span
            aria-hidden="true"
            className="h-2 w-2 rounded-full"
            style={{ backgroundColor: subject.color }}
          />
          {subject.name}
        </span>
        <span>
          {subject.topics.length} {t.topics}
        </span>
        <span>
          {allSources.length} {t.sources}
        </span>
        {selected && (
          <span className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                isFailedSource(selected)
                  ? "bg-red-500"
                  : selected.status === "ready"
                    ? "bg-emerald-500"
                    : "bg-amber-400"
              }`}
            />
            {kindLabelForSource(selected)} · {statusLabelFor(selected)}
          </span>
        )}
        <span className="ml-auto flex items-center gap-3">
          {savedMsg && <span className="text-emerald-600">{t.saved}</span>}
        </span>
      </footer>

      {/* Workspace drop overlay (pointer-events-none: the real drop lands
          on the explorer/section underneath; editor drops are excluded
          in the window handlers above). */}
      {dropOverlayOpen && isAuthed && (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-blue-600/10 dark:bg-blue-400/10">
          <p className="rounded-sm border border-dashed border-blue-500 bg-white px-4 py-3 text-sm font-medium text-blue-700 shadow-lg dark:bg-zinc-900 dark:text-blue-300">
            {t.dropToUpload}
          </p>
        </div>
      )}

      {/* Explorer row context menu (right-click or "···" button) */}
      {ctxMenu && !confirmDelete && (
        <div
          ref={ctxMenuRef}
          role="menu"
          aria-label={t.sourceActions}
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            const items = Array.from(
              e.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']"),
            );
            if (items.length === 0) return;
            e.preventDefault();
            const idx = items.indexOf(document.activeElement as HTMLElement);
            const next =
              e.key === "ArrowDown"
                ? items[(idx + 1) % items.length]
                : items[(idx - 1 + items.length) % items.length];
            next?.focus({ preventScroll: true });
          }}
          className="fixed z-50 w-[176px] rounded-sm border border-zinc-200 bg-white p-1 shadow-lg dark:border-zinc-800 dark:bg-zinc-900"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = ctxMenu.sourceId;
              closeCtxMenu(false);
              openSource(id);
            }}
            className="block w-full rounded-sm px-2 py-1.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 focus-visible:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"
          >
            {t.openWorkspace}
          </button>
          {ctxMenuSource && isExamAttemptSource(ctxMenuSource) && (
            <button
              type="button"
              role="menuitem"
              disabled={moveBusyId !== null}
              onClick={() => handleNotAnExamAttempt(ctxMenu.sourceId)}
              className="block w-full rounded-sm px-2 py-1.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 focus-visible:bg-zinc-100 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"
            >
              {t.notAnExamAttempt}
            </button>
          )}
          {ctxMenuSource && (
            <>
              <div className="my-1 border-t border-zinc-200 dark:border-zinc-800" />
              <p className="px-2 pb-0.5 pt-1 text-[11px] font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                {t.moveTo}
              </p>
              {moveTargets.map((target) => {
                const isCurrent =
                  target.examMode === "paper"
                    ? isExamPaperSource(ctxMenuSource)
                    : target.examMode === "attempt"
                      ? isExamAttemptSource(ctxMenuSource)
                      : (ctxMenuSource.kind as string) === target.kind;
                return (
                  <button
                    key={target.examMode ?? target.kind}
                    type="button"
                    role="menuitem"
                    aria-current={isCurrent ? "true" : undefined}
                    disabled={!canReclassify || moveBusyId !== null || isCurrent}
                    onClick={() => {
                      if (target.examMode === "paper") {
                        handleMoveToExamPaper(ctxMenu.sourceId);
                      } else if (target.examMode === "attempt") {
                        handleMoveToExamAttempt(ctxMenu.sourceId);
                      } else {
                        void handleReclassifySource(ctxMenu.sourceId, target.tipo);
                      }
                    }}
                    className="block w-full rounded-sm px-2 py-1.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 focus-visible:bg-zinc-100 disabled:opacity-50 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"
                  >
                    {isCurrent ? "✓ " : ""}
                    {target.label}
                  </button>
                );
              })}
            </>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={openDeleteConfirm}
            className="block w-full rounded-sm px-2 py-1.5 text-left text-[13px] text-red-600 hover:bg-red-50 focus-visible:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/60 dark:focus-visible:bg-red-950/60"
          >
            {t.delete}
          </button>
          {moveError && (
            <p
              role="alert"
              className="px-2 py-1.5 text-[12px] text-red-600 dark:text-red-400"
            >
              {moveError}
            </p>
          )}
        </div>
      )}

      {/* Delete confirmation popover (anchored near the context menu) */}
      {confirmDelete && (
        <div
          ref={confirmRef}
          role="dialog"
          aria-label={t.deleteConfirm}
          style={{ left: confirmDelete.x, top: confirmDelete.y }}
          onContextMenu={(e) => e.preventDefault()}
          className="fixed z-50 w-[264px] rounded-sm border border-zinc-200 bg-white p-3 shadow-lg dark:border-zinc-800 dark:bg-zinc-900"
        >
          <p className="truncate text-[13px] font-medium" title={confirmDelete.title}>
            {confirmDelete.title}
          </p>
          <p className="mt-1 text-[13px] text-zinc-600 dark:text-zinc-300">
            {t.deleteConfirm}
          </p>
          {deleteError && (
            <p
              role="alert"
              className="mt-2 text-[12px] text-red-600 dark:text-red-400"
            >
              {deleteError}
            </p>
          )}
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => closeCtxMenu(true)}
              disabled={deletingId !== null}
              className="rounded-sm border border-zinc-300 px-3 py-1.5 text-[13px] font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              {t.cancel}
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmDelete()}
              disabled={deletingId !== null}
              className="rounded-sm bg-red-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-red-500 disabled:opacity-50 dark:bg-red-500 dark:hover:bg-red-400"
            >
              {deletingId === confirmDelete.sourceId ? t.deleting : t.delete}
            </button>
          </div>
        </div>
      )}
    </main>
  );
}

function TagChip({
  tag,
  active,
  onClick,
}: {
  tag: string;
  active?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={Boolean(active)}
      title={`#${tag}`}
      className={`rounded-full px-2 py-0.5 text-[11px] leading-4 transition-colors ${
        active
          ? "bg-blue-600 font-medium text-white hover:bg-blue-500 dark:bg-blue-400 dark:text-zinc-950"
          : "bg-blue-600/10 text-blue-700 hover:bg-blue-600/20 dark:bg-blue-400/10 dark:text-blue-300 dark:hover:bg-blue-400/20"
      }`}
    >
      #{tag}
    </button>
  );
}

type UploadPreset = "exam" | "pdfs" | "media";

/**
 * Collapsible upload section (Obsidian-style sidebar area). Exams preset
 * asks first what the file IS (exam paper vs my attempt) and sends
 * `kind=examen` for a paper / `kind=intento` for an attempt; PDFs preset
 * lets the backend auto-detect pdf/imagen from the sniffed mime. Config
 * (tema, tags, title) is set BEFORE sending; the file itself is picked
 * via drag-drop or input.
 */
function UploadSection({
  preset,
  title,
  subjectId,
  topics,
  isAuthed,
  t,
  refreshSubjects,
  examGroupSlugs = [],
  droppedFile = null,
  forcedExam = null,
  onUploaded,
}: {
  preset: UploadPreset;
  title: string;
  subjectId: string;
  topics: { id: string; title: string }[];
  isAuthed: boolean;
  t: Dictionary;
  refreshSubjects: () => Promise<unknown>;
  /** Existing exam groups (slugs) — Exams preset only. */
  examGroupSlugs?: string[];
  /** File dropped anywhere in the workspace, routed to this section:
   *  prefills the picker only — the user still confirms the config. */
  droppedFile?: { file: File; nonce: number } | null;
  /** "Upload attempt" / "Attach exam paper" for a specific exam:
   *  preselects and locks it, defaulting the paper/attempt choice. */
  forcedExam?: { slug: string; nonce: number; fileKind?: "paper" | "attempt" } | null;
  onUploaded: (sourceId: string) => void;
}) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const inputId = `upload-${preset}-${reactId}`;
  const [open, setOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState("");
  const [temaId, setTemaId] = useState("");
  const [tagsInput, setTagsInput] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiBlocked, setAiBlocked] = useState(false);
  // Exams preset only: the exam this attempt belongs to (existing group
  // slug or a new free-text name). Required — intent is explicit, an
  // image/PDF uploaded here is an exam attempt because the user said so.
  const [examSlugSelect, setExamSlugSelect] = useState("");
  const [examNewName, setExamNewName] = useState("");
  const [examLocked, setExamLocked] = useState(false);
  // Exams preset only: explicit paper-vs-attempt choice, asked BEFORE
  // the file is picked so a consigna can never be registered as an
  // attempt by default. Group buttons preselect it ("Attach exam
  // paper" -> paper, "Upload attempt" -> attempt).
  const [fileKind, setFileKind] = useState<"paper" | "attempt">("attempt");
  const isExamPreset = preset === "exam";
  const examSlug = isExamPreset
    ? slugifyExamName(examNewName.trim() ? examNewName : examSlugSelect)
    : "";
  const examMissing = isExamPreset && !examSlug;

  const pickFile = (candidate: File | undefined) => {
    if (!candidate) return;
    setError(null);
    setAiBlocked(false);
    if (!isAllowedUpload(candidate, preset)) {
      setError(t.uploadUnsupported);
      return;
    }
    setFile(candidate);
    setUploadTitle(titleFromFilename(candidate.name));
  };

  // Render-adjust pattern (same as the vault-switch resets above): a new
  // dropped-file nonce prefills the picker and opens the config (no
  // auto-upload); a new forced-exam nonce preselects and locks the exam.
  const [seenDroppedNonce, setSeenDroppedNonce] = useState<number | null>(null);
  const [seenForcedNonce, setSeenForcedNonce] = useState<number | null>(null);
  if (droppedFile && droppedFile.nonce !== seenDroppedNonce) {
    setSeenDroppedNonce(droppedFile.nonce);
    pickFile(droppedFile.file);
    setOpen(true);
  }
  if (forcedExam && isExamPreset && forcedExam.nonce !== seenForcedNonce) {
    setSeenForcedNonce(forcedExam.nonce);
    setExamSlugSelect(forcedExam.slug);
    setExamNewName("");
    setExamLocked(true);
    setFileKind(forcedExam.fileKind ?? "attempt");
    setOpen(true);
  }

  const handleUpload = async () => {
    if (!file || uploading) return;
    if (isExamPreset && !examSlug) {
      setError(t.examRequired);
      return;
    }
    setUploading(true);
    setError(null);
    setAiBlocked(false);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("materiaId", subjectId);
      if (temaId && isUuid(temaId)) form.append("temaId", temaId);
      if (preset === "exam") {
        form.append("kind", fileKind === "paper" ? "examen" : "intento");
      }
      const cleanTitle = uploadTitle.trim();
      if (cleanTitle) form.append("title", cleanTitle);
      const parsedTags = parseTagInput(tagsInput);
      // Exams: the chosen exam becomes the grouping tag `examen/<slug>`
      // (prepended). A paper also carries `rol/consigna` right after it;
      // an attempt never does, even if typed in the tags box. PDFs
      // preset sends tags as-is.
      const tags =
        isExamPreset && examSlug
          ? normalizeTagList([
              `${EXAM_TAG_PREFIX}${examSlug}`,
              ...(fileKind === "paper" ? [EXAM_PAPER_TAG] : []),
              ...parsedTags.filter(
                (tag) => fileKind === "paper" || tag.toLowerCase() !== EXAM_PAPER_TAG,
              ),
            ])
          : parsedTags;
      if (tags.length > 0) form.append("tags", tags.join(","));

      const res = await fetch("/api/ingest/upload", { method: "POST", body: form });
      let data: { fuenteId?: string; error?: string } = {};
      try {
        data = (await res.json()) as typeof data;
      } catch {
        // non-JSON body: status mapping below still applies
      }

      if (res.status === 201 && data.fuenteId) {
        await refreshSubjects().catch(() => undefined);
        onUploaded(data.fuenteId);
        setFile(null);
        setUploadTitle("");
        setTagsInput("");
        // Keep the exam selected for the next attempt of the same exam;
        // a just-created group becomes the select value too.
        if (isExamPreset && examSlug) {
          setExamSlugSelect(examSlug);
          setExamNewName("");
          setExamLocked(false);
        }
        return;
      }
      if (res.status === 401) {
        setError(t.loginRequired);
        return;
      }
      if (res.status === 503) {
        setAiBlocked(true);
        setError(data.error ?? t.uploadAiHelp);
        return;
      }
      setError(data.error ?? t.uploadFailed);
    } catch {
      setError(t.uploadFailed);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div
      data-upload-section={preset}
      className="mb-1 rounded-sm border border-zinc-200 dark:border-zinc-800"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-[12px] font-semibold uppercase tracking-wide text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
      >
        <span>{title}</span>
        <span className="text-[10px] text-zinc-400">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="space-y-2 px-2 pb-2 pt-1 text-[13px]">
          {!isAuthed ? (
            <p className="text-zinc-500">
              {t.uploadLoginHint}{" "}
              <Link href="/login" className="font-medium text-blue-600 hover:underline dark:text-blue-400">
                {t.login}
              </Link>
            </p>
          ) : (
            <>
              {/* Exams only, BEFORE picking the file: which exam is this
                  attempt for? Required — uploading an image here makes it
                  an exam attempt only because the user says so. */}
              {isExamPreset && (
                <div className="space-y-2">
                  <fieldset disabled={uploading}>
                    <legend className="mb-1 text-[11px] font-medium text-zinc-500">
                      {t.thisFileIs}
                    </legend>
                    <div className="space-y-1">
                      <label className="flex items-center gap-2">
                        <input
                          type="radio"
                          name={`${inputId}-filekind`}
                          value="paper"
                          checked={fileKind === "paper"}
                          onChange={() => setFileKind("paper")}
                          disabled={uploading}
                          className="h-3.5 w-3.5 shrink-0"
                        />
                        <span>{t.examPaperOption}</span>
                      </label>
                      <label className="flex items-center gap-2">
                        <input
                          type="radio"
                          name={`${inputId}-filekind`}
                          value="attempt"
                          checked={fileKind === "attempt"}
                          onChange={() => setFileKind("attempt")}
                          disabled={uploading}
                          className="h-3.5 w-3.5 shrink-0"
                        />
                        <span>{t.myAttemptOption}</span>
                      </label>
                    </div>
                  </fieldset>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-zinc-500">{t.exam}</span>
                    <select
                      value={examSlugSelect}
                      onChange={(e) => setExamSlugSelect(e.target.value)}
                      disabled={uploading || examLocked}
                      className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900"
                    >
                      <option value="">{t.examSelectPlaceholder}</option>
                      {examGroupSlugs.map((slug) => (
                        <option key={slug} value={slug}>
                          {prettifyExamSlug(slug)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-zinc-500">{t.examNewLabel}</span>
                    <input
                      value={examNewName}
                      onChange={(e) => setExamNewName(e.target.value)}
                      placeholder={t.examNewPlaceholder}
                      disabled={uploading || examLocked}
                      className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-900"
                    />
                  </label>
                  <p className="text-[11px] leading-4 text-zinc-500">{t.examGroupHelper}</p>
                  {examMissing && (
                    <p className="text-[11px] leading-4 text-zinc-500">{t.examRequired}</p>
                  )}
                </div>
              )}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  pickFile(e.dataTransfer.files?.[0]);
                }}
                className={`rounded-sm border border-dashed p-3 text-center text-[12px] ${
                  dragOver
                    ? "border-blue-500 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-950 dark:text-blue-200"
                    : "border-zinc-300 text-zinc-500 dark:border-zinc-700 dark:text-zinc-400"
                }`}
              >
                <label htmlFor={inputId} className="block cursor-pointer font-medium">
                  {t.uploadDrop}
                </label>
                {isExamPreset && (
                  <p className="mt-0.5 text-[11px] text-zinc-500">
                    {fileKind === "paper" ? t.examPaperFileHint : t.attemptFileHint}
                  </p>
                )}
                <input
                  id={inputId}
                  type="file"
                  accept={preset === "media" ? MEDIA_UPLOAD_ACCEPT : UPLOAD_ACCEPT}
                  className="sr-only"
                  disabled={uploading}
                  onChange={(e) => {
                    pickFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                {file && <p className="mt-1 truncate font-medium text-zinc-700 dark:text-zinc-200">{file.name}</p>}
              </div>

              {/* Config BEFORE upload: tema/unit, tags, title. */}
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-zinc-500">{t.uploadTopicLabel}</span>
                <select
                  value={temaId}
                  onChange={(e) => setTemaId(e.target.value)}
                  disabled={uploading}
                  className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value="">{t.noTopic}</option>
                  {topics.map((topic) => (
                    <option key={topic.id} value={topic.id}>
                      {topic.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-zinc-500">{t.uploadTagsLabel}</span>
                <input
                  value={tagsInput}
                  onChange={(e) => setTagsInput(e.target.value)}
                  placeholder={t.uploadTagsPlaceholder}
                  disabled={uploading}
                  className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-zinc-500">{t.uploadTitleLabel}</span>
                <input
                  value={uploadTitle}
                  onChange={(e) => setUploadTitle(e.target.value)}
                  placeholder={file ? titleFromFilename(file.name) : t.uploadTitleLabel}
                  disabled={uploading || !file}
                  className="w-full rounded-sm border border-zinc-300 px-2 py-1.5 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>

              <button
                type="button"
                onClick={() => void handleUpload()}
                disabled={!file || uploading || examMissing}
                className="w-full rounded-sm bg-blue-600 px-3 py-2 text-center text-[13px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {uploading ? t.uploading : t.uploadFile}
              </button>

              {uploading && (
                <p className="text-center text-[11px] text-zinc-500" role="status">
                  {t.uploading} {file?.name ?? ""}
                </p>
              )}
              {error && (
                <div
                  role="alert"
                  className="rounded-sm border border-red-300 bg-red-50 p-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
                >
                  <p>{error}</p>
                  {aiBlocked && (
                    <>
                      <p className="mt-1">{t.uploadAiHelp}</p>
                      <Link href="/settings" className="mt-1 inline-block font-medium underline">
                        {t.settings}
                      </Link>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function RibbonIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-[18px] w-[18px]"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
