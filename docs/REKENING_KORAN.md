# Input rekening koran lewat Claude Code

Berlaku untuk semua rekening bank (Jago & Mandiri Haengbocake, Mandiri & BCA Yeobo). Mayar tetap sinkron otomatis;
kas cabang dan nota pengadaan tetap di aplikasi. Semua perubahan baris bank dilakukan di sini, bukan di aplikasi.

## Aturan tetap

- **Mutasi bank asli tidak pernah diubah** (`cashflow_bank_lines`). Pecahan dan kategori ada di `cashflow_transactions`
  yang menempel ke mutasinya; jumlahnya wajib sama persis (dijaga database).
- **Setiap pecahan atau perubahan wajib beralasan** (`cashflow_decisions`). Pakai kata-kata user.
- **Baris ragu ditanyakan dulu, baru disimpan.** Kirim sekaligus, dengan tebakan per baris.
- **Mutasi ikut bank; kategori lama ditinjau.** Jangan mengganti kategori lama tanpa persetujuan.
- **Bulan yang sudah divalidasi dikunci.** Membuka kunci hanya atas permintaan user, dengan alasannya.

## Alur tiap kali user mengirim file

1. Cek (tidak menulis apa pun). PDF/CSV Jago, XLSX Mandiri, CSV BCA. Boleh beberapa file, rentang boleh tumpang tindih.

   ```powershell
   node scripts/rekening/koran.mjs cek "Jago Haengbocake" file1.pdf file2.pdf --out .claude/drafts/rencana.json
   ```

2. Baca `rencana.json`:
   - `baru[]` — periksa yang `ragu` tidak null; cari juga kemungkinan dobel dengan nota pengadaan (nominal & tanggal berdekatan).
   - `tautkan[]` dengan `pecahan` — pecahan lama: isi `reason` (ambil dari deskripsi lama, konfirmasi ke user).
   - `janggal[]` — kategori lama yang beda dari aturan. Daftar ke user; jangan diubah sendiri.
   - `hanyaDiDatabase[]` — baris yang tidak ada di file bank. Selidiki (dobel? dibuat manual?) sebelum mengunci.
3. Tanya user. Isi jawaban ke `baru[].parts` (boleh lebih dari satu bagian) dan `reason`.
4. Terapkan, lalu jalankan `cek` lagi: `baru` dan `cocok dengan baris lama` harus 0.

   ```powershell
   node scripts/rekening/koran.mjs terapkan .claude/drafts/rencana.json
   ```

5. Laporkan: jumlah baris, saldo akhir vs file, dan yang masih terbuka.
6. Jawaban yang berpola diusulkan jadi aturan (`cashflow_rules`); kasus khusus cukup tercatat alasannya.

## Mengubah yang sudah tersimpan

Isi `bagian.json` dengan seluruh pecahan baru mutasi itu, mis.
`[{"debit":0,"credit":1300000,"category":"Wealth Transfer","branch":"Pusat"},{"debit":0,"credit":450000,"category":"Sales","branch":"Mamaya"}]`
(opsional `effective_year`, `effective_month`, `description`), lalu:

```powershell
node scripts/rekening/koran.mjs ubah <bank_line_id> bagian.json "alasan"
```

## Mengunci dan membuka bulan

Kunci hanya setelah semua baris bulan itu cocok dengan file bank (database menolak bila belum) dan user setuju.

```powershell
node scripts/rekening/koran.mjs kunci "Jago Haengbocake" 2026-01 "divalidasi user"
```

```powershell
node scripts/rekening/koran.mjs buka "Jago Haengbocake" 2026-01 "alasan dari user"
```

Kunci menahan baris buku bank. Alokasi pos Pusat di aplikasi tidak ikut terkunci.

## Konvensi Haengbocake sejak 1 November 2026

- Transfer ke dompet petugas dan setor/tarik tunai = `Wealth Transfer`; beban ikut nota pengadaan (migrasi 348).
- Cabang Mamaya hanya untuk yang berkata "mamaya". Gaji Mas Yuan & Mas Arifin = Semarang.
- Revenue Mamaya di luar POS: rekening Inggrita Mandiri 1710011639500 dan Jago 501224483802.

## Aplikasi hanya baca (migrasi 353)

Empat rekening (`bank_accounts.claude_only`) tidak bisa diubah dari aplikasi, dan rekening tidak bisa ditambah/dihapus
dari aplikasi — dijaga trigger database. Perubahan lewat SQL manual: `set local app.cashflow_claude = 'on';` di
transaksi yang sama. Menambah rekening baru juga lewat jalur ini.

## Needs Assignment (migrasi 354)

Aturan lama tidak berubah: petugas default unit bisnis (Yeobo: Ika) mengisi kategori/cabang baris "Needs Assignment"
dari aplikasi, juga di rekening `claude_only`. Baris NA dari impor otomatis ditugaskan ke petugas itu. Hanya baris yang
masih NA yang bisa diisi dari aplikasi. Transaksi marketplace (Shopee/Tokopedia) Yeobo dibiarkan NA; jangan ditebak.
Bulan yang masih punya baris NA belum dikunci.

## Pencairan Mayar (Yeobo)

Uang masuk dari "SINAR DIGITAL TERDEP" atau "MAYAR KERNEL SUPERNOVA" = `Wealth Transfer` (pendapatannya sudah tercatat
di rekening Mayar). Bila muncul nama pengirim lain, tambahkan di aturan rekening dan di `MAYAR_WITHDRAWAL_FILTER`
(`src/lib/cashflow/mayar-balance.ts`), kalau tidak pendapatan terhitung dua kali dan saldo Mayar kelebihan.
