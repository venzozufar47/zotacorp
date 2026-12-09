/**
 * Nota "bayar nanti": hitung status jatuh tempo. Tanggal berbentuk YYYY-MM-DD (kalender Jakarta), dibandingkan
 * sebagai tanggal murni supaya tidak bergeser oleh zona waktu.
 */

export type DueKind = "overdue" | "today" | "soon" | "later";

/** Batas "segera": jatuh tempo dalam 3 hari ke depan. */
export const DUE_SOON_DAYS = 3;

const DAY_MS = 86_400_000;
const toUtc = (d: string) => Date.parse(`${d}T00:00:00Z`);

export function daysBetween(from: string, to: string): number {
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
}

export function addCalendarDays(date: string, days: number): string {
  return new Date(toUtc(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/** days > 0: sisa hari; days < 0: lewat berapa hari. */
export function dueStatus(dueDate: string, today: string): { kind: DueKind; days: number } {
  const days = daysBetween(today, dueDate);
  if (days < 0) return { kind: "overdue", days };
  if (days === 0) return { kind: "today", days };
  if (days <= DUE_SOON_DAYS) return { kind: "soon", days };
  return { kind: "later", days };
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

/** "20 Des" */
export function shortDate(date: string): string {
  const [, m, d] = date.split("-").map(Number);
  return `${d} ${SHORT_MONTHS[m - 1]}`;
}

/** Teks status untuk Tarisa: "Lewat 3 hari", "Jatuh tempo hari ini", "Jatuh tempo 20 Des (5 hari lagi)". */
export function dueLabel(dueDate: string, today: string): string {
  const { kind, days } = dueStatus(dueDate, today);
  if (kind === "overdue") return `Lewat ${-days} hari`;
  if (kind === "today") return "Jatuh tempo hari ini";
  if (days === 1) return "Jatuh tempo besok";
  return `Jatuh tempo ${shortDate(dueDate)} (${days} hari lagi)`;
}

export interface UnpaidSummary {
  count: number;
  total: number;
  overdueCount: number;
  overdueTotal: number;
}

export function summarizeUnpaid(rows: { total: number; dueDate: string }[], today: string): UnpaidSummary {
  const s: UnpaidSummary = { count: rows.length, total: 0, overdueCount: 0, overdueTotal: 0 };
  for (const r of rows) {
    s.total += r.total;
    if (dueStatus(r.dueDate, today).kind === "overdue") {
      s.overdueCount++;
      s.overdueTotal += r.total;
    }
  }
  s.total = Math.round(s.total * 100) / 100;
  s.overdueTotal = Math.round(s.overdueTotal * 100) / 100;
  return s;
}
