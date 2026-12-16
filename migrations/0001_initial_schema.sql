-- 0001_initial_schema.sql
-- Rytsense Free HVAC Audit: Milestone 2 schema (BUILD-BRIEF.md section 6).
--
-- Applied by scripts/migrate.ts inside one transaction. Never edit this file after it has
-- been applied to any database: the migrator stores a checksum and refuses to continue if an
-- applied file changes. Add a new numbered file instead.
--
-- Conventions
--   * UUID primary keys via gen_random_uuid() (built in since PostgreSQL 13; Neon runs 15+).
--   * Enumerations are text + CHECK, so a later migration can extend them without enum DDL.
--   * Business fields follow the brief. Operational fields the brief does not list are marked
--     "operational" with the reason, and are documented in docs/DATABASE.md.

-- ---------------------------------------------------------------- helpers

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------- catalogue

-- Operational: one row per catalogue version (checks.json "version"). Lets several catalogue
-- versions live side by side so an audit keeps scoring against the version it started with,
-- and records a hash of the source file so a changed file with an unchanged version is caught.
CREATE TABLE catalogue_versions (
  version            text PRIMARY KEY CHECK (length(version) BETWEEN 1 AND 100),
  check_count        integer NOT NULL CHECK (check_count > 0),
  found_weight_total numeric NOT NULL CHECK (found_weight_total = 100),
  catch_weight_total numeric NOT NULL CHECK (catch_weight_total = 100),
  areas_client_names jsonb NOT NULL CHECK (jsonb_typeof(areas_client_names) = 'object'),
  source_sha256      text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  loaded_at          timestamptz NOT NULL DEFAULT now()
);

-- Brief: id, score, area, internal_name, client_name, weight, kind, pass_at, partial_at, rule,
-- data_source, collected_by, internal_fix, client_fix, link_phrase, link_url, effort, version.
CREATE TABLE check_catalogue (
  version       text NOT NULL REFERENCES catalogue_versions (version) ON DELETE RESTRICT,
  id            text NOT NULL CHECK (id ~ '^[FC][0-9]{2}$'),
  sort_order    integer NOT NULL CHECK (sort_order >= 1), -- operational: catalogue order breaks top-fix ties (brief section 8)
  score         text NOT NULL CHECK (score IN ('Found', 'Catch')),
  area          text NOT NULL CHECK (area <> ''),
  internal_name text NOT NULL CHECK (internal_name <> ''),
  client_name   text NOT NULL CHECK (client_name <> ''),
  weight        numeric NOT NULL CHECK (weight > 0 AND weight <= 100),
  kind          text NOT NULL CHECK (kind IN ('pick', 'higher_is_better', 'lower_is_better', 'ratio', 'form_length', 'ai_score')),
  pass_at       numeric,
  partial_at    numeric,
  rule          text NOT NULL CHECK (rule <> ''),
  data_source   text NOT NULL CHECK (data_source <> ''),
  collected_by  text NOT NULL CHECK (collected_by <> ''),
  internal_fix  text NOT NULL, -- empty for F22, C01, C09, C13 in checks.json; preserved as-is
  client_fix    text NOT NULL CHECK (client_fix <> ''),
  link_phrase   text,
  link_url      text,
  effort        text NOT NULL CHECK (effort <> ''),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (version, id),
  CONSTRAINT check_catalogue_sort_order_key UNIQUE (version, sort_order),
  CONSTRAINT check_catalogue_id_matches_score CHECK ((score = 'Found' AND id LIKE 'F%') OR (score = 'Catch' AND id LIKE 'C%')),
  CONSTRAINT check_catalogue_thresholds CHECK (
    (kind IN ('higher_is_better', 'ratio', 'ai_score') AND pass_at IS NOT NULL AND partial_at IS NOT NULL AND pass_at >= partial_at)
    OR (kind = 'lower_is_better' AND pass_at IS NOT NULL AND partial_at IS NOT NULL AND pass_at <= partial_at)
    OR (kind IN ('pick', 'form_length') AND pass_at IS NULL AND partial_at IS NULL)
  ),
  CONSTRAINT check_catalogue_link_pair CHECK ((link_phrase IS NULL) = (link_url IS NULL)),
  CONSTRAINT check_catalogue_link_url_https CHECK (link_url IS NULL OR link_url ~ '^https://')
);

-- ---------------------------------------------------------------- leads

CREATE TABLE leads (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gbp_link           text CHECK (gbp_link IS NULL OR length(gbp_link) BETWEEN 1 AND 2048),
  no_gbp             boolean NOT NULL,
  website            text NOT NULL CHECK (length(website) BETWEEN 1 AND 2048),
  place_id           text,
  name               text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  email              text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND position('@' IN email) > 1),
  phone              text NOT NULL CHECK (length(btrim(phone)) BETWEEN 1 AND 40),
  phone_e164         text NOT NULL CHECK (phone_e164 ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'), -- operational: normalised for CRM and dialers
  company            text, -- filled later from the Google profile name; never asked on the form
  consent            boolean NOT NULL CHECK (consent),
  consent_text       text NOT NULL CHECK (consent_text <> ''),
  consent_version    text NOT NULL CHECK (consent_version <> ''), -- operational: which wording the lead saw
  consent_at         timestamptz NOT NULL DEFAULT now(),          -- operational: when consent was given
  consent_ip         inet,                                        -- operational: TCPA proof of consent
  consent_user_agent text CHECK (consent_user_agent IS NULL OR length(consent_user_agent) <= 512), -- operational: TCPA proof
  source             text NOT NULL DEFAULT 'free audit' CHECK (source IN ('free audit')),
  crm_id             text,
  crm_sync_status    text NOT NULL DEFAULT 'not_configured'
                     CHECK (crm_sync_status IN ('not_configured', 'pending', 'synced', 'failed')), -- operational
  crm_synced_at      timestamptz, -- operational
  crm_last_error     text CHECK (crm_last_error IS NULL OR length(crm_last_error) <= 2000), -- operational
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT leads_gbp_consistency CHECK ((no_gbp AND gbp_link IS NULL) OR (NOT no_gbp AND gbp_link IS NOT NULL)),
  CONSTRAINT leads_crm_synced_has_id CHECK (crm_sync_status <> 'synced' OR (crm_id IS NOT NULL AND crm_synced_at IS NOT NULL))
);

CREATE INDEX leads_email_lower_idx ON leads (lower(email));
CREATE INDEX leads_created_at_idx ON leads (created_at DESC);
CREATE INDEX leads_crm_outstanding_idx ON leads (created_at) WHERE crm_sync_status IN ('pending', 'failed');
CREATE UNIQUE INDEX leads_crm_id_key ON leads (crm_id) WHERE crm_id IS NOT NULL;

CREATE TRIGGER leads_set_updated_at BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- audits

CREATE TABLE audit_statuses (
  status     text PRIMARY KEY,
  sort_order integer NOT NULL UNIQUE
);
INSERT INTO audit_statuses (status, sort_order) VALUES
  ('new', 1), ('collecting', 2), ('in_review', 3), ('approved', 4), ('sent', 5);

-- Allowed status changes. Only the forward flow in brief section 5 is allowed. Adding a
-- transition (for example re-collecting) needs a new migration and a business decision.
CREATE TABLE audit_status_transitions (
  from_status text NOT NULL REFERENCES audit_statuses (status),
  to_status   text NOT NULL REFERENCES audit_statuses (status),
  PRIMARY KEY (from_status, to_status),
  CHECK (from_status <> to_status)
);
INSERT INTO audit_status_transitions (from_status, to_status) VALUES
  ('new', 'collecting'), ('collecting', 'in_review'), ('in_review', 'approved'), ('approved', 'sent');

CREATE TABLE audits (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id                uuid NOT NULL REFERENCES leads (id) ON DELETE RESTRICT,
  place_id               text,
  website                text NOT NULL CHECK (length(website) BETWEEN 1 AND 2048),
  gbp_link               text CHECK (gbp_link IS NULL OR length(gbp_link) BETWEEN 1 AND 2048), -- submitted GBP link for this audit
  business_name          text,
  city                   text,
  zip                    text CHECK (zip IS NULL OR zip ~ '^[0-9]{5}(-[0-9]{4})?$'),
  neighborhood           text,
  status                 text NOT NULL DEFAULT 'new' REFERENCES audit_statuses (status),
  status_changed_at      timestamptz NOT NULL DEFAULT now(), -- operational
  catalogue_version      text NOT NULL REFERENCES catalogue_versions (version) ON DELETE RESTRICT,
  reviewer               text,
  due_at                 timestamptz, -- internal only; never shown to the lead
  approved_at            timestamptz, -- operational
  sent_at                timestamptz,
  status_token_hash      text CHECK (status_token_hash IS NULL OR status_token_hash ~ '^[0-9a-f]{64}$'),      -- operational: public status access
  idempotency_key_hash   text CHECK (idempotency_key_hash IS NULL OR idempotency_key_hash ~ '^[0-9a-f]{64}$'), -- operational: duplicate protection
  submission_fingerprint text NOT NULL CHECK (submission_fingerprint ~ '^[0-9a-f]{64}$'),                      -- operational: duplicate protection
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audits_id_catalogue_version_key UNIQUE (id, catalogue_version),
  CONSTRAINT audits_status_token_hash_key UNIQUE (status_token_hash),
  CONSTRAINT audits_idempotency_key_hash_key UNIQUE (idempotency_key_hash),
  CONSTRAINT audits_sent_has_sent_at CHECK (status <> 'sent' OR sent_at IS NOT NULL),
  CONSTRAINT audits_approved_has_approved_at CHECK (status NOT IN ('approved', 'sent') OR approved_at IS NOT NULL)
);

CREATE INDEX audits_lead_id_idx ON audits (lead_id);
CREATE INDEX audits_queue_idx ON audits (status, due_at);
CREATE INDEX audits_created_at_idx ON audits (created_at DESC);
CREATE INDEX audits_fingerprint_idx ON audits (submission_fingerprint, created_at DESC);

-- Operational: history of status changes (who and when), written by trigger.
CREATE TABLE audit_status_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  audit_id    uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  from_status text REFERENCES audit_statuses (status),
  to_status   text NOT NULL REFERENCES audit_statuses (status),
  changed_by  text,
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_status_events_audit_idx ON audit_status_events (audit_id, changed_at);

-- New audits must start at 'new'; later changes must follow audit_status_transitions.
CREATE FUNCTION audits_guard_status() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'new' THEN
      RAISE EXCEPTION 'audits: a new audit must start with status new, not %', NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'audits_status_transition';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT EXISTS (
      SELECT 1 FROM audit_status_transitions t WHERE t.from_status = OLD.status AND t.to_status = NEW.status
    ) THEN
      RAISE EXCEPTION 'audits: status cannot change from % to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'audits_status_transition';
    END IF;
    NEW.status_changed_at := now();
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER audits_guard_status BEFORE INSERT OR UPDATE ON audits FOR EACH ROW EXECUTE FUNCTION audits_guard_status();

-- The acting user comes from the transaction-local setting app.actor (set_config(..., true)).
CREATE FUNCTION audits_record_status_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO audit_status_events (audit_id, from_status, to_status, changed_by)
    VALUES (NEW.id, CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.status END, NEW.status,
            NULLIF(current_setting('app.actor', true), ''));
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER audits_record_status_event AFTER INSERT OR UPDATE OF status ON audits FOR EACH ROW EXECUTE FUNCTION audits_record_status_event();

-- ---------------------------------------------------------------- collected data

-- Brief: audit_id, rank (1-3), name, place_id, review_count, rating, map_position.
CREATE TABLE rivals (
  audit_id     uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  rank         smallint NOT NULL CHECK (rank BETWEEN 1 AND 3),
  name         text NOT NULL CHECK (name <> ''),
  place_id     text,
  review_count integer CHECK (review_count IS NULL OR review_count >= 0),
  rating       numeric(2, 1) CHECK (rating IS NULL OR rating BETWEEN 1.0 AND 5.0),
  map_position integer CHECK (map_position IS NULL OR map_position >= 1),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, rank)
);
CREATE UNIQUE INDEX rivals_audit_place_key ON rivals (audit_id, place_id) WHERE place_id IS NOT NULL;
CREATE TRIGGER rivals_set_updated_at BEFORE UPDATE ON rivals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Brief: audit_id, check_id, raw_value, status, factor, earned, assessed, lost, source,
-- evidence (url, screenshot, note), updated_by, updated_at.
-- catalogue_version is operational: with the two composite foreign keys it guarantees a
-- result only references a check that exists in the catalogue version its audit uses.
CREATE TABLE check_results (
  audit_id          uuid NOT NULL,
  catalogue_version text NOT NULL,
  check_id          text NOT NULL,
  raw_value         jsonb,
  status            text NOT NULL CHECK (status IN ('Pass', 'Partial', 'Fail', 'Not checked')),
  factor            numeric,
  earned            numeric NOT NULL DEFAULT 0,
  assessed          numeric NOT NULL DEFAULT 0,
  lost              numeric NOT NULL DEFAULT 0,
  source            text NOT NULL CHECK (source IN ('api', 'crawler', 'reviewer', 'owner', 'ai_run')),
  evidence          jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object'),
  updated_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, check_id),
  FOREIGN KEY (audit_id, catalogue_version) REFERENCES audits (id, catalogue_version) ON DELETE CASCADE,
  FOREIGN KEY (catalogue_version, check_id) REFERENCES check_catalogue (version, id) ON DELETE RESTRICT,
  -- "Not checked" is left out of the score and never counted as a fail (brief section 3).
  CONSTRAINT check_results_points CHECK (
    (status = 'Not checked' AND factor IS NULL AND earned = 0 AND assessed = 0 AND lost = 0)
    OR (status <> 'Not checked' AND factor BETWEEN 0 AND 1 AND assessed > 0
        AND earned >= 0 AND earned <= assessed AND lost = assessed - earned)
  )
);
CREATE INDEX check_results_catalogue_idx ON check_results (catalogue_version, check_id);
CREATE TRIGGER check_results_set_updated_at BEFORE UPDATE ON check_results FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Brief: audit_id, prompt_no, intent, prompt_text, engine, model_shown, named, position,
-- accurate, rival1_named, rival2_named, rival3_named, other_businesses, sentiment,
-- facts_wrong, sources_cited, answer_text, screenshot_url, run_at.
CREATE TABLE ai_answers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id         uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  prompt_no        smallint NOT NULL CHECK (prompt_no BETWEEN 1 AND 10),
  intent           text NOT NULL CHECK (intent IN ('Discovery', 'Service', 'Urgent', 'Local')),
  prompt_text      text NOT NULL CHECK (prompt_text <> ''),
  engine           text NOT NULL CHECK (engine IN ('ChatGPT', 'Gemini', 'Perplexity')),
  model_shown      text,
  named            boolean NOT NULL,
  position         smallint CHECK (position IS NULL OR position BETWEEN 1 AND 3),
  accurate         boolean,
  rival1_named     boolean NOT NULL DEFAULT false,
  rival2_named     boolean NOT NULL DEFAULT false,
  rival3_named     boolean NOT NULL DEFAULT false,
  other_businesses integer CHECK (other_businesses IS NULL OR other_businesses >= 0),
  sentiment        text CHECK (sentiment IS NULL OR sentiment IN ('Positive', 'Neutral', 'Negative')),
  facts_wrong      text,
  sources_cited    text[] NOT NULL DEFAULT '{}',
  answer_text      text,
  screenshot_url   text,
  run_at           timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_answers_audit_prompt_engine_key UNIQUE (audit_id, prompt_no, engine),
  -- The AI score needs exactly one position per named answer (scoring.ts aggregateAiAnswers).
  CONSTRAINT ai_answers_position_when_named CHECK ((named AND position IS NOT NULL) OR (NOT named AND position IS NULL))
);
CREATE TRIGGER ai_answers_set_updated_at BEFORE UPDATE ON ai_answers FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Brief: audit_id, prompt_code (R1-R6), engine, knows_business, facts_correct, sentiment,
-- summary, sources_cited, screenshot_url, run_at.
CREATE TABLE ai_reputation (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id       uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  prompt_code    text NOT NULL CHECK (prompt_code ~ '^R[1-6]$'),
  engine         text NOT NULL CHECK (engine IN ('ChatGPT', 'Gemini', 'Perplexity')),
  knows_business boolean,
  facts_correct  text CHECK (facts_correct IS NULL OR facts_correct IN ('Y', 'N', 'Partly')),
  sentiment      text CHECK (sentiment IS NULL OR sentiment IN ('Positive', 'Neutral', 'Negative')),
  summary        text,
  sources_cited  text[] NOT NULL DEFAULT '{}',
  screenshot_url text,
  run_at         timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_reputation_audit_prompt_engine_key UNIQUE (audit_id, prompt_code, engine)
);
CREATE TRIGGER ai_reputation_set_updated_at BEFORE UPDATE ON ai_reputation FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Brief: audit_id, directory_name, status, review_count. "Listed with N reviews" (brief) /
-- "Listed, N reviews" (directories.json) is stored as status 'Listed' plus review_count.
CREATE TABLE directory_status (
  audit_id       uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  directory_name text NOT NULL CHECK (directory_name <> ''),
  status         text NOT NULL CHECK (status IN ('Listed', 'Not listed', 'Not a member')),
  review_count   integer CHECK (review_count IS NULL OR review_count >= 0),
  updated_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, directory_name),
  CONSTRAINT directory_status_reviews_only_when_listed CHECK (review_count IS NULL OR status = 'Listed')
);
CREATE TRIGGER directory_status_set_updated_at BEFORE UPDATE ON directory_status FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Brief: audit_id, question_no, answer, answered_at.
CREATE TABLE owner_answers (
  audit_id    uuid NOT NULL REFERENCES audits (id) ON DELETE CASCADE,
  question_no smallint NOT NULL CHECK (question_no >= 1),
  answer      text NOT NULL CHECK (answer <> ''),
  answered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, question_no)
);

-- ---------------------------------------------------------------- reports

-- Brief: audit_id, found (score, earned, assessed, coverage, grade), catch (same), ai_score,
-- ai_diagnostics, strengths, top_fixes, next_fixes, directories, report_url_token, pdf_url,
-- approved_by, sent_at.
-- The report URL token is stored only as a hash (report_url_token_hash): the raw token goes
-- into the lead's email once and is never kept, so a database leak does not expose reports.
CREATE TABLE reports (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audit_id              uuid NOT NULL UNIQUE REFERENCES audits (id) ON DELETE RESTRICT,
  found_score           integer CHECK (found_score IS NULL OR found_score BETWEEN 0 AND 100),
  found_earned          numeric NOT NULL CHECK (found_earned >= 0),
  found_assessed        numeric NOT NULL CHECK (found_assessed BETWEEN 0 AND 100),
  found_coverage        numeric NOT NULL CHECK (found_coverage BETWEEN 0 AND 1),
  found_grade           text CHECK (found_grade IS NULL OR found_grade IN ('Strong', 'Fair', 'Weak', 'Critical')),
  catch_score           integer CHECK (catch_score IS NULL OR catch_score BETWEEN 0 AND 100),
  catch_earned          numeric NOT NULL CHECK (catch_earned >= 0),
  catch_assessed        numeric NOT NULL CHECK (catch_assessed BETWEEN 0 AND 100),
  catch_coverage        numeric NOT NULL CHECK (catch_coverage BETWEEN 0 AND 1),
  catch_grade           text CHECK (catch_grade IS NULL OR catch_grade IN ('Strong', 'Fair', 'Weak', 'Critical')),
  ai_score              integer CHECK (ai_score IS NULL OR ai_score BETWEEN 0 AND 100),
  ai_diagnostics        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(ai_diagnostics) = 'object'),
  strengths             jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(strengths) = 'array'),
  top_fixes             jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(top_fixes) = 'array'),
  next_fixes            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(next_fixes) = 'array'),
  directories           jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(directories) = 'array'),
  snapshot              jsonb CHECK (snapshot IS NULL OR jsonb_typeof(snapshot) = 'object'), -- operational: frozen report snapshot (brief section 5)
  report_url_token_hash text UNIQUE CHECK (report_url_token_hash IS NULL OR report_url_token_hash ~ '^[0-9a-f]{64}$'),
  pdf_url               text,
  approved_by           text,
  approved_at           timestamptz, -- operational
  sent_at               timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reports_score_needs_assessed CHECK (
    (found_score IS NULL) = (found_assessed = 0) AND (catch_score IS NULL) = (catch_assessed = 0)
  )
);
CREATE TRIGGER reports_set_updated_at BEFORE UPDATE ON reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- background jobs

-- PostgreSQL-backed queue for Milestone 3 collectors (and later PDF, email, CRM).
-- Workers claim with FOR UPDATE SKIP LOCKED (src/jobs/queue.ts), so two workers never run
-- the same job at once.
CREATE TABLE jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type         text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'),
  audit_id     uuid REFERENCES audits (id) ON DELETE CASCADE,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  priority     smallint NOT NULL DEFAULT 0,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 100),
  run_at       timestamptz NOT NULL DEFAULT now(),
  locked_by    text,
  locked_at    timestamptz,
  last_error   text CHECK (last_error IS NULL OR length(last_error) <= 4000),
  dedupe_key   text CHECK (dedupe_key IS NULL OR length(dedupe_key) BETWEEN 1 AND 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  completed_at timestamptz,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jobs_attempts_within_max CHECK (attempts <= max_attempts),
  CONSTRAINT jobs_running_is_locked CHECK ((status = 'running') = (locked_by IS NOT NULL AND locked_at IS NOT NULL)),
  CONSTRAINT jobs_finished_has_completed_at CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (completed_at IS NOT NULL))
);
CREATE INDEX jobs_ready_idx ON jobs (priority DESC, run_at, created_at) WHERE status = 'queued';
CREATE INDEX jobs_running_idx ON jobs (locked_at) WHERE status = 'running';
CREATE INDEX jobs_audit_idx ON jobs (audit_id);
-- At most one queued or running job per dedupe key.
CREATE UNIQUE INDEX jobs_active_dedupe_key ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('queued', 'running');
CREATE TRIGGER jobs_set_updated_at BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
