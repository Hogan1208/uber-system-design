-- Trips with a version column for optimistic concurrency, plus a transactional outbox.
CREATE TABLE IF NOT EXISTS trips (
  id               text PRIMARY KEY,
  rider_id         text NOT NULL,
  driver_id        text,
  state            text NOT NULL,
  version          integer NOT NULL DEFAULT 1,
  pickup_lat       double precision,
  pickup_lng       double precision,
  dropoff_lat      double precision,
  dropoff_lng      double precision,
  fare             numeric(10, 2),
  idempotency_key  text UNIQUE,          -- backstop if the Redis idempotency key were lost
  served_by        text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS outbox (
  id          bigserial PRIMARY KEY,
  trip_id     text NOT NULL,
  type        text NOT NULL,
  payload     jsonb,
  published   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (id) WHERE NOT published;
CREATE INDEX IF NOT EXISTS outbox_trip ON outbox (trip_id);
