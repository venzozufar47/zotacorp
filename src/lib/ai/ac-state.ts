/**
 * Menilai dari foto apakah unit AC dinding sudah mati, dengan Google Gemini. Modul biasa
 * (bukan "use server"). AI hanya MENGAMATI (enum); keputusan mati/menyala dibuat kode ini.
 *
 * Satu-satunya tanda adalah lampu indikator di sisi kanan badan AC: siripnya tetap terbuka saat mati.
 *
 * Hemat token: prompt pendek, tanpa "thinking", jawaban dua enum. Foto SENGAJA tidak dikecilkan:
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
}

export type AcState =
  | { status: "off" }
  | { status: "on" }
  | { status: "unreadable" }
  | { status: "error"; error: string };

/** Murni: lampu terlihat menyala = "on" (juga dari jauh); "off" hanya bila AC-nya cukup dekat. */
export function acStateFromObservation(obs: AcObservation): "on" | "off" | "unreadable" {
  if (obs.unit !== "close" && obs.unit !== "far") return "unreadable";
  if (obs.light === "on") return "on";
  return obs.unit === "close" && obs.light === "off" ? "off" : "unreadable";
}

// Pendek dengan sengaja: tiap token input dibayar di setiap foto.
const PROMPT = `Wall AC indoor unit. unit: close=big enough to see its small lamps, far, none. light: indicator lamp on the AC body (right end). Ignore plug/socket lamps below it, ceiling lights, glare.`;

interface GeminiBody {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  error?: { message?: string };
}

export async function readAcState(bytes: ArrayBuffer, mime: string): Promise<AcState> {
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
              { text: PROMPT },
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
            },
            required: ["unit", "light"],
          },
        },
      }),
    });
    const body = (await res.json().catch(() => ({}))) as GeminiBody;
    if (!res.ok) return { status: "error", error: body.error?.message ?? `HTTP ${res.status}` };
    const text = body.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) return { status: "error", error: "Jawaban AI kosong" };
    return { status: acStateFromObservation(JSON.parse(text) as AcObservation) };
  } catch (e) {
    return { status: "error", error: e instanceof Error ? e.message : "AI gagal" };
  } finally {
    clearTimeout(timer);
  }
}
