#!/usr/bin/env node
// Input rekening koran lewat Claude Code. Panduan: docs/REKENING_KORAN.md
//
//   node scripts/rekening/koran.mjs cek <rekening> <file...> [--out rencana.json] [--dari YYYY-MM-DD] [--sampai ...]
//   node scripts/rekening/koran.mjs terapkan <rencana.json>
//   node scripts/rekening/koran.mjs ubah <bank_line_id> <bagian.json> "<alasan>"
//   node scripts/rekening/koran.mjs kunci|buka <rekening> <YYYY-MM> "<alasan>"
//
// "cek" tidak menulis apa pun ke database.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { bacaPdfJago } from "./jago-pdf.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(path.join(root, "package.json"));
const imp = (m) => import(pathToFileURL(require.resolve(m)).href);

function env() {
  // Worktree tidak selalu punya .env.local; naik sampai ketemu.
  let dir = root;
  while (!fs.existsSync(path.join(dir, ".env.local"))) {
    const up = path.dirname(dir);
    if (up === dir) throw new Error(".env.local tidak ditemukan");
    dir = up;
  }
  return Object.fromEntries(
    fs.readFileSync(path.join(dir, ".env.local"), "utf8").split(/\r?\n/).filter((l) => /^\w+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^["']|["']$/g, "")])
  );
}

const e = env();
const { createClient } = await imp("@supabase/supabase-js");
const sb = createClient(e.NEXT_PUBLIC_SUPABASE_URL, e.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const { createJiti } = await imp("jiti");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src") } });
const lib = (p) => jiti.import(path.join(root, "src/lib/cashflow", p));
const Cat = await lib("categorize.ts");
const Rules = await lib("rules.ts");
const Dedupe = await lib("dedupe.ts");
const Ledger = await lib("ledger-integrity.ts");

const ok = (r) => {
  if (r.error) throw new Error(r.error.message);
  return r.data;
};
const rp = (n) => Number(n).toLocaleString("id-ID");
const r2 = (n) => Math.round(Number(n) * 100) / 100;

async function semua(build) {
  const out = [];
  for (let o = 0; ; o += 1000) {
    const data = ok(await build().order("id").range(o, o + 999));
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function rekening(nama) {
  const list = ok(await sb.from("bank_accounts").select("id,account_name,bank,business_unit,pdf_password")
    .in("bank", ["jago", "mandiri", "bca"]));
  const hit = list.filter((a) => a.id === nama || a.account_name.toLowerCase().includes(String(nama).toLowerCase()));
  if (hit.length !== 1) throw new Error(`Rekening "${nama}" tidak tunggal. Pilihan: ${list.map((a) => a.account_name).join(", ")}`);
  return hit[0];
}

async function bacaFile(acct, file) {
  const buf = new Uint8Array(fs.readFileSync(file));
  const ext = path.extname(file).toLowerCase();
  if (acct.bank === "jago") {
    if (ext === ".pdf") return bacaPdfJago(buf);
    return (await (await lib("parsers/jago.ts")).parseJagoStatement(buf)).transactions;
  }
  if (acct.bank === "mandiri") {
    return (await (await lib("parsers/mandiri-xlsx.ts")).parseMandiriXlsxStatement(buf, acct.pdf_password)).transactions;
  }
  return (await (await lib("parsers/bca.ts")).parseBcaStatement(buf)).transactions;
}

/** Urut dari yang paling lama, mempertahankan urutan asli untuk jam yang sama. */
function urutLama(tx) {
  if (tx.length > 1 && tx[0].date > tx.at(-1).date) tx = [...tx].reverse();
  return tx.map((t, i) => [t, i]).sort(([a, i], [b, j]) => a.date.localeCompare(b.date) || i - j).map(([t]) => t);
}

async function cek(namaRek, files, opt) {
  const acct = await rekening(namaRek);
  // BCA tidak mencetak saldo (parser menghitung dari nol), jadi saldonya tidak dipakai sebagai pembanding.
  const adaSaldo = acct.bank !== "bca";

  let file = [];
  for (const f of files) {
    const t = urutLama(await bacaFile(acct, f));
    if (!t.length) throw new Error(`Tidak ada transaksi terbaca dari ${f}`);
    if (adaSaldo) {
      const putus = t.filter((x, i) => i && Math.abs(t[i - 1].runningBalance + x.credit - x.debit - x.runningBalance) > 1);
      if (putus.length) throw new Error(`Saldo tidak nyambung di ${f}: ${putus.length} baris, pertama ${putus[0].date} ${putus[0].description}`);
    }
    // Ekspor Jago berhenti di 1000 baris walau judulnya menyebut rentang lebih panjang.
    if (acct.bank === "jago" && t.length === 1000)
      console.log(`PERINGATAN ${path.basename(f)}: tepat 1000 baris — kemungkinan terpotong, minta ekspor rentang lebih pendek.`);
    console.log(`${path.basename(f)}: ${t.length} baris, ${t[0].date} s/d ${t.at(-1).date}, saldo akhir ${adaSaldo ? rp(t.at(-1).runningBalance) : "-"}`);
    // File yang tumpang tindih: buang baris yang sudah ada dari file sebelumnya.
    const opsi = { ignoreBalance: !adaSaldo, ignoreDescription: true };
    const key = (x) => ({ transaction_date: x.date, description: x.description, debit: x.debit, credit: x.credit, running_balance: x.runningBalance ?? null });
    const seen = new Set(Dedupe.makeOccurrenceKeys(file.map(key), opsi));
    const k = Dedupe.makeOccurrenceKeys(t.map(key), opsi);
    file.push(...t.filter((_, i) => !seen.has(k[i])));
  }
  file = urutLama(file).filter((t) => (!opt.dari || t.date >= opt.dari) && (!opt.sampai || t.date <= opt.sampai));
  const dari = file[0].date, sampai = file.at(-1).date;

  const db = await semua(() => sb.from("cashflow_transactions")
    .select("id,transaction_date,transaction_time,debit,credit,running_balance,category,branch,description,bank_line_id,sort_order,cashflow_statements!inner(bank_account_id)")
    .eq("cashflow_statements.bank_account_id", acct.id));
  const lines = await semua(() => sb.from("cashflow_bank_lines").select("*").eq("bank_account_id", acct.id));
  const locks = ok(await sb.from("cashflow_period_locks").select("year,month").eq("bank_account_id", acct.id));
  const terkunci = (d) => locks.some((k) => k.year === +d.slice(0, 4) && k.month === +d.slice(5, 7));

  const kunci = (d, net, bal) => `${d}|${r2(net)}|${adaSaldo && bal != null ? r2(bal) : ""}`;
  const antre = (rows, keyOf) => {
    const m = new Map();
    for (const x of rows) (m.get(keyOf(x)) ?? m.set(keyOf(x), []).get(keyOf(x))).push(x);
    return m;
  };
  const sudah = antre(lines, (l) => kunci(l.transaction_date, l.credit - l.debit, l.running_balance));
  const bebas = db.filter((x) => !x.bank_line_id);
  const persis = antre(bebas, (x) => kunci(x.transaction_date, x.credit - x.debit, x.running_balance));
  const terpakai = new Set();

  const hasil = [];
  let sudahTersimpan = 0;
  const sisa = [];
  for (const t of file) {
    const k = kunci(t.date, t.credit - t.debit, t.runningBalance);
    if (sudah.get(k)?.length) { sudah.get(k).shift(); sudahTersimpan++; continue; }
    const x = persis.get(k)?.find((y) => !terpakai.has(y.id));
    if (x) { terpakai.add(x.id); hasil.push({ t, tx: [x] }); }
    else sisa.push(t);
  }
  // Pecahan lama tanpa penanda: beberapa baris di jam yang sama yang jumlahnya persis satu mutasi.
  const baru = [];
  for (const t of sisa) {
    const g = bebas.filter((y) => !terpakai.has(y.id) && y.transaction_date === t.date &&
      (y.transaction_time ?? "").slice(0, 5) === (t.time ?? "").slice(0, 5) && (y.credit > 0) === (t.credit > 0));
    const cocok = g.length > 1 &&
      r2(g.reduce((s, y) => s + Number(y.credit), 0)) === r2(t.credit) &&
      r2(g.reduce((s, y) => s + Number(y.debit), 0)) === r2(t.debit) &&
      (!adaSaldo || g.some((y) => r2(y.running_balance) === r2(t.runningBalance)));
    if (cocok) { g.forEach((y) => terpakai.add(y.id)); hasil.push({ t, tx: g.sort((a, b) => a.sort_order - b.sort_order) }); }
    else baru.push(t);
  }
  const yatim = bebas.filter((y) => !terpakai.has(y.id) && y.transaction_date >= dari && y.transaction_date <= sampai);

  // Kategori: aturan rekening. Baris ragu = ada slot kosong, atau debit yang hanya kena aturan cadangan/riwayat.
  const rules = await Cat.fetchRules(sb, acct.id);
  const hist = await Cat.fetchHistoricalMap(sb, acct.business_unit);
  const emp = await Cat.fetchEmployeeBranchMap(sb, acct.business_unit);
  const kategorikan = (list) => Cat.applyCategorization(list.map((t) => ({ ...t, category: undefined, branch: undefined })),
    rules, hist, Cat.presetsFor(acct.business_unit), emp, acct.business_unit).transactions;

  const rencanaBaru = kategorikan(baru).map((t) => {
    const aturanTegas = rules.some((r) => !r.isFallback && Rules.ruleMatches(r, t));
    const ragu = !t.category || !t.branch ? "kategori/cabang kosong" : t.debit > 0 && !aturanTegas ? "tidak ada aturan" : null;
    return { t, ragu, kategori: t.category ?? null, cabang: t.branch ?? null };
  });

  const janggal = [];
  const pasangan = kategorikan(hasil.filter((h) => h.tx.length === 1).map((h) => h.t));
  hasil.filter((h) => h.tx.length === 1).forEach((h, i) => {
    const saran = pasangan[i], x = h.tx[0];
    const tegas = rules.some((r) => !r.isFallback && Rules.ruleMatches(r, saran));
    if (tegas && ((saran.category && saran.category !== x.category) || (saran.branch && saran.branch !== x.branch)))
      janggal.push({ tanggal: x.transaction_date, nominal: x.credit - x.debit, keterangan: x.description,
        sekarang: `${x.category} / ${x.branch}`, menurutAturan: `${saran.category} / ${saran.branch}`, tx_id: x.id });
    if (!x.category || !x.branch)
      janggal.push({ tanggal: x.transaction_date, nominal: x.credit - x.debit, keterangan: x.description,
        sekarang: `${x.category} / ${x.branch}`, menurutAturan: "(kosong)", tx_id: x.id });
  });

  const dasar = (t) => ({
    date: t.date, time: t.time ?? null, debit: t.debit, credit: t.credit,
    // Rekening tanpa saldo tercetak (BCA): saldo parser hanya hitungan sementara, jangan disimpan sebagai saldo bank.
    balance: adaSaldo ? t.runningBalance ?? null : null,
    source: t.sourceDestination ?? null, details: t.transactionDetails ?? null, notes: t.notes ?? null,
    reference: t.reference ?? null, description: t.description,
  });
  const rencana = {
    rekening: acct.account_name, account_id: acct.id, adaSaldo, rentang: [dari, sampai],
    sumber: files.map((f) => path.basename(f)).join(", "),
    // Yang boleh diedit sebelum "terapkan": baru[].parts, baru[].reason, tautkan[].reason.
    baru: rencanaBaru.map(({ t, ragu, kategori, cabang }) => ({
      ...dasar(t), ragu, reason: null,
      parts: [{ debit: t.debit, credit: t.credit, category: kategori, branch: cabang,
        effective_year: t.effectivePeriodYear ?? null, effective_month: t.effectivePeriodMonth ?? null }],
    })),
    tautkan: hasil.map(({ t, tx }) => ({
      ...dasar(t), tx_ids: tx.map((x) => x.id),
      reason: null,
      pecahan: tx.length > 1 ? tx.map((x) => `${rp(x.credit - x.debit)} ${x.category}/${x.branch} — ${x.description}`) : undefined,
    })),
    janggal,
    hanyaDiDatabase: yatim.map((y) => ({ tx_id: y.id, tanggal: y.transaction_date, nominal: y.credit - y.debit, keterangan: y.description })),
  };

  const pecah = rencana.tautkan.filter((x) => x.pecahan);
  console.log(`\n${acct.account_name} ${dari} s/d ${sampai}`);
  console.log(`  sudah tersimpan sebagai mutasi : ${sudahTersimpan}`);
  console.log(`  cocok dengan baris lama        : ${rencana.tautkan.length} (pecahan ${pecah.length})`);
  console.log(`  baru                           : ${rencana.baru.length} (ragu ${rencana.baru.filter((x) => x.ragu).length})`);
  console.log(`  kategori lama yang janggal     : ${janggal.length}`);
  console.log(`  ada di database, tak ada di file: ${yatim.length}`);
  console.log(`  di bulan terkunci              : ${rencana.baru.filter((x) => terkunci(x.date)).length}`);
  for (const p of pecah) console.log(`  pecahan ${p.date} ${rp(p.credit - p.debit)}: ${p.pecahan.join(" | ")}`);
  if (opt.out) {
    fs.writeFileSync(opt.out, JSON.stringify(rencana, null, 1));
    console.log(`\nRencana ditulis ke ${opt.out}`);
  }
}

async function terapkan(file) {
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  if (r.hanyaDiDatabase.length)
    console.log(`Catatan: ${r.hanyaDiDatabase.length} baris hanya ada di database (tidak disentuh).`);
  const kosong = r.baru.filter((x) => x.parts.some((p) => !p.category || !p.branch));
  if (kosong.length) throw new Error(`${kosong.length} baris baru belum punya kategori/cabang — tanyakan dulu ke user`);
  const tanpaAlasan = [...r.baru.filter((x) => x.parts.length > 1), ...r.tautkan.filter((x) => x.tx_ids.length > 1)].filter((x) => !x.reason);
  if (tanpaAlasan.length) throw new Error(`${tanpaAlasan.length} pecahan belum diberi alasan`);

  const lines = [...r.tautkan.map(({ pecahan, ...x }) => x), ...r.baru.map(({ ragu, ...x }) => x)]
    .sort((a, b) => a.date.localeCompare(b.date));

  if (r.adaSaldo && r.baru.length) {
    const db = await semua(() => sb.from("cashflow_transactions")
      .select("id,transaction_date,transaction_time,debit,credit,running_balance,sort_order,cashflow_statements!inner(bank_account_id)")
      .eq("cashflow_statements.bank_account_id", r.account_id));
    let tambahan = [];
    for (const x of r.baru) {
      let bal = x.balance - x.credit + x.debit;
      for (const p of x.parts) {
        bal = r2(bal + p.credit - p.debit);
        tambahan.push({ date: x.date, time: x.time, debit: p.debit, credit: p.credit, runningBalance: bal });
      }
    }
    const gabung = [...db.map((t) => ({ date: t.transaction_date, time: t.transaction_time, debit: +t.debit, credit: +t.credit,
      runningBalance: t.running_balance === null ? null : +t.running_balance, sortOrder: t.sort_order })), ...tambahan];
    const masalah = Ledger.describeLedgerAudit(Ledger.auditLedger(gabung, { trustBankBalance: true }));
    if (masalah) throw new Error(masalah);
  }

  // Dipotong per 250 mutasi supaya tidak kena batas waktu API; tiap potongan atomik dan "cek" ulang aman.
  let baru = 0, ditautkan = 0;
  for (let i = 0; i < lines.length; i += 250) {
    const hasil = ok(await sb.rpc("cashflow_import_lines", { p_account: r.account_id, p_source_file: r.sumber, p_lines: lines.slice(i, i + 250) }));
    baru += hasil.baru;
    ditautkan += hasil.ditautkan;
  }
  console.log(`Tersimpan: ${baru} baru, ${ditautkan} ditautkan.`);
}

const [cmd, ...args] = process.argv.slice(2);
const flag = (n) => {
  const i = args.indexOf(`--${n}`);
  return i < 0 ? null : args.splice(i, 2)[1];
};

if (cmd === "cek") {
  const opt = { out: flag("out"), dari: flag("dari"), sampai: flag("sampai") };
  await cek(args[0], args.slice(1), opt);
} else if (cmd === "terapkan") {
  await terapkan(args[0]);
} else if (cmd === "ubah") {
  ok(await sb.rpc("cashflow_reclassify", { p_line: args[0], p_parts: JSON.parse(fs.readFileSync(args[1], "utf8")), p_reason: args[2] }));
  console.log("Diubah.");
} else if (cmd === "kunci" || cmd === "buka") {
  const acct = await rekening(args[0]);
  const [y, m] = args[1].split("-").map(Number);
  ok(await sb.rpc(cmd === "kunci" ? "cashflow_lock_month" : "cashflow_unlock_month",
    { p_account: acct.id, p_year: y, p_month: m, p_reason: args[2] }));
  console.log(`${acct.account_name} ${args[1]}: ${cmd === "kunci" ? "dikunci" : "dibuka"}.`);
} else {
  console.log("Perintah: cek | terapkan | ubah | kunci | buka — lihat docs/REKENING_KORAN.md");
  process.exitCode = 1;
}
