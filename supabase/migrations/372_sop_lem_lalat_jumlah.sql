-- Jumlah lem lalat per cabang: Semarang depan 1, dapur 3; Pare depan 2, dapur 2.
-- Bila lebih dari 1, tiap lem lalat punya slot foto sendiri.
-- Butir depan dibuat oleh job sekali jalan dari migrasi 370, jadi job itu ditimpa di sini
-- (jadwal sama: 8 Des 2026 00:05 WIB). Idempoten.

do $$
declare
  r record;
begin
  for r in
    select i.id, case when c.name like '%Semarang' then 3 else 2 end as n
    from public.cleaning_checklist_items i
    join public.cleaning_checklists c on c.id = i.checklist_id
    where i.title = 'Lem lalat dapur' and c.name like 'Pasang Lem Lalat Dapur Haengbocake%'
  loop
    update public.cleaning_checklist_items
    set note = format('Wajib. Pasang %s lem lalat di area dapur, ganti bila sudah penuh. Foto tiap lem lalat yang sudah terpasang.', r.n)
    where id = r.id;
    insert into public.cleaning_item_photos (item_id, label, sort_order)
    select r.id, 'Lem lalat ' || g, g - 1 from generate_series(1, r.n) g
    where not exists (select 1 from public.cleaning_item_photos where item_id = r.id);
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
    select id, case when name like '%Pare%' then 2 else 1 end as n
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
         format('Wajib. Pasang %s lem lalat di area depan toko, ganti bila sudah penuh. Lem lalat TIDAK BOLEH terlihat customer: taruh di tempat tersembunyi (misalnya di balik atau bawah meja kasir dan etalase), jauh dari produk. Foto tiap lem lalat di posisi terpasangnya.', cl.n),
         true, pos)
      returning id into v_item;
      if cl.n > 1 then
        insert into public.cleaning_item_photos (item_id, label, sort_order)
        select v_item, 'Lem lalat ' || g, g - 1 from generate_series(1, cl.n) g;
      end if;
      insert into public.cleaning_checklist_revisions (checklist_id, summary)
      values (cl.id, 'Tambah item foto wajib: Lem lalat area depan');
    end if;
  end loop;
  perform cron.unschedule('sop-lem-lalat-opening');
end $$;
$job$);
