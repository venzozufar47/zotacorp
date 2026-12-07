-- Titik pasang lem lalat per cabang menjadi label slot foto dan masuk panduan.
-- Semarang depan (1 pcs) belum punya titik tetap, panduannya tetap umum.
-- Job sekali jalan butir depan (migrasi 370/372) ditimpa lagi, jadwal sama. Idempoten.

do $$
declare
  r record;
  v_item uuid;
begin
  for r in
    select * from (values
      ('Pasang Lem Lalat Dapur Haengbocake Semarang', array['Meja stainless 1', 'Meja stainless 2', 'Meja dapur'],
       'meja stainless (2 pcs) dan meja dapur (1 pcs)'),
      ('Pasang Lem Lalat Dapur Haengbocake Pare', array['Ruangan depan', 'Ruangan tengah'],
       'ruangan depan (1 pcs) dan ruangan tengah (1 pcs)')
    ) t(name, spots, tempat)
  loop
    select i.id into strict v_item
    from public.cleaning_checklist_items i
    join public.cleaning_checklists c on c.id = i.checklist_id
    where c.name = r.name and i.title = 'Lem lalat dapur';

    update public.cleaning_checklist_items
    set note = format('Wajib. Pasang %s lem lalat di dapur: %s. Ganti bila sudah penuh. Foto tiap lem lalat yang sudah terpasang.',
                      array_length(r.spots, 1), r.tempat)
    where id = v_item;
    update public.cleaning_item_photos set label = r.spots[sort_order + 1] where item_id = v_item;
  end loop;
end $$;

select cron.schedule('sop-lem-lalat-opening', '5 17 7 12 *', $job$
do $$
declare
  cl record;
  pos int;
  v_item uuid;
begin
  for cl in
    select id, name like '%Pare%' as pare
    from public.cleaning_checklists
    where name in ('Opening Store Haengbocake Pare', 'Opening Store Haengbocake Semarang',
                   'Opening Store Haengbocake Semarang (salinan)')
  loop
    if not exists (select 1 from public.cleaning_checklist_items where checklist_id = cl.id and title = 'Lem lalat area depan') then
      select sort_order + 1 into pos from public.cleaning_checklist_items where checklist_id = cl.id and title = 'Lantai';
      if pos is null then continue; end if;
      update public.cleaning_checklist_items set sort_order = sort_order + 1 where checklist_id = cl.id and sort_order >= pos;
      insert into public.cleaning_checklist_items (checklist_id, title, note, requires_photo, sort_order) values
        (cl.id, 'Lem lalat area depan',
         case when cl.pare
           then 'Wajib. Pasang 2 lem lalat: di atas kulkas display dan di atas kulkas hitam. Ganti bila sudah penuh. Lem lalat TIDAK BOLEH terlihat customer. Foto tiap lem lalat di posisi terpasangnya.'
           else 'Wajib. Pasang 1 lem lalat di area depan toko, ganti bila sudah penuh. Lem lalat TIDAK BOLEH terlihat customer: taruh di tempat tersembunyi, jauh dari produk. Foto lem lalat di posisi terpasangnya.'
         end,
         true, pos)
      returning id into v_item;
      if cl.pare then
        insert into public.cleaning_item_photos (item_id, label, sort_order)
        values (v_item, 'Atas kulkas display', 0), (v_item, 'Atas kulkas hitam', 1);
      end if;
      insert into public.cleaning_checklist_revisions (checklist_id, summary)
      values (cl.id, 'Tambah item foto wajib: Lem lalat area depan');
    end if;
  end loop;
  perform cron.unschedule('sop-lem-lalat-opening');
end $$;
$job$);
