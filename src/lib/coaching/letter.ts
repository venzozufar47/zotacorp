/**
 * Isi surat SP (SP1–SP3): bentuk, teks awal, dan validasi. Murni, dipakai form,
 * halaman surat, PDF, dan server action.
 */

export type SanctionLevel = "sp1" | "sp2" | "sp3";

export interface SpLetter {
  pembuka: string;
  /** Bagian A — dasar penerbitan, bernomor. */
  dasar: { judul: string; uraian: string }[];
  /** Kalimat tentang bukti, di bawah bagian A. Boleh kosong. */
  bukti: string;
  /** Bagian B. */
  perbaikan: string;
  /** Bagian C — butir konsekuensi. */
  konsekuensi: string[];
}

export const SP_VALID_MONTHS = 6;

export function isSanctionLevel(v: unknown): v is SanctionLevel {
  return v === "sp1" || v === "sp2" || v === "sp3";
}

const ORDINAL: Record<SanctionLevel, string> = { sp1: "Pertama", sp2: "Kedua", sp3: "Ketiga" };

export function letterTitle(level: SanctionLevel): string {
  return `Surat Peringatan ${ORDINAL[level]} (${level.toUpperCase()})`;
}

/** Kalimat pembuka bagian C; masa berlaku mengikuti `SP_VALID_MONTHS`. */
export function validityText(level: SanctionLevel): string {
  return `${level.toUpperCase()} ini berlaku selama ${SP_VALID_MONTHS} (enam) bulan. Apabila pelanggaran kembali terjadi, terutama tanpa disertai itikad baik untuk berubah, maka:`;
}

const NEXT_STEP: Record<SanctionLevel, string[]> = {
  sp1: ["SP1 dapat ditingkatkan menjadi SP2 dan selanjutnya SP3; atau", "kontrak kerja tidak diperpanjang."],
  sp2: ["SP2 dapat ditingkatkan menjadi SP3; atau", "kontrak kerja tidak diperpanjang."],
  sp3: ["hubungan kerja dapat diakhiri; atau", "kontrak kerja tidak diperpanjang."],
};

export function defaultLetter(level: SanctionLevel): SpLetter {
  return {
    pembuka: `${level.toUpperCase()} ini diterbitkan berdasarkan keputusan Koordinator Toko setelah berdiskusi dengan Owner Haengbocake. Yang bersangkutan telah melakukan tindakan yang tidak sesuai dengan nilai-nilai Haengbocake dan/atau SOP toko, serta belum menunjukkan itikad baik untuk memperbaiki sikap meskipun telah ditegur secara langsung.`,
    dasar: [{ judul: "", uraian: "" }],
    bukti: "",
    perbaikan: "Yang bersangkutan wajib mendiskusikan perbaikan yang diharapkan bersama Koordinator Toko.",
    konsekuensi: [...NEXT_STEP[level]],
  };
}

const MAX_ITEMS = 20;
const MAX_TEXT = 3000;

/** Rapikan masukan klien. Butir kosong dibuang; yang wajib: pembuka, minimal satu dasar lengkap, perbaikan. */
export function parseLetter(input: unknown): { ok: true; letter: SpLetter } | { ok: false; error: string } {
  const raw = (input ?? {}) as Partial<Record<keyof SpLetter, unknown>>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const dasarRaw = Array.isArray(raw.dasar) ? raw.dasar : [];
  const dasar = dasarRaw
    .map((d) => ({ judul: text(d?.judul), uraian: text(d?.uraian) }))
    .filter((d) => d.judul || d.uraian);
  const konsekuensi = (Array.isArray(raw.konsekuensi) ? raw.konsekuensi : []).map(text).filter(Boolean);
  const letter: SpLetter = {
    pembuka: text(raw.pembuka),
    dasar,
    bukti: text(raw.bukti),
    perbaikan: text(raw.perbaikan),
    konsekuensi,
  };
  if (!letter.pembuka) return { ok: false, error: "Isi paragraf pembuka" };
  if (dasar.length === 0) return { ok: false, error: "Isi minimal satu dasar penerbitan" };
  if (dasar.some((d) => !d.judul || !d.uraian))
    return { ok: false, error: "Tiap dasar penerbitan butuh judul dan uraian" };
  if (!letter.perbaikan) return { ok: false, error: "Isi perbaikan yang diharapkan" };
  if (konsekuensi.length === 0) return { ok: false, error: "Isi minimal satu konsekuensi" };
  if (dasar.length > MAX_ITEMS || konsekuensi.length > MAX_ITEMS)
    return { ok: false, error: `Maksimal ${MAX_ITEMS} butir` };
  const all = [letter.pembuka, letter.bukti, letter.perbaikan, ...konsekuensi, ...dasar.flatMap((d) => [d.judul, d.uraian])];
  if (all.some((t) => t.length > MAX_TEXT)) return { ok: false, error: `Tiap isian maksimal ${MAX_TEXT} karakter` };
  return { ok: true, letter };
}

/** Ringkasan untuk kolom `body` — yang tampil di daftar catatan sebelum surat dibuka. */
export function letterSummary(level: SanctionLevel, letter: SpLetter): string {
  const points = letter.dasar.map((d, i) => `${i + 1}. ${d.judul}`).join("\n");
  return `${letterTitle(level)}\n${points}`;
}

/** Tanda tangan sebagai data URL PNG/JPG (format yang bisa dirender PDF), maksimal ±300 KB. */
export function isSignatureDataUrl(v: unknown): v is string {
  return typeof v === "string" && v.length <= 400_000 && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(v);
}
