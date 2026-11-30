// Pengurai PDF "Pocket Transactions History" Bank Jago. Kolom dibaca dari posisi judul kolom di tiap halaman, jadi
// dua tata letak (ekspor lama berskala besar dan ekspor baru) sama-sama terbaca.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(path.join(root, "package.json"));

const TANGGAL = /^\d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4}$/;
const BULAN = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const KAKI = /^(Disclaimer|PT Bank Jago|and also)/;
const angka = (s) => Number((s || "").replace(/[+\-]/g, "").replace(/,\d\d$/, "").replace(/\./g, ""));

export async function bacaPdfJago(buffer) {
  const { getDocumentProxy } = await import(pathToFileURL(require.resolve("unpdf")).href);
  const doc = await getDocumentProxy(buffer);
  const rows = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const content = await (await doc.getPage(p)).getTextContent();
    const all = content.items.filter((i) => i.str.trim())
      .map((i) => ({ x: Math.round(i.transform[4]), y: Math.round(i.transform[5]), s: i.str }));
    const h = all.find((i) => i.s === "Date & Time");
    if (!h) throw new Error(`Halaman ${p}: judul kolom tidak ditemukan — tata letak PDF berubah`);
    const hx = (n) => all.find((i) => i.s === n && Math.abs(i.y - h.y) < 3).x;
    const X = [hx("Source/Destination") - 6, hx("Transaction Details") - 6, hx("Notes") - 6, hx("Amount") - 35];
    const isi = all.filter((i) => i.y < h.y - 10);
    const batas = Math.max(0, ...isi.filter((i) => /^(Disclaimer|PT Bank Jago)/.test(i.s)).map((i) => i.y));
    const jangkar = isi.filter((i) => i.x < X[0] && TANGGAL.test(i.s)).sort((a, b) => b.y - a.y);
    jangkar.forEach((a, k) => {
      const bawah = k + 1 < jangkar.length ? jangkar[k + 1].y + 3 : batas + 1;
      const blok = isi.filter((i) => i.y <= a.y + 3 && i.y > bawah && !KAKI.test(i.s));
      const urut = (list) => list.sort((p1, p2) => p2.y - p1.y || p1.x - p2.x).map((i) => i.s).join(" ").replace(/\s+/g, " ").trim();
      const kolom = (x0, x1) => urut(blok.filter((i) => i.x >= x0 && i.x < x1));
      // Nominal dan saldo ada di baris tanggal; sisa teks kolom Notes adalah catatan.
      const tol = Math.max(3, (X[1] - X[0]) / 30);
      const baris1 = (i) => i.x >= X[2] && Math.abs(i.y - a.y) <= tol;
      const atas = blok.filter(baris1).sort((p1, p2) => p1.x - p2.x).map((i) => i.s).join(" ").split(/\s+/).filter(Boolean);
      const [nominal, saldo] = atas.slice(-2);
      if (!/^[+-][\d.]+(,\d\d)?$/.test(nominal ?? "")) throw new Error(`Halaman ${p} ${a.s}: nominal tidak terbaca`);
      let notes = `${atas.slice(0, -2).join(" ")} ${urut(blok.filter((i) => i.x >= X[2] && i.x < X[3] && !baris1(i)))}`
        .replace(/\s+/g, " ").trim();
      if (notes === "-") notes = "";
      if (/^DANA20\d/.test(notes)) notes = notes.replace(/ /g, "");
      const [d, mo, y] = a.s.split(" ");
      const sumber = kolom(X[0], X[1]);
      const jenis = kolom(X[1], X[2]).replace(/\s*ID#.*$/, "").trim();
      const n = angka(nominal);
      rows.push({
        date: `${y}-${String(BULAN[mo]).padStart(2, "0")}-${d}`,
        time: (kolom(0, X[0]).match(/\d{2}:\d{2}/) || [undefined])[0],
        sourceDestination: sumber || undefined,
        transactionDetails: jenis || undefined,
        notes: notes || undefined,
        description: [sumber, jenis, notes].filter(Boolean).join(" · ") || "Transaksi",
        debit: nominal.startsWith("+") ? 0 : n,
        credit: nominal.startsWith("+") ? n : 0,
        runningBalance: angka(saldo),
      });
    });
  }
  return rows;
}
