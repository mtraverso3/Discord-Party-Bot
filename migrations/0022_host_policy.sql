-- Who may run /party host: 'hosts' (dashboard admins and members with Manage
-- Server) or 'anyone'.
ALTER TABLE guild_settings ADD COLUMN host_policy TEXT NOT NULL DEFAULT 'hosts';
