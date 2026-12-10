/**
 * Structural Supabase client for the exam-analysis routes.
 *
 * `exam_analyses` is not part of the hand-written `Database` types
 * (`lib/supabase/types.ts`), and with the installed postgrest-js the typed
 * client cannot address unknown tables. This minimal structural slice
 * (same pattern as `RpcMatchClient` in `lib/quiz/generate.ts`) covers only
 * the query-builder operations the exam routes use; rows are cast to their
 * `*Row` types at each boundary. Auth and the AI-config loader keep using
 * the regular clients.
 */

export interface ExamDbResult<T = unknown> {
  data: T | null;
  error: { message: string } | null;
}

export interface ExamDbBuilder<T = unknown>
  extends PromiseLike<ExamDbResult<T>> {
  select(columns?: string): ExamDbBuilder<T>;
  eq(column: string, value: unknown): ExamDbBuilder<T>;
  insert(
    values: Record<string, unknown> | Record<string, unknown>[]
  ): ExamDbBuilder<T>;
  update(values: Record<string, unknown>): ExamDbBuilder<T>;
  single(): Promise<ExamDbResult<T>>;
  maybeSingle(): Promise<ExamDbResult<T>>;
}

export interface ExamDbClient {
  from(table: string): ExamDbBuilder<unknown>;
}

export function asExamDbClient(client: unknown): ExamDbClient {
  return client as ExamDbClient;
}
