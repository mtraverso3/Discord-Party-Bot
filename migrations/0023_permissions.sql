-- One place for "who can do what" on a server.
--
-- Access used to live in four separate guild_settings columns (party_bumpers,
-- client_inviters, claim_policy, host_policy) plus hard-coded Discord
-- permission checks. Each named permission (see src/lib/permissions.ts) now
-- has an audience and a list of grants: a Discord role, a single member, or
-- members holding a Discord permission such as Manage Server.
--
-- A permission with no audience row uses the defaults in code, so servers
-- that never changed anything need no rows. The old columns stay (additive
-- migration) but are no longer read.

CREATE TABLE permission_audience (
  guild_id   TEXT NOT NULL,
  permission TEXT NOT NULL,   -- e.g. 'party.bump'
  audience   TEXT NOT NULL,   -- 'everyone' | 'granted' | 'members'
  PRIMARY KEY (guild_id, permission)
);

CREATE TABLE permission_grants (
  guild_id     TEXT    NOT NULL,
  permission   TEXT    NOT NULL,
  subject_type TEXT    NOT NULL,   -- 'role' | 'user' | 'discord_perm'
  subject_id   TEXT    NOT NULL,   -- role ID, user ID, or e.g. 'MANAGE_GUILD'
  added_by     TEXT,
  added_at     INTEGER NOT NULL,   -- ms since epoch
  PRIMARY KEY (guild_id, permission, subject_type, subject_id)
);

-- Party bumpers and desktop client inviters become member grants. Only
-- servers that listed someone get rows; an empty list is the default anyway.
INSERT INTO permission_audience (guild_id, permission, audience)
  SELECT guild_id, 'party.bump', 'granted' FROM guild_settings
  WHERE json_array_length(CASE WHEN json_valid(party_bumpers) THEN party_bumpers ELSE '[]' END) > 0;
INSERT OR IGNORE INTO permission_grants (guild_id, permission, subject_type, subject_id, added_by, added_at)
  SELECT gs.guild_id, 'party.bump', 'user', j.value, 'migration', CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM guild_settings gs, json_each(CASE WHEN json_valid(gs.party_bumpers) THEN gs.party_bumpers ELSE '[]' END) j
  WHERE j.type = 'text';

INSERT INTO permission_audience (guild_id, permission, audience)
  SELECT guild_id, 'client.invite', 'granted' FROM guild_settings
  WHERE json_array_length(CASE WHEN json_valid(client_inviters) THEN client_inviters ELSE '[]' END) > 0;
INSERT OR IGNORE INTO permission_grants (guild_id, permission, subject_type, subject_id, added_by, added_at)
  SELECT gs.guild_id, 'client.invite', 'user', j.value, 'migration', CAST(strftime('%s', 'now') AS INTEGER) * 1000
  FROM guild_settings gs, json_each(CASE WHEN json_valid(gs.client_inviters) THEN gs.client_inviters ELSE '[]' END) j
  WHERE j.type = 'text';

-- "Who can use /party host": 'anyone' becomes the Everyone audience. The
-- default ('hosts') is the code default, so it needs no row.
INSERT INTO permission_audience (guild_id, permission, audience)
  SELECT guild_id, 'party.host_command', 'everyone' FROM guild_settings WHERE host_policy = 'anyone';

-- "Who can claim": anyone (the default) / members / hosts only.
INSERT INTO permission_audience (guild_id, permission, audience)
  SELECT guild_id, 'party.claim', CASE claim_policy WHEN 'members' THEN 'members' ELSE 'granted' END
  FROM guild_settings WHERE claim_policy IN ('members', 'hosts');
