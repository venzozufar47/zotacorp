-- The view runs with its owner's rights (RLS on profiles does not apply) and is
-- auto-updatable, so write grants let anon edit or delete staff profiles.
-- The app only reads it, with a signed-in session.
-- Recreating the view re-applies default grants: revoke again if you do.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.profiles_celebrations_public FROM anon, authenticated;
REVOKE SELECT ON public.profiles_celebrations_public FROM anon;
