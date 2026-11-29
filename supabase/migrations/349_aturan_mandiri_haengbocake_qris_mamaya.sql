-- Rekening Bank Mandiri Haengbocake: pencairan BukuWarung (QRIS) & ShopeePay merchant = penjualan, dan revenue
-- Mamaya di luar POS dari dua rekening Inggrita khusus Mamaya (Mandiri 1710011639500, Jago 501224483802).
-- Pada rekening Jago aturan kedua nomor itu sudah ada.
do $$
declare
  acc constant uuid := '0b28aaa5-5ffd-4694-9cbf-7ea5ebb90875';
begin
  if not exists (select 1 from bank_accounts where id = acc) then
    return;
  end if;
  insert into cashflow_rules
    (bank_account_id, priority, column_scope, match_type, match_value, set_category, set_branch, side_filter, is_fallback, extra_conditions)
  values
    (acc, 4, 'any', 'contains', E'1710011639500\n501224483802', 'Sales', 'Mamaya', 'credit', false, '[]'),
    (acc, 5, 'any', 'contains', E'BUKU USAHA DIGITAL\nBukuwarung\nAIRPAY INTERNATIONAL', 'Sales', 'Pusat', 'credit', false, '[]');
end $$;
