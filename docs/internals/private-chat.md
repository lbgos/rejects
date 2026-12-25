# Private chat

A private chat is a chat with a model on the user's own hardware that lives only in this server's memory. A Superlab hub drives it over `/api/private/*`. The code is in [`privateChat/`](../../apps/server/src/privateChat); the rules below are easy to break from outside that folder.

- **Nothing is written down.** No event store, notes, logs, spans, push or temporary files, and no error that carries the request. The import rule for the folder in `vite.config.ts` keeps out modules that store or send; widen it only for one that does neither. It cannot stop `Effect.log*`, `Effect.withSpan`, a named `Effect.fn`, `console` or `fetch`, so look for those in every change. The routes are listed as untraced in [`http.ts`](../../apps/server/src/http.ts), because even the time of a request tells of a chat.
- **Memory must not reach the disk.** [`HeapSnapshot`](../../apps/server/src/observability/HeapSnapshot.ts) refuses while a chat is open, and its log line does not say why. Anything new that dumps this process's memory has to ask `PrivateChat.inUse` first.
- **One fixed address.** The target is read once at open, with its checked IP address. The client uses Node's `http` directly: Effect's and `fetch` can take a proxy from the environment, look the name up again or follow a redirect. There is no fallback to another model. The server's model list is read again before every message, so a server that changed its model gets none of the words.
- **Bots off waits for it.** The chats are erased by a worker under `BotSwitch.whileOn`, so Off is in force only once every chat is gone and its model request is cut.
- **No agent reaches it.** There is no MCP tool, and sessions of agents and linked servers are refused outside `/mcp`.

The server cannot promise anything about the model server's own log, swap, or a core dump taken by the operating system.
