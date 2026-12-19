-- /party host: start a party from a template with one command.
--
-- host_mode    who runs a party started with /party host: 'runner' (whoever
--              ran the command owns it) or 'unclaimed' (nobody yet; someone
--              claims it). The modal offers both and preselects this one.
-- is_default   the template /party host uses when none is named. At most one
--              per guild, kept by the store and a partial unique index.
-- channel_id   text channel to post the party in; NULL posts it where the
--              command was run.
ALTER TABLE templates ADD COLUMN host_mode TEXT NOT NULL DEFAULT 'runner';
ALTER TABLE templates ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0;
ALTER TABLE templates ADD COLUMN channel_id TEXT;

CREATE UNIQUE INDEX templates_one_default ON templates (guild_id) WHERE is_default = 1;
