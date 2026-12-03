/**
 * Menilai dari foto apakah unit AC dinding sudah mati, dengan Google Gemini. Modul biasa
 * (bukan "use server"). AI hanya MENGAMATI (enum); keputusan mati/menyala dibuat kode ini.
 *
 * Tanda mati beda per unit: semua unit memadamkan lampu/angka suhu di badannya; sebagian unit juga
 * menutup siripnya (`louverCloses`), sebagian tetap terbuka saat mati sehingga sirip tak dinilai.
 *
 * Hemat token: prompt pendek, tanpa "thinking", jawaban dua-tiga enum. Foto SENGAJA tidak dikecilkan:
 * pada contoh foto asli, titik lampunya hilang total di 384 px (AC menyala akan lolos).
 *
 * Env sama dengan meter-reading.ts: GOOGLE_GENAI_API_KEY (atau GEMINI_API_KEY), GEMINI_MODEL.
 */

const DEFAULT_MODEL = "gemini-2.5-flash";
const TIMEOUT_MS = 20_000;

export interface AcObservation {
  /** close = unit cukup besar di foto untuk melihat lampunya. */
  unit?: "close" | "far" | "none";
  light?: "on" | "off" | "unclear";
  /** Hanya diminta untuk unit yang siripnya menutup saat mati. */
  louver?: "closed" | "open" | "unclear";
}

export type AcIssue =
  | "no_ac"
  | "too_far"
  | "still_on"
  | "light_on"
  | "louver_open"
  | "light_unclear"
  | "louver_unclear";

/** `reject.message` ditampilkan ke karyawan; "error" = gangguan AI, bukan salah foto. */
export type AcState =
  | { status: "off" }
  | { status: "reject"; issue: AcIssue; message: string }
  | { status: "error"; error: string };

/**
 * Murni: null = terbukti mati. Selain itu satu alasan penolakan — tanda menyala didahulukan dari
 * soal mutu foto (juga dari jauh); "mati" butuh AC cukup dekat dan semua tanda terlihat mati.
 */
export function acIssueFromObservation(obs: AcObservation, louverCloses = false): AcIssue | null {
  if (obs.unit !== "close" && obs.unit !== "far") return "no_ac";
  const lit = obs.light === "on";
  const open = louverCloses && obs.louver === "open";
  if (lit && open) return "still_on";
  if (lit) return "light_on";
  if (open) return "louver_open";
  if (obs.unit === "far") return "too_far";
  if (obs.light !== "off") return "light_unclear";
  if (louverCloses && obs.louver !== "closed") return "louver_unclear";
  return null;
}

/** Murni: kalimat penolakan. Unit yang mulutnya menutup menampilkan angka suhu, yang lain hanya lampu. */
export function acRejectMessage(issue: AcIssue, louverCloses = false): string {
  const sign = louverCloses ? "angka suhu" : "lampu";
  const offWhen = louverCloses ? "mulutnya menutup dan angka suhunya hilang" : "lampunya padam";
  const retry = `Matikan lewat remote sampai ${offWhen}, lalu foto ulang.`;
  switch (issue) {
    case "no_ac":
      return "AC tidak terlihat di foto. Foto unit AC-nya langsung, dari dekat.";
    case "too_far":
      return "AC terlalu jauh di foto. Dekati atau zoom sampai AC memenuhi lebar foto, lalu foto ulang.";
    case "still_on":
      return `AC masih menyala: mulutnya masih terbuka dan angka suhunya masih tampil. ${retry}`;
    case "light_on":
      return `${louverCloses ? "Angka suhu di AC masih tampil" : "Lampu di sisi kanan AC masih menyala"}, artinya AC masih hidup. ${retry}`;
    case "louver_open":
      return `Mulut AC masih terbuka. ${retry}`;
    case "light_unclear":
      return `Sisi kanan AC tidak jelas, jadi ${sign}nya tidak bisa dicek. Pastikan sisi kanan tidak terhalang, buram, atau silau, lalu foto ulang.`;
    case "louver_unclear":
      return "Mulut AC tidak terlihat jelas. Foto dari posisi yang memperlihatkan bagian bawah AC, lalu foto ulang.";
  }
}

// Pendek dengan sengaja: tiap token input dibayar di setiap foto.
const PROMPT = `Wall AC indoor unit. unit: close=big enough to see its small lamps, far, none. light: indicator lamp or temperature number on the AC body (right end). Ignore plug/socket lamps below it, ceiling lights, glare.`;
const LOUVER_PROMPT = ` louver: bottom air flap.`;

interface GeminiBody {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  error?: { message?: string };
}

export async function readAcState(bytes: ArrayBuffer, mime: string, louverCloses: boolean): Promise<AcState> {
  const key = process.env.GOOGLE_GENAI_API_KEY || process.env.GEMINI_API_KEY;
  if (!key) return { status: "error", error: "GOOGLE_GENAI_API_KEY belum diatur" };
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      signal: ctrl.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: louverCloses ? PROMPT + LOUVER_PROMPT : PROMPT },
              { inline_data: { mime_type: mime, data: Buffer.from(bytes).toString("base64") } },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          thinkingConfig: { thinkingBudget: 0 },
          // Jawaban normal ~20 token; batas ini hanya pagar bila model meracau.
          maxOutputTokens: 40,
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              unit: { type: "STRING", enum: ["close", "far", "none"] },
              light: { type: "STRING", enum: ["on", "off", "unclear"] },
              ...(louverCloses && { louver: { type: "STRING", enum: ["closed", "open", "unclear"] } }),
            },
            required: louverCloses ? ["unit", "light", "louver"] : ["unit", "light"],
          },
        },
      }),
    });
    const body = (await res.json().catch(() => ({}))) as GeminiBody;
    if (!res.ok) return { status: "error", error: body.error?.message ?? `HTTP ${res.status}` };
    const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return { status: "error", error: "Jawaban AI kosong" };
    const issue = acIssueFromObservation(JSON.parse(text) as AcObservation, louverCloses);
    if (!issue) return { status: "off" };
    return { status: "reject", issue, message: acRejectMessage(issue, louverCloses) };
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : "AI gagal" };
  } finally {
    clearTimeout(timer);
  }
}
