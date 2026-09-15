# MCP API (`POST /api/mcp`)

Lets the UUAIS Mattermost AI agent read — and optionally write — Business Hub
data, so members can ask the bot "what's coming up?" in chat instead of opening
the app.

The endpoint speaks [Model Context Protocol](https://modelcontextprotocol.io)
over Streamable HTTP. It is stateless: every request carries its own bearer
token and nothing is remembered between calls.

## Setup

1. Generate a token (32+ characters, or the endpoint refuses to serve):

   ```bash
   openssl rand -base64 32
   ```

2. Set it in Vercel (Project → Settings → Environment Variables) and in your
   local `.env`:

   ```bash
   MCP_API_TOKEN=<the token>
   MCP_ALLOW_WRITES=false   # "true" also exposes the four write tools
   ```

3. Give the same value to whoever runs the agent — it goes in the agent's
   `CRM_MCP_TOKEN`. Send it over a DM, not a channel.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` must already be set; the tools
run through the service-role client.

## Security model

- **One shared bearer token.** Compared in constant time. No token, wrong
  token, or a token under 32 characters → `401`.
- **Service-role access, so RLS does not apply.** Authorisation happens once,
  at the token check. Treat the token as equivalent to a Business Hub editor
  account and rotate it if it ever leaks — changing `MCP_API_TOKEN` in Vercel
  is the full revocation.
- **Writes are off by default.** With `MCP_ALLOW_WRITES` unset, the four write
  tools are neither advertised nor callable; calling one anyway returns a
  refusal, not a mutation.
- **Personal tasks stay out.** `list_tasks` excludes `personal = true`
  unconditionally — there is no flag to opt in — and `update_task` refuses to
  touch them at all.
- **Not exposed at all:** notifications, chat messages, access requests and
  visit counts. They are per-user or admin-only in the app and have no reason
  to reach the agent.
- **Body cap** of 256 KB, JSON-RPC batches capped at 20 messages, and
  unexpected errors are logged server-side rather than returned to the caller.

## Tools

Read-only (always available):

| Tool             | Purpose                                                               |
| ---------------- | --------------------------------------------------------------------- |
| `list_team`      | Members with name, email and role — the bridge to Mattermost accounts |
| `list_tasks`     | Shared tasks, filterable by status, priority, assignee, due date      |
| `list_events`    | Events with date, status, venue, partner                              |
| `list_meetings`  | Internal and external meetings                                        |
| `list_companies` | Outreach pipeline, filterable by status and industry                  |
| `list_contacts`  | People at partner companies                                           |
| `list_info`      | Internal info pages: routines, guidelines, reference material         |
| `list_ideas`     | Ideas board posts with author, likes and comments                     |
| `list_contracts` | Generated contracts: company, event type, price (no contract text)    |
| `upcoming`       | One digest of events, meetings, tasks due and overdue tasks           |
| `search`         | Free-text across companies, contacts, events, tasks, info and ideas   |

Write (only when `MCP_ALLOW_WRITES=true`):

| Tool                            | Purpose                                |
| ------------------------------- | -------------------------------------- |
| `create_task` / `update_task`   | Shared tasks only, never personal ones |
| `create_event` / `update_event` | Events                                 |

Assignees are accepted as a name, an email or a UUID and resolved against
`profiles`, so the agent never has to handle raw ids.

## Checking it works

```bash
curl -s -X POST https://uuaibiz.vercel.app/api/mcp \
  -H "Authorization: Bearer $MCP_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
```

Eleven names read-only, fifteen with writes enabled. Without the header you
should get `401`, and a plain `GET` returns `405` by design — the server has
nothing to stream, so it declines the SSE channel and clients fall back to
plain request/response.

## Layout

| File                             | Role                                            |
| -------------------------------- | ----------------------------------------------- |
| `src/routes/api/mcp.ts`          | Route: auth, body limits, method handling       |
| `src/lib/mcp/protocol.server.ts` | JSON-RPC / MCP dispatch, token comparison       |
| `src/lib/mcp/tools.server.ts`    | The tools themselves and their Supabase queries |

Adding a tool means adding one `ToolDef` to `ALL_TOOLS` — set `write: true` if
it mutates, and it is gated automatically.
