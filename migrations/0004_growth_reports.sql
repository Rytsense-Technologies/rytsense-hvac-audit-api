-- 0004: HVAC Growth Audit Report. Additive and backward-compatible: new nullable columns and
-- one new table. No existing row or column is changed.
--
-- Why a new table: `reports` holds exactly one instant_preview and one reviewed row per audit
-- and is overwritten in place, so it cannot keep the history of generated PDFs, their retry
-- state or the file. growth_reports keeps one row per generated version.

-- ---------------------------------------------------------------- audits
-- What the crawler saw on the prospect's own website (services, locations, calls to action).
ALTER TABLE audits
  ADD COLUMN IF NOT EXISTS website_profile jsonb
    CHECK (website_profile IS NULL OR jsonb_typeof(website_profile) = 'object');

-- ---------------------------------------------------------------- rivals
ALTER TABLE rivals
  ADD COLUMN IF NOT EXISTS website text CHECK (website IS NULL OR length(website) <= 2048),
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS primary_type text;

-- ---------------------------------------------------------------- growth_reports
CREATE TABLE growth_reports (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id            uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  version             integer NOT NULL CHECK (version >= 1),
  status              text NOT NULL DEFAULT 'generating' CHECK (status IN ('generating', 'ready', 'failed')),
  -- Fingerprint of the audit data this version was built from: the same completed audit is
  -- not generated twice unless a regeneration is requested.
  inputs_hash         text NOT NULL CHECK (inputs_hash ~ '^[0-9a-f]{64}$'),
  requested_by        text NOT NULL DEFAULT 'system',
  overall_score       smallint CHECK (overall_score BETWEEN 0 AND 100),
  local_search_score  smallint CHECK (local_search_score BETWEEN 0 AND 100),
  website_score       smallint CHECK (website_score BETWEEN 0 AND 100),
  checks_completed    smallint NOT NULL DEFAULT 0 CHECK (checks_completed >= 0),
  checks_not_checked  smallint NOT NULL DEFAULT 0 CHECK (checks_not_checked >= 0),
  checks_applicable   smallint NOT NULL DEFAULT 0 CHECK (checks_applicable >= 0),
  findings            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(findings) = 'array'),
  competitors         jsonb CHECK (competitors IS NULL OR jsonb_typeof(competitors) = 'object'),
  opportunities       jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(opportunities) = 'array'),
  action_plan         jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(action_plan) = 'array'),
  -- The remaining report content (business, scores, notices). NULL once the content is purged.
  report              jsonb CHECK (report IS NULL OR jsonb_typeof(report) = 'object'),
  pdf_status          text NOT NULL DEFAULT 'pending' CHECK (pdf_status IN ('pending', 'ready', 'failed', 'purged')),
  pdf_attempts        smallint NOT NULL DEFAULT 0 CHECK (pdf_attempts >= 0),
  -- Stored in PostgreSQL because the Render disk is ephemeral and no object store is used.
  pdf                 bytea,
  pdf_filename        text,
  pdf_sha256          text CHECK (pdf_sha256 IS NULL OR pdf_sha256 ~ '^[0-9a-f]{64}$'),
  pdf_bytes           integer CHECK (pdf_bytes IS NULL OR pdf_bytes > 0),
  last_error          text CHECK (last_error IS NULL OR length(last_error) <= 2000),
  generated_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT growth_reports_audit_version_key UNIQUE (audit_id, version),
  CONSTRAINT growth_reports_counts CHECK (checks_completed + checks_not_checked = checks_applicable),
  CONSTRAINT growth_reports_pdf_ready CHECK (pdf_status <> 'ready' OR (pdf IS NOT NULL AND pdf_filename IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_bytes IS NOT NULL))
);
CREATE TRIGGER growth_reports_set_updated_at BEFORE UPDATE ON growth_reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();
