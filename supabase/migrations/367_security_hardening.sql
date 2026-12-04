-- auth.users is shared with the public yeobo customers, so `authenticated` does
-- not mean "staff". Rollback: re-GRANT, or drop the *_active_person policies.
SET LOCAL lock_timeout = '5s';

-- 1. SECURITY DEFINER functions that only server code (service_role) or cron call.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE (n.nspname = 'yeobo' AND p.proname IN ('wa_claim_due', 'wa_alloc_slot',
             'admin_insights_stats', 'admin_range_stats', 'birthday_twin_claimed',
             'count_single_camera_overlaps'))
       OR (n.nspname = 'public' AND p.proname IN ('yeobo_branch_investment',
             'yeobo_branch_total_investment', 'voice_sweep_stale_presence'))
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

-- 2. Owner-rights views that no client reads with a user session.
REVOKE ALL ON public.yeobo_branch_investment_v,
  yeobo.insights_funnel_weekly, yeobo.insights_lead_time,
  yeobo.insights_source_attribution, yeobo.insights_top_slots
  FROM anon, authenticated;

-- 3. A deactivated admin is no longer an admin.
CREATE OR REPLACE FUNCTION public.is_admin()
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin' AND is_active
  );
$function$;

CREATE OR REPLACE FUNCTION public.get_intercom_presence(room_ids uuid[])
 RETURNS TABLE(room_id uuid, user_id uuid, joined_at timestamp with time zone, full_name text, avatar_url text, avatar_seed text)
 LANGUAGE plpgsql SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT public.is_zota_person() THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  RETURN QUERY
  SELECT pres.room_id, pres.user_id, pres.joined_at, p.full_name, p.avatar_url, p.avatar_seed
  FROM public.voice_room_presence pres
  JOIN public.profiles p ON p.id = pres.user_id
  WHERE pres.room_id = ANY(room_ids);
END $function$;

-- 4. Signed-in users without an active profile get nothing from public tables.
--    Restrictive policies are ANDed with the existing ones and never widen them.
--    profiles keeps its SELECT (middleware reads it to detect inactive accounts);
--    hbc_class_events takes anonymous website clicks.
--    New tables need the same policy.
DO $$
DECLARE t regclass;
BEGIN
  FOR t IN
    SELECT oid FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
      AND relrowsecurity AND NOT relispartition
      AND relname NOT IN ('profiles', 'hbc_class_events')
  LOOP
    EXECUTE format(
      'CREATE POLICY zz_active_person ON %s AS RESTRICTIVE FOR ALL TO authenticated '
      'USING ((SELECT public.is_zota_person())) WITH CHECK ((SELECT public.is_zota_person()))', t);
  END LOOP;
END $$;

CREATE POLICY zz_active_person ON public.profiles AS RESTRICTIVE FOR UPDATE TO authenticated
  USING ((SELECT public.is_zota_person())) WITH CHECK ((SELECT public.is_zota_person()));

-- 5. Same rule for storage writes (every bucket in this project is Zota's).
CREATE POLICY zz_active_person_insert ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.is_zota_person()));
CREATE POLICY zz_active_person_update ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated
  USING ((SELECT public.is_zota_person())) WITH CHECK ((SELECT public.is_zota_person()));
CREATE POLICY zz_active_person_delete ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING ((SELECT public.is_zota_person()));
