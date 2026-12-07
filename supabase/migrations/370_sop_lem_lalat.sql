-- SOP lem lalat Haengbocake Pare dan Semarang: wajib, wajib foto, dipasang tiap pagi.
--  1. Dapur: checklist baru per cabang untuk Kepala Produksi (Boles di Pare, Yuan di Semarang),
--     Senin-Sabtu, sebelum 09:00, mengunci absen pulang, mulai 8 Des 2026.
--  2. Tim depan: butir foto di Opening Store (termasuk salinan Sabtu Semarang), setelah "Lantai".
--     Butir tidak punya tanggal mulai, jadi dipasang pg_cron sekali jalan pada 8 Des 00:05 WIB
--     (7 Des 17:05 UTC) agar tidak menahan absen pulang 7 Des. Job menghapus dirinya sendiri.
-- Idempoten.

do $$
declare
  r record;
  v_user uuid;
  v_cl uuid;
begin
  for r in
    select * from (values
      ('Pasang Lem Lalat Dapur Haengbocake Pare', '6d4a0618-94a7-4a25-95e1-09e488c1099f'::uuid, 'Boles'),
      ('Pasang Lem Lalat Dapur Haengbocake Semarang', 'd24ab614-74ed-4a2a-b5af-f158bcb5809f'::uuid, 'Yuan')
    ) t(name, location_id, nickname)
  loop
    select id into strict v_user from public.profiles
    where nickname = r.nickname and business_unit = 'Haengbocake' and is_active;

    select id into v_cl from public.cleaning_checklists where name = r.name;
    if v_cl is null then
      insert into public.cleaning_checklists (name, description, location_id)
      values (r.name, 'Wajib. Setiap hari kerja pagi hari, selesai sebelum jam 09.00.', r.location_id)
      returning id into v_cl;
      insert into public.cleaning_checklist_items (checklist_id, title, note, requires_photo, sort_order) values
        (v_cl, 'Lem lalat dapur',
         'Wajib. Pasang lem lalat di area dapur, ganti bila sudah penuh. Foto lem lalat yang sudah terpasang.',
         true, 0);
    end if;

    if not exists (select 1 from public.cleaning_assignments where checklist_id = v_cl and user_id = v_user) then
      insert into public.cleaning_assignments
        (checklist_id, user_id, weekdays, block_checkout, window_mode, window_end, skip_holidays, starts_on)
      values (v_cl, v_user, 126, true, 'before', '09:00', true, date '2026-12-08');
    end if;
  end loop;
end $$;

select cron.schedule('sop-lem-lalat-opening', '5 17 7 12 *', $job$
do $$
declare
  cl record;
  pos int;
begin
  for cl in
    select id from public.cleaning_checklists
    where name in ('Opening Store Haengbocake Pare', 'Opening Store Haengbocake Semarang',
                   'Opening Store Haengbocake Semarang (salinan)')
  loop
    if not exists (select 1 from public.cleaning_checklist_items where checklist_id = cl.id and title = 'Lem lalat area depan') then
      select sort_order + 1 into pos from public.cleaning_checklist_items where checklist_id = cl.id and title = 'Lantai';
      if pos is null then continue; end if;
      update public.cleaning_checklist_items set sort_order = sort_order + 1 where checklist_id = cl.id and sort_order >= pos;
      insert into public.cleaning_checklist_items (checklist_id, title, note, requires_photo, sort_order) values
        (cl.id, 'Lem lalat area depan',
         'Wajib. Pasang lem lalat di area depan toko, ganti bila sudah penuh. Lem lalat TIDAK BOLEH terlihat customer: taruh di tempat tersembunyi (misalnya di balik atau bawah meja kasir dan etalase), jauh dari produk. Foto lem lalat di posisi terpasangnya.',
         true, pos);
      insert into public.cleaning_checklist_revisions (checklist_id, summary)
      values (cl.id, 'Tambah item foto wajib: Lem lalat area depan');
    end if;
  end loop;
  perform cron.unschedule('sop-lem-lalat-opening');
end $$;
$job$);
