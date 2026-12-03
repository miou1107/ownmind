-- v1.33.16 (#222) — an error report is an event, announced once; it is never a machine's state.
--
-- The client uploads each spooled error (install, upgrade, background job) as a report whose
-- trigger_kind is `error_<kind>`. The alert sweep used to read it as the machine's newest
-- state: it hid the failures of the report sent just before it, and it could never be
-- resolved, so the same error happening again was never announced. The sweep now leaves these
-- rows out of the state and announces each one once; this column records that it has been.

ALTER TABLE install_check_logs
  ADD COLUMN IF NOT EXISTS error_alerted_at TIMESTAMPTZ;

-- Error rows already stored were judged under the old rule. Count them as handled, so the
-- first sweep after this deploy does not announce the whole history at once.
UPDATE install_check_logs
SET error_alerted_at = NOW()
WHERE starts_with(COALESCE(trigger_kind, ''), 'error_')
  AND error_alerted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_install_check_logs_error_pending
  ON install_check_logs (id)
  WHERE error_alerted_at IS NULL AND starts_with(COALESCE(trigger_kind, ''), 'error_');
