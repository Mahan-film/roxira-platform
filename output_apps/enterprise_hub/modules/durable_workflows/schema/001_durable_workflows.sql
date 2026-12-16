-- Reference PostgreSQL 17 schema for Durable Workflows Wave 4 (DBOS Transact pattern, MIT).
-- Includes durable sleep (`wakeup_at`), durable recv/events (`durable_workflow_events`),
-- Dead-Letter (`DEAD_LETTER`) and FORCE ROW LEVEL SECURITY.

CREATE TABLE IF NOT EXISTS durable_workflows (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  workflow_name text NOT NULL,
  idempotency_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'RUNNING', 'SLEEPING', 'WAITING_EVENT', 'COMPLETED', 'FAILED', 'DEAD_LETTER', 'CANCELLED')),
  input_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_json jsonb NULL,
  error_message text NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  lease_owner text NULL,
  lease_expires_at timestamptz NULL,
  wakeup_at timestamptz NULL,
  waiting_event_key text NULL,
  dead_lettered_at timestamptz NULL,
  dead_letter_reason text NULL,
  started_at timestamptz NULL,
  completed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_durable_workflows_tenant_name_idem UNIQUE (tenant_id, workflow_name, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_workflows_recovery
  ON durable_workflows (tenant_id, status, lease_expires_at);

CREATE INDEX IF NOT EXISTS idx_durable_workflows_sleep_dlq
  ON durable_workflows (tenant_id, status, wakeup_at);

CREATE INDEX IF NOT EXISTS idx_durable_workflows_waiting_event
  ON durable_workflows (tenant_id, status, waiting_event_key, wakeup_at);

CREATE TABLE IF NOT EXISTS durable_workflow_steps (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  workflow_id uuid NOT NULL REFERENCES durable_workflows(id) ON DELETE CASCADE,
  step_key text NOT NULL,
  step_index integer NOT NULL,
  status text NOT NULL CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
  output_json jsonb NULL,
  error_message text NULL,
  attempt_count integer NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_durable_workflow_steps_tenant_wf_key UNIQUE (tenant_id, workflow_id, step_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_workflow_steps_workflow
  ON durable_workflow_steps (tenant_id, workflow_id, step_index);

CREATE TABLE IF NOT EXISTS durable_workflow_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  workflow_id uuid NOT NULL REFERENCES durable_workflows(id) ON DELETE CASCADE,
  event_key text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  consumed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_durable_workflow_events_tenant_wf_key UNIQUE (tenant_id, workflow_id, event_key)
);

CREATE INDEX IF NOT EXISTS idx_durable_workflow_events_lookup
  ON durable_workflow_events (tenant_id, workflow_id, consumed_at);

ALTER TABLE durable_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE durable_workflows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS durable_workflows_tenant_isolation ON durable_workflows;
CREATE POLICY durable_workflows_tenant_isolation ON durable_workflows
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE durable_workflow_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE durable_workflow_steps FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS durable_workflow_steps_tenant_isolation ON durable_workflow_steps;
CREATE POLICY durable_workflow_steps_tenant_isolation ON durable_workflow_steps
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE durable_workflow_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE durable_workflow_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS durable_workflow_events_tenant_isolation ON durable_workflow_events;
CREATE POLICY durable_workflow_events_tenant_isolation ON durable_workflow_events
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
