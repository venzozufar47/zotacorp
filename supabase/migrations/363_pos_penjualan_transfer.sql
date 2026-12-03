-- Pembayaran transfer ke rekening di POS Mamaya. Tidak menulis buku kas: omzetnya masuk dari mutasi
-- rekening bank (sudah terkategori Sales Mamaya), sehingga tidak terhitung dua kali.
alter table public.pos_sales drop constraint pos_sales_payment_method_check;
alter table public.pos_sales add constraint pos_sales_payment_method_check
  check (payment_method in ('cash', 'qris', 'pending', 'admin', 'shopee', 'transfer'));

alter table public.pos_sales drop constraint pos_sales_settled_via_check;
alter table public.pos_sales add constraint pos_sales_settled_via_check
  check (settled_via in ('cash', 'qris', 'admin', 'shopee', 'transfer'));
