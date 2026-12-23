// Ownership reads need only these columns from selected native transcripts.
export const USAGE_V10_QUERY_INDEXES = `
CREATE INDEX calls_owner_read ON calls(session_id,run_id,actor)
  WHERE copied=0 AND source_kind='transcript' AND selection_shadowed=0;
`;
