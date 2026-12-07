-- Karyawan baru otomatis probation. Semua jalur pembuatan profil
-- (handle_new_user, /api/profile/create) tidak mengisi kolom ini, jadi cukup
-- default kolom. Baris lama tidak berubah; admin tetap mematikannya manual.
alter table public.profiles alter column is_probation set default true;

-- Evaluasi 360° otomatis 1 bulan setelah hari pertama kerja
-- (cron /api/cron/probation-evaluation). Penanda ini + indeks unik menjamin
-- satu karyawan hanya dibuatkan satu round otomatis.
alter table public.evaluation_360_rounds
  add column if not exists probation_subject_id uuid
    references public.profiles(id) on delete set null;

create unique index if not exists evaluation_360_rounds_probation_subject_key
  on public.evaluation_360_rounds (probation_subject_id);
