/**
 * Aturan jatuh tempo karyawan baru: evaluasi 360° (1 bulan) dan akhir
 * probation (90 hari). Murni (tanpa I/O) supaya bisa diuji; pelaksananya di
 * probation-rounds.ts.
 */

/**
 * Hanya yang genap 1 bulan pada atau sesudah tanggal ini. Karyawan yang sudah
 * lewat sebelum fitur ada tidak dibuatkan round susulan.
 */
export const AUTO_360_START = "2026-12-07";

export const PROBATION_DAYS = 90;

/** Hari pertama kerja pada/sebelum tanggal ini = probation sudah selesai. */
export function probationEndedFor(today: string): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - PROBATION_DAYS);
  return d.toISOString().slice(0, 10);
}

/** "2027-01-31" → "2027-02-28" (dijepit ke akhir bulan). */
export function addOneMonth(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

export function isDue(firstDayOfWork: string, today: string): boolean {
  const due = addOneMonth(firstDayOfWork);
  return due >= AUTO_360_START && due <= today;
}

/**
 * Rekan secabang = semua yang berbagi minimal satu lokasi absen dengan subjek
 * (termasuk subjek sendiri). Cabang dibaca dari lokasi, bukan business_unit:
 * "Haengbocake" mencakup Semarang dan Pare. Subjek tanpa lokasi → [].
 */
export function sameBranchIds(
  subjectId: string,
  links: { employee_id: string; location_id: string }[]
): string[] {
  const mine = new Set(
    links.filter((l) => l.employee_id === subjectId).map((l) => l.location_id)
  );
  return Array.from(
    new Set(links.filter((l) => mine.has(l.location_id)).map((l) => l.employee_id))
  );
}
