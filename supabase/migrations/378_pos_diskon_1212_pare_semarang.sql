-- Diskon 12.12 (15%) POS Pare & Semarang, hanya 12 Desember 2026, tanpa minimal belanja.
-- Tidak didiskon: minuman (Drinks), Lilin, Tambah Nama, dan baris custom (aturan `excluded_product_ids` pada diskon
-- persen). Pesanan Shopee memang tak pernah mendapat promo toko.
-- Dibuat DIJEDA: baru diaktifkan setelah kode pengecualian produk tayang, karena kode lama mendiskon seluruh nota.
-- Tak ada tabel baru, jadi tak perlu GRANT tambahan.

do $$
declare
  v_group uuid := gen_random_uuid();
  v_account uuid;
  v_excluded uuid[];
begin
  foreach v_account in array array[
    '947136f6-4458-40e6-9c4b-fd3a2a183a9f', -- Haengbocake Pare
    'a514d240-d75a-4621-8639-b445874a1b54'  -- Haengbocake Semarang
  ]::uuid[] loop
    select array_agg(id) into v_excluded
    from public.pos_products
    where bank_account_id = v_account and name in ('Drinks', 'Lilin', 'Tambah Nama');

    if v_excluded is null or cardinality(v_excluded) <> 3 then
      raise exception 'Produk pengecualian tidak lengkap (ditemukan %)', coalesce(cardinality(v_excluded), 0);
    end if;

    insert into public.pos_discount_campaigns
      (group_id, bank_account_id, name, is_active, kind, percent_off, rounding_unit, rounding_mode, min_purchase,
       excluded_product_ids, start_date, end_date, mode, note)
    values
      (v_group, v_account, 'Diskon 12.12', false, 'percent', 15, 500, 'floor', 0,
       v_excluded, '2026-12-12', '2026-12-12', 'otomatis', 'Kecuali minuman, lilin, tambah nama, custom');
  end loop;
end $$;
