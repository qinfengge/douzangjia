-- Settle old endless generic retries. A manual retry still resets the budget.
UPDATE download_jobs SET status='failed', claimed_by=NULL, claimed_at=NULL, updated_at=unixepoch()
WHERE kind='download' AND status='retry' AND last_error_code='DOWNLOAD_FAILED' AND attempts>=5;
