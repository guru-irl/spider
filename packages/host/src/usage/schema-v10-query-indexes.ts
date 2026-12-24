// Ownership reads need only these columns from selected native transcripts.
export const USAGE_V10_QUERY_INDEXES = `
CREATE INDEX history_assigned_account ON account_assignments(account) WHERE kind='inferred';
CREATE INDEX calls_owner_read ON calls(session_id,run_id,actor)
  WHERE copied=0 AND source_kind='transcript' AND selection_shadowed=0;
DROP INDEX calls_provider_model_ts;
CREATE INDEX calls_provider_model_ts ON calls(provider,model,ts,aic,run_id,is_report,selection_shadowed);
DROP INDEX calls_period_read;
CREATE INDEX calls_period_read ON calls(ts,aic,price_status,confidence,aggregate,run_id,
  source_file,source_kind,is_report,fingerprint,copied,entry_id,id,selection_shadowed,selection_undercount,
  session_id,actor,role,agent,model,input,cache_read,cache_write,output,cache_write_1h,reasoning,unpriced_reason);
`;
