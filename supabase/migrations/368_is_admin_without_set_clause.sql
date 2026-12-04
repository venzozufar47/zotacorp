-- is_admin() runs per row in many policies; the SET clause added by 367 cost
-- about 2 microseconds per call. The body is schema-qualified, so drop it.
CREATE OR REPLACE FUNCTION public.is_admin()
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin' AND is_active
  );
$function$;
