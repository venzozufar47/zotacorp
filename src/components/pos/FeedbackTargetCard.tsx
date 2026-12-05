import type { PosFeedbackToday } from "@/lib/actions/feedback.actions";
import Link from "next/link";
import { FreebieClaims } from "./FreebieClaims";

/**
 * Kartu "feedback pelanggan hari ini vs target" di layar kasir, sebelah Omset dan Service Level. Mengingatkan kasir untuk
 * mengajak pelanggan mengisi feedback (target `FEEDBACK_DAILY_TARGET` per hari; juga menentukan warna kartu feedback di scorecard cabang).
 * Warna ikut token semantik supaya benar di palet pink POS.
 */
function tone(count: number, target: number): { text: string; bg: string; bar: string } {
  if (count >= target) return { text: "text-success", bg: "bg-success/10", bar: "bg-success" };
  if (count >= Math.ceil(target / 2)) return { text: "text-warning", bg: "bg-warning/10", bar: "bg-warning" };
  return { text: "text-destructive", bg: "bg-destructive/10", bar: "bg-destructive" };
}

export function FeedbackTargetCard({
  summary,
  href,
  freebies = [],
  bankAccountId,
}: {
  summary: PosFeedbackToday;
  href: string;
  /** Stok hadiah pengisi feedback (mis. Freebies Tiramisu): hanya dipantau, tidak dijual di kasir. */
  freebies?: Array<{ name: string; onHand: number }>;
  bankAccountId: string;
}) {
  const t = tone(summary.count, summary.target);
  const pct = Math.min(100, Math.round((summary.count / summary.target) * 100));
  return (
    <div className={`relative flex min-h-11 h-full items-center gap-3 overflow-hidden rounded-2xl border-2 border-foreground ${t.bg} px-3 py-2 shadow-[3px_3px_0_0_var(--foreground)]`}>
      {/* Seluruh kartu bisa diketuk (overlay tautan); chip freebies di atasnya tetap bisa diketuk sendiri. */}
      <Link
        href={href}
        aria-label={`Lihat feedback pelanggan ${summary.branch}`}
        className="min-w-0 before:absolute before:inset-0 focus-visible:outline-none focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-ring"
      >
        <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Feedback Hari Ini</p>
        <p className={`font-display text-2xl font-extrabold tabular-nums leading-none ${t.text}`}>
          {summary.count}
          <span className="text-base font-bold text-muted-foreground"> / {summary.target}</span>
        </p>
        <p className="mt-0.5 text-[10px] leading-tight text-muted-foreground">Bulan ini: {summary.monthCount} / {summary.monthTarget}</p>
      </Link>
      <div className="relative z-10 ml-auto flex min-w-0 flex-col items-end gap-1 text-right text-[11px] text-muted-foreground">
        <p>{summary.count >= summary.target ? "Target tercapai" : `${summary.target - summary.count} lagi`}</p>
        {freebies.map((f) => (
          <FreebieClaims key={f.name} bankAccountId={bankAccountId} name={f.name} onHand={f.onHand} pending={summary.freebiePending} />
        ))}
      </div>
      <span className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-foreground/10" aria-hidden>
        <span className={`block h-full ${t.bar}`} style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}
