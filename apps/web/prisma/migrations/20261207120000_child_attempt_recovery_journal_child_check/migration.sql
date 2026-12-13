-- Enforce child identity for new or updated journal rows without claiming that
-- any rows created before this migration have been validated.
ALTER TABLE "agent_child_attempt_recovery_journals"
  ADD CONSTRAINT "agent_child_attempt_recovery_journals_task_is_child_check"
  CHECK ("taskId" <> "rootTaskId") NOT VALID;
