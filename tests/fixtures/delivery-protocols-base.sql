-- Minimal existing Supabase schema for exercising the real migration in Postgres.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE SCHEMA auth;
CREATE SCHEMA storage;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT current_setting('request.jwt.claim.role', true);
$$;
CREATE TABLE public.clients (
  id uuid PRIMARY KEY, auth_user_id uuid UNIQUE NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  username text NOT NULL, company_name text NOT NULL
);
CREATE TABLE public.jobs (
  id uuid PRIMARY KEY, client_id uuid REFERENCES public.clients(id) ON DELETE SET NULL,
  name text NOT NULL, purchase_order text, notes text, parts_needed integer NOT NULL DEFAULT 100,
  parts_produced integer NOT NULL DEFAULT 100, parts_overproduced integer NOT NULL DEFAULT 0,
  delivered integer NOT NULL DEFAULT 0, parts_failed integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'completed', archived boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.job_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE,
  delta integer NOT NULL, update_type text NOT NULL DEFAULT 'production',
  updated_by uuid REFERENCES auth.users(id), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION public.current_client_id() RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT id FROM public.clients WHERE auth_user_id = auth.uid() LIMIT 1;
$$;
CREATE FUNCTION public.is_staff_user() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL AND public.current_client_id() IS NULL;
$$;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
CREATE TABLE storage.objects (id uuid DEFAULT gen_random_uuid(), bucket_id text, name text);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT USAGE ON SCHEMA public, auth, storage TO authenticated, anon, service_role;
GRANT SELECT ON storage.objects TO authenticated;
