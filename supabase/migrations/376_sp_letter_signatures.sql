-- SP1–SP3 berbentuk surat: isi terstruktur + tanda tangan Owner dan koordinator.
-- Kolom baru di tabel catatan pembinaan (SP tetap baris yang sama), semuanya nullable:
-- catatan biasa, teguran, dan SP lama tidak berubah.

alter table public.employee_coaching_notes
  add column if not exists letter jsonb,
  add column if not exists letter_branch text,
  add column if not exists coordinator_id uuid references public.profiles(id) on delete set null,
  add column if not exists owner_signature text,
  add column if not exists owner_signed_at timestamptz,
  add column if not exists coordinator_signature text,
  add column if not exists coordinator_signed_at timestamptz;

comment on column public.employee_coaching_notes.letter is
  'Isi surat SP (pembuka, dasar penerbitan, perbaikan, konsekuensi). null = bukan surat.';
comment on column public.employee_coaching_notes.letter_branch is
  'Cabang penerima saat surat terbit; koordinator toko & kepala produksi cabang itu boleh membaca surat.';
comment on column public.employee_coaching_notes.owner_signature is
  'Tanda tangan Owner (data URL gambar).';
comment on column public.employee_coaching_notes.coordinator_signature is
  'Tanda tangan koordinator yang ditunjuk (data URL gambar), ditulis server setelah cek coordinator_id.';

create index if not exists employee_coaching_notes_letter_idx
  on public.employee_coaching_notes (created_at desc)
  where letter is not null;

-- Subjek catatan hanya boleh mengisi tanggapan & tanda baca; isi surat dan tanda tangan terkunci.
create or replace function public.coaching_note_guard_body()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or public.is_admin() then
    return new;
  end if;
  if new.body is distinct from old.body
     or new.user_id is distinct from old.user_id
     or new.author_id is distinct from old.author_id
     or new.context is distinct from old.context
     or new.period_from is distinct from old.period_from
     or new.period_to is distinct from old.period_to
     or new.created_at is distinct from old.created_at
     or new.sp_level is distinct from old.sp_level
     or new.sop_reference is distinct from old.sop_reference
     or new.valid_until is distinct from old.valid_until
     or new.letter is distinct from old.letter
     or new.letter_branch is distinct from old.letter_branch
     or new.coordinator_id is distinct from old.coordinator_id
     or new.owner_signature is distinct from old.owner_signature
     or new.owner_signed_at is distinct from old.owner_signed_at
     or new.coordinator_signature is distinct from old.coordinator_signature
     or new.coordinator_signed_at is distinct from old.coordinator_signed_at then
    raise exception 'Catatan pembinaan hanya boleh diubah admin';
  end if;
  return new;
end;
$$;
