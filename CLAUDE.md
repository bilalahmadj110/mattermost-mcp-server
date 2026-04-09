# Mattermost MCP Server

## Project Overview
MCP server connecting Claude to Mattermost at `https://chat.codedistrict.com` (API v4).
User: `bilal.ahmad@codedistrict.com` (username: bilal.ahmad). Auth via email+password (no personal access token).

## Build & Run
```bash
npm run build        # tsc && chmod 755 build/index.js
npm start            # stdio mode (default)
```

## Transports
- **stdio** (default): for Claude CLI — `node build/index.js`
- **HTTP** (`MCP_TRANSPORT=http`): for Claude.ai web — port 3001, endpoint `/mcp`

## Environment Variables
| Variable | Required | Default | Description |
|---|---|---|---|
| `MATTERMOST_URL` | Yes | — | Base URL (e.g. `https://chat.codedistrict.com`) |
| `MATTERMOST_LOGIN_ID` | Yes* | — | Email or username |
| `MATTERMOST_PASSWORD` | Yes* | — | Password |
| `MATTERMOST_TOKEN` | Alt | — | Personal access token (alternative to login+password) |
| `MATTERMOST_DEFAULT_TEAM` | No | `main` | Default team slug when none specified |
| `MATTERMOST_ADMIN_USERS` | No | — | Comma-separated usernames with full remote Claude CLI access |
| `MCP_TRANSPORT` | No | `stdio` | `stdio` or `http` |
| `MCP_PORT` | No | `3001` | HTTP server port |

## Teams
- `main` (Code District) — **default team**
- `yg` (YG)

## Tools (15 total)
### Core
- `list_my_teams` — list teams
- `list_channels` — list channels (defaults to `main` team)
- `read_channel_messages` — read messages from a channel
- `send_message` — send to a channel (appends Claude MCP signature)
- `send_direct_message` — DM a user (appends Claude MCP signature)
- `search_messages` — full-text search with Mattermost modifiers
- `get_thread` — read a full message thread
- `get_user_info` — user profile + status
- `search_users` — search by name/username

### Real-time (WebSocket)
- `get_new_messages` — drain buffered real-time messages
- `peek_messages` — preview buffer without draining
- `watch_channel` — watch/unwatch specific channels
- `get_status_changes` — user online/offline/away changes
- `realtime_status` — WebSocket connection + buffer stats

### Auto-reply
- `auto_reply` — AI-powered auto-reply for DMs using Claude CLI. Actions: add/remove/enable/disable/list. Fetches last 20 messages from DM channel for context.

## Admin Remote Access
When `MATTERMOST_ADMIN_USERS` contains a username, DMs from that user go directly to `claude -p --dangerously-skip-permissions` with full system access. No command prefixes needed — natural language only.

## Architecture
- `src/index.ts` — single file: MattermostClient (REST), MattermostWS (WebSocket + auto-reply + admin), MCP server factory, tool registration, transport setup
- WebSocket connects at startup, auto-reconnects with exponential backoff (2s-30s)
- HTTP mode creates a new McpServer per session via `StreamableHTTPServerTransport`
- Message buffer: 500 max, status buffer: 200 max
- All outgoing messages include signature: `\n\n---\n*Sent via [Claude MCP](https://modelcontextprotocol.io)*`

## Deployment

### Claude CLI
Registered as `mattermost` MCP server with `user` scope in `~/.claude.json`.

### Claude.ai Web
Static ngrok domain: `https://sixthly-prossy-jong.ngrok-free.dev/mcp`

### Systemd Services (user-level, linger enabled)
```bash
systemctl --user status mattermost-mcp mattermost-mcp-ngrok   # check status
systemctl --user restart mattermost-mcp                        # restart both
journalctl --user -u mattermost-mcp -f                         # logs
```
- `mattermost-mcp.service` — MCP HTTP server on port 3001
- `mattermost-mcp-ngrok.service` — ngrok tunnel (depends on MCP service)
- Both: `Restart=always`, `RestartSec=5`, enabled on boot
- Service config: `~/.config/systemd/user/mattermost-mcp.service`

## Important Notes
- After `npm run build`, restart the systemd service to pick up changes
- Auto-reply rules and admin user sessions are in-memory — reset on service restart
- The WebSocket `sender_name` comes with `@` prefix — stripped in code
- `keepAlive` interval prevents node from exiting in HTTP mode
- SIGTERM handler closes WebSocket + HTTP server for clean shutdown
