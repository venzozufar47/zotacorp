-- Catatan kesalahan input tim pengadaan / kasir — dasar evaluasi Owner dan pemberian SP (docs/KESALAHAN_INPUT.md).
-- Hanya Owner/admin yang bisa membaca; ditulis lewat Claude Code setelah Owner memutuskan.
create table public.staff_input_errors (
  id uuid primary key default gen_random_uuid(),
  profile_id uuid references public.profiles (id) on delete set null,
  staff_name text not null,
  team text not null check (team in ('pengadaan', 'kasir')),
  occurred_on date not null,
  source_table text,
  source_id uuid,
  description text not null check (length(btrim(description)) > 0),
  amount numeric(14,2),
  correction text,
  status text not null default 'dilaporkan' check (status in ('dilaporkan', 'diperbaiki', 'bukan_kesalahan')),
  owner_note text,
  detected_at timestamptz not null default now()
);
create index staff_input_errors_profile_idx on public.staff_input_errors (profile_id, occurred_on);

alter table public.staff_input_errors enable row level security;
create policy staff_input_errors_admin on public.staff_input_errors
  for all to authenticated using (public.is_admin()) with check (public.is_admin());
revoke all on public.staff_input_errors from anon;
grant select, insert, update, delete on public.staff_input_errors to authenticated, service_role;
