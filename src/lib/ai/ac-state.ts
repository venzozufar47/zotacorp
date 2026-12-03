/**
 * Menilai dari foto apakah unit AC dinding sudah mati, dengan Google Gemini. Modul biasa
 * (bukan "use server"). AI hanya MENGAMATI (enum); keputusan mati/menyala dibuat kode ini.
 *
 * Hemat token: foto dikecilkan ke ≤384 px (gambar sekecil itu dihitung tetap 258 token; lebih besar
 * dipotong jadi beberapa ubin 258 token), prompt pendek, tanpa "thinking", jawaban tiga enum.
 *
 * Env sama dengan meter-reading.ts: GOOGLE_GENAI_API_KEY (atau GEMINI_API_KEY), GEMINI_MODEL.
 */

import sharp from "sharp";

const MAX_SIDE = 384;
const DEFAULT_MODEL = "gemini-2.5-flash";
const TIMEOUT_MS = 20_000;

export interface AcObservation {
  /** close = unit cukup besar di foto untuk menilai sirip & lampunya. */
  unit?: "close" | "far" | "none";
  louver?: "closed" | "open" | "unclear";
  light?: "on" | "off" | "unclear";
}

export type AcState =
  | { status: "off" }
  | { status: "on" }
  | { status: "unreadable" }
  | { status: "error"; error: string };

/** Murni: satu tanda menyala sudah cukup untuk "on"; "off" butuh kedua tanda terlihat mati. */
export function acStateFromObservation(obs: AcObservation): "on" | "off" | "unreadable" {
  if (obs.unit !== "close") return "unreadable";
  if (obs.louver === "open" || obs.light === "on") return "on";
  if (obs.louver === "closed" && obs.light === "off") return "off";
  return "unreadable";
}

// Pendek dengan sengaja: tiap token input dibayar di setiap foto.
const PROMPT = `Wall AC indoor unit. unit: close=big enough to see flap and lamps, far, none. louver: bottom air flap open or closed. light: any lamp or number lit (glare is not).`;

interface GeminiBody {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  error?: { message?: string };
}

export async function readAcState(bytes: ArrayBuffer): Promise<AcState> {
  const key = process.env.GOOGLE_GENAI_API_KEY || process.env.GEMINI_API_KEY;
  if (!key) return { status: "error", error: "GOOGLE_GENAI_API_KEY belum diatur" };
  const model = process.env.GEMINI_MODEL || DEFAULT_MODEL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const small = await sharp(Buffer.from(bytes))
      .rotate()
      .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 80 })
      .toBuffer();
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      signal: ctrl.signal,
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: PROMPT },
              { inline_data: { mime_type: "image/jpeg", data: small.toString("base64") } },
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
              louver: { type: "STRING", enum: ["closed", "open", "unclear"] },
              light: { type: "STRING", enum: ["on", "off", "unclear"] },
            },
            required: ["unit", "louver", "light"],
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
