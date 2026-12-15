BEGIN;

-- Keep the original request arguments and event ID after history is edited or deleted.
CREATE TABLE public.delivery_requests (
  request_id uuid PRIMARY KEY,
  job_update_id uuid NOT NULL,
  job_id uuid NOT NULL,
  delta integer NOT NULL,
  updated_by uuid
);
ALTER TABLE public.delivery_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.delivery_requests FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.record_delivery_request() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.delivery_requests (request_id, job_update_id, job_id, delta, updated_by)
    VALUES (NEW.delivery_request_id, NEW.id, NEW.job_id, NEW.delta, NEW.updated_by);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.record_delivery_request() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER delivery_request_insert AFTER INSERT ON public.job_updates
  FOR EACH ROW WHEN (NEW.delivery_request_id IS NOT NULL)
  EXECUTE FUNCTION public.record_delivery_request();

INSERT INTO public.delivery_requests (request_id, job_update_id, job_id, delta, updated_by)
  SELECT delivery_request_id, id, job_id, delta, updated_by FROM public.job_updates
  WHERE delivery_request_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.add_delivery(
  p_job_id uuid, p_delta integer, p_updated_by uuid DEFAULT NULL,
  p_created_at timestamptz DEFAULT now(), p_request_id uuid DEFAULT NULL
) RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_job_id uuid;
  v_request public.delivery_requests%ROWTYPE;
  v_entry public.job_updates%ROWTYPE;
BEGIN
  IF NOT public.is_staff_user() THEN RAISE EXCEPTION 'staff_only'; END IF;
  IF p_delta IS NULL OR p_delta <= 0 THEN RAISE EXCEPTION 'invalid_delivery_quantity'; END IF;
  SELECT id INTO v_job_id FROM public.jobs WHERE id = p_job_id FOR UPDATE;
  IF p_request_id IS NOT NULL THEN
    SELECT * INTO v_request FROM public.delivery_requests WHERE request_id = p_request_id;
    IF FOUND THEN
      IF v_request.job_id IS DISTINCT FROM p_job_id OR v_request.delta <> p_delta
        OR v_request.updated_by IS DISTINCT FROM auth.uid() THEN
        RAISE EXCEPTION 'delivery_request_conflict';
      END IF;
      SELECT * INTO v_entry FROM public.job_updates WHERE id = v_request.job_update_id;
      IF NOT FOUND THEN RETURN json_build_object('deleted', true); END IF;
      RETURN row_to_json(v_entry);
    END IF;
  END IF;
  IF v_job_id IS NULL THEN RAISE EXCEPTION 'job_not_found'; END IF;
  INSERT INTO public.job_updates (job_id, delta, update_type, updated_by, created_at, delivery_request_id)
    VALUES (p_job_id, p_delta, 'delivery', auth.uid(), now(), p_request_id) RETURNING * INTO v_entry;
  RETURN row_to_json(v_entry);
END;
$$;

COMMIT;
