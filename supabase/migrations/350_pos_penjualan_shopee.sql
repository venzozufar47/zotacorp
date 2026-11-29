-- Penjualan Shopee di POS Pare & Semarang: dicatat tanpa nota, stok berkurang dan masuk riwayat. Tidak menulis buku
-- kas — uangnya baru masuk saat ShopeePay cair ke Bank Mandiri (sudah terkategori Sales di rekening koran).
alter table public.pos_sales drop constraint pos_sales_payment_method_check;
alter table public.pos_sales add constraint pos_sales_payment_method_check
  check (payment_method in ('cash', 'qris', 'pending', 'admin', 'shopee'));

alter table public.pos_sales drop constraint pos_sales_settled_via_check;
alter table public.pos_sales add constraint pos_sales_settled_via_check
  check (settled_via in ('cash', 'qris', 'admin', 'shopee'));
