-- Harden engine invariants without rewriting previously approved migration files.
BEGIN;

-- Keep the database-level staff permission boundary identical to the application allowlist.
CREATE OR REPLACE FUNCTION public.project_staff_permissions_are_valid(value JSONB)
RETURNS BOOLEAN
LANGUAGE SQL
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN jsonb_typeof(value) <> 'array' THEN FALSE
    WHEN jsonb_array_length(value) NOT BETWEEN 1 AND 7 THEN FALSE
    ELSE
      NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(value) AS permission(item)
        WHERE jsonb_typeof(permission.item) <> 'string'
          OR permission.item #>> '{}' NOT IN (
            'support.reply',
            'services.manage',
            'booking.manage',
            'restaurant.manage',
            'store.manage',
            'topups.manage',
            'payments.manage'
          )
      )
      AND (
        SELECT COUNT(*) = COUNT(DISTINCT permission.item)
        FROM jsonb_array_elements(value) AS permission(item)
      )
  END;
$$;

ALTER TABLE project_staff
  DROP CONSTRAINT IF EXISTS project_staff_permissions_check,
  DROP CONSTRAINT IF EXISTS project_staff_permissions_check_v2,
  DROP CONSTRAINT IF EXISTS project_staff_permissions_check_v3;

ALTER TABLE project_staff
  ADD CONSTRAINT project_staff_permissions_check_v4
  CHECK (public.project_staff_permissions_are_valid(permissions));

-- A plain ownership FK is insufficient: payment intents must point only to
-- product-engine records whose discriminator is exactly payments/payment.
CREATE UNIQUE INDEX IF NOT EXISTS product_engine_records_typed_owner_uq
  ON product_engine_records(id, project_id, client_id, product_key, record_type);

ALTER TABLE manual_payment_intents
  ADD COLUMN IF NOT EXISTS payment_product_key TEXT NOT NULL DEFAULT 'payments',
  ADD COLUMN IF NOT EXISTS payment_record_type TEXT NOT NULL DEFAULT 'payment';

ALTER TABLE manual_payment_intents
  DROP CONSTRAINT IF EXISTS manual_payment_intents_request_owner_fk,
  ADD CONSTRAINT manual_payment_intents_discriminator_check
    CHECK (payment_product_key = 'payments' AND payment_record_type = 'payment'),
  ADD CONSTRAINT manual_payment_intents_request_owner_fk
    FOREIGN KEY (
      payment_record_id, project_id, client_id,
      payment_product_key, payment_record_type
    )
    REFERENCES product_engine_records(
      id, project_id, client_id, product_key, record_type
    ) ON DELETE CASCADE;

-- Align the service executor ID with the BIGINT representation used by
-- product_engine_records, project_staff, top-ups, and manual payments.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM service_work_items
    WHERE updated_by_telegram_user_id IS NOT NULL
      AND CASE
        WHEN btrim(updated_by_telegram_user_id) ~ '^[0-9]+$'
          THEN btrim(updated_by_telegram_user_id)::numeric > 9223372036854775807
        ELSE TRUE
      END
  ) THEN
    RAISE EXCEPTION
      'Cannot normalize service_work_items.updated_by_telegram_user_id: existing value is not a positive BIGINT-compatible Telegram ID';
  END IF;
END
$$;

ALTER TABLE service_work_items
  ALTER COLUMN updated_by_telegram_user_id TYPE BIGINT
    USING NULLIF(btrim(updated_by_telegram_user_id), '')::BIGINT;

ALTER TABLE service_work_items
  ADD CONSTRAINT service_work_items_updated_by_telegram_user_id_check
  CHECK (updated_by_telegram_user_id IS NULL OR updated_by_telegram_user_id > 0);

COMMIT;
