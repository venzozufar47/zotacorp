-- Pending (public registration) and resigned accounts no longer count as Zota
-- people, and the celebrations view no longer answers to yeobo customers, who
-- are also `authenticated`. service_role has no auth.uid(), so it gets no rows
-- from the view; read public.profiles directly there.
CREATE OR REPLACE FUNCTION public.is_zota_person()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$ select exists (select 1 from public.profiles p where p.id = auth.uid() and p.is_active) $function$;

CREATE OR REPLACE VIEW public.profiles_celebrations_public AS
 SELECT id,
    full_name,
    nickname,
    avatar_url,
    avatar_seed,
    is_probation,
    to_char((date_of_birth)::timestamp with time zone, 'MM-DD'::text) AS dob_month_day,
    first_day_of_work
   FROM public.profiles
  WHERE is_active = true AND role <> 'investor'::text AND (SELECT public.is_zota_person());
