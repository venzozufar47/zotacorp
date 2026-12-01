"use client";

import { formatRp as formatIDR } from "@/lib/cashflow/format";
import { formatDateShort, formatMins } from "@/lib/payslip/formatters";
import { useTranslation } from "@/lib/i18n/LanguageProvider";
import type { PayslipBreakdown } from "@/lib/supabase/types";

interface Props {
  rows: PayslipBreakdown["overtime_days"];
  /** When `fixed_per_day`, durasi tidak relevan (admin set rate tetap
   *  per hari OT), jadi hanya tanggal + bayaran. */
  mode: PayslipBreakdown["overtime_mode"];
}

/**
 * Per-day overtime list rendered when the karyawan expands the Lembur
 * row in the Earnings card. One line per day.
 */
export function OvertimeTable({ rows, mode }: Props) {
  const { lang, t } = useTranslation();
  const detail = t.payslipDetail;

  if (rows.length === 0) {
    return (
      <div className="rounded-xl px-3 py-2 text-[12px] italic text-muted-foreground bg-muted/40">
        {detail.emptyOvertime}
      </div>
    );
  }

  return (
    <div className="rounded-xl px-3 py-1.5 text-[12px] tabular-nums bg-muted/40 border border-border">
      {rows.map((r) => (
        <div key={r.date} className="flex items-baseline gap-2 py-0.5">
          <span className="min-w-0 flex-1">{formatDateShort(r.date, lang)}</span>
          {mode !== "fixed_per_day" && (
            <span className="shrink-0 text-muted-foreground">
              {formatMins(r.minutes, "j", "m")}
            </span>
          )}
          <span
            className="min-w-24 shrink-0 text-right font-semibold"
            style={{ color: "#1b7a3a", fontFamily: "var(--font-mono, ui-monospace)" }}
          >
            + {formatIDR(r.pay)}
          </span>
        </div>
      ))}
    </div>
  );
}
