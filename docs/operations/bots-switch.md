# Bots switch

A Superlab hub can turn all bots of an install off and on with `POST /api/bots/switch`. An install that no hub ever told anything stays on.

## Give the hub its settings credential

The hub needs a session of its own with the two settings scopes. Issue it on the server, as the user the server runs as:

```bash
rejects auth session issue --label "Superlab settings" --scope settings:write --scope providers:manage --ttl 365d --token-only
```

Add `--base-dir <dir>` if the server does not use the default data folder. The command prints the token once: put it straight into the hub's secret store. `rejects auth session list` shows the session and `rejects auth session revoke <id>` ends it.

Do not add `orchestration:operate`. A session with only these scopes changes settings and pushes the switch, but cannot send a message. The hub's sending credential, issued with only `orchestration:operate`, cannot push the switch. A normal signed-in app can, and so can a session issued without `--scope`. No agent, bot or linked server ever gets one of the two settings scopes.

## What Off does

- The server saves the switch, asks every bot's turn to stop at once and answers when all have ended. After 25 seconds it answers `applied: false`; the same request again waits for the rest.
- A turn that does not confirm its stop, or still runs after a minute, is force stopped.
- Nothing starts bot work until On: schedules, webhooks, the nightly memory check, mail and Slack watching, Telegram and sending are all refused or paused. A restart changes nothing about that.
- Every call to a webhook address, `/api/hooks/<id>/<token>`, gets `403 {"error":"bots_off"}`.
- Messages the user queued for a bot stay held until they send them. Queued messages from schedules, agents and other bots are cancelled.
- A secret the user saves, a sign-in they finish and the result of a mail or lab change they approved are kept in `bot-switch-kept.json` in the server's state folder, over restarts too. The file has the bot's task and the result, never a saved secret.
- Chats, memory, schedules, settings and actions waiting for approval stay. Threads that are not a bot's keep working, but their schedules and webhooks wait too.

## What On does

Missed schedules are not caught up: a repeating one goes on at its next time and a one-time one whose time passed is marked missed. Telegram messages sent meanwhile are not answered; the bot says how many there were.

Two things do go on:

- What the user finished while bots were off starts its bot's task once.
- Mail and Slack that came in meanwhile are looked at. A long time off can give more than one alert.

If the main bot was set up while bots were off, its greeting comes at the next start of the server.

## Going back to an older version

A version without the switch does not read it, so going back while bots are off turns them on again. Overdue schedules may then fire once. After the next update the saved switch counts again.

## Look at it

`capabilities.superlab` in `GET /.well-known/t3/environment` has the last switch fully in force. The switch is kept in `bot-switch.json` in the server's state folder. If that file is damaged the bots stay off, and the next push from the hub writes it again.
