# Mattermost MCP Server

An MCP (Model Context Protocol) server that connects AI assistants like Claude to your Mattermost instance. Read messages, send messages, search conversations, and manage channels — all through natural language.

## Features

| Tool | Description |
|------|-------------|
| `list_my_teams` | List all teams you belong to |
| `list_channels` | List channels in a team |
| `read_channel_messages` | Read recent messages from a channel |
| `send_message` | Send a message to a channel (supports threads) |
| `send_direct_message` | Send a DM to a user by username |
| `search_messages` | Full-text search with modifiers (`from:`, `in:`, `on:`, etc.) |
| `get_thread` | Read a full message thread |
| `get_user_info` | Look up user profile and status |
| `search_users` | Search for users by name |

## Setup

### 1. Install dependencies

```bash
mkdir mattermost-mcp-server && cd mattermost-mcp-server
# Copy package.json, tsconfig.json, and src/index.ts into place
npm install
```

### 2. Build

```bash
npm run build
```

### 3. Configure environment variables

Create a `.env` file or set these in your shell:

```bash
# Required — your Mattermost server URL
export MATTERMOST_URL="https://your-mattermost.example.com"

# Option A: Email/username + password login
export MATTERMOST_LOGIN_ID="your-email@example.com"
export MATTERMOST_PASSWORD="your-password"

# Option B: Personal access token (recommended for bots/integrations)
# export MATTERMOST_TOKEN="your-personal-access-token"
```

**To create a personal access token:**
1. Go to **Profile → Security → Personal Access Tokens**
2. Click **Create Token**, give it a description, and save
3. Copy the token immediately (it won't be shown again)

> Note: Your Mattermost admin may need to enable personal access tokens in **System Console → Integrations → Integration Management**.

### 4. Test with MCP Inspector

```bash
MATTERMOST_URL="https://mm.example.com" \
MATTERMOST_LOGIN_ID="you@example.com" \
MATTERMOST_PASSWORD="pass" \
npx @modelcontextprotocol/inspector build/index.js
```

### 5. Configure in Claude Desktop

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mattermost": {
      "command": "node",
      "args": ["/absolute/path/to/mattermost-mcp-server/build/index.js"],
      "env": {
        "MATTERMOST_URL": "https://your-mattermost.example.com",
        "MATTERMOST_LOGIN_ID": "your-email@example.com",
        "MATTERMOST_PASSWORD": "your-password"
      }
    }
  }
}
```

## Usage Examples

Once connected to Claude (or any MCP client), you can say things like:

- *"Show me the teams I'm on"*
- *"List channels in the engineering team"*
- *"Read the last 10 messages from #general"*
- *"Send 'Build is green ✅' to #dev-updates"*
- *"Search for messages about 'deployment' from john in the last week"*
- *"DM @sarah saying 'Meeting moved to 3pm'"*
- *"Who is @mike? What's his status?"*

## Project Structure

```
mattermost-mcp-server/
├── src/
│   └── index.ts          # MCP server + Mattermost API client
├── build/                 # Compiled JS (generated)
├── package.json
├── tsconfig.json
└── README.md
```

## Search Modifiers

The `search_messages` tool supports Mattermost's search syntax:

| Modifier | Example | Description |
|----------|---------|-------------|
| `from:` | `from:john` | Messages from a specific user |
| `in:` | `in:dev-team` | Messages in a specific channel |
| `on:` | `on:2025-03-15` | Messages on a specific date |
| `before:` | `before:2025-03-15` | Messages before a date |
| `after:` | `after:2025-03-01` | Messages after a date |
| `"phrase"` | `"code review"` | Exact phrase match |

Combine them: `from:john in:dev-team "code review" after:2025-01-01`

## Troubleshooting

- **Login fails with 401**: Double-check your email/password. Ensure the account isn't locked or MFA-protected (if MFA is on, you'll need a personal access token instead).
- **"No Token header received"**: Some Mattermost proxies strip custom headers. Try using a personal access token.
- **Channels/messages empty**: Make sure the authenticated user is a member of the team and channel you're querying.
- **Permission errors (403)**: The user may lack the required role. Bot accounts need `post:all` or `post:channels` permissions.
