"use client";

import { Suspense, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { aggregateErrors, type ErrorOrigin } from "@/lib/quiz/patterns";
import { createClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/env";
import type { ErrorRow, TemaRow } from "@/lib/supabase/types";

interface PatternDisplayRow {
  concept: string;
  topic: string;
  occurrences: number;
  distinctAttempts: number;
  lastSeen: string | Date;
  origins: string[];
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseRowDate(value: string | Date): Date {
  if (value instanceof Date) return value;
  // Date-only strings ("2026-10-02") parse as UTC midnight and can shift a
  // day in western timezones; anchor them at local noon.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T12:00:00`);
  return new Date(value);
}

export default function PatternsPage() {
  return (
    <Suspense fallback={null}>
      <PatternsPageInner />
    </Suspense>
  );
}

function PatternsPageInner() {
  const { t, locale } = useLocale();
  const params = useParams<{ id: string }>();
  const materiaId = params.id;
  const fmt = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });

  const [rows, setRows] = useState<PatternDisplayRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    // No dummy data: unauthenticated, unconfigured or failed loads all land
    // on the empty state below, never on seed rows.
    function showEmpty() {
      if (cancelled) return;
      setRows([]);
      setLoading(false);
    }

    async function load() {
      if (!isSupabaseConfigured || !UUID_RE.test(materiaId)) {
        showEmpty();
        return;
      }
      try {
        const supabase = createClient();
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (!session?.user) {
          showEmpty();
          return;
        }

        const [erroresRes, temasRes] = await Promise.all([
          supabase
            .from("errores")
            .select("id,concepto,tema_id,origen,ref_id,created_at,materia_id")
            .eq("materia_id", materiaId)
            .order("created_at", { ascending: false })
            .limit(1000),
          supabase.from("temas").select("id,titulo").eq("materia_id", materiaId),
        ]);
        if (erroresRes.error) throw erroresRes.error;
        if (temasRes.error) throw temasRes.error;

        const errores = (erroresRes.data ?? []) as unknown as ErrorRow[];
        const temas = (temasRes.data ?? []) as unknown as TemaRow[];
        const temaTitleById = new Map(temas.map((tema) => [tema.id, tema.titulo]));

        // `errores.ref_id` points at the `respuestas_intento` row for quiz
        // errors (see POST /api/quizzes/[id]/attempts), so resolve it to the
        // intento id for the distinct-attempts count. Fallback when the join
        // misses (e.g. exam-origin errors whose ref is not a respuesta, or a
        // deleted respuesta): group by `ref:<ref_id>` when present, else by
        // the error row id — documented approximation: such rows then count
        // as one attempt per distinct ref, which can only over-count
        // distinctAttempts for the same concepto inside a single intento.
        const refIds = [
          ...new Set(
            errores.map((e) => e.ref_id).filter((v): v is string => Boolean(v)),
          ),
        ];
        const intentoByRespuesta = new Map<string, string>();
        if (refIds.length > 0) {
          const { data: respuestasData, error: respuestasError } = await supabase
            .from("respuestas_intento")
            .select("id,intento_id")
            .in("id", refIds);
          if (!respuestasError) {
            const respuestas = (respuestasData ?? []) as unknown as Array<{
              id: string;
              intento_id: string;
            }>;
            for (const respuesta of respuestas) {
              intentoByRespuesta.set(respuesta.id, respuesta.intento_id);
            }
          }
        }

        const patterns = aggregateErrors(
          errores.map((errorRow) => ({
            materiaId: errorRow.materia_id ?? materiaId,
            temaId: errorRow.tema_id ?? undefined,
            concepto: errorRow.concepto ?? "",
            origen: (errorRow.origen === "examen" ? "examen" : "quiz") as ErrorOrigin,
            intentoId:
              (errorRow.ref_id ? intentoByRespuesta.get(errorRow.ref_id) : undefined) ??
              (errorRow.ref_id ? `ref:${errorRow.ref_id}` : `error:${errorRow.id}`),
            createdAt: errorRow.created_at,
          })),
        );

        if (cancelled) return;
        setRows(
          patterns.map((pattern) => ({
            concept: pattern.concepto,
            topic:
              (pattern.temaId ? temaTitleById.get(pattern.temaId) : undefined) ?? "—",
            occurrences: pattern.total,
            distinctAttempts: pattern.distinctAttempts,
            lastSeen: pattern.lastSeen,
            origins: [
              ...(pattern.byOrigin.quiz > 0 ? ["quiz"] : []),
              ...(pattern.byOrigin.examen > 0 ? ["examen"] : []),
            ],
          })),
        );
        setLoading(false);
      } catch {
        showEmpty();
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [materiaId]);

  const displayRows = rows;

  return (
    <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8">
      <h1 className="text-2xl font-bold tracking-tight">{t.patterns}</h1>
      <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{t.patternsSubtitle}</p>

      {loading ? (
        <p className="mt-6 text-sm text-zinc-500">{t.loading}</p>
      ) : displayRows.length === 0 ? (
        <p className="mt-6 text-sm text-zinc-500">{t.noPatterns}</p>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-zinc-50 text-xs uppercase text-zinc-500 dark:bg-zinc-900">
              <tr>
                <th className="px-3 py-2">{t.concept}</th>
                <th className="px-3 py-2">{t.topics}</th>
                <th className="px-3 py-2">{t.occurrences}</th>
                <th className="px-3 py-2">{t.distinctAttempts}</th>
                <th className="px-3 py-2">{t.lastSeen}</th>
                <th className="px-3 py-2">{t.origin}</th>
              </tr>
            </thead>
            <tbody>
              {displayRows.map((row, i) => (
                <tr key={`${row.concept}-${row.topic}-${i}`} className="border-t border-zinc-200 dark:border-zinc-800">
                  <td className="px-3 py-2 font-medium">{row.concept}</td>
                  <td className="px-3 py-2">{row.topic}</td>
                  <td className="px-3 py-2">{row.occurrences}</td>
                  <td className="px-3 py-2">{row.distinctAttempts}</td>
                  <td className="px-3 py-2">{fmt.format(parseRowDate(row.lastSeen))}</td>
                  <td className="px-3 py-2">
                    {row.origins.map((origin) => (origin === "quiz" ? t.quiz : t.exam)).join(" + ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}
