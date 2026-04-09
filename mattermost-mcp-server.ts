#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

// ─── Mattermost API Client ───────────────────────────────────────────────────

class MattermostClient {
  private baseUrl: string;
  private token: string | null = null;
  private userId: string | null = null;

  constructor(baseUrl: string) {
    // Remove trailing slash
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  // Authenticate with email/username + password
  async login(loginId: string, password: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/api/v4/users/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ login_id: loginId, password }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(
        `Login failed (${res.status}): ${err.message || res.statusText}`
      );
    }

    // Token comes back in the response header
    this.token = res.headers.get("Token");
    if (!this.token) {
      throw new Error("Login succeeded but no Token header received");
    }

    const user = await res.json();
    this.userId = user.id;
    console.error(
      `✅ Logged in as ${user.username} (${user.email}) — user_id: ${user.id}`
    );
  }

  // Authenticate with a personal access token
  async loginWithToken(token: string): Promise<void> {
    this.token = token;
    const me = await this.request<{ id: string; username: string; email: string }>(
      "GET",
      "/api/v4/users/me"
    );
    this.userId = me.id;
    console.error(
      `✅ Authenticated via token as ${me.username} (${me.email}) — user_id: ${me.id}`
    );
  }

  private async request<T = any>(
    method: string,
    path: string,
    body?: unknown
  ): Promise<T> {
    if (!this.token) throw new Error("Not authenticated — call login() first");

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(
        `Mattermost API ${method} ${path} failed (${res.status}): ${err.message || err.detailed_error || res.statusText}`
      );
    }

    return res.json() as Promise<T>;
  }

  getMyUserId(): string {
    if (!this.userId) throw new Error("Not authenticated");
    return this.userId;
  }

  // ─── Teams ──────────────────────────────────────────────────────────────────

  async getMyTeams(): Promise<any[]> {
    return this.request("GET", "/api/v4/users/me/teams");
  }

  async getTeamByName(name: string): Promise<any> {
    return this.request("GET", `/api/v4/teams/name/${encodeURIComponent(name)}`);
  }

  // ─── Channels ───────────────────────────────────────────────────────────────

  async getMyChannels(teamId: string): Promise<any[]> {
    return this.request(
      "GET",
      `/api/v4/users/me/teams/${teamId}/channels`
    );
  }

  async getChannel(channelId: string): Promise<any> {
    return this.request("GET", `/api/v4/channels/${channelId}`);
  }

  async getChannelByName(teamId: string, channelName: string): Promise<any> {
    return this.request(
      "GET",
      `/api/v4/teams/${teamId}/channels/name/${encodeURIComponent(channelName)}`
    );
  }

  async searchChannels(teamId: string, term: string): Promise<any[]> {
    return this.request("POST", `/api/v4/teams/${teamId}/channels/search`, {
      term,
    });
  }

  async createDirectChannel(otherUserId: string): Promise<any> {
    return this.request("POST", "/api/v4/channels/direct", [
      this.getMyUserId(),
      otherUserId,
    ]);
  }

  // ─── Posts (Messages) ──────────────────────────────────────────────────────

  async getChannelPosts(
    channelId: string,
    page = 0,
    perPage = 30
  ): Promise<any> {
    return this.request(
      "GET",
      `/api/v4/channels/${channelId}/posts?page=${page}&per_page=${perPage}`
    );
  }

  async getPost(postId: string): Promise<any> {
    return this.request("GET", `/api/v4/posts/${postId}`);
  }

  async getPostThread(postId: string): Promise<any> {
    return this.request("GET", `/api/v4/posts/${postId}/thread`);
  }

  async createPost(channelId: string, message: string, rootId?: string): Promise<any> {
    return this.request("POST", "/api/v4/posts", {
      channel_id: channelId,
      message,
      ...(rootId ? { root_id: rootId } : {}),
    });
  }

  async searchPosts(teamId: string, terms: string, isOrSearch = false): Promise<any> {
    return this.request("POST", `/api/v4/teams/${teamId}/posts/search`, {
      terms,
      is_or_search: isOrSearch,
    });
  }

  // ─── Users ─────────────────────────────────────────────────────────────────

  async getUser(userId: string): Promise<any> {
    return this.request("GET", `/api/v4/users/${userId}`);
  }

  async getUserByUsername(username: string): Promise<any> {
    return this.request(
      "GET",
      `/api/v4/users/username/${encodeURIComponent(username)}`
    );
  }

  async searchUsers(term: string, teamId?: string): Promise<any[]> {
    return this.request("POST", "/api/v4/users/search", {
      term,
      ...(teamId ? { team_id: teamId } : {}),
    });
  }

  async getUserStatus(userId: string): Promise<any> {
    return this.request("GET", `/api/v4/users/${userId}/status`);
  }
}

// ─── Helper: format posts for readable output ───────────────────────────────

function formatPosts(postsData: any, users?: Map<string, string>): string {
  const { order, posts } = postsData;
  if (!order || order.length === 0) return "No messages found.";

  const lines: string[] = [];
  for (const postId of order) {
    const p = posts[postId];
    if (!p) continue;
    const time = new Date(p.create_at).toISOString();
    const author = users?.get(p.user_id) ?? p.user_id;
    const thread = p.root_id ? ` (reply to ${p.root_id})` : "";
    lines.push(`[${time}] ${author}${thread}:\n${p.message}\n`);
  }
  return lines.join("\n");
}

// ─── Bootstrap ───────────────────────────────────────────────────────────────

async function main() {
  // Read config from environment
  const MM_URL = process.env.MATTERMOST_URL;
  const MM_LOGIN = process.env.MATTERMOST_LOGIN_ID; // email or username
  const MM_PASS = process.env.MATTERMOST_PASSWORD;
  const MM_TOKEN = process.env.MATTERMOST_TOKEN; // personal access token (alternative)

  if (!MM_URL) {
    console.error("❌ MATTERMOST_URL environment variable is required");
    process.exit(1);
  }

  const mm = new MattermostClient(MM_URL);

  // Authenticate
  if (MM_TOKEN) {
    await mm.loginWithToken(MM_TOKEN);
  } else if (MM_LOGIN && MM_PASS) {
    await mm.login(MM_LOGIN, MM_PASS);
  } else {
    console.error(
      "❌ Provide either MATTERMOST_TOKEN or both MATTERMOST_LOGIN_ID + MATTERMOST_PASSWORD"
    );
    process.exit(1);
  }

  // ─── MCP Server ─────────────────────────────────────────────────────────

  const server = new McpServer(
    { name: "mattermost", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  // ── Tool: list_my_teams ─────────────────────────────────────────────────
  server.tool(
    "list_my_teams",
    "List all Mattermost teams the authenticated user belongs to",
    {},
    async () => {
      const teams = await mm.getMyTeams();
      const summary = teams.map(
        (t: any) =>
          `• ${t.display_name} (name: ${t.name}, id: ${t.id})`
      );
      return {
        content: [
          { type: "text", text: summary.join("\n") || "No teams found." },
        ],
      };
    }
  );

  // ── Tool: list_channels ─────────────────────────────────────────────────
  server.tool(
    "list_channels",
    "List channels the user belongs to in a team. Provide team_name or team_id.",
    {
      team_name: z.string().optional().describe("Team name (url-safe slug)"),
      team_id: z.string().optional().describe("Team GUID (alternative to team_name)"),
    },
    async ({ team_name, team_id }) => {
      let tid = team_id;
      if (!tid) {
        if (!team_name) throw new Error("Provide team_name or team_id");
        const team = await mm.getTeamByName(team_name);
        tid = team.id;
      }
      const channels = await mm.getMyChannels(tid!);
      const lines = channels.map(
        (c: any) =>
          `• #${c.name} — ${c.display_name} (type: ${c.type}, id: ${c.id})`
      );
      return {
        content: [
          { type: "text", text: lines.join("\n") || "No channels found." },
        ],
      };
    }
  );

  // ── Tool: read_channel_messages ─────────────────────────────────────────
  server.tool(
    "read_channel_messages",
    "Read recent messages from a channel. You can identify the channel by channel_id, or by team_name + channel_name.",
    {
      channel_id: z.string().optional().describe("Channel GUID"),
      team_name: z.string().optional().describe("Team name (needed with channel_name)"),
      channel_name: z.string().optional().describe("Channel name (url-safe slug)"),
      page: z.number().optional().default(0).describe("Page number (0-based)"),
      per_page: z
        .number()
        .optional()
        .default(20)
        .describe("Messages per page (max 200)"),
    },
    async ({ channel_id, team_name, channel_name, page, per_page }) => {
      let cid = channel_id;
      if (!cid) {
        if (!team_name || !channel_name)
          throw new Error(
            "Provide channel_id, or both team_name + channel_name"
          );
        const team = await mm.getTeamByName(team_name);
        const ch = await mm.getChannelByName(team.id, channel_name);
        cid = ch.id;
      }

      const postsData = await mm.getChannelPosts(cid!, page, per_page);

      // Resolve usernames for display
      const userIds = new Set<string>();
      for (const pid of postsData.order ?? []) {
        const p = postsData.posts?.[pid];
        if (p) userIds.add(p.user_id);
      }
      const userMap = new Map<string, string>();
      for (const uid of userIds) {
        try {
          const u = await mm.getUser(uid);
          userMap.set(uid, u.username);
        } catch {
          userMap.set(uid, uid);
        }
      }

      return {
        content: [
          { type: "text", text: formatPosts(postsData, userMap) },
        ],
      };
    }
  );

  // ── Tool: send_message ──────────────────────────────────────────────────
  server.tool(
    "send_message",
    "Send a message to a Mattermost channel. Identify the channel by channel_id, or by team_name + channel_name.",
    {
      channel_id: z.string().optional().describe("Channel GUID"),
      team_name: z.string().optional().describe("Team name"),
      channel_name: z.string().optional().describe("Channel name"),
      message: z.string().describe("Message content (supports Markdown)"),
      root_id: z.string().optional().describe("Post ID to reply to (thread reply)"),
    },
    async ({ channel_id, team_name, channel_name, message, root_id }) => {
      let cid = channel_id;
      if (!cid) {
        if (!team_name || !channel_name)
          throw new Error(
            "Provide channel_id, or both team_name + channel_name"
          );
        const team = await mm.getTeamByName(team_name);
        const ch = await mm.getChannelByName(team.id, channel_name);
        cid = ch.id;
      }

      const post = await mm.createPost(cid!, message, root_id);
      return {
        content: [
          {
            type: "text",
            text: `✅ Message sent (post_id: ${post.id}) to channel ${post.channel_id}`,
          },
        ],
      };
    }
  );

  // ── Tool: search_messages ───────────────────────────────────────────────
  server.tool(
    "search_messages",
    "Search for messages in a team. Supports Mattermost search modifiers like from:, in:, on:, before:, after:, and quoted phrases.",
    {
      team_name: z.string().optional().describe("Team name"),
      team_id: z.string().optional().describe("Team GUID (alternative)"),
      terms: z
        .string()
        .describe(
          'Search terms. Examples: "deployment", "from:john in:dev-team", "before:2025-03-15 urgent"'
        ),
      is_or_search: z
        .boolean()
        .optional()
        .default(false)
        .describe("Use OR logic instead of AND"),
    },
    async ({ team_name, team_id, terms, is_or_search }) => {
      let tid = team_id;
      if (!tid) {
        if (!team_name) throw new Error("Provide team_name or team_id");
        const team = await mm.getTeamByName(team_name);
        tid = team.id;
      }
      const results = await mm.searchPosts(tid!, terms, is_or_search);

      // Resolve usernames
      const userIds = new Set<string>();
      for (const pid of results.order ?? []) {
        const p = results.posts?.[pid];
        if (p) userIds.add(p.user_id);
      }
      const userMap = new Map<string, string>();
      for (const uid of userIds) {
        try {
          const u = await mm.getUser(uid);
          userMap.set(uid, u.username);
        } catch {
          userMap.set(uid, uid);
        }
      }

      const count = results.order?.length ?? 0;
      const header = `Found ${count} result(s) for "${terms}":\n\n`;
      return {
        content: [
          { type: "text", text: header + formatPosts(results, userMap) },
        ],
      };
    }
  );

  // ── Tool: get_thread ────────────────────────────────────────────────────
  server.tool(
    "get_thread",
    "Get a full message thread (a post and all its replies)",
    {
      post_id: z.string().describe("ID of the root post"),
    },
    async ({ post_id }) => {
      const thread = await mm.getPostThread(post_id);

      const userIds = new Set<string>();
      for (const pid of thread.order ?? []) {
        const p = thread.posts?.[pid];
        if (p) userIds.add(p.user_id);
      }
      const userMap = new Map<string, string>();
      for (const uid of userIds) {
        try {
          const u = await mm.getUser(uid);
          userMap.set(uid, u.username);
        } catch {
          userMap.set(uid, uid);
        }
      }

      return {
        content: [{ type: "text", text: formatPosts(thread, userMap) }],
      };
    }
  );

  // ── Tool: send_direct_message ───────────────────────────────────────────
  server.tool(
    "send_direct_message",
    "Send a direct message to a user by their username",
    {
      username: z.string().describe("Recipient's Mattermost username"),
      message: z.string().describe("Message content (supports Markdown)"),
    },
    async ({ username, message }) => {
      const user = await mm.getUserByUsername(username);
      const dm = await mm.createDirectChannel(user.id);
      const post = await mm.createPost(dm.id, message);
      return {
        content: [
          {
            type: "text",
            text: `✅ Direct message sent to @${username} (post_id: ${post.id})`,
          },
        ],
      };
    }
  );

  // ── Tool: get_user_info ─────────────────────────────────────────────────
  server.tool(
    "get_user_info",
    "Get information about a Mattermost user",
    {
      username: z.string().optional().describe("Username to look up"),
      user_id: z.string().optional().describe("User GUID (alternative)"),
    },
    async ({ username, user_id }) => {
      let user: any;
      if (user_id) {
        user = await mm.getUser(user_id);
      } else if (username) {
        user = await mm.getUserByUsername(username);
      } else {
        throw new Error("Provide username or user_id");
      }

      let status: any;
      try {
        status = await mm.getUserStatus(user.id);
      } catch {
        status = { status: "unknown" };
      }

      const info = [
        `Username: @${user.username}`,
        `Name: ${user.first_name || ""} ${user.last_name || ""}`.trim(),
        `Email: ${user.email || "hidden"}`,
        `Roles: ${user.roles}`,
        `Status: ${status.status}`,
        `ID: ${user.id}`,
        `Position: ${user.position || "—"}`,
        `Locale: ${user.locale || "en"}`,
      ];
      return { content: [{ type: "text", text: info.join("\n") }] };
    }
  );

  // ── Tool: search_users ──────────────────────────────────────────────────
  server.tool(
    "search_users",
    "Search for Mattermost users by name or username",
    {
      term: z.string().describe("Search term (name or username)"),
      team_name: z.string().optional().describe("Limit to a specific team"),
    },
    async ({ term, team_name }) => {
      let teamId: string | undefined;
      if (team_name) {
        const team = await mm.getTeamByName(team_name);
        teamId = team.id;
      }
      const users = await mm.searchUsers(term, teamId);
      const lines = users.map(
        (u: any) =>
          `• @${u.username} — ${u.first_name || ""} ${u.last_name || ""} (${u.email || "email hidden"}) [${u.roles}]`
      );
      return {
        content: [
          {
            type: "text",
            text: lines.join("\n") || "No users found.",
          },
        ],
      };
    }
  );

  // ── Connect transport and start ─────────────────────────────────────────
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("🚀 Mattermost MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
