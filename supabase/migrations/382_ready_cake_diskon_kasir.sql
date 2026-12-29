-- Diskon Ready Cake dari keranjang kasir (Des 2026): harga jual diturunkan di pesanan kuenya saat terjual, supaya
-- pembayarannya terbaca lunas. Kolom ini menyimpan diskon SEBELUM dijual ({kind, value}) agar bisa dikembalikan bila
-- penjualan dibatalkan. Null = tidak ada diskon kasir yang sedang berlaku.
alter table public.cake_orders add column if not exists pre_sale_discount jsonb;
comment on column public.cake_orders.pre_sale_discount is
  'Diskon pesanan sebelum diskon kasir POS ({kind, value}); dikembalikan saat penjualan dibatalkan. Null = tanpa diskon kasir.';
