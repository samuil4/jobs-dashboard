BEGIN;

ALTER TABLE public.company_settings
  ADD COLUMN legal_representative text NOT NULL DEFAULT '';

-- Issuance snapshots these settings. Existing protocol snapshots and PDFs
-- keep the details recorded when they were issued.
INSERT INTO public.company_settings (
  id, company_name, registration_number, vat_number, legal_representative, logo_path
) VALUES (
  true, 'ЕКСПЕРИФАЙ ООД', '205334739', 'BG205334739',
  'Самуил Асенов Господинов', 'bundled:experify-purple-v1'
)
ON CONFLICT (id) DO UPDATE SET
  company_name = EXCLUDED.company_name,
  registration_number = EXCLUDED.registration_number,
  vat_number = EXCLUDED.vat_number,
  legal_representative = EXCLUDED.legal_representative,
  logo_path = EXCLUDED.logo_path,
  updated_at = now();

COMMIT;
