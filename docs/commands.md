# Commands

Every command lives under `/party`. Replies are private to whoever ran the
command unless the command posts something on purpose.

`/party help` shows a paged version of this list inside Discord.

## Parties

| Command | What it does |
| --- | --- |
| `/party create` | Create a party (opens a modal) |
| `/party create rules:True` | Create a party that requires the [rules check](rules-check.md) to join |
| `/party create unclaimed:True` | Post a party with no owner for someone to claim later (hosts only, see below) |
| `/party host [template]` | Post the server's default template as a party (hosts only by default, see below) |
| `/party claim [party]` | Take over an unclaimed party and run it |
| `/party join <name or ID>` | Join a party, or its queue if it is full or closed |
| `/party leave` | Leave your current party or queue |
| `/party info [party]` | Show a party's embed, yours by default |
| `/party list` | List the active parties in this server |
| `/party ign <game> <name>` | Save your in-game name for a game (autocompletes from this server's games) |

## Unclaimed parties

A host can post a party nobody owns yet, for example to put up tonight's
lobby before whoever runs it is online. Hosts are members with the **Host
parties** permission: by default dashboard admins and members with **Manage
Server**, changeable under **Permissions** in the dashboard. Posting one
doesn't put you in it,
so you can post several.

- Anyone can join or queue right away. The embed is blurple, shows
  **Host: Nobody yet** with who posted it, its footer says **UNCLAIMED**, and
  it has a **Claim** button.
- Claiming makes you the owner. If you're not in the party you're added, which
  needs a free slot. A host claiming a full party they aren't in gets a picker
  to hand it to one of its members instead.
- Who may claim is a dashboard setting (**Settings → Unclaimed parties**):
  anyone (the default), hosts and people in the party, or hosts only. Hosts
  can always claim.
- When someone claims it, the party message updates in place to show the new
  owner. The bot posts nothing new in the channel.
- Until then nobody can use the owner commands from Discord. Members can bump
  it, it can't be closed, and the dashboard can still manage it. It
  auto-disbands after 12 hours without activity.

## Starting from a template

`/party host` puts up a party in one step, with no form. It posts the server's
default template (made in the dashboard under **Templates**), or the only
template if there's just one. `template:` picks another and autocompletes the
server's templates.

Everything comes from the template: name, description, game, cap, voice
channel, banlist and rules check. `{host}` in the template's title becomes your
name, e.g. `{host}'s customs`. If the template is set to start unclaimed, the
party goes up with no owner for the players to [claim](#unclaimed-parties);
otherwise you own it and are in it. It's posted in the template's channel, or
where you ran the command if the template doesn't set one. Your confirmation is
private, like every other `/party` reply.

By default only hosts can run it: server admins (members with **Manage Server**
or **Administrator**) and PartyBot admins (the dashboard admins for the
server). The **Use /party host** permission in the dashboard can open it to
everyone, or to chosen roles and members.

## Owner commands

| Command | What it does |
| --- | --- |
| `/party edit` | Edit the name, description, cap, game and voice channel |
| `/party edit rules:True` | Turn this party's rules check on, or `rules:False` to turn it off |
| `/party banlist` | Assign champion bans to members in order |
| `/party close` | Close the party so new joiners queue |
| `/party open` | Re-open it and auto-promote queued players |
| `/party adduser @user` | Add a user to the party directly |
| `/party approve @user` | Approve a queued player |
| `/party deny @user` | Remove a player from the queue |
| `/party remove @user` | Remove a member |
| `/party promote @user` | Transfer ownership to another member |
| `/party bump` | Repost the embed at the bottom of the channel (owner, or anyone with the **Bump parties** permission) |
| `/party disband` | Disband the party |

## Rules check

Available when the rules check is switched on. See
[the rules check guide](rules-check.md).

| Command | Who can use it | What it does |
| --- | --- | --- |
| `/party rules read` | Everyone | Read the rules, one page at a time |
| `/party rules quiz` | Everyone | Take the rules check on demand |
| `/party rules status` | Everyone | Show your approval status and counters |
| `/party rules post` | Manage Roles | Post the Start button in the rules channel |
| `/party rules approve <member> <reason>` | Manage Roles | Approve a member without the quiz |
| `/party rules history <member>` | Manage Roles | Show a member's counters and recent history |
| `/party rules revoke <member> <reason>` | Manage Roles | Remove approval and count it against them |
| `/party rules reset <member> <reason>` | Manage Roles | Remove approval without counting it |

## Admin and integrations

| Command | What it does |
| --- | --- |
| `/party clear` | Clear every party in this server (server admins) |
| `/party link` | Get a code to link the [desktop client](../client/README.md) |
| `/party admin` | Get a private sign-in link for the [dashboard](admin-ui.md) (allow-listed users) |
