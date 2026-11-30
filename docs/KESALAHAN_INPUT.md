# Catatan kesalahan input tim pengadaan & kasir

Aturan Owner (30 November 2026): bila Claude Code menemukan kesalahan input tim pengadaan atau kasir, Owner yang
memutuskan perbaikannya, dan tiap kesalahan dicatat per orang di `staff_input_errors`. Catatan ini dipakai untuk
evaluasi dan pemberian SP, jadi ketelitiannya menyangkut orang.

1. **Laporkan dulu**: siapa, tanggal, apa yang tercatat, apa yang seharusnya, buktinya (foto nota / mutasi), nominal.
2. **Jangan memperbaiki sebelum Owner setuju.**
3. Setelah Owner memutuskan, catat satu baris per kesalahan: `status` = `diperbaiki` (isi `correction`),
   `dilaporkan` (belum diperbaiki), atau `bukan_kesalahan` (dugaan ditolak; isi `owner_note`).
4. Hanya catat yang didukung bukti. Dugaan, atau hal yang terjadi karena aplikasi belum menyediakan caranya,
   bukan kesalahan orang — sebutkan itu saat melapor.
5. Pencatat diambil dari data (`procurement_purchases.created_by`, `pos_sales.cashier_id`/`created_by`), bukan ditebak.

Rekap per orang:

```sql
select staff_name, team, count(*) filter (where status <> 'bukan_kesalahan') as kesalahan,
       sum(amount) filter (where status <> 'bukan_kesalahan') as nominal
from staff_input_errors
where occurred_on >= date_trunc('month', current_date)
group by 1, 2 order by 3 desc;
```
