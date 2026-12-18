-- Unclaimed parties: a party posted with no owner, which anyone the server
-- allows can claim later. An unclaimed party stores '' in parties.owner_id
-- rather than NULL: making the column nullable would mean rebuilding
-- `parties`, and dropping the old table fires ON DELETE CASCADE on
-- party_members and party_bans, wiping live rosters.

-- Who posted the party. Shown on unclaimed embeds; NULL for older parties.
ALTER TABLE parties ADD COLUMN created_by TEXT;

-- Who may claim an unclaimed party: 'anyone', 'members' (hosts, or anyone
-- already in the party), or 'hosts' (dashboard admins and Manage Server).
ALTER TABLE guild_settings ADD COLUMN claim_policy TEXT NOT NULL DEFAULT 'anyone';
