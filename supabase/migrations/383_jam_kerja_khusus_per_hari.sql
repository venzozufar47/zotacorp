-- Jam kerja khusus per hari (Des 2026): hari tertentu bisa berbeda dari work_start_time/work_end_time, mis. Tarisa yang
-- setiap Sabtu double shift dengan tarif normal. Tanpa ini Sabtu-nya tercatat lembur 5-6 jam.
-- Bentuk: [{"dow": 6, "start": "09:00", "end": "21:30"}], dow 0 = Minggu ... 6 = Sabtu.
-- Hanya admin yang bisa mengubah: trigger profiles_guard_columns memakai daftar kolom yang boleh diubah karyawan.
alter table public.profiles add column if not exists work_hours_overrides jsonb not null default '[]'::jsonb;
comment on column public.profiles.work_hours_overrides is
  'Jam kerja khusus per hari: [{dow, start, end}]. Hari yang tidak disebut memakai work_start_time/work_end_time.';
