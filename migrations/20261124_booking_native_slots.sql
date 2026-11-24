-- Tenant-scoped native booking services, slots, and idempotent reservations.
BEGIN;

CREATE TABLE IF NOT EXISTS booking_services (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  service_code TEXT NOT NULL CHECK (service_code ~ '^[A-Za-z0-9_-]{1,100}$'),
  title TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 5 AND 1440),
  price_minor BIGINT NOT NULL CHECK (price_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT booking_services_project_code_uq UNIQUE (project_id, service_code),
  CONSTRAINT booking_services_id_owner_uq UNIQUE (id, project_id, client_id),
  CONSTRAINT booking_services_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS booking_slots (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  service_id BIGINT NOT NULL,
  slot_code TEXT NOT NULL CHECK (slot_code ~ '^[A-Za-z0-9._:-]{1,160}$'),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor BETWEEN 0 AND 9007199254740991),
  currency TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT booking_slots_valid_window CHECK (ends_at > starts_at),
  CONSTRAINT booking_slots_project_code_uq UNIQUE (project_id, slot_code),
  CONSTRAINT booking_slots_id_owner_uq UNIQUE (id, project_id, client_id),
  CONSTRAINT booking_slots_service_owner_fk
    FOREIGN KEY (service_id, project_id, client_id)
    REFERENCES booking_services(id, project_id, client_id) ON DELETE CASCADE,
  CONSTRAINT booking_slots_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS booking_slots_availability_idx
  ON booking_slots(project_id, client_id, service_id, starts_at)
  WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS booking_reservations (
  id BIGSERIAL PRIMARY KEY,
  project_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  slot_id BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_-]{8,120}$'),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  hold_reference TEXT NOT NULL CHECK (length(hold_reference) BETWEEN 1 AND 160),
  booking_reference TEXT,
  status TEXT NOT NULL CHECK (status IN ('held','confirmed','cancelled','expired')),
  hold_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT booking_reservations_project_idempotency_uq UNIQUE (project_id, idempotency_key),
  CONSTRAINT booking_reservations_project_hold_uq UNIQUE (project_id, hold_reference),
  CONSTRAINT booking_reservations_project_client_fk
    FOREIGN KEY (project_id, client_id)
    REFERENCES client_projects(id, client_id) ON DELETE CASCADE,
  CONSTRAINT booking_reservations_slot_owner_fk
    FOREIGN KEY (slot_id, project_id, client_id)
    REFERENCES booking_slots(id, project_id, client_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS booking_reservations_active_slot_uq
  ON booking_reservations(slot_id)
  WHERE status IN ('held','confirmed');

CREATE UNIQUE INDEX IF NOT EXISTS booking_reservations_booking_reference_uq
  ON booking_reservations(project_id, booking_reference)
  WHERE booking_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS booking_reservations_status_idx
  ON booking_reservations(project_id, client_id, status, hold_expires_at);

COMMIT;
