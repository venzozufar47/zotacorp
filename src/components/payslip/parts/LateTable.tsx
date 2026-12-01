"use client";

import { formatRp as formatIDR } from "@/lib/cashflow/format";
import { formatDateShort, formatMins } from "@/lib/payslip/formatters";
import { useTranslation } from "@/lib/i18n/LanguageProvider";
import type { PayslipBreakdown } from "@/lib/supabase/types";

interface Props {
  rows: PayslipBreakdown["late_days"];
  /** Grace period in minutes — drives the explainer footer. */
  graceMin: number;
  /** Caps + mode for the explainer footer. */
  penaltyMode: PayslipBreakdown["late_penalty_mode"];
  dailyCap?: number;
}

/**
 * Per-day late penalty list rendered when the karyawan expands the
 * Telat row in the Deductions card. One line per day; excused reason sits
 * underneath, a capped penalty shows the original amount struck through.
 */
export function LateTable({ rows, graceMin, penaltyMode, dailyCap }: Props) {
  const { lang, t } = useTranslation();
  const detail = t.payslipDetail;

  if (rows.length === 0) {
    return (
      <div className="rounded-xl px-3 py-2 text-[12px] italic text-muted-foreground bg-muted/40">
        {detail.emptyLate}
      </div>
    );
  }

  const anyCapped = rows.some((r) => r.penalty_pre_cap != null && r.penalty_pre_cap > r.penalty);

  return (
    <div
      className="rounded-xl px-3 py-1.5 text-[12px] tabular-nums"
      style={{ background: "#fdf6f5", border: "1px solid #f6c5bf" }}
    >
      {rows.map((r) => {
        const capped = r.penalty_pre_cap != null && r.penalty_pre_cap > r.penalty;
        // Menit setelah toleransi hanya ditulis bila berbeda dari menit telat.
        const afterGrace =
          !r.excused && r.after_grace_minutes !== r.raw_minutes
            ? ` (${formatMins(r.after_grace_minutes, "j", "m")})`
            : "";
        return (
          <div key={r.date} className="py-0.5">
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1">{formatDateShort(r.date, lang)}</span>
              <span className="shrink-0 text-muted-foreground">
                {formatMins(r.raw_minutes, "j", "m")}
                {afterGrace}
              </span>
              <span className="min-w-24 shrink-0 text-right">
                {capped && (
                  <span className="mr-1 text-[10px] text-muted-foreground line-through">
                    {formatIDR(r.penalty_pre_cap!)}
                  </span>
                )}
                <span
                  className="font-semibold"
                  style={{ color: "#a8261d", fontFamily: "var(--font-mono, ui-monospace)" }}
                >
                  {r.penalty > 0 ? `− ${formatIDR(r.penalty)}` : "—"}
                </span>
              </span>
            </div>
            {r.excused && (
              <p className="break-words text-[10px] italic leading-snug text-muted-foreground">
                {detail.lateExcused}
                {r.excuse_note ? `: ${r.excuse_note}` : ""}
              </p>
            )}
          </div>
        );
      })}
      <div
        className="mt-1 pt-1 text-[10.5px] leading-snug"
        style={{ color: "#6b3a35", borderTop: "1px dashed #f6c5bf" }}
      >
        {graceMin > 0 && <p>{detail.graceExplainer.replace("{min}", String(graceMin))}</p>}
        {penaltyMode === "per_day" && <p>{detail.perDayExplainer}</p>}
        {dailyCap != null && dailyCap > 0 && (
          <p>{detail.capExplainer.replace("{cap}", formatIDR(dailyCap))}</p>
        )}
        {anyCapped && <p>Angka dicoret adalah denda sebelum dibatasi.</p>}
      </div>
    </div>
  );
}
