-- ============================================================================
-- supabase/reset_test.sql
-- ============================================================================
-- PURPOSE: Drop and recreate the public schema with Supabase's default grants
-- and privileges so the full migration baseline can be re-run on a TEST project.
--
-- ██╗    ██╗ █████╗ ██████╗ ███╗   ██╗██╗███╗   ██╗ ██████╗
-- ██║    ██║██╔══██╗██╔══██╗████╗  ██║██║████╗  ██║██╔════╝
-- ██║ █╗ ██║███████║██████╔╝██╔██╗ ██║██║██╔██╗ ██║██║  ███╗
-- ██║███╗██║██╔══██║██╔══██╗██║╚██╗██║██║██║╚██╗██║██║   ██║
-- ╚███╔███╔╝██║  ██║██║  ██║██║ ╚████║██║██║ ╚████║╚██████╔╝
--  ╚══╝╚══╝ ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚═╝╚═╝  ╚═══╝ ╚═════╝
--
-- THIS SCRIPT MUST NEVER BE RUN ON THE LIVE / PRODUCTION DATABASE.
-- THIS SCRIPT MUST NEVER BE RUN ON THE LIVE / PRODUCTION DATABASE.
-- THIS SCRIPT MUST NEVER BE RUN ON THE LIVE / PRODUCTION DATABASE.
--
-- It is designed ONLY for dedicated test environments where the schema can be
-- fully reset. Running it on production WILL destroy all application data,
-- policies, functions, triggers, and tables.
--
-- ============================================================================
-- PREREQUISITE: CREATE THE MARKER TABLE ON YOUR TEST PROJECT
-- ============================================================================
-- Before this script can run, you must create the safety marker table ONCE
-- on your test project using the Supabase SQL Editor or psql:
--
--   CREATE TABLE IF NOT EXISTS public.__test_project_marker (
--     created_at timestamptz NOT NULL DEFAULT now()
--   );
--   INSERT INTO public.__test_project_marker DEFAULT VALUES;
--
-- This marker proves the database is explicitly designated for testing.
-- The marker should NEVER be created on production.
-- ============================================================================

-- ============================================================================
-- SAFETY GUARD: Abort unless public.__test_project_marker exists
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = '__test_project_marker'
  ) THEN
    RAISE EXCEPTION
      'SAFETY ABORT: public.__test_project_marker does not exist. '
      'This script MUST NEVER be run on LIVE/PRODUCTION. '
      'Create the marker on your TEST project first: '
      'CREATE TABLE IF NOT EXISTS public.__test_project_marker (created_at timestamptz default now());';
  END IF;
END $$;

-- ============================================================================
-- 1. DROP APP_PRIVATE SCHEMA (if exists from security_helpers migration)
-- ============================================================================
DROP SCHEMA IF EXISTS app_private CASCADE;

-- ============================================================================
-- 2. DROP AND RECREATE PUBLIC SCHEMA
-- ============================================================================
-- CASCADE drops everything: tables, functions, triggers, types, policies, views
DROP SCHEMA public CASCADE;
CREATE SCHEMA public;

-- ============================================================================
-- 3. RESTORE SUPABASE DEFAULT GRANTS AND PRIVILEGES
-- ============================================================================
-- Supabase projects have specific default grants on the public schema for
-- the built-in roles: anon, authenticated, and service_role.

-- Schema usage
GRANT USAGE ON SCHEMA public TO anon;
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT USAGE ON SCHEMA public TO service_role;

-- service_role gets full access (Supabase default)
GRANT ALL ON SCHEMA public TO service_role;

-- Default privileges for future objects created by postgres (the default role)
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON SEQUENCES TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;

-- ============================================================================
-- 4. RECREATE THE TEST MARKER TABLE (it was dropped with the schema)
-- ============================================================================
CREATE TABLE public.__test_project_marker (
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.__test_project_marker DEFAULT VALUES;
ALTER TABLE public.__test_project_marker ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.__test_project_marker FROM anon, authenticated;
GRANT ALL ON TABLE public.__test_project_marker TO service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

-- ============================================================================
-- DONE. The public schema is now clean and ready for a fresh baseline run.
-- ============================================================================
-- Next steps:
--   1. Run 20261015000000_live_schema_baseline.sql
--   2. (Optional) Run supabase/rehearsal_seed.js to insert test data
--   3. Run migrations 1-5 (or supabase/apply_live.sql)
--   4. Run supabase/validate_constraints.sql
--   5. Run npm run test:rls
-- ============================================================================
