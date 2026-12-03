-- Gate AI jenis kedua: 'ac_off' — foto AC yang masih menyala ditolak (lihat src/lib/ai/ac-state.ts).
-- Hanya skema. Baris gate ber-jenis ini baru boleh dipasang SETELAH kodenya tayang: kode lama
-- mengabaikan gate tanpa min_value, lalu trigger migrasi 191 menolak foto karyawan.

alter table public.cleaning_item_ai_gates alter column min_value drop not null;

alter table public.cleaning_item_ai_gates drop constraint if exists cleaning_item_ai_gates_kind_chk;
alter table public.cleaning_item_ai_gates
  add constraint cleaning_item_ai_gates_kind_chk check (kind in ('meter_kwh', 'ac_off'));

alter table public.cleaning_item_ai_gates drop constraint if exists cleaning_item_ai_gates_min_chk;
alter table public.cleaning_item_ai_gates
  add constraint cleaning_item_ai_gates_min_chk check (
    (kind = 'meter_kwh' and min_value is not null and min_value > 0)
    or (kind = 'ac_off' and min_value is null)
  );

comment on table public.cleaning_item_ai_gates is
  'Titik SOP yang fotonya diverifikasi AI. meter_kwh: sisa token di bawah min_value → foto ditolak. ac_off: AC di foto masih menyala → foto ditolak.';
