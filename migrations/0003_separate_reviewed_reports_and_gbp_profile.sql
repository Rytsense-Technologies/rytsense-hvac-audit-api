-- 0003: Separate instant_preview and reviewed reports per audit, add full GBP profile
-- fields and collection diagnostics to audits. Additive and backward-compatible.

-- ---------------------------------------------------------------- reports
-- Allow one instant_preview row AND one reviewed row per audit_id.
ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_audit_id_key;
ALTER TABLE reports ADD CONSTRAINT reports_audit_id_kind_key UNIQUE (audit_id, kind);

-- ---------------------------------------------------------------- audits (GBP + diagnostics)
ALTER TABLE audits
  ADD COLUMN IF NOT EXISTS gbp_address text,
  ADD COLUMN IF NOT EXISTS gbp_phone text,
  ADD COLUMN IF NOT EXISTS gbp_website text,
  ADD COLUMN IF NOT EXISTS gbp_rating numeric(2, 1) CHECK (gbp_rating IS NULL OR gbp_rating BETWEEN 1.0 AND 5.0),
  ADD COLUMN IF NOT EXISTS gbp_review_count integer CHECK (gbp_review_count IS NULL OR gbp_review_count >= 0),
  ADD COLUMN IF NOT EXISTS gbp_primary_type text,
  ADD COLUMN IF NOT EXISTS gbp_types text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS gbp_opening_hours jsonb,
  ADD COLUMN IF NOT EXISTS gbp_location jsonb,
  ADD COLUMN IF NOT EXISTS collection_diagnostics jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(collection_diagnostics) = 'object');
