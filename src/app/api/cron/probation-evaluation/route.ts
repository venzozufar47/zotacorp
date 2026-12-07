/**
 * Cron harian: buat evaluasi 360° untuk karyawan yang genap 1 bulan bekerja,
 * dan matikan probation yang sudah 90 hari.
 * Logika: lib/evaluation-360/probation-rounds.ts.
 *
 * Vercel Cron (vercel.json) `0 1 * * *` (08.00 WIB). Auth: `Authorization: Bearer <CRON_SECRET>`.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

import { NextResponse } from "next/server";
import { runProbationEvaluations } from "@/lib/evaluation-360/probation-rounds";
import { checkCronAuth } from "@/lib/utils/cron-auth";

export async function GET(req: Request) {
  const denied = checkCronAuth(req);
  if (denied) {
    return NextResponse.json({ error: denied.error }, { status: denied.status });
  }

  try {
    const summary = await runProbationEvaluations();
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    console.error("[probation-evaluation] failed", err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
