-- Dapur Pare: lem lalat cukup 1, di ruangan depan (keputusan Owner 23 Des 2026). Semarang dan area depan toko tetap.
-- Foto lama slot "Ruangan tengah" dilepas dari slotnya dulu: FK-nya ON DELETE CASCADE, jadi tanpa itu riwayatnya ikut terhapus.
do $$
declare
  v_cl uuid;
  v_item uuid;
  v_slot uuid;
begin
  select c.id, i.id into strict v_cl, v_item
  from public.cleaning_checklists c join public.cleaning_checklist_items i on i.checklist_id = c.id
  where c.name = 'Pasang Lem Lalat Dapur Haengbocake Pare' and i.title = 'Lem lalat dapur';

  select id into v_slot from public.cleaning_item_photos where item_id = v_item and label = 'Ruangan tengah';
  if v_slot is null then return; end if;

  update public.cleaning_task_completions set photo_req_id = null where photo_req_id = v_slot;
  delete from public.cleaning_item_photos where id = v_slot;
  update public.cleaning_checklist_items
  set note = 'Wajib. Pasang 1 lem lalat di dapur, di ruangan depan. Ganti bila sudah penuh. Foto lem lalat yang sudah terpasang.'
  where id = v_item;
  insert into public.cleaning_checklist_revisions (checklist_id, summary)
  values (v_cl, 'Lem lalat dapur dikurangi dari 2 menjadi 1: hanya di ruangan depan. Foto ruangan tengah tidak perlu lagi.');
end $$;
