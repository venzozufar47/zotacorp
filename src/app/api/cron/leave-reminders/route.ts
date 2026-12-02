/**
 * Cron harian: ingatkan kepala untuk izin dan bukti telat yang menunggu lebih
 * dari 2 hari. Logika: lib/leave/reminders.ts. Hanya kepala yang diingatkan.
 *
 * Vercel Cron (vercel.json) `0 2 * * *` (09.00 WIB). Auth: `Authorization: Bearer <CRON_SECRET>`.
 *
 * Manual trigger:
 *   curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/leave-reminders
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

import { NextResponse } from "next/server";
import { runLeaveReminders } from "@/lib/leave/reminders";
import { checkCronAuth } from "@/lib/utils/cron-auth";

export async function GET(req: Request) {
  const denied = checkCronAuth(req);
  if (denied) {
    return NextResponse.json({ error: denied.error }, { status: denied.status });
  }

  try {
    const summary = await runLeaveReminders();
    return NextResponse.json({ ok: true, ...summary });
  } catch (err) {
    console.error("[leave-reminders] failed", err);
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
