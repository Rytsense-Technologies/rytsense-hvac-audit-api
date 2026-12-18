-- 0002: instant website report (preview), Google Sheet lead sync, and the fields the live
-- landing page (rytsensetech.com/hvac/free-seo-audit/) collects.
-- Additive only: no existing column, constraint or row is changed.

-- ---------------------------------------------------------------- leads
ALTER TABLE leads
  -- Company name typed on the live form. leads.company stays the verified Google profile name.
  ADD COLUMN submitted_company text CHECK (submitted_company IS NULL OR length(btrim(submitted_company)) BETWEEN 1 AND 200),
  -- Optional qualifiers from the live form (business type, monthly calls, start with, software).
  ADD COLUMN qualifiers jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(qualifiers) = 'object'),
  -- When the visitor ticked the consent box (browser clock, UTC). consent_at stays the server time.
  ADD COLUMN consent_client_at timestamptz,
  -- Mirror of the lead in the existing Google Sheet (via the shared Apps Script).
  ADD COLUMN sheet_sync_status text NOT NULL DEFAULT 'not_configured'
             CHECK (sheet_sync_status IN ('not_configured', 'pending', 'synced', 'failed')),
  ADD COLUMN sheet_synced_at timestamptz,
  ADD COLUMN sheet_last_error text CHECK (sheet_last_error IS NULL OR length(sheet_last_error) <= 2000);

ALTER TABLE leads ADD CONSTRAINT leads_sheet_synced_has_time CHECK (sheet_sync_status <> 'synced' OR sheet_synced_at IS NOT NULL);
CREATE INDEX leads_sheet_outstanding_idx ON leads (created_at) WHERE sheet_sync_status IN ('pending', 'failed');

-- ---------------------------------------------------------------- reports
-- kind = 'instant_preview': generated automatically from public website data within a minute
-- of submission. Read with GET /api/v1/reports/current and "Authorization: Bearer <token>";
-- the website keeps the token in the page URL #fragment, never in a path or query string.
-- After expires_at (at most 30 days) a purge sets snapshot = NULL, preview_status = 'expired'.
-- A reviewed report (future phase) would later replace it in the same row (kind = 'reviewed').
ALTER TABLE reports
  ADD COLUMN kind           text NOT NULL DEFAULT 'reviewed' CHECK (kind IN ('instant_preview', 'reviewed')),
  ADD COLUMN preview_status text CHECK (preview_status IS NULL OR preview_status IN ('pending', 'ready', 'failed', 'expired')),
  ADD COLUMN generated_at   timestamptz,
  ADD COLUMN expires_at     timestamptz;

ALTER TABLE reports ADD CONSTRAINT reports_preview_complete CHECK (
  kind <> 'instant_preview'
  OR (preview_status IS NOT NULL AND expires_at IS NOT NULL AND report_url_token_hash IS NOT NULL)
);
ALTER TABLE reports ADD CONSTRAINT reports_preview_ready_has_snapshot CHECK (
  preview_status IS DISTINCT FROM 'ready' OR (snapshot IS NOT NULL AND generated_at IS NOT NULL)
);
CREATE INDEX reports_expires_at_idx ON reports (expires_at) WHERE expires_at IS NOT NULL;
