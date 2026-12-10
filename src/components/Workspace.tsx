"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useLocale } from "./LocaleProvider";
import { MarkdownPreview } from "./MarkdownPreview";
import { useSubjects } from "@/lib/store";
import { findBacklinks, type Source, type SourceKind } from "@/lib/mock-data";

const KIND_KEYS: Record<SourceKind, "sourceNote" | "sourcePdf" | "sourceImage" | "sourceExam"> = {
  note: "sourceNote",
  pdf: "sourcePdf",
  image: "sourceImage",
  exam: "sourceExam",
};

type QuizTypeKey = "mcq" | "vf" | "fill";

export function Workspace() {
  const { t } = useLocale();
  const params = useParams<{ id: string }>();
  const subjectId = params.id;
  const { subjects, updateSourceBody } = useSubjects();
  const subject = subjects.find((s) => s.id === subjectId) ?? subjects[0];

  const firstSource = subject?.topics.flatMap((topic) => topic.sources)[0];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [draft, setDraft] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState(false);
  const [generatorOpen, setGeneratorOpen] = useState(false);
  const [selectedSources, setSelectedSources] = useState<Set<string>>(new Set());
  const [quizTypes, setQuizTypes] = useState<Record<QuizTypeKey, boolean>>({ mcq: true, vf: true, fill: true });
  const [difficulty, setDifficulty] = useState<"easy" | "standard" | "hard">("standard");

  const allSources = useMemo(
    () => subject?.topics.flatMap((topic) => topic.sources.map((s) => ({ ...s, topicTitle: topic.title }))) ?? [],
    [subject],
  );
  const selected = allSources.find((s) => s.id === (selectedId ?? firstSource?.id));

  if (!subject) return <p className="p-8 text-sm">…</p>;

  const kindLabel = (kind: SourceKind) => t[KIND_KEYS[kind]];
  const backlinks = selected ? findBacklinks(subject, selected.title) : [];
  const shownBody = draft ?? selected?.body ?? "";

  const toggleSource = (id: string) => {
    setSelectedSources((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const saveDraft = () => {
    if (!selected || draft === null) return;
    updateSourceBody(subject.id, selected.id, draft, subjects);
    setDraft(null);
    setMode("preview");
    setSavedMsg(true);
    window.setTimeout(() => setSavedMsg(false), 2500);
  };

  return (
    <main className="mx-auto grid w-full max-w-7xl flex-1 gap-4 px-4 py-6 lg:grid-cols-[280px_1fr_260px]">
      {/* Tree */}
      <aside className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
        <h1 className="font-semibold">{subject.name}</h1>
        <p className="mb-3 text-xs text-zinc-500">{t.basedOnlyOn}</p>
        {subject.topics.map((topic) => (
          <div key={topic.id} className="mb-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">{topic.title}</p>
            <ul className="mt-1 space-y-1">
              {topic.sources.map((source: Source) => (
                <li key={source.id}>
                  <button
                    type="button"
                    onClick={() => { setSelectedId(source.id); setDraft(null); setMode("preview"); }}
                    className={`w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-900 ${
                      selected?.id === source.id ? "bg-zinc-100 font-medium dark:bg-zinc-900" : ""
                    }`}
                  >
                    <span className="mr-1 text-xs text-zinc-400">{kindLabel(source.kind)}</span>
                    {source.title}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
        <Link href={`/subjects/${subject.id}/patterns`} className="mt-2 inline-block text-sm text-blue-600 hover:underline dark:text-blue-400">
          {t.patterns} →
        </Link>
      </aside>

      {/* Editor / viewer */}
      <section className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
        {selected ? (
          <>
            <div className="mb-3 flex items-center gap-2">
              <h2 className="font-semibold">{selected.title}</h2>
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-xs dark:bg-zinc-900">
                {kindLabel(selected.kind)} · {selected.status === "ready" ? t.ready : t.processing}
              </span>
              {selected.kind === "note" && (
                <span className="ml-auto flex gap-1 text-sm">
                  {(["preview", "edit"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setMode(m)}
                      className={`rounded-md px-2 py-1 ${mode === m ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900" : "hover:bg-zinc-100 dark:hover:bg-zinc-900"}`}
                    >
                      {m === "preview" ? t.preview : t.edit}
                    </button>
                  ))}
                </span>
              )}
            </div>

            {selected.kind === "note" && mode === "edit" ? (
              <>
                <textarea
                  value={draft ?? selected.body ?? ""}
                  onChange={(e) => setDraft(e.target.value)}
                  rows={18}
                  className="w-full rounded-md border border-zinc-300 p-3 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-900"
                />
                <div className="mt-2 flex items-center gap-3">
                  <button
                    type="button"
                    onClick={saveDraft}
                    className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
                  >
                    {t.save}
                  </button>
                  {savedMsg && <span className="text-xs text-emerald-600">{t.saved}</span>}
                </div>
              </>
            ) : selected.kind === "note" ? (
              <MarkdownPreview content={shownBody} />
            ) : (
              <p className="rounded-md border border-dashed border-zinc-300 p-4 text-sm text-zinc-500 dark:border-zinc-700">
                {selected.title} — {kindLabel(selected.kind)}
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-zinc-500">No sources yet</p>
        )}
      </section>

      {/* Right panel */}
      <aside className="space-y-4">
        <div className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
          <button
            type="button"
            onClick={() => setGeneratorOpen((v) => !v)}
            className="w-full rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {t.generateQuiz}
          </button>
          {generatorOpen && (
            <div className="mt-3 space-y-3 text-sm">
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
                    {label}
                  </label>
                ))}
              </fieldset>
              <label className="block">
                <span className="mb-1 block font-medium">{t.difficulty}</span>
                <select
                  value={difficulty}
                  onChange={(e) => setDifficulty(e.target.value as typeof difficulty)}
                  className="w-full rounded-md border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                >
                  <option value="easy">{t.easy}</option>
                  <option value="standard">{t.standard}</option>
                  <option value="hard">{t.hard}</option>
                </select>
              </label>
              <label className="block">
                <span className="mb-1 block font-medium">{t.focusPrompt}</span>
                <input
                  placeholder={t.focusPlaceholder}
                  className="w-full rounded-md border border-zinc-300 px-2 py-1.5 dark:border-zinc-700 dark:bg-zinc-900"
                />
              </label>
              <Link
                href="/quiz/demo"
                className="block rounded-md bg-blue-600 px-4 py-2 text-center font-medium text-white hover:bg-blue-500"
              >
                {t.generateQuiz}: {getDemoCount(quizTypes)} {t.questions}
              </Link>
              <p className="text-xs text-zinc-500">{t.basedOnlyOn}</p>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
          <h3 className="mb-2 text-sm font-semibold">{t.backlinks}</h3>
          {backlinks.length === 0 ? (
            <p className="text-xs text-zinc-500">{t.noBacklinks}</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {backlinks.map((source) => (
                <li key={source.id}>
                  <button type="button" onClick={() => { setSelectedId(source.id); setDraft(null); }} className="text-blue-600 hover:underline dark:text-blue-400">
                    {source.title}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>
    </main>
  );
}

function getDemoCount(types: Record<QuizTypeKey, boolean>): number {
  return Object.values(types).filter(Boolean).length;
}
