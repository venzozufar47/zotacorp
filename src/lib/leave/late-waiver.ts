/**
 * Pembebasan denda telat dari izin datang terlambat (fase 3).
 *
 * Izin datang terlambat yang disetujui atasan memuat perkiraan jam tiba. Log
 * telat di tanggal itu dibebaskan bila karyawan tiba tidak lewat jam tersebut;
 * bila lewat, hanya selisihnya yang tetap dihitung telat. Murni, kecuali
 * `findLateLeave` yang membaca izinnya lewat klien yang dipasok pemanggil.
 */

export type LateWaiver = {
  /** late_excused = dibebaskan penuh; late = tetap telat, tapi menit dikurangi. */
  status: "late_excused" | "late";
  lateMinutes: number;
  /** Catatan audit untuk absensi dan slip. */
  note: string;
};

/** Menit sejak tengah malam untuk `d` di zona `timezone`. */
function minutesOfDay(d: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

export function applyLateWaiver(opts: {
  arrival: Date;
  /** "HH:MM" atau "HH:MM:SS". */
  eta: string;
  /** Menit telat yang sudah tercatat pada log. */
  lateMinutes: number;
  timezone: string;
  approverName?: string | null;
}): LateWaiver {
  const [eh, em] = opts.eta.split(":").map(Number);
  const eta = `${String(eh).padStart(2, "0")}:${String(em).padStart(2, "0")}`;
  const by = opts.approverName ? ` (disetujui ${opts.approverName})` : "";
  const beyond = minutesOfDay(opts.arrival, opts.timezone) - (eh * 60 + em);
  if (beyond <= 0) {
    return {
      status: "late_excused",
      lateMinutes: opts.lateMinutes,
      note: `Izin datang terlambat sampai ${eta}${by}`,
    };
  }
  return {
    status: "late",
    lateMinutes: Math.min(opts.lateMinutes, beyond),
    note: `Izin sampai ${eta}${by}; telat dihitung ${beyond} menit setelahnya`,
  };
}

/**
 * Apakah perubahan absensi oleh admin akan memaafkan atau mengurangi telat.
 * Itu keputusan kepala; admin hanya boleh bila ia kepala langsung karyawannya.
 */
export function waivesLate(opts: {
  currentStatus: string;
  currentLateMinutes: number;
  nextStatus?: string | null;
  nextLateMinutes?: number | null;
}): boolean {
  const next = opts.nextStatus ?? opts.currentStatus;
  if (opts.nextStatus === "late_excused" && opts.currentStatus !== "late_excused") return true;
  return (
    next === "late" &&
    opts.nextLateMinutes !== undefined &&
    opts.nextLateMinutes !== null &&
    opts.nextLateMinutes < opts.currentLateMinutes
  );
}

/**
 * "Tandai bonus" menghapus telat hari itu, jadi hanya sah untuk hari di luar
 * jadwal kerja karyawan (bitmask 0 = Minggu … 6 = Sabtu) atau hari libur nasional.
 */
export function bonusDayAllowed(opts: {
  workdaysMask: number | null;
  dayOfWeek: number;
  isNationalHoliday: boolean;
}): boolean {
  if (opts.isNationalHoliday) return true;
  if (opts.workdaysMask == null) return true;
  return (opts.workdaysMask & (1 << opts.dayOfWeek)) === 0;
}

/* eslint-disable @typescript-eslint/no-explicit-any -- klien Supabase longgar (tabel di luar tipe) */

/**
 * Izin datang terlambat yang disetujui dan mencakup `date` untuk karyawan itu.
 * Bila ada beberapa, yang jam tibanya paling lambat dipakai.
 */
export async function findLateLeave(
  client: any,
  userId: string,
  date: string
): Promise<{ eta: string; approverName: string | null } | null> {
  const { data } = await client
    .from("leave_requests")
    .select("eta_time, approver_id")
    .eq("user_id", userId)
    .eq("kind", "izin_telat")
    .eq("status", "approved")
    .not("eta_time", "is", null)
    .lte("start_date", date)
    .gte("end_date", date);
  const rows = (data ?? []) as { eta_time: string; approver_id: string | null }[];
  if (rows.length === 0) return null;
  const best = rows.reduce((a, b) => (String(b.eta_time) > String(a.eta_time) ? b : a));
  let approverName: string | null = null;
  if (best.approver_id) {
    const { data: p } = await client
      .from("profiles")
      .select("full_name")
      .eq("id", best.approver_id)
      .maybeSingle();
    approverName = (p as { full_name?: string } | null)?.full_name ?? null;
  }
  return { eta: String(best.eta_time).slice(0, 5), approverName };
}
