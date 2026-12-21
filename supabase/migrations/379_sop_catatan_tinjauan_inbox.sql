-- Catatan tinjauan SOP dari pemilik non-admin masuk Inbox superadmin.
--
-- Sebelumnya catatan yang diketik pemilik SOP saat "Tandai sudah ditinjau" hanya disimpan ke riwayat
-- perubahan dan tidak memberi tahu admin; tinjauan yang selesai juga menghapus SOP itu dari daftar
-- "jatuh tempo". Sekarang baris riwayat bisa ditandai perlu perhatian admin dan baru hilang dari Inbox
-- setelah admin menandainya dibaca.

alter table public.cleaning_checklist_revisions
  add column if not exists needs_attention boolean not null default false,
  add column if not exists acked_at timestamptz,
  add column if not exists acked_by uuid references public.profiles(id) on delete set null;

comment on column public.cleaning_checklist_revisions.needs_attention is
  'Catatan tinjauan dari pemilik SOP non-admin yang perlu dibaca admin (Inbox, jenis sop_note). Hilang dari Inbox saat acked_at terisi.';

create index if not exists cleaning_checklist_revisions_attention_idx
  on public.cleaning_checklist_revisions (created_at desc)
  where needs_attention and acked_at is null;

-- Catatan yang sudah ada dan ditulis non-admin sejak 1 Des 2026 (mis. Boles, 14 Des) ikut muncul sekali.
update public.cleaning_checklist_revisions r
   set needs_attention = true
 where r.summary like 'Ditinjau: %'
   and r.created_at >= timestamptz '2026-12-01'
   and not exists (select 1 from public.profiles p where p.id = r.changed_by and p.role = 'admin');
