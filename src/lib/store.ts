"use client";

import { useSyncExternalStore } from "react";
import { seedSubjects, type Subject } from "./mock-data";

const KEY = "wl-subjects";
const listeners = new Set<() => void>();

let cachedRaw: string | null = null;
let cachedSubjects: Subject[] | null = null;

function subscribe(callback: () => void) {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function getSnapshot(): Subject[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(KEY);
  } catch {
    return seedSubjects;
  }
  if (!raw) return seedSubjects;
  if (raw === cachedRaw && cachedSubjects) return cachedSubjects;
  try {
    const parsed = JSON.parse(raw) as Subject[];
    if (Array.isArray(parsed) && parsed.length > 0) {
      cachedRaw = raw;
      cachedSubjects = parsed;
      return parsed;
    }
  } catch {
    // corrupted storage -> seed
  }
  return seedSubjects;
}

function getServerSnapshot(): Subject[] {
  return seedSubjects;
}

/** Local subjects store (localStorage). Replaced by Supabase queries in the backend step. */
export function useSubjects() {
  const subjects = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const persist = (next: Subject[]) => {
    cachedSubjects = next;
    cachedRaw = JSON.stringify(next);
    try {
      window.localStorage.setItem(KEY, cachedRaw);
    } catch {
      // storage full/unavailable: keep in-memory snapshot
    }
    listeners.forEach((listener) => listener());
  };

  const addSubject = (name: string) => {
    const subject: Subject = {
      id: `s-${Date.now()}`,
      name: name.trim(),
      description: "",
      color: "#059669",
      topics: [{ id: `t-${Date.now()}`, title: "General", sources: [] }],
    };
    persist([subject, ...subjects]);
  };

  const updateSourceBody = (subjectId: string, sourceId: string, body: string, current: Subject[]) => {
    persist(
      current.map((subject) =>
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
      ),
    );
  };

  return { subjects, addSubject, updateSourceBody };
}
