"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Image as ImageIcon } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { AttendanceLog } from "@/lib/supabase/types";
import { formatLocalDate, formatMinutesHuman, formatTime } from "@/lib/utils/date";
import { useTranslation } from "@/lib/i18n/LanguageProvider";
import { EmptyState } from "@/components/shared/EmptyState";
import { StatusBadge } from "./StatusBadge";
import { LateProofUploadDialog } from "./LateProofUploadDialog";
import { LateCheckoutDialog } from "./LateCheckoutDialog";
import { AttendanceNotesCell } from "./AttendanceNotesCell";
import { SelfiePreviewDialog } from "./SelfiePreviewDialog";
import { EarlyArrivalPill } from "./EarlyArrivalPill";

export type HistoryLog = AttendanceLog & {
  overtime_admin_note: string | null;
  extra_work: { kind: string }[];
  /** Jam pulang di hari itu (bisa berbeda per hari). */
  work_end_time: string;
};

interface Props {
  logs: HistoryLog[];
  /** Periode yang tampil, "YYYY-MM". */
  period: string;
  prevPeriod: string | null;
  nextPeriod: string | null;
  /** Tanggal hari ini (Jakarta): hari berjalan tanpa check-out bukan masalah. */
  today: string;
  timezone?: string;
  isFlexibleSchedule?: boolean;
  /** Nama kepala langsung; dipakai di teks supaya jelas siapa yang memutuskan. */
  leaderNames?: string[];
}

const COPY = {
  id: {
    present: "hari hadir",
    late: "Telat",
    overtime: "Lembur",
    bonus: "Hari bonus",
    todo: "Perlu kamu urus",
    allClear: "Tidak ada yang perlu diurus bulan ini.",
    missingOut: "Belum check-out. Hari ini tidak dihitung di gaji.",
    addOut: "Isi jam pulang",
    noOut: "Belum check-out",
    noProof: "Telat belum dijelaskan. Unggah bukti; {kepala} yang memutuskan.",
    rejected: "Buktimu ditolak {kepala}. Unggah bukti baru.",
    proofWait: "Menunggu keputusan {kepala}",
    all: "Semua",
    emptyMonth: "Belum ada absen di bulan ini.",
    emptyFilter: "Tidak ada hari yang cocok.",
    working: "masih bekerja",
    in: "Masuk",
    out: "Pulang",
    duration: "Jam kerja",
    brk: "Istirahat",
    selfie: "Lihat foto",
    proof: { pending: "Menunggu kepala", approved: "Disetujui", rejected: "Ditolak" },
    ot: { pending: "menunggu admin", approved: "disetujui", rejected: "ditolak" },
    reason: "Alasan telat",
    adminNote: "Catatan admin",
    prev: "Bulan sebelumnya",
    next: "Bulan berikutnya",
  },
  en: {
    present: "days present",
    late: "Late",
    overtime: "Overtime",
    bonus: "Bonus days",
    todo: "Needs your action",
    allClear: "Nothing to fix this month.",
    missingOut: "No check-out. This day is not counted in pay.",
    addOut: "Add check-out",
    noOut: "No check-out",
    noProof: "Late and not explained yet. Upload proof; {kepala} decides.",
    rejected: "{kepala} rejected your proof. Upload new proof.",
    proofWait: "Waiting for {kepala}",
    all: "All",
    emptyMonth: "No attendance this month.",
    emptyFilter: "No matching days.",
    working: "still working",
    in: "In",
    out: "Out",
    duration: "Hours worked",
    brk: "Break",
    selfie: "View photo",
    proof: { pending: "Waiting for your lead", approved: "Approved", rejected: "Rejected" },
    ot: { pending: "waiting for admin", approved: "approved", rejected: "rejected" },
    reason: "Late reason",
    adminNote: "Admin note",
    prev: "Previous month",
    next: "Next month",
  },
};

type Filter = "all" | "late" | "overtime" | "bonus";

const isLate = (l: HistoryLog) => l.status === "late" || l.status === "late_excused";
const hasOvertime = (l: HistoryLog) => l.is_overtime && l.overtime_minutes > 0;

/** Apa yang masih bisa dilakukan karyawan untuk satu hari. */
function actionFor(l: HistoryLog, today: string): "checkout" | "proof" | "reproof" | null {
  if (!l.checked_out_at && l.date < today) return "checkout";
  if (l.status === "late" && l.late_proof_status === "rejected") return "reproof";
  if (l.status === "late" && !l.late_proof_url) return "proof";
  return null;
}

export function AttendanceHistory({
  logs,
  period,
  prevPeriod,
  nextPeriod,
  today,
  timezone,
  isFlexibleSchedule,
  leaderNames = [],
}: Props) {
  const { t, lang } = useTranslation();
  const c = COPY[lang === "en" ? "en" : "id"];
  const locale = lang === "en" ? "en-US" : "id-ID";
  const [filter, setFilter] = useState<Filter>("all");
  const [selfie, setSelfie] = useState<{ id: string; title: string } | null>(null);

  const [y, m] = period.split("-").map(Number);
  const monthLabel = new Date(y, m - 1, 1).toLocaleDateString(locale, {
    month: "long",
    year: "numeric",
  });
  const dayLabel = (iso: string) => {
    const [yy, mm, dd] = iso.split("-").map(Number);
    return new Date(yy, mm - 1, dd).toLocaleDateString(locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
    });
  };
  const dur = (mins: number) => formatMinutesHuman(mins, t.units);
  const kepala = leaderNames.length > 0 ? leaderNames.join(" / ") : lang === "en" ? "your lead" : "kepalamu";
  const say = (text: string) => text.replace("{kepala}", kepala);

  const lateLogs = logs.filter(isLate);
  const otLogs = logs.filter(hasOvertime);
  const bonusLogs = logs.filter((l) => l.status === "bonus");
  const approvedOtMin = otLogs
    .filter((l) => l.overtime_status === "approved")
    .reduce((a, l) => a + l.overtime_minutes, 0);
  const todos = logs.flatMap((log) => {
    const action = actionFor(log, today);
    return action ? [{ log, action }] : [];
  });

  const shown =
    filter === "late"
      ? lateLogs
      : filter === "overtime"
        ? otLogs
        : filter === "bonus"
          ? bonusLogs
          : logs;

  function actionButton(log: HistoryLog, action: "checkout" | "proof" | "reproof") {
    return action === "checkout" ? (
      <LateCheckoutDialog
        attendanceLogId={log.id}
        date={log.date}
        checkedInAt={log.checked_in_at}
        workEndTime={log.work_end_time}
        isFlexibleSchedule={isFlexibleSchedule}
        timezone={timezone}
        triggerLabel={c.addOut}
      />
    ) : (
      <LateProofUploadDialog attendanceLogId={log.id} hasExistingProof={action === "reproof"} />
    );
  }

  const chips: [Filter, string, number][] = [
    ["all", c.all, logs.length],
    ["late", c.late, lateLogs.length],
    ["overtime", c.overtime, otLogs.length],
    ["bonus", c.bonus, bonusLogs.length],
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between rounded-2xl border border-border bg-card p-1">
        <MonthLink period={prevPeriod} label={c.prev}>
          <ChevronLeft size={18} />
        </MonthLink>
        <span className="font-display text-sm font-semibold text-foreground">{monthLabel}</span>
        <MonthLink period={nextPeriod} label={c.next}>
          <ChevronRight size={18} />
        </MonthLink>
      </div>

      {logs.length === 0 ? (
        <EmptyState icon="📋" title={c.emptyMonth} />
      ) : (
        <>
          <div
            className="rounded-2xl p-4 text-primary-foreground"
            style={{
              background:
                "linear-gradient(135deg, var(--teal-500) 0%, var(--teal-800) 55%, var(--teal-900) 100%)",
            }}
          >
            <p className="font-display text-3xl font-bold leading-none tabular-nums">
              {logs.length} <span className="text-sm font-semibold opacity-80">{c.present}</span>
            </p>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
              <Stat
                label={c.late}
                value={`${lateLogs.length}×`}
                sub={dur(lateLogs.reduce((a, l) => a + l.late_minutes, 0))}
              />
              <Stat label={c.overtime} value={`${otLogs.length}×`} sub={dur(approvedOtMin)} />
              <Stat label={c.bonus} value={String(bonusLogs.length)} />
            </dl>
          </div>

          {todos.length > 0 ? (
            <Card className="gap-0 py-0">
              <p className="px-4 pt-3 text-sm font-semibold text-foreground">
                {c.todo} ({todos.length})
              </p>
              <ul className="divide-y divide-border">
                {todos.map(({ log, action }) => (
                  <li key={log.id} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium">{dayLabel(log.date)}</p>
                      <p className="text-xs text-muted-foreground">
                        {action === "checkout"
                          ? c.missingOut
                          : action === "reproof"
                            ? say(c.rejected)
                            : say(c.noProof)}
                      </p>
                    </div>
                    {actionButton(log, action)}
                  </li>
                ))}
              </ul>
            </Card>
          ) : (
            <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
              <Check size={14} className="text-success" />
              {c.allClear}
            </p>
          )}

          <div className="grid grid-cols-4 gap-1">
            {chips.map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
                className={
                  "min-h-11 min-w-0 cursor-pointer rounded-xl border px-1 text-xs font-medium leading-tight transition-colors " +
                  (filter === key
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border bg-card text-muted-foreground")
                }
              >
                {label}
                <span className="block tabular-nums">{count}</span>
              </button>
            ))}
          </div>

          <Card className="gap-0 divide-y divide-border py-0">
            {shown.length === 0 && (
              <p className="px-4 py-6 text-center text-xs text-muted-foreground">{c.emptyFilter}</p>
            )}
            {shown.map((log) => {
              const action = actionFor(log, today);
              const worked = log.checked_out_at
                ? Math.max(
                    0,
                    Math.round(
                      (new Date(log.checked_out_at).getTime() -
                        new Date(log.checked_in_at).getTime()) /
                        60_000
                    ) - (log.total_break_minutes ?? 0)
                  )
                : null;
              return (
                <details key={log.id} className="group/day">
                  <summary className="flex min-h-14 cursor-pointer list-none items-center gap-2 px-4 py-2 [&::-webkit-details-marker]:hidden">
                    <div className="min-w-0 flex-1">
                      <p className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                        {dayLabel(log.date)}
                        {action && (
                          <span className="size-2 shrink-0 rounded-full bg-warning" aria-label={c.todo} />
                        )}
                      </p>
                      <p className="text-xs tabular-nums text-muted-foreground">
                        {formatTime(log.checked_in_at, timezone)} –{" "}
                        {log.checked_out_at
                          ? formatTime(log.checked_out_at, timezone)
                          : log.date === today
                            ? c.working
                            : "…"}
                        {hasOvertime(log) && ` · ${c.overtime} ${dur(log.overtime_minutes)}`}
                      </p>
                    </div>
                    {/* "Tepat waktu" menyesatkan bila harinya belum bisa dihitung. */}
                    {action === "checkout" ? (
                      <Badge variant="destructive" className="shrink-0">
                        {c.noOut}
                      </Badge>
                    ) : (
                      <StatusBadge status={log.status} lateMinutes={log.late_minutes} />
                    )}
                    <ChevronDown
                      size={14}
                      className="shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-open/day:rotate-180"
                    />
                  </summary>

                  <div className="space-y-2 bg-muted/40 px-4 py-3 text-xs">
                    <dl className="space-y-1">
                      <Line label={c.in}>
                        <span className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {log.is_early_arrival && <EarlyArrivalPill />}
                          {formatTime(log.checked_in_at, timezone)}
                        </span>
                      </Line>
                      <Line label={c.out}>
                        {log.checked_out_at ? formatTime(log.checked_out_at, timezone) : "–"}
                      </Line>
                      {worked != null && <Line label={c.duration}>{dur(worked)}</Line>}
                      {(log.total_break_minutes ?? 0) > 0 && (
                        <Line label={c.brk}>{dur(log.total_break_minutes)}</Line>
                      )}
                      {hasOvertime(log) && (
                        <Line label={c.overtime}>
                          {dur(log.overtime_minutes)}
                          {log.overtime_status &&
                            `, ${c.ot[log.overtime_status as keyof typeof c.ot] ?? log.overtime_status}`}
                        </Line>
                      )}
                      {log.late_proof_status && (
                        <Line label={c.reason}>
                          {log.late_proof_status === "pending"
                            ? say(c.proofWait)
                            : (c.proof[log.late_proof_status as keyof typeof c.proof] ??
                              log.late_proof_status)}
                        </Line>
                      )}
                    </dl>
                    {log.late_proof_reason && (
                      <p className="break-words italic text-muted-foreground">
                        “{log.late_proof_reason}”
                      </p>
                    )}
                    {log.status === "late_excused" && log.late_proof_admin_note && (
                      <p className="break-words text-muted-foreground">{log.late_proof_admin_note}</p>
                    )}
                    {log.late_proof_status === "rejected" && log.late_proof_admin_note && (
                      <p className="break-words text-destructive">
                        {c.adminNote}: {log.late_proof_admin_note}
                      </p>
                    )}
                    {/* Juga saat disetujui: menitnya bisa dikoreksi dan alasannya ada di catatan ini. */}
                    {log.overtime_admin_note && (
                      <p
                        className={`break-words ${log.overtime_status === "rejected" ? "text-destructive" : "text-muted-foreground"}`}
                      >
                        {c.adminNote}: {log.overtime_admin_note}
                      </p>
                    )}
                    {/* Tanpa catatan apa pun, selnya hanya menampilkan "—". */}
                    {(log.late_checkout_reason ||
                      log.checkout_outside_note ||
                      log.extra_work.length > 0) && (
                      <AttendanceNotesCell
                        lateCheckoutReason={log.late_checkout_reason}
                        outsideNote={log.checkout_outside_note}
                        checkoutLat={log.checkout_latitude}
                        checkoutLng={log.checkout_longitude}
                        lateCheckoutPrefix={t.attendanceTable.lateCheckoutPrefix}
                        outsideLabel={t.adminLocations.outsideLocationLabel}
                        viewOnMapsAria={t.adminLocations.viewOnMapsAria}
                        extraWork={log.extra_work}
                        extraWorkKindLabels={t.extraWork.kindLabels}
                      />
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {log.selfie_path ? (
                        <button
                          type="button"
                          onClick={() => setSelfie({ id: log.id, title: formatLocalDate(log.date) })}
                          className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 font-medium text-primary"
                        >
                          <ImageIcon size={14} />
                          {c.selfie}
                        </button>
                      ) : (
                        <span />
                      )}
                      {action && actionButton(log, action)}
                    </div>
                  </div>
                </details>
              );
            })}
          </Card>
        </>
      )}

      <SelfiePreviewDialog
        logId={selfie?.id ?? null}
        title={selfie?.title ?? ""}
        onOpenChange={(o) => !o && setSelfie(null)}
      />
    </div>
  );
}

function MonthLink({
  period,
  label,
  children,
}: {
  period: string | null;
  label: string;
  children: React.ReactNode;
}) {
  const className = "grid size-11 place-items-center rounded-xl";
  return period ? (
    <Link
      href={`/attendance?p=${period}`}
      replace
      scroll={false}
      aria-label={label}
      className={`${className} text-foreground hover:bg-muted`}
    >
      {children}
    </Link>
  ) : (
    <span className={`${className} text-muted-foreground opacity-30`} aria-hidden>
      {children}
    </span>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="opacity-70">{label}</dt>
      <dd className="text-base font-semibold tabular-nums">{value}</dd>
      {sub && <dd className="tabular-nums opacity-80">{sub}</dd>}
    </div>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right tabular-nums text-foreground">{children}</dd>
    </div>
  );
}
