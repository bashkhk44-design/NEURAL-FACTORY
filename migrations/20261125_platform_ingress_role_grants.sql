-- Least-privilege access for the Cloudflare platform webhook ingress.
-- The edge Worker only inserts/deduplicates Master and Intake updates.
-- It does not claim, process, or delete inbox rows; Node workers own dispatch.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname = 'boss_cf_queue_staging'
  ) THEN
    GRANT SELECT, INSERT, UPDATE
      ON TABLE public.platform_bot_inbound_updates
      TO boss_cf_queue_staging;

    GRANT USAGE
      ON SEQUENCE public.platform_bot_inbound_updates_id_seq
      TO boss_cf_queue_staging;
  END IF;
END
$$;

COMMIT;
