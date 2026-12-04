-- Fungsi omzet bersifat SECURITY DEFINER, sehingga `authenticated` (termasuk investor yang
-- dibatasi per cabang) bisa membaca omzet semua cabang. Pemanggilnya hanya server
-- (service_role), yaitu GET /api/transactions di Yeobo.
revoke execute on function yeobo.omset_per_branch(date, date) from public, anon, authenticated;
revoke execute on function yeobo.omset_daily_per_branch(date, date) from public, anon, authenticated;
grant execute on function yeobo.omset_per_branch(date, date) to service_role;
grant execute on function yeobo.omset_daily_per_branch(date, date) to service_role;
