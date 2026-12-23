BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "Reservation" ADD CONSTRAINT "Reservation_no_blocking_overlap" EXCLUDE USING gist (
    "area" WITH =,
    "date" WITH =,
    int4range(
        left("startTime", 2)::integer * 60 + right("startTime", 2)::integer,
        left("endTime", 2)::integer * 60 + right("endTime", 2)::integer,
        '[)'
    ) WITH &&
) WHERE ("status" IN ('pending', 'confirmed'));

COMMIT;
