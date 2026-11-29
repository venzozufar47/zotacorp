-- Fitur "Persetujuan ke Owner" (migrasi 200) dihapus 2026-11-30. Tabelnya kosong saat di-drop.
-- Tanpa CASCADE: bila ternyata ada objek yang bergantung, migrasi ini harus gagal.
drop table if exists public.approval_requests;
