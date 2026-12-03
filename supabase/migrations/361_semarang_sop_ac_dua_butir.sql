-- Closing Toko Haengbocake Semarang: butir "AC & lampu" dipecah menjadi AC 1, AC 2, dan Lampu.
-- Butir lama tetap dipakai (id sama, riwayat utuh) sebagai AC 2, karena foto-foto lamanya memang
-- memuat AC di atas jendela bertirai. Gate AI-nya dipasang terpisah, setelah kodenya tayang.
-- Idempoten: berhenti bila butir lama sudah berganti judul.

do $$
declare
  v_cl constant uuid := '76e89b09-5e20-4202-b11d-9365cd51b1a6';
  v_old constant uuid := '119e32cf-da6e-49ef-936a-a74c76e6c4d7';
  pos int;
begin
  select sort_order into pos from public.cleaning_checklist_items
  where id = v_old and checklist_id = v_cl and title = 'AC & lampu';
  if pos is null then return; end if;

  update public.cleaning_checklist_items set sort_order = sort_order + 2
  where checklist_id = v_cl and sort_order > pos;

  update public.cleaning_checklist_items set
    title = 'AC 2 (jendela bertirai)',
    note = 'Krusial — matikan lewat remote. Mati = mulut AC menutup dan angka suhu di AC hilang. Foto dari dekat (boleh zoom): AC memenuhi lebar foto, sisi kanannya tidak terhalang lampu gantung.',
    sort_order = pos + 1
  where id = v_old;

  insert into public.cleaning_checklist_items (checklist_id, title, note, requires_photo, sort_order) values
    (v_cl, 'AC 1 (atas kasir)',
     'Krusial — matikan lewat remote. Mati = lampu di sisi kanan AC padam (mulut AC tetap terbuka, itu normal; lampu di colokan bawahnya tidak dinilai). Foto dari dekat (boleh zoom): AC memenuhi lebar foto.',
     true, pos),
    (v_cl, 'Lampu',
     'Krusial — lampu dimatikan KECUALI lampu emergency yang wajib menyala malam hari.',
     false, pos + 2);

  insert into public.cleaning_checklist_revisions (checklist_id, summary)
  values (v_cl, 'Pecah "AC & lampu" menjadi "AC 1 (atas kasir)", "AC 2 (jendela bertirai)", dan "Lampu"');
end $$;
