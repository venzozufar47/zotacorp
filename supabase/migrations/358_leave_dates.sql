-- Izin punya tanggal (fase 1 penghubung izin ke absensi dan slip).
--
-- Sebelumnya izin hanya berisi teks bebas "perkiraan kembali", jadi tidak bisa
-- dicocokkan ke hari absen. Kolom baru NULL untuk izin lama: izin tanpa tanggal
-- tidak akan dibaca perhitungan apa pun, sehingga slip yang sudah ada tidak
-- berubah. Jenis baru izin_telat = izin datang terlambat (dengan perkiraan jam
-- tiba), dipakai fase berikutnya untuk membebaskan denda telat.

alter table public.leave_requests
  add column if not exists start_date date,
  add column if not exists end_date date,
  add column if not exists eta_time time;

alter table public.leave_requests drop constraint if exists leave_requests_kind_check;
alter table public.leave_requests
  add constraint leave_requests_kind_check
  check (kind = any (array['sakit', 'izin_keluar_toko', 'lainnya', 'izin_telat']));

alter table public.leave_requests drop constraint if exists leave_requests_dates_check;
alter table public.leave_requests
  add constraint leave_requests_dates_check
  check (
    (start_date is null and end_date is null)
    or (start_date is not null and end_date is not null and end_date >= start_date)
  );

-- Perhitungan slip dan absensi mencari izin disetujui per karyawan dan rentang.
create index if not exists leave_requests_user_dates_idx
  on public.leave_requests (user_id, start_date, end_date)
  where status = 'approved' and start_date is not null;
