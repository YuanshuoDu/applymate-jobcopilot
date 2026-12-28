-- Keep the existing private proof table and bindings; allow the second closed producer domain.
ALTER TABLE "agent_tool_source_proofs"
  DROP CONSTRAINT "agent_tool_source_proofs_version_check",
  ADD CONSTRAINT "agent_tool_source_proofs_version_check"
    CHECK ("proofSchemaVersion" IN (
      'agent-harness.v2.scout-job-source-proof.v1',
      'agent-harness.v2.analyst-job-source-proof.v1'
    ));
