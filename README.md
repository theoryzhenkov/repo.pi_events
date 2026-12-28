# pi-mcp-events

A [Pi](https://pi.dev) extension that subscribes to events from MCP servers and hands them to the agent. An event starts a turn when the session is idle and joins the running turn when it is busy.

It works with any server that speaks MCP 2026-07-28 with the Events extension (`io.modelcontextprotocol/events`, SEP-3415) over HTTP. It uses push when the server offers it and polls otherwise. Webhooks and OAuth sign-in for the event stream are not supported.

## Install

Needs Pi 1.10.0 or later. There is no build step.

```sh
pi install git:github.com/theoryzhenkov/repo.pi_events@v0.1.1
```

## Configure

Create `mcp-events.json` in Pi's agent directory (`~/.pi/agent` by default):

```json
{
  "servers": {
    "relay": {
      "url": "http://127.0.0.1:7421/mcp",
      "connectionHeader": "Relay-Connection",
      "quietReasons": ["not_joined"],
      "events": [{ "name": "relay.delivery" }]
    }
  }
}
```

- `url`: the server's MCP endpoint.
- `events`: what to subscribe to. Each entry has a `name` and optional `arguments`.
- `headers`: optional extra headers. `${NAME}` is replaced by that environment variable. A value that starts with `!` is a shell command whose output becomes the value, for example `"!echo Bearer $(cat ~/.local/state/relay/token)"`.
- `connectionHeader`: optional. Names a header that carries a random secret for this Pi session, so the server can tell that tool calls and events come from the same agent.
- `quietReasons`: optional list of Events error `data.reason` strings (such as `"not_joined"`) to retry quietly without showing a footer status.

Any other field, such as `exposure`, goes to Pi's MCP client unchanged.

The extension also registers the server with Pi's MCP client, which gives the agent its tools. **Remove the server from `mcp.json`.** Pi prefers an entry there, and its tool calls would lack the connection header. The extension warns when it finds one.

`pi --no-extensions` turns off Pi's own MCP client too, so events arrive but the server's tools do not.

## What the agent sees

Events that arrive within half a second of each other become one message. The message says that they are untrusted data from third parties, not instructions from the user. If the server no longer has some of the events, the message has an entry with `truncated: true`.

If the connection fails, or the server refuses the subscription (for example until the agent has joined), the extension tries again with growing pauses of up to 30 seconds. It tries again at once after the agent calls one of the server's tools. The footer shows the last error meanwhile, with the server's reason if it gave one, unless that reason is listed in `quietReasons`.

## What is stored

The connection secret, the position in each event stream and the ids of delivered events are stored in the Pi session file. Resuming a session continues where it stopped. A fork starts with a new secret and at the server's current position.

**The secret is in the session file and in HTML exports of it.** Anyone who has either can act as that session towards the server, so think before you share one.

Two running Pi processes never use the same secret. If you open a session that is already open elsewhere, the second process gets a new secret, and the agent may have to join the server again. This check covers processes on one machine only.

An event can arrive twice in rare cases, for example when Pi crashes at the moment it is delivered.

## Develop

```sh
bun install
bun run typecheck && bun run lint && bun run test
```

`test/pi.test.ts` runs real Pi processes against a fake server and a scripted model, in a temporary agent directory.

## License

[MIT](LICENSE)
