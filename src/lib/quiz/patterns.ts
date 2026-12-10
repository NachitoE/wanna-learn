/**
 * Error-pattern aggregation (SPEC §10).
 *
 * Pure function over `errores` records: groups by (materia, tema, concepto),
 * counting total occurrences and *distinct attempts* (the recurrence signal
 * the Patrones view cares about), split by origin (quiz/examen).
 */

import { normalizeTitle } from "../ingest/parse";

export type ErrorOrigin = "quiz" | "examen";

export interface ErrorRecord {
  materiaId: string;
  temaId?: string;
  concepto: string;
  origen: ErrorOrigin;
  intentoId: string;
  createdAt: string | Date;
  /**
   * Optional correctness flag. Records from the `errores` table are errors
   * by definition and omit it; callers aggregating raw attempt answers can
   * set it so `wrongOnly` filtering can drop correct answers.
   */
  esCorrecta?: boolean;
  correct?: boolean;
  es_correcta?: boolean;
}

export interface ErrorPattern {
  concepto: string;
  materiaId: string;
  temaId?: string;
  total: number;
  distinctAttempts: number;
  lastSeen: string | Date;
  byOrigin: { quiz: number; examen: number };
}

function isCorrectRecord(record: ErrorRecord): boolean {
  if (record.esCorrecta !== undefined) return record.esCorrecta === true;
  if (record.correct !== undefined) return record.correct === true;
  if (record.es_correcta !== undefined) return record.es_correcta === true;
  return false;
}

function timeOf(value: string | Date): number {
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Aggregate error records into per-(materia, tema, concepto) patterns.
 *
 * - Conceptos are grouped accent/case-insensitively (`Derivada` = `derivada`);
 *   the displayed `concepto` is the most recent record's original text.
 * - `wrongOnly` (default `true`): drop records flagged correct. Unflagged
 *   records (the usual `errores` rows) are always counted.
 * - Sorted by `distinctAttempts` desc, then `total` desc, then `lastSeen`
 *   desc, then concepto A→Z for determinism.
 * - Records without a concepto are skipped.
 */
export function aggregateErrors(
  records: ErrorRecord[],
  wrongOnly = true
): ErrorPattern[] {
  interface Bucket {
    materiaId: string;
    temaId?: string;
    total: number;
    attempts: Set<string>;
    lastSeen: string | Date;
    lastSeenTime: number;
    concepto: string;
    byOrigin: { quiz: number; examen: number };
  }

  const buckets = new Map<string, Bucket>();

  for (const record of records) {
    if (wrongOnly && isCorrectRecord(record)) continue;
    const conceptoTrimmed = (record.concepto ?? "").trim();
    if (!conceptoTrimmed) continue;
    if (!record.intentoId) continue;

    const key = [
      record.materiaId ?? "",
      record.temaId ?? "",
      normalizeTitle(conceptoTrimmed),
    ].join("\u0000");

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        materiaId: record.materiaId,
        temaId: record.temaId,
        total: 0,
        attempts: new Set<string>(),
        lastSeen: record.createdAt,
        lastSeenTime: timeOf(record.createdAt),
        concepto: conceptoTrimmed,
        byOrigin: { quiz: 0, examen: 0 },
      };
      buckets.set(key, bucket);
    }

    bucket.total += 1;
    bucket.attempts.add(record.intentoId);
    if (record.origen === "quiz" || record.origen === "examen") {
      bucket.byOrigin[record.origen] += 1;
    }

    const t = timeOf(record.createdAt);
    if (t > bucket.lastSeenTime || bucket.lastSeenTime === 0) {
      if (t >= bucket.lastSeenTime) {
        bucket.lastSeen = record.createdAt;
        bucket.lastSeenTime = t;
        bucket.concepto = conceptoTrimmed;
      }
    }
  }

  const patterns: ErrorPattern[] = [...buckets.values()].map((b) => ({
    concepto: b.concepto,
    materiaId: b.materiaId,
    temaId: b.temaId,
    total: b.total,
    distinctAttempts: b.attempts.size,
    lastSeen: b.lastSeen,
    byOrigin: b.byOrigin,
  }));

  patterns.sort((a, b) => {
    if (b.distinctAttempts !== a.distinctAttempts) {
      return b.distinctAttempts - a.distinctAttempts;
    }
    if (b.total !== a.total) return b.total - a.total;
    const byDate = timeOf(b.lastSeen) - timeOf(a.lastSeen);
    if (byDate !== 0) return byDate;
    return a.concepto.localeCompare(b.concepto);
  });

  return patterns;
}
