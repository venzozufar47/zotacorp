-- SOP memanasi genset Haengbocake Semarang: Arifin, tiap Senin dan Kamis, wajib foto,
-- mengunci absen pulang, tanpa batas jam. weekdays 18 = Senin (2) + Kamis (16). Idempoten.

do $$
declare
  v_user uuid;
  v_cl uuid;
begin
  select id into strict v_user from public.profiles
  where nickname = 'Arifin' and business_unit = 'Haengbocake' and is_active;

  select id into v_cl from public.cleaning_checklists where name = 'Panaskan Genset Haengbocake Semarang';
  if v_cl is null then
    insert into public.cleaning_checklists (name, description, location_id)
    values ('Panaskan Genset Haengbocake Semarang', 'Wajib. Setiap Senin dan Kamis, selesai sebelum absen pulang.',
            'd24ab614-74ed-4a2a-b5af-f158bcb5809f')
    returning id into v_cl;
    insert into public.cleaning_checklist_items (checklist_id, title, note, requires_photo, sort_order) values
      (v_cl, 'Panaskan genset', 'Wajib. Nyalakan dan panaskan genset. Foto genset saat menyala.', true, 0);
  end if;

  if not exists (select 1 from public.cleaning_assignments where checklist_id = v_cl and user_id = v_user) then
    insert into public.cleaning_assignments
      (checklist_id, user_id, weekdays, block_checkout, window_mode, skip_holidays, starts_on)
    values (v_cl, v_user, 18, true, 'anytime', true, date '2026-12-09');
  end if;
end $$;
