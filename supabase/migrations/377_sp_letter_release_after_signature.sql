-- Surat SP baru dirilis ke penerima setelah koordinator menyetujui (coordinator_signed_at terisi).
-- Catatan lain (letter null) tidak berubah. Persetujuan koordinator sekarang satu tombol, jadi
-- coordinator_signature tidak lagi diisi; waktunya yang menjadi bukti.

drop policy if exists employee_coaching_notes_select_own on public.employee_coaching_notes;
create policy employee_coaching_notes_select_own
  on public.employee_coaching_notes
  for select to authenticated
  using (user_id = auth.uid() and (letter is null or coordinator_signed_at is not null));

drop policy if exists employee_coaching_notes_ack_own on public.employee_coaching_notes;
create policy employee_coaching_notes_ack_own
  on public.employee_coaching_notes
  for update to authenticated
  using (user_id = auth.uid() and (letter is null or coordinator_signed_at is not null))
  with check (user_id = auth.uid());
