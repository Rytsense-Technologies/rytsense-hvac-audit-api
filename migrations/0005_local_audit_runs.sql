-- 0005: audit runs for the /hvac/free-hvac-audit/ page. The visitor picks a business, the audit
-- runs first and the contact form comes last, so an audit can exist before its lead.
-- Additive and backward-compatible: two NOT NULL rules are relaxed (and kept for the form flow
-- by a new constraint), new nullable columns and two new tables. No existing row changes.

-- ---------------------------------------------------------------- leads
-- A business without a website can be audited. The older form still requires one.
ALTER TABLE leads ALTER COLUMN website DROP NOT NULL;

-- ---------------------------------------------------------------- audits
ALTER TABLE audits ALTER COLUMN lead_id DROP NOT NULL;
ALTER TABLE audits ALTER COLUMN website DROP NOT NULL;
ALTER TABLE audits
  -- 'form' = the original form (lead first). 'run' = audit first, lead saved on unlock.
  ADD COLUMN IF NOT EXISTS flow text NOT NULL DEFAULT 'form' CHECK (flow IN ('form', 'run')),
  -- Only the hash of the run token is stored, like every other token.
  ADD COLUMN IF NOT EXISTS run_token_hash text CHECK (run_token_hash IS NULL OR run_token_hash ~ '^[0-9a-f]{64}$'),
  -- What the visitor typed when no Google listing was picked. business_name stays Google's name.
  ADD COLUMN IF NOT EXISTS submitted_name text CHECK (submitted_name IS NULL OR length(submitted_name) BETWEEN 1 AND 200),
  ADD COLUMN IF NOT EXISTS submitted_city text CHECK (submitted_city IS NULL OR length(submitted_city) BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS keywords text[] NOT NULL DEFAULT '{}' CHECK (cardinality(keywords) <= 3),
  -- {"latitude": n, "longitude": n}, same shape as gbp_location.
  ADD COLUMN IF NOT EXISTS scan_center jsonb CHECK (scan_center IS NULL OR jsonb_typeof(scan_center) = 'object'),
  ADD COLUMN IF NOT EXISTS area_miles numeric(3, 1) CHECK (area_miles IS NULL OR area_miles BETWEEN 1 AND 20),
  ADD COLUMN IF NOT EXISTS service_area_business boolean,
  ADD COLUMN IF NOT EXISTS gbp_maps_url text,
  ADD COLUMN IF NOT EXISTS unlocked_at timestamptz;

ALTER TABLE audits ADD CONSTRAINT audits_run_token_hash_key UNIQUE (run_token_hash);
ALTER TABLE audits ADD CONSTRAINT audits_form_is_complete CHECK (flow = 'run' OR (lead_id IS NOT NULL AND website IS NOT NULL));
ALTER TABLE audits ADD CONSTRAINT audits_run_is_complete CHECK (flow = 'form' OR (run_token_hash IS NOT NULL AND area_miles IS NOT NULL AND cardinality(keywords) >= 1));
CREATE INDEX audits_waiting_for_lead_idx ON audits (created_at) WHERE lead_id IS NULL;

-- ---------------------------------------------------------------- rivals
ALTER TABLE rivals
  ADD COLUMN IF NOT EXISTS location jsonb CHECK (location IS NULL OR jsonb_typeof(location) = 'object');

-- ---------------------------------------------------------------- Google Maps grid
-- One row per point of the 7 x 7 grid and keyword. row_no 1 = north, col_no 1 = west.
-- rank is the position of the audited business in the first 20 results; 21 = not among them.
-- top3: [{"placeId","name","rating","reviewCount","location"}], best first.
CREATE TABLE grid_points (
  audit_id   uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  keyword_no smallint NOT NULL CHECK (keyword_no BETWEEN 1 AND 3),
  keyword    text NOT NULL CHECK (keyword <> ''),
  row_no     smallint NOT NULL CHECK (row_no BETWEEN 1 AND 7),
  col_no     smallint NOT NULL CHECK (col_no BETWEEN 1 AND 7),
  lat        double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  rank       smallint NOT NULL CHECK (rank BETWEEN 1 AND 21),
  top3       jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(top3) = 'array'),
  -- When Google was asked. A reused point keeps the time of the original search.
  scanned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, keyword_no, row_no, col_no)
);

-- One row per keyword grid sent to Google (49 paid searches). Counted against the daily cap, so
-- it outlives a purged audit. A reused grid makes no searches and gets no row.
CREATE TABLE grid_scans (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_id   uuid REFERENCES audits (id) ON DELETE SET NULL,
  keyword_no smallint NOT NULL CHECK (keyword_no BETWEEN 1 AND 3),
  started_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (audit_id, keyword_no)
);
CREATE INDEX grid_scans_started_at_idx ON grid_scans (started_at);
-- Finds a recent grid of the same business and keyword to reuse.
CREATE INDEX audits_place_id_idx ON audits (place_id, created_at DESC) WHERE place_id IS NOT NULL;
