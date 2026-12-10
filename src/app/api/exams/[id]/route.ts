import { NextResponse } from "next/server";

import type { ExamAnalysisRow } from "@/lib/exam/analysis";
import { asExamDbClient } from "@/lib/exam/db";
import { createClient } from "@/lib/supabase/server";

function jsonError(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

/**
 * GET /api/exams/[id]
 * Returns the owner's exam analysis row (for the future review UI).
 */
export async function GET(
  _request: Request,
  ctx: { params: Promise<{ id: string }> }
) {
  const { id: analysisId } = await ctx.params;

  const supabase = await createClient();
  const db = asExamDbClient(supabase);
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return jsonError(401, "unauthorized");

  const { data, error } = await db
    .from("exam_analyses")
    .select("*")
    .eq("id", analysisId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (error) return jsonError(500, error.message);

  const analysis = data as ExamAnalysisRow | null;
  if (!analysis) return jsonError(404, "exam analysis not found");

  return NextResponse.json({ ok: true, analysis });
}
