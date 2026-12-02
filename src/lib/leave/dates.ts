/**
 * Tanggal pada pengajuan izin. Murni (tanpa I/O) supaya aturannya bisa diuji;
 * "hari ini" dikirim dari pemanggil (zona Jakarta), bukan dibaca di sini.
 */

export type LeaveDateInput = {
  kind: "sakit" | "izin_keluar_toko" | "lainnya" | "izin_telat";
  startDate?: string | null;
  endDate?: string | null;
  etaTime?: string | null;
};

export type LeaveDates = {
  startDate: string;
  endDate: string;
  /** Perkiraan tiba "HH:MM", hanya untuk izin datang terlambat. */
  etaTime: string | null;
};

/**
 * Izin boleh diajukan untuk hari yang sudah lewat sampai sekian hari ke
 * belakang (kira-kira dua bulan: sakit dan urusan mendadak sering dilapor
 * belakangan). Pengajuan susulan tetap lewat persetujuan atasan.
 */
export const LEAVE_BACKDATE_DAYS = 62;
/** Dan diajukan maju sampai sekian hari. */
export const LEAVE_AHEAD_DAYS = 60;
/** Satu pengajuan paling lama sekian hari. */
export const LEAVE_MAX_SPAN_DAYS = 31;

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

/** Hari ke-N sejak epoch untuk "YYYY-MM-DD"; null bila bukan tanggal nyata. */
function dayNumber(ymd: string): number | null {
  if (!YMD.test(ymd)) return null;
  const [y, m, d] = ymd.split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) {
    return null;
  }
  return t / 86_400_000;
}

export function resolveLeaveDates(
  input: LeaveDateInput,
  today: string
): { ok: true; value: LeaveDates } | { ok: false; error: string } {
  const todayN = dayNumber(today);
  if (todayN == null) return { ok: false, error: "Tanggal hari ini tidak valid" };

  const start = input.startDate?.trim() || today;
  const startN = dayNumber(start);
  if (startN == null) return { ok: false, error: "Tanggal mulai tidak valid" };

  // Izin satu hari: keluar toko dan datang terlambat tidak punya rentang.
  const singleDay = input.kind === "izin_keluar_toko" || input.kind === "izin_telat";
  const end = singleDay ? start : input.endDate?.trim() || start;
  const endN = dayNumber(end);
  if (endN == null) return { ok: false, error: "Tanggal selesai tidak valid" };
  if (endN < startN) return { ok: false, error: "Tanggal selesai lebih awal dari tanggal mulai" };
  if (endN - startN + 1 > LEAVE_MAX_SPAN_DAYS) {
    return { ok: false, error: `Izin paling lama ${LEAVE_MAX_SPAN_DAYS} hari per pengajuan` };
  }
  if (startN < todayN - LEAVE_BACKDATE_DAYS) {
    return { ok: false, error: `Izin hanya bisa dicatat mundur ${LEAVE_BACKDATE_DAYS} hari` };
  }
  if (endN > todayN + LEAVE_AHEAD_DAYS) {
    return { ok: false, error: `Izin paling jauh ${LEAVE_AHEAD_DAYS} hari ke depan` };
  }

  let etaTime: string | null = null;
  if (input.kind === "izin_telat") {
    const raw = input.etaTime?.trim() || null;
    if (!raw || !HM.test(raw)) {
      return { ok: false, error: "Isi perkiraan jam tiba" };
    }
    // Sebagian peramban mengirim HH:MM:SS; yang disimpan HH:MM.
    etaTime = raw.slice(0, 5);
  }
  return { ok: true, value: { startDate: start, endDate: end, etaTime } };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

/** "13 Nov", "13–15 Nov", atau "30 Nov–2 Des". */
export function formatLeaveRange(start: string, end: string): string {
  const [, sm, sd] = start.split("-").map(Number);
  const [, em, ed] = end.split("-").map(Number);
  if (!sm || !em) return start;
  if (start === end) return `${sd} ${MONTHS[sm - 1]}`;
  return sm === em
    ? `${sd}–${ed} ${MONTHS[sm - 1]}`
    : `${sd} ${MONTHS[sm - 1]}–${ed} ${MONTHS[em - 1]}`;
}

/** Dua rentang "YYYY-MM-DD" saling bertumpuk (batas dihitung ikut). */
export function leaveRangesOverlap(
  a: { start: string; end: string },
  b: { start: string; end: string }
): boolean {
  return a.start <= b.end && b.start <= a.end;
}
