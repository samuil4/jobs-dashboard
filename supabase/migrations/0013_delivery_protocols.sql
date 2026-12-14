-- Delivery events remain the source of delivered quantities. Protocols document
-- those events; issuing a protocol never records another delivery.
BEGIN;

CREATE TABLE public.company_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  company_name text NOT NULL DEFAULT '',
  registration_number text NOT NULL DEFAULT '',
  vat_number text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  contact text NOT NULL DEFAULT '',
  logo_path text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.company_settings (id) VALUES (true);

CREATE SEQUENCE public.delivery_protocol_number_seq;
CREATE TABLE public.delivery_protocols (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE RESTRICT,
  client_name text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issuing', 'issued')),
  number text UNIQUE,
  document_date date NOT NULL DEFAULT (now() AT TIME ZONE 'Europe/Sofia')::date,
  prepared_by_name text NOT NULL DEFAULT '',
  prepared_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  company_snapshot jsonb,
  client_snapshot jsonb,
  pdf_path text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  issued_at timestamptz,
  CHECK ((status = 'draft' AND number IS NULL AND pdf_path IS NULL)
    OR (status = 'issuing' AND number IS NOT NULL AND pdf_path IS NULL)
    OR (status = 'issued' AND number IS NOT NULL AND pdf_path IS NOT NULL AND issued_at IS NOT NULL))
);
CREATE UNIQUE INDEX delivery_protocols_one_draft_per_client
  ON public.delivery_protocols (client_id) WHERE status = 'draft';
CREATE INDEX delivery_protocols_history_idx
  ON public.delivery_protocols (client_id, document_date DESC, id) WHERE status <> 'draft';

CREATE TABLE public.delivery_protocol_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  protocol_id uuid NOT NULL REFERENCES public.delivery_protocols(id) ON DELETE RESTRICT,
  job_id uuid NOT NULL REFERENCES public.jobs(id) ON DELETE RESTRICT,
  job_update_id uuid NOT NULL UNIQUE REFERENCES public.job_updates(id) ON DELETE CASCADE,
  job_name text NOT NULL,
  purchase_order text,
  quantity integer NOT NULL CHECK (quantity > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_protocol_items_protocol_idx ON public.delivery_protocol_items (protocol_id);
CREATE INDEX delivery_protocol_items_job_idx ON public.delivery_protocol_items (job_id);
ALTER TABLE public.job_updates ADD COLUMN delivery_request_id uuid UNIQUE;

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_protocols ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_protocol_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY company_settings_read_staff ON public.company_settings
  FOR SELECT TO authenticated USING (public.is_staff_user());
CREATE POLICY company_settings_update_staff ON public.company_settings
  FOR UPDATE TO authenticated USING (public.is_staff_user()) WITH CHECK (public.is_staff_user());
CREATE POLICY delivery_protocols_read_staff ON public.delivery_protocols
  FOR SELECT TO authenticated USING (public.is_staff_user());
CREATE POLICY delivery_protocol_items_read_staff ON public.delivery_protocol_items
  FOR SELECT TO authenticated USING (public.is_staff_user());
GRANT SELECT, UPDATE ON public.company_settings TO authenticated;
GRANT SELECT ON public.delivery_protocols, public.delivery_protocol_items TO authenticated;
GRANT ALL ON public.company_settings, public.delivery_protocols, public.delivery_protocol_items TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.delivery_protocol_number_seq TO service_role;

-- Every writer takes locks in job -> client -> protocol order. Issuing only
-- takes client -> protocol locks, so a racing delivery belongs wholly to the
-- frozen protocol or wholly to the next draft.
CREATE FUNCTION public.guard_protocol_history_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job public.jobs%ROWTYPE;
  v_job_id uuid;
  v_protocol_status text;
  v_change integer;
  v_total bigint;
BEGIN
  v_job_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.job_id ELSE NEW.job_id END;
  IF TG_OP = 'UPDATE' AND (NEW.job_id IS DISTINCT FROM OLD.job_id
      OR NEW.update_type IS DISTINCT FROM OLD.update_type) THEN
    RAISE EXCEPTION 'history_identity_locked';
  END IF;
  SELECT * INTO v_job FROM public.jobs WHERE id = v_job_id FOR UPDATE;
  -- A legacy, undocumented job may be removed together with its history.
  IF NOT FOUND AND TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'job_not_found'; END IF;

  IF (CASE WHEN TG_OP = 'DELETE' THEN OLD.update_type ELSE NEW.update_type END) = 'delivery' THEN
    IF v_job.client_id IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('delivery-client:' || v_job.client_id::text, 0));
    END IF;
    IF TG_OP <> 'INSERT' THEN
      SELECT p.status INTO v_protocol_status
      FROM public.delivery_protocols p
      JOIN public.delivery_protocol_items i ON i.protocol_id = p.id
      WHERE i.job_update_id = OLD.id FOR UPDATE OF p;
      IF FOUND AND v_protocol_status <> 'draft' THEN
        RAISE EXCEPTION 'protocol_delivery_locked';
      END IF;
    ELSIF v_job.client_id IS NULL THEN
      RAISE EXCEPTION 'delivery_client_required';
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.delta <= 0 THEN
      RAISE EXCEPTION 'invalid_delivery_quantity';
    END IF;
    v_change := CASE WHEN TG_OP = 'DELETE' THEN -OLD.delta
      WHEN TG_OP = 'UPDATE' THEN NEW.delta - OLD.delta ELSE NEW.delta END;
    IF v_job.delivered + v_change > v_job.parts_produced + COALESCE(v_job.parts_overproduced, 0) THEN
      RAISE EXCEPTION 'delivered_exceeds_produced';
    END IF;
    IF v_job.delivered + v_change < 0 THEN RAISE EXCEPTION 'invalid_delivery_quantity'; END IF;
  ELSIF TG_OP <> 'INSERT' AND OLD.update_type = 'production' THEN
    SELECT COALESCE(sum(delta), 0) - OLD.delta
      + CASE WHEN TG_OP = 'UPDATE' THEN NEW.delta ELSE 0 END INTO v_total
    FROM public.job_updates WHERE job_id = v_job_id AND update_type = 'production';
    IF v_total < v_job.delivered THEN RAISE EXCEPTION 'production_below_delivered'; END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION public.sync_delivery_protocol_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job public.jobs%ROWTYPE;
  v_protocol_id uuid;
  v_change integer;
BEGIN
  IF (CASE WHEN TG_OP = 'DELETE' THEN OLD.update_type ELSE NEW.update_type END) <> 'delivery' THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_job FROM public.jobs
    WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.job_id ELSE NEW.job_id END;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.delivery_protocols (client_id, client_name)
      SELECT c.id, c.company_name FROM public.clients c WHERE c.id = v_job.client_id
      ON CONFLICT (client_id) WHERE status = 'draft' DO NOTHING;
    SELECT id INTO STRICT v_protocol_id FROM public.delivery_protocols
      WHERE client_id = v_job.client_id AND status = 'draft';
    INSERT INTO public.delivery_protocol_items
      (protocol_id, job_id, job_update_id, job_name, purchase_order, quantity)
      VALUES (v_protocol_id, v_job.id, NEW.id, v_job.name, v_job.purchase_order, NEW.delta);
  ELSIF TG_OP = 'UPDATE' THEN
    -- Editing pre-feature history does not silently backfill old deliveries.
    UPDATE public.delivery_protocol_items SET quantity = NEW.delta
      WHERE job_update_id = NEW.id RETURNING protocol_id INTO v_protocol_id;
  END IF;
  v_change := CASE WHEN TG_OP = 'DELETE' THEN -OLD.delta
    WHEN TG_OP = 'UPDATE' THEN NEW.delta - OLD.delta ELSE NEW.delta END;
  UPDATE public.jobs SET delivered = delivered + v_change, updated_at = now() WHERE id = v_job.id;
  UPDATE public.delivery_protocols SET updated_at = now()
    WHERE client_id = v_job.client_id AND status = 'draft';
  RETURN NULL;
END;
$$;
CREATE TRIGGER protocol_history_guard BEFORE INSERT OR UPDATE OR DELETE ON public.job_updates
  FOR EACH ROW EXECUTE FUNCTION public.guard_protocol_history_change();
CREATE TRIGGER protocol_delivery_sync AFTER INSERT OR UPDATE OR DELETE ON public.job_updates
  FOR EACH ROW EXECUTE FUNCTION public.sync_delivery_protocol_event();

CREATE FUNCTION public.guard_protocol_job_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.client_id IS DISTINCT FROM OLD.client_id THEN
    IF EXISTS (SELECT 1 FROM public.delivery_protocol_items WHERE job_id = OLD.id) THEN
      RAISE EXCEPTION 'protocol_job_locked';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.parts_produced + COALESCE(NEW.parts_overproduced, 0) < GREATEST(NEW.delivered, OLD.delivered) THEN
      RAISE EXCEPTION 'production_below_delivered';
    END IF;
    IF NEW.delivered < (SELECT COALESCE(sum(quantity), 0) FROM public.delivery_protocol_items WHERE job_id = NEW.id) THEN
      RAISE EXCEPTION 'protocol_delivery_locked';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER protocol_job_guard BEFORE UPDATE OR DELETE ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.guard_protocol_job_change();

CREATE FUNCTION public.sync_protocol_job_labels() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name OR NEW.purchase_order IS DISTINCT FROM OLD.purchase_order THEN
    IF NEW.client_id IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('delivery-client:' || NEW.client_id::text, 0));
    END IF;
    UPDATE public.delivery_protocol_items i SET job_name = NEW.name, purchase_order = NEW.purchase_order
      FROM public.delivery_protocols p
      WHERE i.job_id = NEW.id AND p.id = i.protocol_id AND p.status = 'draft';
    UPDATE public.delivery_protocols SET updated_at = now()
      WHERE client_id = NEW.client_id AND status = 'draft';
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER protocol_job_labels AFTER UPDATE ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.sync_protocol_job_labels();

CREATE FUNCTION public.guard_protocol_client_delete() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_protocols WHERE client_id = OLD.id) THEN
    RAISE EXCEPTION 'protocol_client_locked';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER protocol_client_guard BEFORE DELETE ON public.clients
  FOR EACH ROW EXECUTE FUNCTION public.guard_protocol_client_delete();

-- Replace the legacy four-argument RPC with a backwards-compatible optional
-- idempotency key. Caller identity and event time come from the server.
DROP FUNCTION IF EXISTS public.add_delivery(uuid, integer, uuid, timestamptz);
CREATE FUNCTION public.add_delivery(
  p_job_id uuid, p_delta integer, p_updated_by uuid DEFAULT NULL,
  p_created_at timestamptz DEFAULT now(), p_request_id uuid DEFAULT NULL
) RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_entry public.job_updates%ROWTYPE;
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  IF p_delta IS NULL OR p_delta <= 0 THEN RAISE EXCEPTION 'invalid_delivery_quantity'; END IF;
  PERFORM 1 FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'job_not_found'; END IF;
  IF p_request_id IS NOT NULL THEN
    SELECT * INTO v_entry FROM public.job_updates WHERE delivery_request_id = p_request_id;
    IF FOUND THEN
      IF v_entry.job_id <> p_job_id OR v_entry.delta <> p_delta OR v_entry.updated_by IS DISTINCT FROM auth.uid() THEN
        RAISE EXCEPTION 'delivery_request_conflict';
      END IF;
      RETURN row_to_json(v_entry);
    END IF;
  END IF;
  INSERT INTO public.job_updates (job_id, delta, update_type, updated_by, created_at, delivery_request_id)
    VALUES (p_job_id, p_delta, 'delivery', auth.uid(), now(), p_request_id) RETURNING * INTO v_entry;
  RETURN row_to_json(v_entry);
END;
$$;

-- History corrections must roll back together with totals and draft items.
CREATE FUNCTION public.mutate_job_history(
  p_job_id uuid, p_history_id uuid, p_action text, p_delta integer DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_job public.jobs%ROWTYPE; v_type text; v_total bigint;
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  IF p_action NOT IN ('update', 'delete') OR p_action IS NULL THEN RAISE EXCEPTION 'invalid_history_action'; END IF;
  IF p_action = 'update' AND (p_delta IS NULL OR p_delta <= 0) THEN RAISE EXCEPTION 'invalid_delivery_quantity'; END IF;
  SELECT * INTO v_job FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'job_not_found'; END IF;
  SELECT update_type INTO v_type FROM public.job_updates WHERE id = p_history_id AND job_id = p_job_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'history_not_found'; END IF;
  IF p_action = 'delete' THEN
    DELETE FROM public.job_updates WHERE id = p_history_id;
  ELSE
    UPDATE public.job_updates SET delta = p_delta WHERE id = p_history_id;
  END IF;
  IF v_type = 'production' THEN
    SELECT COALESCE(sum(delta), 0) INTO v_total FROM public.job_updates
      WHERE job_id = p_job_id AND update_type = 'production';
    UPDATE public.jobs SET parts_produced = LEAST(parts_needed, v_total),
      parts_overproduced = GREATEST(0, v_total - parts_needed),
      status = CASE WHEN archived THEN 'archived' WHEN v_total >= parts_needed THEN 'completed' ELSE 'active' END,
      updated_at = now() WHERE id = p_job_id;
  ELSIF v_type = 'failed_production' THEN
    SELECT COALESCE(sum(delta), 0) INTO v_total FROM public.job_updates
      WHERE job_id = p_job_id AND update_type = 'failed_production';
    UPDATE public.jobs SET parts_failed = v_total, updated_at = now() WHERE id = p_job_id;
  END IF;
END;
$$;

CREATE FUNCTION public.get_delivery_protocol(p_protocol_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_result jsonb;
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  SELECT to_jsonb(p) || jsonb_build_object('items', COALESCE((
    SELECT jsonb_agg(to_jsonb(i) ORDER BY i.created_at, i.id)
    FROM public.delivery_protocol_items i WHERE i.protocol_id = p.id
  ), '[]'::jsonb)) INTO v_result FROM public.delivery_protocols p WHERE p.id = p_protocol_id;
  IF v_result IS NULL THEN RAISE EXCEPTION 'protocol_not_found'; END IF;
  RETURN v_result;
END;
$$;

CREATE FUNCTION public.get_delivery_protocol_drafts() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  RETURN COALESCE((SELECT jsonb_agg(to_jsonb(d)) FROM (
    SELECT p.id, p.client_id, p.client_name, p.updated_at,
      count(DISTINCT i.job_id)::integer AS item_count, COALESCE(sum(i.quantity), 0) AS total_quantity
    FROM public.delivery_protocols p LEFT JOIN public.delivery_protocol_items i ON i.protocol_id = p.id
    WHERE p.status = 'draft' GROUP BY p.id
  ) d), '[]'::jsonb);
END;
$$;

CREATE FUNCTION public.begin_delivery_protocol_issue(
  p_protocol_id uuid, p_prepared_by_name text, p_document_date date
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_protocol public.delivery_protocols%ROWTYPE; v_client_id uuid;
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  SELECT client_id INTO v_client_id FROM public.delivery_protocols WHERE id = p_protocol_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'protocol_not_found'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('delivery-client:' || v_client_id::text, 0));
  SELECT * INTO v_protocol FROM public.delivery_protocols WHERE id = p_protocol_id FOR UPDATE;
  IF v_protocol.status <> 'draft' THEN RETURN public.get_delivery_protocol(p_protocol_id); END IF;
  IF NULLIF(trim(p_prepared_by_name), '') IS NULL OR length(p_prepared_by_name) > 150 OR p_document_date IS NULL THEN
    RAISE EXCEPTION 'protocol_details_required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_protocol_items WHERE protocol_id = p_protocol_id) THEN
    RAISE EXCEPTION 'protocol_empty';
  END IF;
  UPDATE public.delivery_protocol_items i SET job_name = j.name, purchase_order = j.purchase_order
    FROM public.jobs j WHERE i.protocol_id = p_protocol_id AND j.id = i.job_id;
  UPDATE public.delivery_protocols SET
    status = 'issuing',
    number = 'PPP-' || lpad(nextval('public.delivery_protocol_number_seq')::text, 8, '0'),
    prepared_by_name = trim(p_prepared_by_name), prepared_by = auth.uid(), document_date = p_document_date,
    client_name = (SELECT company_name FROM public.clients WHERE id = v_client_id),
    client_snapshot = (SELECT jsonb_build_object('company_name', company_name, 'username', username)
      FROM public.clients WHERE id = v_client_id),
    company_snapshot = (SELECT to_jsonb(c) - 'id' - 'updated_at' FROM public.company_settings c WHERE id),
    updated_at = now()
  WHERE id = p_protocol_id;
  RETURN public.get_delivery_protocol(p_protocol_id);
END;
$$;

CREATE FUNCTION public.complete_delivery_protocol_issue(p_protocol_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF auth.role() IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION 'staff_only'; END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'delivery-protocols'
    AND name = p_protocol_id::text || '.pdf') THEN RAISE EXCEPTION 'protocol_pdf_missing'; END IF;
  UPDATE public.delivery_protocols SET status = 'issued', pdf_path = id::text || '.pdf',
    issued_at = now(), updated_at = now() WHERE id = p_protocol_id AND status = 'issuing';
END;
$$;

CREATE FUNCTION public.list_delivery_protocols(
  p_client_id uuid DEFAULT NULL, p_query text DEFAULT '', p_from date DEFAULT NULL,
  p_to date DEFAULT NULL, p_limit integer DEFAULT 25, p_offset integer DEFAULT 0
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_result jsonb;
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  WITH matched AS (
    SELECT p.* FROM public.delivery_protocols p
    WHERE p.status <> 'draft' AND (p_client_id IS NULL OR p.client_id = p_client_id)
      AND (p_from IS NULL OR p.document_date >= p_from) AND (p_to IS NULL OR p.document_date <= p_to)
      AND (COALESCE(trim(p_query), '') = '' OR strpos(lower(p.client_name), lower(trim(p_query))) > 0
        OR strpos(lower(p.number), lower(trim(p_query))) > 0
        OR EXISTS (SELECT 1 FROM public.delivery_protocol_items i WHERE i.protocol_id = p.id
          AND (strpos(lower(i.job_name), lower(trim(p_query))) > 0
            OR strpos(lower(COALESCE(i.purchase_order, '')), lower(trim(p_query))) > 0)))
  ), page AS (
    SELECT m.id, m.client_id, m.client_name, m.number, m.status, m.document_date, m.prepared_by_name,
      m.issued_at, m.created_at,
      (SELECT count(DISTINCT i.job_id)::integer FROM public.delivery_protocol_items i WHERE i.protocol_id = m.id) AS item_count,
      (SELECT COALESCE(sum(i.quantity), 0) FROM public.delivery_protocol_items i WHERE i.protocol_id = m.id) AS total_quantity
    FROM matched m ORDER BY lower(m.client_name), m.client_id, m.document_date DESC, m.created_at DESC, m.id
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  ) SELECT jsonb_build_object('rows', COALESCE((SELECT jsonb_agg(to_jsonb(page)) FROM page), '[]'::jsonb),
    'total', (SELECT count(*) FROM matched)) INTO v_result;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_protocol_history_change(), public.sync_delivery_protocol_event(),
  public.guard_protocol_job_change(), public.sync_protocol_job_labels(), public.guard_protocol_client_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.add_delivery(uuid, integer, uuid, timestamptz, uuid),
  public.mutate_job_history(uuid, uuid, text, integer), public.get_delivery_protocol(uuid),
  public.get_delivery_protocol_drafts(), public.begin_delivery_protocol_issue(uuid, text, date),
  public.list_delivery_protocols(uuid, text, date, date, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_delivery(uuid, integer, uuid, timestamptz, uuid),
  public.mutate_job_history(uuid, uuid, text, integer), public.get_delivery_protocol(uuid),
  public.get_delivery_protocol_drafts(), public.begin_delivery_protocol_issue(uuid, text, date),
  public.list_delivery_protocols(uuid, text, date, date, integer, integer) TO authenticated;
REVOKE ALL ON FUNCTION public.complete_delivery_protocol_issue(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_delivery_protocol_issue(uuid) TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('delivery-protocols', 'delivery-protocols', false, 20971520, ARRAY['application/pdf']),
  ('delivery-protocol-assets', 'delivery-protocol-assets', false, 5242880, ARRAY['image/png', 'image/jpeg'])
ON CONFLICT (id) DO NOTHING;
CREATE POLICY delivery_protocol_files_read_staff ON storage.objects
  FOR SELECT TO authenticated USING (bucket_id IN ('delivery-protocols', 'delivery-protocol-assets') AND public.is_staff_user());

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.delivery_protocols;
    ALTER PUBLICATION supabase_realtime ADD TABLE public.delivery_protocol_items;
  END IF;
END $$;

COMMIT;
