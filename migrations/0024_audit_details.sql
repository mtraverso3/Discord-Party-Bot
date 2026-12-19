-- Make audit entries describe what happened, not just the request that did it.
-- Old rows keep NULLs here and still render from method + path.
--   source       'dashboard' or 'discord'
--   actor_id     Discord user ID of whoever acted (unset for Access email admins)
--   actor_name   their display name when the action happened
--   action       stable key, e.g. 'party.close', 'settings.update'
--   summary      one readable sentence, names captured at the time
--   target_*     the main thing acted on, for filtering and links
--   history_id   party_history row for a party target, since party IDs are reused
--   details      JSON: other references, field changes, reason, counts
ALTER TABLE audit_log ADD COLUMN source       TEXT;
ALTER TABLE audit_log ADD COLUMN actor_id     TEXT;
ALTER TABLE audit_log ADD COLUMN actor_name   TEXT;
ALTER TABLE audit_log ADD COLUMN action       TEXT;
ALTER TABLE audit_log ADD COLUMN summary      TEXT;
ALTER TABLE audit_log ADD COLUMN target_type  TEXT;
ALTER TABLE audit_log ADD COLUMN target_id    TEXT;
ALTER TABLE audit_log ADD COLUMN target_label TEXT;
ALTER TABLE audit_log ADD COLUMN history_id   INTEGER;
ALTER TABLE audit_log ADD COLUMN details      TEXT;
