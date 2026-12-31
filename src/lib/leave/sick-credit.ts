/**
 * Kredit izin sakit berbayar untuk slip gaji (fase 2).
 *
 * Hari sakit yang disetujui atasan dihitung sebagai hari hadir untuk prorata
 * gaji — asal hari itu hari kerja karyawan, belum ada absen, dan kuota tahunan
 * belum habis. Murni (tanpa I/O): pemanggil memasok data, supaya aturannya
 * bisa diuji.
 */

/**
 * Keputusan Owner (31 Des 2026): izin sakit TIDAK dibayar, sama seperti sebelum Desember 2026. Selama `false`, slip tidak
 * mengkreditkan hari sakit sama sekali. Bila dinyalakan lagi, sesuaikan juga teks "Sakit" di LeaveForm.
 */
export const SICK_LEAVE_PAID: boolean = false;

/** Hari sakit berbayar per tahun kalender. Keputusan Owner belum dikunci; ubah di sini. */
export const SICK_PAID_QUOTA_PER_YEAR = 12;

export type SickLeaveRange = { start: string; end: string };

export type SickCredit = {
  /** Tanggal yang dikreditkan di bulan ini. */
  dates: string[];
  /** Tanggal sakit di bulan ini yang tidak dibayar karena kuota tahun ini habis. */
  overQuota: string[];
  /** Jumlah hari sakit berbayar yang terpakai sejak 1 Januari sampai akhir bulan ini. */
  usedInYear: number;
};

const pad = (n: number) => String(n).padStart(2, "0");

/** Hari dalam seminggu (0 = Minggu) untuk "YYYY-MM-DD", tanpa geser zona. */
function dayOfWeek(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function* eachDate(start: string, end: string): Generator<string> {
  const [sy, sm, sd] = start.split("-").map(Number);
  const [ey, em, ed] = end.split("-").map(Number);
  const last = Date.UTC(ey, em - 1, ed);
  for (let t = Date.UTC(sy, sm - 1, sd); t <= last; t += 86_400_000) {
    const d = new Date(t);
    yield `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
}

export function computeSickCredit(opts: {
  /** Izin sakit disetujui yang bertanggal; boleh dari bulan lain. */
  leaves: SickLeaveRange[];
  month: number;
  year: number;
  /** Hari kerja karyawan, 0 = Minggu … 6 = Sabtu. */
  weekdays: number[];
  /** Tanggal yang sudah punya absen (tidak boleh dihitung dua kali). */
  attendedDates: Iterable<string>;
  quota?: number;
}): SickCredit {
  const quota = opts.quota ?? SICK_PAID_QUOTA_PER_YEAR;
  const yearStart = `${opts.year}-01-01`;
  const monthPrefix = `${opts.year}-${pad(opts.month)}`;
  const monthEnd = `${monthPrefix}-31`; // pembanding teks: tanggal valid mana pun ≤ ini
  const attended = new Set(opts.attendedDates);
  const workdays = new Set(opts.weekdays);

  // Himpun hari sakit kandidat tahun ini sampai akhir bulan; izin yang
  // bertumpuk tidak menghitung satu hari dua kali.
  const candidates = new Set<string>();
  for (const l of opts.leaves) {
    const from = l.start < yearStart ? yearStart : l.start;
    const to = l.end > monthEnd ? monthEnd : l.end;
    if (from > to) continue;
    for (const d of eachDate(from, to)) {
      if (!d.startsWith(`${opts.year}-`) || d > monthEnd) continue;
      if (!workdays.has(dayOfWeek(d)) || attended.has(d)) continue;
      candidates.add(d);
    }
  }

  // Kuota dipakai urut tanggal: yang lebih awal dibayar lebih dulu.
  const sorted = [...candidates].sort();
  const paid = sorted.slice(0, Math.max(0, quota));
  const unpaid = sorted.slice(Math.max(0, quota));
  return {
    dates: paid.filter((d) => d.startsWith(monthPrefix)),
    overQuota: unpaid.filter((d) => d.startsWith(monthPrefix)),
    usedInYear: paid.length,
  };
}
