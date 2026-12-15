BEGIN;

-- Empty drafts have no documentary value and must not retain a client forever.
-- An item DELETE also runs for the job_updates FK cascade, after the item is gone.
CREATE FUNCTION public.remove_empty_delivery_protocol() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_client_id uuid;
BEGIN
  SELECT client_id INTO v_client_id FROM public.delivery_protocols WHERE id = OLD.protocol_id;
  IF FOUND THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('delivery-client:' || v_client_id::text, 0));
    DELETE FROM public.delivery_protocols p
      WHERE p.id = OLD.protocol_id AND p.status = 'draft'
        AND NOT EXISTS (SELECT 1 FROM public.delivery_protocol_items i WHERE i.protocol_id = p.id);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.remove_empty_delivery_protocol() FROM PUBLIC;
CREATE TRIGGER delivery_protocol_remove_empty AFTER DELETE ON public.delivery_protocol_items
  FOR EACH ROW EXECUTE FUNCTION public.remove_empty_delivery_protocol();

DELETE FROM public.delivery_protocols p WHERE p.status = 'draft'
  AND NOT EXISTS (SELECT 1 FROM public.delivery_protocol_items i WHERE i.protocol_id = p.id);

CREATE OR REPLACE FUNCTION public.guard_protocol_job_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.client_id IS DISTINCT FROM OLD.client_id THEN
    IF EXISTS (SELECT 1 FROM public.delivery_protocol_items WHERE job_id = OLD.id) THEN
      RAISE EXCEPTION 'protocol_job_locked';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Legacy discrepancies must not disable notes, archiving or incremental
    -- repairs. Reject changes that introduce or worsen a quantity shortfall.
    IF NEW.parts_produced + COALESCE(NEW.parts_overproduced, 0) < GREATEST(NEW.delivered, OLD.delivered)
      AND (NEW.parts_produced + COALESCE(NEW.parts_overproduced, 0)
        < OLD.parts_produced + COALESCE(OLD.parts_overproduced, 0)
        OR NEW.delivered > OLD.delivered) THEN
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

COMMIT;
