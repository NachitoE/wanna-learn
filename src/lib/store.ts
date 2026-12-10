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

function applySourceBody(list: Subject[], subjectId: string, sourceId: string, body: string): Subject[] {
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

/** Map the DB `fuentes.tipo` text value to the UI source kind. */
function kindForTipo(tipo: string): SourceKind {
  switch (tipo) {
    case "pdf":
      return "pdf";
    case "imagen":
      return "image";
    case "examen":
      return "exam";
    default:
      return "note";
  }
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
    const source: Source = {
      id: fuente.id,
      kind: kindForTipo(fuente.tipo),
      title: fuente.titulo,
      body: fuente.md_content ?? fuente.extracted_md ?? undefined,
      status: fuente.estado_ingesta === "lista" ? "ready" : "processing",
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
  remoteLoadingFor = userId;
  try {
    remoteSubjects = await fetchRemoteSubjects(supabase, userId);
    remoteUserId = userId;
  } catch (error) {
    console.warn(
      "[store] Failed to load subjects from Supabase; showing no subjects.",
      error,
    );
    remoteSubjects = EMPTY_SUBJECTS;
    remoteUserId = null;
  } finally {
    if (remoteLoadingFor === userId) remoteLoadingFor = null;
    notifyListeners();
  }
}

function clearRemote() {
  if (remoteSubjects !== null || remoteUserId !== null) {
    remoteSubjects = null;
    remoteUserId = null;
    notifyListeners();
  }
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
      if (user) void loadRemoteForUser(supabase, user.id);
    })
    .catch((error) => {
      console.warn("[store] Failed to read the Supabase session; using the local store.", error);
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

/**
 * Subjects store: localStorage when anonymous/unconfigured, Supabase
 * (materias + temas ordered by `orden` + fuentes) when a session exists.
 * Exported shape is unchanged for Home/Workspace consumers.
 */
export function useSubjects() {
  const subjects = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    ensureRemoteSubscription();
  }, []);

  const addSubject = (name: string) => {
    if (!isSupabaseConfigured) {
      persistLocal([makeLocalSubject(name), ...getLocalSnapshot()]);
      return;
    }

    void (async () => {
      try {
        const supabase = createClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const userId = session?.user?.id;
        if (!userId) {
          persistLocal([makeLocalSubject(name), ...getLocalSnapshot()]);
          return;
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

        remoteSubjects = await fetchRemoteSubjects(supabase, userId);
        remoteUserId = userId;
        notifyListeners();
      } catch (error) {
        console.warn("[store] Failed to create the subject in Supabase; falling back to the local store.", error);
        if (remoteSubjects === null) {
          persistLocal([makeLocalSubject(name), ...getLocalSnapshot()]);
        }
      }
    })();
  };

  const updateSourceBody = (
    subjectId: string,
    sourceId: string,
    body: string,
    current: Subject[],
  ) => {
    if (remoteSubjects !== null && isSupabaseConfigured) {
      const previous = remoteSubjects;
      remoteSubjects = applySourceBody(previous, subjectId, sourceId, body);
      notifyListeners();

      void (async () => {
        try {
          const { error } = await createClient()
            .from("fuentes")
            .update({ md_content: body })
            .eq("id", sourceId);
          if (error) throw error;
        } catch (err) {
          console.warn("[store] Failed to save the source body in Supabase; rolling back.", err);
          remoteSubjects = previous;
          notifyListeners();
        }
      })();
      return;
    }

    persistLocal(applySourceBody(current, subjectId, sourceId, body));
  };

  return { subjects, addSubject, updateSourceBody };
}
