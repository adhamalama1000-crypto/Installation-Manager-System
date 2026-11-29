-- Review finding R-1: the guard trigger functions read other tables by unqualified name (for
-- example sales_invoice_lines_guard reads "sales_invoices"). PostgreSQL searches a session's
-- temporary schema before the schemas in search_path, so a session allowed to create temporary
-- tables could shadow such a table and make a guard approve a forbidden change.
--
-- Fix (defence in depth; the runtime role also loses the TEMPORARY privilege, see
-- scripts/db-roles.ts): every trigger function of the application gets a fixed search_path that
-- lists pg_temp LAST, so unqualified names resolve to the real tables in public first.
-- The functions stay SECURITY INVOKER: nothing here changes who they run as.
--
-- Covered: trigger functions in schema public that the migrating role may alter and that do not
-- belong to an extension. A later migration that uses CREATE OR REPLACE FUNCTION on one of them
-- resets this setting; tests/integration/db-runtime-role.test.ts fails if any is left without it.
--
-- Rollback (restores the previous behaviour, including the weakness):
--   ALTER FUNCTION <name>() RESET search_path;   -- for each function listed by the query below.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prorettype = 'trigger'::regtype
      AND pg_has_role(p.proowner, 'USAGE')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', f);
  END LOOP;
END
$$;
