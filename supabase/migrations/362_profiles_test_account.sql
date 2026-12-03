-- Akun uji coba permanen: tidak diperlakukan sebagai karyawan (tidak masuk daftar
-- tindakan, pemantauan, perayaan, dan pengakuan SOP). Hanya admin/SQL yang bisa
-- mengubahnya: trigger profiles_guard_columns menolak kolom di luar daftar izin.
alter table public.profiles
  add column if not exists is_test_account boolean not null default false;

update public.profiles
set is_test_account = true
where id in (
  'c3e992e4-9663-40a8-8e53-0f03e729522f',
  '1dfb7704-5bb1-48a6-a39a-93177ce719fe'
);
