"use client";

import { Clock, AlertTriangle, ShoppingBag, Sparkles, Cake, ChevronDown, Thermometer } from "lucide-react";
import type { PayslipBreakdown } from "@/lib/supabase/types";
import { formatRp as formatIDR } from "@/lib/cashflow/format";
import { useTranslation } from "@/lib/i18n/LanguageProvider";

interface Props {
  breakdown: PayslipBreakdown;
  /** Aggregate totals shown on each section row so the math can be verified. */
  totalOvertimePay: number;
  totalLatePenalty: number;
  /** Aggregate extra-work pay; rendered only when the breakdown
   *  carries any extra-work entries. */
  totalExtraWorkPay?: number;
  /** Auto cake bonus (Tasya/Intan/Zahra). Rendered as its own section
   *  only when > 0. */
  cakeBonus?: number;
  /** One-line explanation of how the cake bonus was derived. */
  cakeBonusNote?: string | null;
}

function formatMinutes(mins: number, hLabel: string, mLabel: string): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}${mLabel}`;
  if (m === 0) return `${h}${hLabel}`;
  return `${h}${hLabel} ${m}${mLabel}`;
}

function formatDate(iso: string, locale: string): string {
  // iso is YYYY-MM-DD; construct in local time to avoid TZ drift.
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, (m ?? 1) - 1, d ?? 1);
  return dt.toLocaleDateString(locale === "id" ? "id-ID" : "en-US", {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}

/**
 * Rincian harian slip. Tiap bagian satu baris (judul, jumlah hari, total);
 * diketuk membuka rincian per tanggal, satu baris per hari.
 */
export function PayslipBreakdownDetails({
  breakdown,
  totalOvertimePay,
  totalLatePenalty,
  totalExtraWorkPay = 0,
  cakeBonus = 0,
  cakeBonusNote = null,
}: Props) {
  const { t, lang } = useTranslation();
  const bt = t.payslipBreakdown;
  const hShort = t.units.hourShort;
  const mShort = t.units.minuteShort;
  const duration = (mins: number) => formatMinutes(mins, hShort, mShort);

  const overtimeDays = breakdown.overtime_days;
  const extraDayOt = breakdown.extra_day_overtime;
  const extraDayPay = extraDayOt?.pay ?? 0;
  const hasOvertime = overtimeDays.length > 0 || extraDayPay > 0;
  // Mode tetap per hari: durasi tidak menentukan bayaran, jadi tidak ditampilkan.
  const showDuration = breakdown.overtime_mode !== "fixed_per_day";
  const totalOtMin = overtimeDays.reduce((a, r) => a + r.minutes, 0);

  const bonusDays = breakdown.bonus_days ?? [];
  const bonusHours = Math.round(bonusDays.reduce((a, r) => a + r.hours, 0) * 100) / 100;
  const extraWorkDays = breakdown.extra_work_days ?? [];
  const sickDays = breakdown.sick_leave_days ?? [];
  const sickOverQuota = breakdown.sick_leave_over_quota ?? [];

  const lateDays = breakdown.late_days;
  const totalLateRaw = lateDays.reduce((a, r) => a + r.raw_minutes, 0);
  const cap = breakdown.late_penalty_daily_cap ?? 0;

  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
      <Section
        icon={<Clock size={14} />}
        title={bt.overtimeTitle}
        meta={
          hasOvertime
            ? `${overtimeDays.length} hari${showDuration && totalOtMin > 0 ? ` · ${duration(totalOtMin)}` : ""}`
            : undefined
        }
        total={hasOvertime ? `+ ${formatIDR(totalOvertimePay)}` : "–"}
        tone="plus"
        empty={!hasOvertime}
      >
        {overtimeDays.map((row) => (
          <Row
            key={row.date}
            label={formatDate(row.date, lang)}
            middle={showDuration ? duration(row.minutes) : undefined}
            amount={`+ ${formatIDR(row.pay)}`}
            tone="plus"
          />
        ))}
        {extraDayOt && extraDayPay > 0 && (
          <Row
            label={`Lembur hari ekstra (${extraDayOt.days} hari)`}
            amount={`+ ${formatIDR(extraDayPay)}`}
            tone="plus"
          />
        )}
      </Section>

      {bonusDays.length > 0 && (
        <Section
          icon={<Sparkles size={14} />}
          title={bt.bonusDayTitle}
          meta={`${bonusDays.length} hari · ${bonusHours} ${hShort}`}
          total={`+ ${formatIDR(bonusDays.reduce((a, r) => a + r.pay, 0))}`}
          tone="plus"
        >
          {bonusDays.map((row) => (
            <Row
              key={row.date}
              label={formatDate(row.date, lang)}
              middle={`${row.hours} ${hShort}`}
              amount={`+ ${formatIDR(row.pay)}`}
              tone="plus"
            />
          ))}
        </Section>
      )}

      {(sickDays.length > 0 || sickOverQuota.length > 0) && (
        <Section
          icon={<Thermometer size={14} />}
          title="Izin sakit"
          meta={
            sickOverQuota.length > 0
              ? `${sickDays.length} hari dibayar · ${sickOverQuota.length} lewat kuota`
              : "dibayar penuh"
          }
          total={`${sickDays.length} hari`}
          tone="neutral"
        >
          {sickDays.map((d) => (
            <Row key={d} label={formatDate(d, lang)} amount="dihitung hadir" tone="neutral" />
          ))}
          {sickOverQuota.map((d) => (
            <Row key={d} label={formatDate(d, lang)} amount="lewat kuota, tidak dibayar" tone="minus" />
          ))}
        </Section>
      )}

      {extraWorkDays.length > 0 && (
        <Section
          icon={<ShoppingBag size={14} />}
          title={bt.extraWorkTitle}
          meta={`${extraWorkDays.length} entri`}
          total={`+ ${formatIDR(totalExtraWorkPay)}`}
          tone="plus"
        >
          {extraWorkDays.map((row, idx) => (
            <Row
              key={`${row.date}-${idx}`}
              label={formatDate(row.date, lang)}
              middle={bt.kindLabels[row.kind as keyof typeof bt.kindLabels] ?? row.kind}
              amount={`+ ${formatIDR(row.pay)}`}
              tone="plus"
            />
          ))}
        </Section>
      )}

      {cakeBonus > 0 && (
        <Section
          icon={<Cake size={14} />}
          title="Bonus cake"
          total={`+ ${formatIDR(cakeBonus)}`}
          tone="plus"
          empty={!cakeBonusNote}
        >
          <p className="leading-snug text-muted-foreground">{cakeBonusNote}</p>
        </Section>
      )}

      <Section
        icon={<AlertTriangle size={14} />}
        title={bt.lateTitle}
        meta={
          lateDays.length > 0 ? `${lateDays.length} hari · ${duration(totalLateRaw)}` : undefined
        }
        total={totalLatePenalty > 0 ? `- ${formatIDR(totalLatePenalty)}` : "–"}
        tone="minus"
        empty={lateDays.length === 0}
      >
        {lateDays.map((row) => {
          const preCap =
            row.penalty_pre_cap != null && row.penalty_pre_cap > row.penalty
              ? row.penalty_pre_cap
              : null;
          // Menit setelah toleransi hanya ditulis bila berbeda dari menit telat.
          const afterGrace =
            !row.excused && row.after_grace_minutes !== row.raw_minutes
              ? ` (${duration(row.after_grace_minutes)})`
              : "";
          return (
            <Row
              key={row.date}
              label={formatDate(row.date, lang)}
              note={
                row.excused
                  ? `${bt.excused}${row.excuse_note ? `: ${row.excuse_note}` : ""}`
                  : undefined
              }
              middle={duration(row.raw_minutes) + afterGrace}
              struck={preCap != null ? formatIDR(preCap) : undefined}
              amount={row.penalty > 0 ? `- ${formatIDR(row.penalty)}` : "–"}
              tone="minus"
            />
          );
        })}
        <div className="space-y-0.5 pt-1.5 text-[11px] leading-snug text-muted-foreground">
          {breakdown.grace_period_min > 0 && (
            <p>{bt.graceExplainer.replace("{min}", String(breakdown.grace_period_min))}</p>
          )}
          {breakdown.late_penalty_mode === "per_day" && <p>{bt.perDayExplainer}</p>}
          {totalLatePenalty > 0 && breakdown.late_penalty_mode !== "none" && cap > 0 && (
            <p>
              Maksimal {formatIDR(cap)} per hari (gaji 1 hari). Angka dicoret adalah denda sebelum
              dibatasi.
            </p>
          )}
        </div>
      </Section>
    </div>
  );
}

const TONE = {
  plus: "text-quaternary",
  minus: "text-destructive",
  neutral: "text-foreground",
} as const;

function Section({
  icon,
  title,
  meta,
  total,
  tone,
  empty = false,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  meta?: string;
  total: string;
  tone: keyof typeof TONE;
  /** Tidak ada rincian: baris tampil tanpa bisa dibuka. */
  empty?: boolean;
  children?: React.ReactNode;
}) {
  const row = (
    <>
      <span className="shrink-0 text-muted-foreground">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">{title}</span>
        {meta && <span className="block text-xs text-muted-foreground">{meta}</span>}
      </span>
      <span className={`shrink-0 text-sm font-semibold tabular-nums ${TONE[tone]}`}>{total}</span>
      <ChevronDown
        size={14}
        className={
          "shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none group-open/bd:rotate-180 " +
          (empty ? "invisible" : "")
        }
      />
    </>
  );
  const rowClass = "flex min-h-11 items-center gap-2 px-3 py-1.5";
  if (empty) return <div className={rowClass}>{row}</div>;
  return (
    <details className="group/bd">
      <summary className={`${rowClass} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}>
        {row}
      </summary>
      <div className="bg-muted/40 px-3 py-1.5 text-xs">{children}</div>
    </details>
  );
}

/** Satu hari satu baris: tanggal, keterangan, nominal. */
function Row({
  label,
  note,
  middle,
  struck,
  amount,
  tone,
}: {
  label: string;
  note?: string;
  middle?: string;
  struck?: string;
  amount: string;
  tone: keyof typeof TONE;
}) {
  return (
    <div className="py-0.5 tabular-nums">
      <div className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1">{label}</span>
        {middle && <span className="shrink-0 text-muted-foreground">{middle}</span>}
        <span className="w-32 shrink-0 text-right">
          {struck && (
            <span className="mr-1 text-[10px] text-muted-foreground line-through">{struck}</span>
          )}
          <span className={`font-semibold ${TONE[tone]}`}>{amount}</span>
        </span>
      </div>
      {note && (
        <p className="break-words text-[11px] italic leading-snug text-muted-foreground">{note}</p>
      )}
    </div>
  );
}
