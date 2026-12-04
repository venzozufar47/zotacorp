-- profiles_insert_service (003) let any authenticated user without a profile
-- row insert their own with role = 'admin'. auth.users is shared with the
-- public yeobo customers. Every legitimate insert uses service_role, which
-- bypasses RLS, so no replacement policy is needed.
DROP POLICY IF EXISTS "profiles_insert_service" ON public.profiles;
