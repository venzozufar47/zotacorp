/**
 * Jam kerja karyawan pada tanggal tertentu. Hari yang punya jam khusus (`profiles.work_hours_overrides`) memakainya;
 * hari lain memakai jam umum profil. Dipakai untuk telat, datang awal, dan lembur; gaji per jam di slip tetap memakai
 * jam umum. Murni, tanpa database.
 */
export interface WorkHoursOverride {
  /** 0 = Minggu … 6 = Sabtu. */
  dow: number;
  start: string;
  end: string;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Isi kolom jsonb menjadi daftar yang sah, urut hari; isian rusak dan hari kembar dibuang. */
export function parseWorkHoursOverrides(raw: unknown): WorkHoursOverride[] {
  if (!Array.isArray(raw)) return [];
  const byDow = new Map<number, WorkHoursOverride>();
  for (const r of raw as Partial<WorkHoursOverride>[]) {
    if (!r || !Number.isInteger(r.dow) || r.dow! < 0 || r.dow! > 6) continue;
    if (!HHMM.test(r.start ?? "") || !HHMM.test(r.end ?? "") || r.start! >= r.end!) continue;
    byDow.set(r.dow!, { dow: r.dow!, start: r.start!, end: r.end! });
  }
  return [...byDow.values()].sort((a, b) => a.dow - b.dow);
}

/** Jam kerja pada `dateIso` (YYYY-MM-DD, tanggal absen). */
export function workHoursOn(
  profile:
    | { work_start_time?: string | null; work_end_time?: string | null; work_hours_overrides?: unknown }
    | null
    | undefined,
  dateIso: string
): { start: string; end: string } {
  const dow = new Date(`${dateIso}T00:00:00Z`).getUTCDay();
  const special = parseWorkHoursOverrides(profile?.work_hours_overrides).find((o) => o.dow === dow);
  return {
    start: special?.start ?? profile?.work_start_time ?? "09:00",
    end: special?.end ?? profile?.work_end_time ?? "18:00",
  };
}
