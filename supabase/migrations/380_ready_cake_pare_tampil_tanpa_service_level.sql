-- Ready Cake Pare: tampil lagi di kasir, tetap TIDAK dihitung di service level (Zahra cuti sejak 21 Des 2026).
--
-- Pada 20 Des service level dimatikan dengan menonaktifkan produknya. Akibatnya tombol Ready Cake hilang dari kasir dan
-- kue yang selesai diproduksi tidak tercatat masuk stok. Cara yang benar: pengecualian service level ber-tanggal.
-- Untuk menghidupkan service level lagi: isi excluded_until pada dua baris pengecualian ini.

do $$
declare
  pare uuid;
  prod uuid;
begin
  select id into strict pare from public.bank_accounts where account_name = 'Cash Haengbocake Pare';
  select id into strict prod from public.pos_products
   where bank_account_id = pare and name = 'Ready Cake' and stock_only;

  -- 1. Pengecualian dulu, baru produk diaktifkan, supaya tidak sempat terhitung.
  insert into public.pos_service_level_exclusions (bank_account_id, product_id, variant_id, excluded_from, reason)
  select pare, prod, v.id, date '2026-12-21', 'Zahra cuti nikah, ready cake Pare tidak dihitung sampai diberi tahu'
    from public.pos_product_variants v
   where v.product_id = prod and v.active
     and not exists (select 1 from public.pos_service_level_exclusions e
                      where e.product_id = prod and e.variant_id = v.id and e.excluded_until is null);

  -- 2. Tombol kasir, opname, dan pencatatan stok otomatis hidup lagi.
  update public.pos_products set active = true where id = prod and not active;

  -- 3. Kue yang selesai selama produk nonaktif: catat masuk stok pada waktu selesai yang sebenarnya.
  insert into public.pos_stock_movements
    (bank_account_id, product_id, variant_id, type, qty, notes, cake_order_id, movement_date, movement_time, created_at)
  select pare, prod, v.id, 'production', 1, 'Produksi selesai (baker + cake artist)', o.id,
         (o.production_done_at at time zone 'Asia/Jakarta')::date,
         date_trunc('minute', o.production_done_at at time zone 'Asia/Jakarta')::time,
         o.production_done_at
    from public.cake_orders o
    join public.pos_product_variants v
      on v.product_id = prod and v.active and lower(btrim(v.name)) = case when o.is_diy then 'diy' else 'reguler' end
   where o.branch = 'pare' and o.is_ready_stock and o.production_status = 'done'
     and o.status not in ('cancelled', 'discarded')
     and o.production_done_at >= timestamptz '2026-12-20 00:00+07'
     and not exists (select 1 from public.pos_stock_movements m where m.cake_order_id = o.id and m.type = 'production');
end $$;
