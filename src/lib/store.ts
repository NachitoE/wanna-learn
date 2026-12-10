"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  type Source,
  type SourceKind,
  type Subject,
} from "./mock-data";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";


const KEY = "wl-subjects";
const listeners = new Set<() => void>();

let cachedRaw: string | null = null;
let cachedSubjects: Subject[] | null = null;

// Stable empty snapshot (no dummy/seed subjects are ever shown).
const EMPTY_SUBJECTS: Subject[] = [];

// Remote (Supabase) state. `null` means "no authenticated remote data"
// (anonymous or not loaded yet) and the store falls back to the
// localStorage snapshot below (user-created subjects only, else empty).
// An authenticated user with zero subjects — or a failed remote load —
// gets an empty array here, never seed/dummy data.
let remoteSubjects: Subject[] | null = null;
let remoteUserId: string | null = null;
let remoteLoadingFor: string | null = null;
let remoteInitialized = false;
/** True once the first remote load attempt for a session has settled
 *  (success or handled failure), so callers can tell "still loading —
 *  subjects unknown" apart from "loaded, genuinely zero subjects". */
let remoteSettled = false;

/** Monotonic epoch, incremented at the start of every remote fetch
 *  (`loadRemoteForUser` / `refreshSubjects` / `addSubject`). A fetch may
 *  apply its result only while its epoch is still the latest AND it was
 *  started for the still-current remote user; stale results (user
 *  switched/signed out, or a newer fetch started meanwhile) are dropped
 *  silently so they can never resurrect another user's subjects or
 *  clobber newer state. `clearRemote` bumps the epoch to invalidate any
 *  in-flight fetch for the previous user. */
let remoteEpoch = 0;
/** User id the latest remote fetch was started for (the "current" remote
 *  user while a load is pending, before `remoteUserId` is set on success). */
let remoteRequestedUserId: string | null = null;

function beginRemoteFetch(userId: string): number {
  remoteRequestedUserId = userId;
  remoteEpoch += 1;
  return remoteEpoch;
}

function isLatestRemoteFetch(epoch: number, userId: string): boolean {
  return epoch === remoteEpoch && remoteRequestedUserId === userId;
}

function notifyListeners() {
  listeners.forEach((listener) => listener());
}

function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function getLocalSnapshot(): Subject[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(KEY);
  } catch {
    return EMPTY_SUBJECTS;
  }
  if (!raw) return EMPTY_SUBJECTS;
  if (raw === cachedRaw && cachedSubjects) return cachedSubjects;
  try {
    const parsed = JSON.parse(raw) as Subject[];
    if (Array.isArray(parsed)) {
      cachedRaw = raw;
      cachedSubjects = parsed;
      return parsed;
    }
  } catch {
    // corrupted storage -> empty
  }
  return EMPTY_SUBJECTS;
}

function getSnapshot(): Subject[] {
  return remoteSubjects ?? getLocalSnapshot();
}

function getServerSnapshot(): Subject[] {
  return EMPTY_SUBJECTS;
}

function persistLocal(next: Subject[]) {
  cachedSubjects = next;
  cachedRaw = JSON.stringify(next);
  try {
    window.localStorage.setItem(KEY, cachedRaw);
  } catch {
    // storage full/unavailable: keep in-memory snapshot
  }
  notifyListeners();
}

const STORED_TAG_RE = /^#+/;

export function normalizeTagValue(raw: string): string {
  return raw.trim().replace(STORED_TAG_RE, "");
}

/** Parse a stored `fuentes.tags` value (array, or comma/space string from
 *  older rows) into a clean, deduped tag list. Backend owns the column;
 *  rows created before it existed simply yield []. */
export function normalizeStoredTags(value: unknown): string[] {
  const parts: string[] = Array.isArray(value)
    ? value.map((v) => String(v))
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    const tag = normalizeTagValue(part);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result;
}

function applySourceMeta(
  list: Subject[],
  subjectId: string,
  sourceId: string,
  meta: { temaId?: string | null; tags?: string[] },
): Subject[] {
  return list.map((subject) => {
    if (subject.id !== subjectId) return subject;
    let moved: Source | null = null;
    let fromTopicId: string | null = null;
    const without = subject.topics.map((topic) => {
      const kept: Source[] = [];
      for (const source of topic.sources) {
        if (source.id === sourceId) {
          moved = source;
          fromTopicId = topic.id;
        } else {
          kept.push(source);
        }
      }
      return kept.length === topic.sources.length ? topic : { ...topic, sources: kept };
    });
    if (!moved) return subject;
    const updated: Source = {
      ...(moved as Source),
      ...(meta.tags ? { tags: normalizeStoredTags(meta.tags) } : {}),
    };
    // Move only to an existing topic; otherwise it stays where it was
    // (synthetic topics like `general-<materia>` exist in this list, so
    // the UI can still re-select them).
    const targetId =
      meta.temaId && without.some((topic) => topic.id === meta.temaId)
        ? meta.temaId
        : fromTopicId;
    return {
      ...subject,
      topics: without.map((topic) =>
        topic.id === targetId
          ? { ...topic, sources: [...topic.sources, updated] }
          : topic,
      ),
    };
  });
}

function applySourceRemoved(list: Subject[], subjectId: string, sourceId: string): Subject[] {
  return list.map((subject) =>
    subject.id !== subjectId
      ? subject
      : {
          ...subject,
          topics: subject.topics.map((topic) => {
            if (!topic.sources.some((s) => s.id === sourceId)) return topic;
            return { ...topic, sources: topic.sources.filter((s) => s.id !== sourceId) };
          }),
        },
  );
}

function findSourceLocation(
  list: Subject[],
  subjectId: string,
  sourceId: string,
): { topicId: string; source: Source } | null {
  for (const subject of list) {
    if (subject.id !== subjectId) continue;
    for (const topic of subject.topics) {
      const source = topic.sources.find((s) => s.id === sourceId);
      if (source) return { topicId: topic.id, source };
    }
    return null;
  }
  return null;
}

function sameTags(a: string[], b: string[]): boolean {
  const left = normalizeStoredTags(a);
  const right = normalizeStoredTags(b);
  return (
    left.length === right.length &&
    left.every((tag, i) => tag.toLowerCase() === right[i].toLowerCase())
  );
}

/** Surgical rollback of an optimistic `updateSourceMeta`: restores ONLY
 *  the requested fields (`temaId` / `tags`) of that one source to their
 *  pre-edit values, and only when the source still carries the optimistic
 *  values (a newer concurrent edit to the same field is preserved).
 *  Every other source/subject/field in the current list is untouched —
 *  unlike a whole-array snapshot restore. Returns the same reference
 *  when nothing needs rolling back. */
function rollbackSourceMeta(
  list: Subject[],
  subjectId: string,
  sourceId: string,
  prev: { topicId: string; tags?: string[] },
  optimistic: { topicId: string; tags?: string[] },
  fields: { tema: boolean; tags: boolean },
): Subject[] {
  const current = findSourceLocation(list, subjectId, sourceId);
  if (!current) return list;
  const subject = list.find((s) => s.id === subjectId);
  if (!subject) return list;

  const rollbackTema =
    fields.tema &&
    current.topicId === optimistic.topicId &&
    current.topicId !== prev.topicId &&
    subject.topics.some((topic) => topic.id === prev.topicId);
  const rollbackTags =
    fields.tags &&
    optimistic.tags !== undefined &&
    sameTags(current.source.tags ?? [], optimistic.tags) &&
    !sameTags(current.source.tags ?? [], prev.tags ?? []);
  if (!rollbackTema && !rollbackTags) return list;

  const updated: Source = { ...current.source };
  if (rollbackTags) {
    if (prev.tags && prev.tags.length > 0) {
      updated.tags = normalizeStoredTags(prev.tags);
    } else {
      delete updated.tags;
    }
  }
  if (!rollbackTema) {
    // Tags-only rollback: replace the source in place so its position in
    // the topic is preserved.
    return list.map((s) => {
      if (s.id !== subjectId) return s;
      return {
        ...s,
        topics: s.topics.map((topic) =>
          topic.sources.some((source) => source.id === sourceId)
            ? {
                ...topic,
                sources: topic.sources.map((source) =>
                  source.id === sourceId ? updated : source,
                ),
              }
            : topic,
        ),
      };
    });
  }

  return list.map((s) => {
    if (s.id !== subjectId) return s;
    return {
      ...s,
      topics: s.topics.map((topic) => {
        const without = topic.sources.filter((source) => source.id !== sourceId);
        return without.length === topic.sources.length
          ? topic
          : {
              ...topic,
              sources:
                topic.id === prev.topicId ? [...without, updated] : without,
            };
      }),
    };
  });
}

function applySourceBody(list: Subject[], subjectId: string, sourceId: string, body: string | undefined): Subject[] {
  return list.map((subject) =>
    subject.id !== subjectId
      ? subject
      : {
          ...subject,
          topics: subject.topics.map((topic) => ({
            ...topic,
            sources: topic.sources.map((source) =>
              source.id === sourceId ? { ...source, body } : source,
            ),
          })),
        },
  );
}

function makeLocalSubject(name: string): Subject {
  return {
    id: `s-${Date.now()}`,
    name: name.trim(),
    description: "",
    color: "#059669",
    topics: [{ id: `t-${Date.now()}`, title: "General", sources: [] }],
  };
}

/** DB `fuentes.tipo` text value -> UI source kind (`media` is the
 *  images/videos/gifs category; the `SourceKind` union in mock-data.ts
 *  includes `"media"`). Typed as a loose `Record` so unknown `tipo`
 *  values from the DB still fall back to `"note"` in `kindForTipo`. */
const KIND_BY_TIPO: Record<string, SourceKind> = {
  pdf: "pdf",
  imagen: "image",
  examen: "exam",
  intento: "attempt",
  media: "media",
};

/** UI source kind -> DB `fuentes.tipo` text value (reverse mapping for
 *  create/upload paths; there was none in this file before). */
export const TIPO_BY_KIND: Record<string, string> = {
  note: "nota",
  pdf: "pdf",
  image: "imagen",
  exam: "examen",
  attempt: "intento",
  media: "media",
};

/** Map the DB `fuentes.tipo` text value to the UI source kind. */
function kindForTipo(tipo: string): SourceKind {
  return KIND_BY_TIPO[tipo] ?? "note";
}

type RemoteClient = ReturnType<typeof createClient>;

async function fetchRemoteSubjects(supabase: RemoteClient, userId: string): Promise<Subject[]> {
  const [materiasRes, temasRes, fuentesRes] = await Promise.all([
    supabase
      .from("materias")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: true }),
    supabase
      .from("temas")
      .select("*")
      .eq("user_id", userId)
      .order("orden", { ascending: true }),
    supabase
      .from("fuentes")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: true }),
  ]);

  if (materiasRes.error) throw materiasRes.error;
  if (temasRes.error) throw temasRes.error;
  if (fuentesRes.error) throw fuentesRes.error;

  const materias = materiasRes.data ?? [];
  const temas = temasRes.data ?? [];
  const fuentes = fuentesRes.data ?? [];

  const sourcesByTema = new Map<string, Source[]>();
  const orphansByMateria = new Map<string, Source[]>();
  for (const fuente of fuentes) {
    // `tags` is added by the backend migration; `select("*")` already
    // returns it once present. Read it loosely so rows pre-migration
    // (no column in the payload) simply get no tags.
    const storedTags = normalizeStoredTags(
      (fuente as { tags?: unknown }).tags,
    );
    const source: Source = {
      id: fuente.id,
      kind: kindForTipo(fuente.tipo),
      title: fuente.titulo,
      body: fuente.md_content ?? fuente.extracted_md ?? undefined,
      status:
        fuente.estado_ingesta === "lista"
          ? "ready"
          : fuente.estado_ingesta === "error"
            ? "error"
            : "processing",
      ...(fuente.estado_ingesta === "error"
        ? { error: fuente.error_ingesta ?? null }
        : {}),
      ...(storedTags.length > 0 ? { tags: storedTags } : {}),
    };
    if (fuente.tema_id) {
      const bucket = sourcesByTema.get(fuente.tema_id) ?? [];
      bucket.push(source);
      sourcesByTema.set(fuente.tema_id, bucket);
    } else {
      const bucket = orphansByMateria.get(fuente.materia_id) ?? [];
      bucket.push(source);
      orphansByMateria.set(fuente.materia_id, bucket);
    }
  }

  return materias.map((materia) => {
    const topics = temas
      .filter((tema) => tema.materia_id === materia.id)
      .map((tema) => ({
        id: tema.id,
        title: tema.titulo,
        sources: sourcesByTema.get(tema.id) ?? [],
      }));

    const orphans = orphansByMateria.get(materia.id) ?? [];
    if (orphans.length > 0) {
      if (topics.length > 0) {
        topics[0] = { ...topics[0], sources: [...topics[0].sources, ...orphans] };
      } else {
        topics.push({ id: `general-${materia.id}`, title: "General", sources: orphans });
      }
    }

    return {
      id: materia.id,
      name: materia.nombre,
      description: materia.descripcion ?? "",
      color: materia.color ?? "#059669",
      topics,
    };
  });
}

async function loadRemoteForUser(supabase: RemoteClient, userId: string) {
  if (remoteLoadingFor === userId) return;
  if (remoteUserId === userId && remoteSubjects !== null) return;
  const epoch = beginRemoteFetch(userId);
  remoteLoadingFor = userId;
  // A new user's load is pending again: `loading` must cover this window,
  // not just the very first load of the session.
  const wasSettled = remoteSettled;
  remoteSettled = false;
  if (wasSettled) notifyListeners();
  try {
    const subjects = await fetchRemoteSubjects(supabase, userId);
    if (!isLatestRemoteFetch(epoch, userId)) return;
    remoteSubjects = subjects;
    remoteUserId = userId;
  } catch (error) {
    if (!isLatestRemoteFetch(epoch, userId)) return;
    console.warn(
      "[store] Failed to load subjects from Supabase; showing no subjects.",
      error,
    );
    remoteSubjects = EMPTY_SUBJECTS;
    remoteUserId = null;
  } finally {
    if (remoteLoadingFor === userId) remoteLoadingFor = null;
    // Only the latest fetch for the still-current user settles/notifies;
    // a stale fetch's finally must not settle over a newer pending load.
    if (isLatestRemoteFetch(epoch, userId)) {
      remoteSettled = true;
      notifyListeners();
    }
  }
}

function clearRemote() {
  // Invalidate any in-flight fetch for the previous user and mark the
  // (now known-anonymous) session settled: there is no remote load
  // pending, so `loading` must not stay true for a signed-out user.
  remoteEpoch += 1;
  remoteRequestedUserId = null;
  remoteLoadingFor = null;
  const hadRemote = remoteSubjects !== null || remoteUserId !== null;
  const wasSettled = remoteSettled;
  remoteSubjects = null;
  remoteUserId = null;
  remoteSettled = true;
  if (hadRemote || !wasSettled) notifyListeners();
}

function getRemoteSettledSnapshot(): boolean {
  return !isSupabaseConfigured || remoteSettled;
}

function getRemoteSettledServerSnapshot(): boolean {
  return !isSupabaseConfigured;
}

/** Starts the one-time app-lifetime auth subscription (no-op if unconfigured). */
function ensureRemoteSubscription() {
  if (remoteInitialized || !isSupabaseConfigured) return;
  remoteInitialized = true;

  const supabase = createClient();

  void supabase.auth
    .getSession()
    .then(({ data }) => {
      const user = data.session?.user;
      if (user) {
        void loadRemoteForUser(supabase, user.id);
      } else if (
        !remoteLoadingFor &&
        remoteUserId === null &&
        remoteRequestedUserId === null &&
        !remoteSettled
      ) {
        // Auth is known and there is no signed-in user: nothing will
        // load remotely, so the initial-load window ends here instead
        // of leaving `loading` true forever for anonymous users. (If a
        // load for a user is already pending via onAuthStateChange, it
        // owns settling — don't mark settled over it.)
        remoteSettled = true;
        notifyListeners();
      }
    })
    .catch((error) => {
      console.warn("[store] Failed to read the Supabase session; using the local store.", error);
      if (
        !remoteLoadingFor &&
        remoteUserId === null &&
        remoteRequestedUserId === null &&
        !remoteSettled
      ) {
        remoteSettled = true;
        notifyListeners();
      }
    });

  supabase.auth.onAuthStateChange((_event, session) => {
    const user = session?.user;
    if (user) {
      void loadRemoteForUser(supabase, user.id);
    } else {
      clearRemote();
    }
  });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuidValue(value: string): boolean {
  return UUID_RE.test(value);
}

function localId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now()}-${rand}`;
}

/** Re-read materias/temas/fuentes for the signed-in user and publish the
 *  result to every `useSubjects()` subscriber. No-op (returns the local
 *  snapshot) when anonymous/unconfigured or the reload fails. */
export async function refreshSubjects(): Promise<Subject[]> {
  if (!isSupabaseConfigured) return getLocalSnapshot();
  let epoch: number | null = null;
  let fetchUserId: string | null = null;
  try {
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      // Auth known anonymous and no load pending: end the initial-load
      // window rather than leaving `loading` true forever.
      if (
        !remoteLoadingFor &&
        remoteUserId === null &&
        remoteRequestedUserId === null &&
        !remoteSettled
      ) {
        remoteSettled = true;
        notifyListeners();
      }
      return getSnapshot();
    }
    fetchUserId = user.id;
    epoch = beginRemoteFetch(user.id);
    const subjects = await fetchRemoteSubjects(supabase, user.id);
    // Stale (newer fetch started, or user switched/signed out meanwhile):
    // drop silently and keep whatever the current fetch/state holds.
    if (!isLatestRemoteFetch(epoch, user.id)) return getSnapshot();
    remoteSubjects = subjects;
    remoteUserId = user.id;
    remoteSettled = true;
    notifyListeners();
    return remoteSubjects;
  } catch (error) {
    if (
      epoch !== null &&
      fetchUserId !== null &&
      !isLatestRemoteFetch(epoch, fetchUserId)
    ) {
      return getSnapshot();
    }
    console.warn("[store] refreshSubjects failed; keeping current subjects.", error);
    // If this refresh was the fetch that superseded the initial load,
    // its failure still ends the load window (subjects kept as-is).
    if (epoch !== null && !remoteSettled) {
      remoteSettled = true;
      notifyListeners();
    }
    return getSnapshot();
  }
}

/** Create a topic (`temas` row, `orden = max + 1`) inside a subject.
 *  Remote when signed in, localStorage otherwise. Returns the new topic
 *  id, or null when creation failed remotely (no silent local fork). */
export async function createTopic(
  subjectId: string,
  title: string,
): Promise<string | null> {
  const clean = title.trim();
  if (!clean) return null;

  if (isSupabaseConfigured && remoteSubjects !== null) {
    try {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) throw new Error("not signed in");
      const { data: latest, error: latestError } = await supabase
        .from("temas")
        .select("orden")
        .eq("materia_id", subjectId)
        .order("orden", { ascending: false })
        .limit(1);
      if (latestError) throw latestError;
      const orden =
        latest && latest[0] ? latest[0].orden + 1 : 0;
      const { data, error } = await supabase
        .from("temas")
        .insert({ user_id: userId, materia_id: subjectId, titulo: clean, orden })
        .select("id")
        .single();
      if (error) throw error;
      await refreshSubjects();
      return data.id;
    } catch (error) {
      console.warn("[store] createTopic failed remotely.", error);
      return null;
    }
  }

  const id = localId("t");
  persistLocal(
    getSnapshot().map((subject) =>
      subject.id !== subjectId
        ? subject
        : { ...subject, topics: [...subject.topics, { id, title: clean, sources: [] }] },
    ),
  );
  return id;
}

/** Create an empty `.md` note (`fuentes` row tipo `nota`, body `# <title>`)
 *  inside a topic of a subject. Remote when signed in, localStorage
 *  otherwise. Returns the new source id, or null on remote failure. */
export async function createSourceNote(
  subjectId: string,
  temaId: string | null,
  title: string,
): Promise<string | null> {
  const clean = title.trim();
  if (!clean) return null;

  if (isSupabaseConfigured && remoteSubjects !== null) {
    try {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) throw new Error("not signed in");
      const { data, error } = await supabase
        .from("fuentes")
        .insert({
          user_id: userId,
          materia_id: subjectId,
          // Synthetic topics (`general-<materia>`) have no DB row: send
          // null and the orphan grouping in fetchRemoteSubjects applies.
          tema_id: temaId && isUuidValue(temaId) ? temaId : null,
          tipo: "nota",
          titulo: clean,
          md_content: `# ${clean}`,
          estado_ingesta: "lista",
        })
        .select("id")
        .single();
      if (error) throw error;
      await refreshSubjects();
      return data.id;
    } catch (error) {
      console.warn("[store] createSourceNote failed remotely.", error);
      return null;
    }
  }

  const id = localId("n");
  persistLocal(
    getSnapshot().map((subject) => {
      if (subject.id !== subjectId) return subject;
      const note: Source = {
        id,
        kind: "note",
        title: clean,
        body: `# ${clean}`,
        status: "ready",
      };
      const topics =
        subject.topics.length === 0
          ? [{ id: localId("t"), title: "General", sources: [note] }]
          : subject.topics.map((topic, index) => {
              const isTarget =
                topic.id === temaId || (!temaId && index === 0);
              const exists = subject.topics.some((t) => t.id === temaId);
              if (!exists && index === 0 && !isTarget) return topic;
              return isTarget || (!exists && index === 0)
                ? { ...topic, sources: [...topic.sources, note] }
                : topic;
            });
      // When temaId names no existing topic, `note` landed in topics[0]
      // via the fallback above; when it matched, it landed only there.
      return { ...subject, topics };
    }),
  );
  return id;
}

/** Update a source's topic assignment and/or stored tags.
 *  Applies optimistically to the store, then (remote mode) PATCHes
 *  `/api/sources/[id]`; if that endpoint is not available yet it falls
 *  back to direct `fuentes` updates (tema_id, then tags).
 *  Resolves `true` only when the PATCH (or, on PATCH failure, the whole
 *  relevant direct fallback) actually succeeded — in local mode, once
 *  persisted. On remote failure it surgically rolls back ONLY the fields
 *  this call changed (`temaId`/`tags`, and only a fallback field that did
 *  not itself save) for that one source, warns, and resolves `false`. */
export async function updateSourceMeta(
  subjectId: string,
  sourceId: string,
  meta: { temaId?: string | null; tags?: string[] },
): Promise<boolean> {
  const tags = meta.tags ? normalizeStoredTags(meta.tags) : undefined;
  const payload = {
    ...(meta.temaId !== undefined ? { temaId: meta.temaId } : {}),
    ...(tags ? { tags } : {}),
  };

  if (remoteSubjects !== null && isSupabaseConfigured) {
    // Pre-edit location/tags of just this source, for surgical rollback.
    const prevLocation = findSourceLocation(remoteSubjects, subjectId, sourceId);
    const prevSubject = remoteSubjects.find((s) => s.id === subjectId);
    const prev = prevLocation
      ? { topicId: prevLocation.topicId, tags: prevLocation.source.tags }
      : null;
    // Topic the optimistic apply will land the source in (mirrors
    // `applySourceMeta`: unknown/synthetic targets keep the source put).
    const optimisticTopicId = prev
      ? meta.temaId !== undefined &&
        meta.temaId &&
        prevSubject?.topics.some((topic) => topic.id === meta.temaId)
        ? meta.temaId
        : prev.topicId
      : null;

    remoteSubjects = applySourceMeta(remoteSubjects, subjectId, sourceId, {
      temaId: meta.temaId,
      tags,
    });
    notifyListeners();

    const rollback = (fields: { tema: boolean; tags: boolean }) => {
      if (remoteSubjects === null || !prev || optimisticTopicId === null) return;
      const next = rollbackSourceMeta(
        remoteSubjects,
        subjectId,
        sourceId,
        prev,
        { topicId: optimisticTopicId, tags },
        fields,
      );
      if (next !== remoteSubjects) {
        remoteSubjects = next;
        notifyListeners();
      }
    };

    let patched = false;
    try {
      const res = await fetch(`/api/sources/${sourceId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      patched = res.ok;
      if (!res.ok) {
        console.warn(
          `[store] PATCH /api/sources/${sourceId} responded ${res.status}; falling back to direct fuentes update.`,
        );
      }
    } catch (error) {
      console.warn("[store] PATCH /api/sources/[id] failed; falling back to direct fuentes update.", error);
    }
    if (patched) return true;

    // Direct fallback, tracked per field: a field that did save remotely
    // must not be rolled back locally just because a later field failed.
    let temaSaved = meta.temaId === undefined;
    let tagsSaved = tags === undefined;
    try {
      const supabase = createClient();
      if (meta.temaId !== undefined) {
        const temaId =
          meta.temaId && isUuidValue(meta.temaId) ? meta.temaId : null;
        const { error } = await supabase
          .from("fuentes")
          .update({ tema_id: temaId })
          .eq("id", sourceId);
        if (error) throw error;
        temaSaved = true;
      }
      if (tags) {
        // `tags` column lands with the backend migration; cast so the
        // call compiles against today's generated types and simply
        // fails (caught) on databases where the column is absent.
        const { error } = await supabase
          .from("fuentes")
          .update({ tags } as never)
          .eq("id", sourceId);
        if (error) throw error;
        tagsSaved = true;
      }
    } catch (error) {
      console.warn(
        "[store] Direct fuentes meta update failed; rolling back the unsaved optimistic fields.",
        error,
      );
      rollback({ tema: !temaSaved, tags: !tagsSaved });
      return false;
    }
    return true;
  }

  persistLocal(
    applySourceMeta(getSnapshot(), subjectId, sourceId, { temaId: meta.temaId, tags }),
  );
  return true;
}

/** Delete a source (`fuentes` row).
 *  Remote mode (signed in, `remoteSubjects` loaded): `DELETE
 *  /api/sources/{id}` first; only after an ok response is the source
 *  removed from `remoteSubjects` locally and `refreshSubjects()` re-reads
 *  the server state (so a failed request never hides the file; the caller
 *  shows a brief pending state meanwhile). On failure (401/404/500
 *  `{ ok:false, error }`) throws `Error(server message)` for the UI.
 *  Local mode (anonymous/unconfigured): removes the source from the
 *  localStorage snapshot and persists it — no API call. */
export async function deleteSource(subjectId: string, sourceId: string): Promise<void> {
  if (remoteSubjects !== null && isSupabaseConfigured) {
    let data: { ok?: boolean; error?: string } = {};
    let res: Response;
    try {
      res = await fetch(`/api/sources/${sourceId}`, { method: "DELETE" });
    } catch {
      throw new Error("Delete failed. Please try again.");
    }
    try {
      data = (await res.json()) as typeof data;
    } catch {
      // Non-JSON body: the status check below still applies.
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error ?? `Delete failed (status ${res.status}).`);
    }
    remoteSubjects = applySourceRemoved(remoteSubjects, subjectId, sourceId);
    notifyListeners();
    await refreshSubjects();
    return;
  }

  persistLocal(applySourceRemoved(getSnapshot(), subjectId, sourceId));
}

/**
 * Subjects store: localStorage when anonymous/unconfigured, Supabase
 * (materias + temas ordered by `orden` + fuentes) when a session exists.
 * Exported shape is unchanged for Home/Workspace consumers.
 */
export function useSubjects() {
  const subjects = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const remoteSettledNow = useSyncExternalStore(
    subscribe,
    getRemoteSettledSnapshot,
    getRemoteSettledServerSnapshot,
  );

  useEffect(() => {
    ensureRemoteSubscription();
  }, []);

  // Returns the new subject id (or null on failure) so callers such as
  // the workspace switcher can jump straight into the created workspace.
  // Existing fire-and-forget callers are unaffected.
  const addSubject = async (name: string): Promise<string | null> => {
    if (!isSupabaseConfigured) {
      const local = makeLocalSubject(name);
      persistLocal([local, ...getLocalSnapshot()]);
      return local.id;
    }

    try {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const userId = session?.user?.id;
      if (!userId) {
        const local = makeLocalSubject(name);
        persistLocal([local, ...getLocalSnapshot()]);
        return local.id;
      }

        const { data: materiaData, error: materiaError } = await supabase
          .from("materias")
          .insert({ user_id: userId, nombre: name.trim() })
          .select()
          .single();
        if (materiaError) throw materiaError;
        const materia = materiaData;

        const { error: temaError } = await supabase.from("temas").insert({
          user_id: userId,
          materia_id: materia.id,
          titulo: "General",
          orden: 0,
        });
        if (temaError) {
          console.warn("[store] Subject created without its default topic.", temaError);
        }

      const epoch = beginRemoteFetch(userId);
      const freshSubjects = await fetchRemoteSubjects(supabase, userId);
      if (!isLatestRemoteFetch(epoch, userId)) return materia.id;
      remoteSubjects = freshSubjects;
      remoteUserId = userId;
      remoteSettled = true;
      notifyListeners();
      return materia.id;
    } catch (error) {
      console.warn("[store] Failed to create the subject in Supabase; falling back to the local store.", error);
      if (remoteSubjects === null) {
        const local = makeLocalSubject(name);
        persistLocal([local, ...getLocalSnapshot()]);
        return local.id;
      }
      return null;
    }
  };

  // Resolves `true` only after the remote `fuentes.md_content` update
  // succeeds (local mode: after persist). The optimistic body is applied
  // synchronously before any await. On remote failure only this source's
  // body is restored — and only if it still holds the optimistic value, so
  // a newer concurrent edit (or any other source/subject edited meanwhile)
  // is never clobbered by a whole-array snapshot restore.
  const updateSourceBody = async (
    subjectId: string,
    sourceId: string,
    body: string,
    current: Subject[],
  ): Promise<boolean> => {
    if (remoteSubjects !== null && isSupabaseConfigured) {
      const previousBody = findSourceLocation(remoteSubjects, subjectId, sourceId)
        ?.source.body;
      remoteSubjects = applySourceBody(remoteSubjects, subjectId, sourceId, body);
      notifyListeners();

      try {
        const { error } = await createClient()
          .from("fuentes")
          .update({ md_content: body })
          .eq("id", sourceId);
        if (error) throw error;
      } catch (err) {
        console.warn("[store] Failed to save the source body in Supabase; rolling back.", err);
        if (remoteSubjects !== null) {
          const currentBody = findSourceLocation(remoteSubjects, subjectId, sourceId)
            ?.source.body;
          if (currentBody === body) {
            remoteSubjects = applySourceBody(
              remoteSubjects,
              subjectId,
              sourceId,
              previousBody,
            );
            notifyListeners();
          }
        }
        return false;
      }
      // Save succeeded: (re)chunk/embed the note in the background.
      // Fire-and-forget (not awaited) — failures (incl. 503 when
      // AI/embeddings are not configured, and 401) never block or revert
      // the save and never surface UI. This is the single reindex trigger
      // per save (uploads already go through the ingest pipeline).
      void (async () => {
        try {
          const res = await fetch(`/api/sources/${sourceId}/reindex`, {
            method: "POST",
          });
          if (!res.ok) {
            console.warn(
              `[store] POST /api/sources/${sourceId}/reindex responded ${res.status} (save kept).`,
            );
          }
        } catch (err) {
          console.warn("[store] Reindex request failed (save kept).", err);
        }
      })();
      return true;
    }

    persistLocal(applySourceBody(current, subjectId, sourceId, body));
    return true;
  };

  return {
    subjects,
    addSubject,
    updateSourceBody,
    // Obsidian-workspace helpers (exported standalone above as well).
    refreshSubjects,
    createTopic,
    createSourceNote,
    updateSourceMeta,
    deleteSource,
    /** True from before auth is known until the first remote load (or a
     *  known-anonymous session) settles; false once subjects are known —
     *  including genuinely-empty results — and for unconfigured setups. */
    loading: isSupabaseConfigured && !remoteSettledNow,
  };
}
