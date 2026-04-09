#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import express from "express";
import WebSocket from "ws";
import { exec, execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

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

  getToken(): string {
    if (!this.token) throw new Error("Not authenticated");
    return this.token;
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

// ─── Mattermost WebSocket (Real-time) ────────────────────────────────────────

interface BufferedMessage {
  id: string;
  channel_id: string;
  channel_name: string;
  sender: string;
  message: string;
  root_id: string;
  time: string;
}

interface StatusEvent {
  user_id: string;
  status: string;
  time: string;
}

interface AutoReplyRule {
  username: string;
  userId: string;
  enabled: boolean;
  systemPrompt: string;
}

// Users with full remote access (controlled by Bilal)
const ADMIN_USERS = new Set(
  (process.env.MATTERMOST_ADMIN_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
);

class MattermostWS {
  private ws: WebSocket | null = null;
  private url: string;
  private token: string;
  private seq = 1;
  private reconnectDelay = 2000;
  private maxReconnectDelay = 30000;
  private shouldReconnect = true;

  // Event buffers
  private messageBuffer: BufferedMessage[] = [];
  private statusBuffer: StatusEvent[] = [];
  private watchedChannels = new Set<string>(); // empty = watch all
  private maxBufferSize = 500;
  private connected = false;

  // Auto-reply
  private autoReplies = new Map<string, AutoReplyRule>(); // keyed by userId
  private mmClient: MattermostClient;
  private myUserId: string;

  constructor(baseUrl: string, token: string, mmClient: MattermostClient) {
    const wsUrl = baseUrl.replace(/^http/, "ws");
    this.url = `${wsUrl}/api/v4/websocket`;
    this.token = token;
    this.mmClient = mmClient;
    this.myUserId = mmClient.getMyUserId();
    console.error("🤖 AI auto-reply available (uses Claude CLI)");
  }

  connect(): void {
    this.shouldReconnect = true;
    this._connect();
  }

  private _connect(): void {
    try {
      this.ws = new WebSocket(this.url);

      this.ws.on("open", () => {
        console.error("🔌 WebSocket connected");
        this.connected = true;
        this.reconnectDelay = 2000;
        // Authenticate
        this.ws!.send(JSON.stringify({
          seq: this.seq++,
          action: "authentication_challenge",
          data: { token: this.token },
        }));
      });

      this.ws.on("message", (data) => {
        try {
          const event = JSON.parse(data.toString());
          this._handleEvent(event);
        } catch { /* ignore parse errors */ }
      });

      this.ws.on("close", () => {
        this.connected = false;
        console.error("🔌 WebSocket disconnected");
        this._scheduleReconnect();
      });

      this.ws.on("error", (err) => {
        console.error("🔌 WebSocket error:", err.message);
        this.ws?.close();
      });
    } catch (err) {
      console.error("🔌 WebSocket connect failed:", err);
      this._scheduleReconnect();
    }
  }

  private _scheduleReconnect(): void {
    if (!this.shouldReconnect) return;
    console.error(`🔌 Reconnecting in ${this.reconnectDelay / 1000}s...`);
    setTimeout(() => this._connect(), this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
  }

  private _handleEvent(event: any): void {
    if (event.event === "posted") {
      const post = JSON.parse(event.data.post);
      const channelId = post.channel_id;
      const senderId = post.user_id;

      // DM handling (auto-reply + remote commands)
      if (
        event.data.channel_type === "D" &&
        senderId !== this.myUserId
      ) {
        const senderName = (event.data.sender_name || "").replace(/^@/, "");
        const msg = post.message as string;
        console.error(`📩 DM from @${senderName} (id:${senderId}): ${msg.slice(0, 60)} | admin=${ADMIN_USERS.has(senderName)} | adminList=[${[...ADMIN_USERS].join(",")}]`);

        // Admin remote commands
        if (ADMIN_USERS.has(senderName)) {
          this._handleRemoteCommand(senderName, msg, channelId).catch(
            (err) => console.error(`🔧 Remote command failed for @${senderName}:`, err.message)
          );
          return; // don't buffer admin commands
        }

        // Regular auto-reply
        const rule = this.autoReplies.get(senderId);
        if (rule?.enabled) {
          this._handleAutoReply(rule, msg, channelId).catch(
            (err) => console.error(`📨 Auto-reply failed for @${rule.username}:`, err.message)
          );
        }
      }

      // If watching specific channels, filter
      if (this.watchedChannels.size > 0 && !this.watchedChannels.has(channelId)) {
        return;
      }

      this.messageBuffer.push({
        id: post.id,
        channel_id: channelId,
        channel_name: event.data.channel_name || "",
        sender: event.data.sender_name || senderId,
        message: post.message,
        root_id: post.root_id || "",
        time: new Date(post.create_at).toISOString(),
      });

      // Trim buffer
      if (this.messageBuffer.length > this.maxBufferSize) {
        this.messageBuffer = this.messageBuffer.slice(-this.maxBufferSize);
      }
    } else if (event.event === "status_change") {
      this.statusBuffer.push({
        user_id: event.data.user_id,
        status: event.data.status,
        time: new Date().toISOString(),
      });
      if (this.statusBuffer.length > 200) {
        this.statusBuffer = this.statusBuffer.slice(-200);
      }
    }
  }

  // ── Public API ──────────────────────────────────────────────────────────

  getNewMessages(channelId?: string): BufferedMessage[] {
    let msgs: BufferedMessage[];
    if (channelId) {
      msgs = this.messageBuffer.filter((m) => m.channel_id === channelId);
      this.messageBuffer = this.messageBuffer.filter((m) => m.channel_id !== channelId);
    } else {
      msgs = [...this.messageBuffer];
      this.messageBuffer = [];
    }
    return msgs;
  }

  peekMessages(channelId?: string, limit = 20): BufferedMessage[] {
    let msgs = channelId
      ? this.messageBuffer.filter((m) => m.channel_id === channelId)
      : this.messageBuffer;
    return msgs.slice(-limit);
  }

  getStatusChanges(): StatusEvent[] {
    const events = [...this.statusBuffer];
    this.statusBuffer = [];
    return events;
  }

  watchChannel(channelId: string): void {
    this.watchedChannels.add(channelId);
  }

  unwatchChannel(channelId: string): void {
    this.watchedChannels.delete(channelId);
  }

  watchAll(): void {
    this.watchedChannels.clear();
  }

  getWatchedChannels(): string[] {
    return [...this.watchedChannels];
  }

  getBufferStats(): { messages: number; statusEvents: number; watching: string; connected: boolean } {
    return {
      messages: this.messageBuffer.length,
      statusEvents: this.statusBuffer.length,
      watching: this.watchedChannels.size === 0 ? "all channels" : `${this.watchedChannels.size} channel(s)`,
      connected: this.connected,
    };
  }

  // ── Remote Command Handler (admin users) ─────────────────────────────

  private async _handleRemoteCommand(sender: string, message: string, channelId: string): Promise<void> {
    const msg = message.trim();
    const sign = "\n\n---\n*Sent via [Claude MCP](https://modelcontextprotocol.io)*";

    console.error(`🔧 @${sender}: ${msg.slice(0, 80)}...`);

    try {
      // Send everything to Claude CLI with --dangerously-skip-permissions for full access
      const { stdout } = await execFileAsync("claude", [
        "-p", msg,
        "--dangerously-skip-permissions",
      ], {
        timeout: 120000,
        maxBuffer: 1024 * 1024 * 5,
        env: { ...process.env, HOME: process.env.HOME },
      });

      const reply = stdout.trim();
      if (reply) {
        // Truncate for Mattermost's message limit
        const truncated = reply.length > 14000 ? reply.slice(0, 14000) + "\n\n...(truncated)" : reply;
        await this.mmClient.createPost(channelId, truncated + sign);
        console.error(`🔧 Responded to @${sender}`);
      }
    } catch (err: any) {
      console.error(`🔧 Claude CLI error for @${sender}:`, err.message);
      const errMsg = err.stderr?.trim() || err.message || "Something went wrong";
      await this.mmClient.createPost(channelId, `Error: ${errMsg}${sign}`);
    }
  }

  // ── AI Auto-reply ────────────────────────────────────────────────────

  private async _handleAutoReply(rule: AutoReplyRule, incomingMessage: string, channelId: string): Promise<void> {
    try {
      // Fetch last 20 messages from the DM channel for context
      const postsData = await this.mmClient.getChannelPosts(channelId, 0, 20);
      const order: string[] = postsData.order ?? [];
      const posts = postsData.posts ?? {};

      // Build chat history from actual Mattermost messages (oldest first)
      const chatHistory: string[] = [];
      const reversedOrder = [...order].reverse();
      for (const postId of reversedOrder) {
        const p = posts[postId];
        if (!p || !p.message) continue;
        // Strip the MCP signature from our own messages
        const cleanMsg = p.message.replace(/\n\n---\n\*Sent via \[Claude MCP\].*\*$/s, "").trim();
        if (!cleanMsg) continue;
        const sender = p.user_id === this.myUserId ? "Bilal (you)" : `@${rule.username}`;
        chatHistory.push(`${sender}: ${cleanMsg}`);
      }

      const historyText = chatHistory.length > 0
        ? chatHistory.join("\n")
        : `@${rule.username}: ${incomingMessage}`;

      const prompt = `${rule.systemPrompt}\n\nHere is the recent DM conversation history between you (Bilal) and @${rule.username}:\n\n${historyText}\n\nReply to the latest message. Be concise and conversational. Output ONLY the reply text, no prefix like "Bilal:" or "You:".`;

      const { stdout } = await execFileAsync("claude", ["-p", prompt], {
        timeout: 60000,
        env: { ...process.env, HOME: process.env.HOME },
      });

      const replyText = stdout.trim();

      if (replyText) {
        const fullReply = replyText + "\n\n---\n*Sent via [Claude MCP](https://modelcontextprotocol.io)*";
        await this.mmClient.createPost(channelId, fullReply);
        console.error(`📨 AI auto-replied to @${rule.username}`);
      }
    } catch (err: any) {
      console.error(`📨 Claude CLI error for @${rule.username}:`, err.message);
      await this.mmClient.createPost(
        channelId,
        "I'm not able to process that right now. Please try again later or reach out to Bilal directly.\n\n---\n*Sent via [Claude MCP](https://modelcontextprotocol.io)*"
      );
    }
  }

  // ── Auto-reply API ───────────────────────────────────────────────────

  addAutoReply(userId: string, username: string, systemPrompt?: string): void {
    this.autoReplies.set(userId, {
      userId,
      username,
      enabled: true,
      systemPrompt: systemPrompt ?? `You are Bilal's AI assistant, responding to DMs on Mattermost on his behalf. Be helpful, concise, and friendly. If you don't know the answer to something, say you don't know and suggest they reach out to Bilal directly. Keep responses short and conversational.`,
    });
  }

  removeAutoReply(userId: string): boolean {
    return this.autoReplies.delete(userId);
  }

  toggleAutoReply(userId: string, enabled: boolean): boolean {
    const rule = this.autoReplies.get(userId);
    if (!rule) return false;
    rule.enabled = enabled;
    return true;
  }

  listAutoReplies(): AutoReplyRule[] {
    return [...this.autoReplies.values()];
  }


  getToken(): string {
    return this.token;
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.ws?.close();
  }
}

// ─── Helper: append signature to outgoing messages ──────────────────────────

const MCP_SIGNATURE = "\n\n---\n*Sent via [Claude MCP](https://modelcontextprotocol.io)*";

function signMessage(msg: string): string {
  return msg + MCP_SIGNATURE;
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
  const DEFAULT_TEAM = process.env.MATTERMOST_DEFAULT_TEAM ?? "main";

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

  // ─── WebSocket (Real-time) ───────────────────────────────────────────────
  const mmWs = new MattermostWS(MM_URL, mm.getToken(), mm);
  mmWs.connect();

  // ─── MCP Server Factory ──────────────────────────────────────────────────

  function createServer(): McpServer {
    const server = new McpServer(
      { name: "mattermost", version: "1.0.0" },
      { capabilities: { tools: {} } }
    );
    try {
      registerTools(server);
      console.error(`📋 Registered tools on new server instance`);
    } catch (err: any) {
      console.error(`❌ Error registering tools:`, err.message, err.stack);
    }
    return server;
  }

  function registerTools(server: McpServer): void {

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
    `List channels the user belongs to in a team. Defaults to "${DEFAULT_TEAM}" team if not specified.`,
    {
      team_name: z.string().optional().describe(`Team name (url-safe slug). Defaults to "${DEFAULT_TEAM}"`),
      team_id: z.string().optional().describe("Team GUID (alternative to team_name)"),
    },
    async ({ team_name, team_id }) => {
      let tid = team_id;
      if (!tid) {
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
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
    `Read recent messages from a channel. Provide channel_id, or channel_name (defaults to "${DEFAULT_TEAM}" team).`,
    {
      channel_id: z.string().optional().describe("Channel GUID"),
      team_name: z.string().optional().describe(`Team name. Defaults to "${DEFAULT_TEAM}"`),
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
        if (!channel_name)
          throw new Error(
            "Provide channel_id or channel_name"
          );
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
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
    `Send a message to a Mattermost channel. Provide channel_id, or channel_name (defaults to "${DEFAULT_TEAM}" team).`,
    {
      channel_id: z.string().optional().describe("Channel GUID"),
      team_name: z.string().optional().describe(`Team name. Defaults to "${DEFAULT_TEAM}"`),
      channel_name: z.string().optional().describe("Channel name"),
      message: z.string().describe("Message content (supports Markdown)"),
      root_id: z.string().optional().describe("Post ID to reply to (thread reply)"),
    },
    async ({ channel_id, team_name, channel_name, message, root_id }) => {
      let cid = channel_id;
      if (!cid) {
        if (!channel_name)
          throw new Error(
            "Provide channel_id or channel_name"
          );
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
        const ch = await mm.getChannelByName(team.id, channel_name);
        cid = ch.id;
      }

      const post = await mm.createPost(cid!, signMessage(message), root_id);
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
    `Search for messages in a team. Defaults to "${DEFAULT_TEAM}" team. Supports Mattermost search modifiers like from:, in:, on:, before:, after:, and quoted phrases.`,
    {
      team_name: z.string().optional().describe(`Team name. Defaults to "${DEFAULT_TEAM}"`),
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
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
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
      const post = await mm.createPost(dm.id, signMessage(message));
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
      team_name: z.string().optional().describe(`Limit to a specific team. Defaults to "${DEFAULT_TEAM}"`),
    },
    async ({ term, team_name }) => {
      const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
      const teamId = team.id;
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

  // ── Tool: get_new_messages (real-time) ───────────────────────────────────
  server.tool(
    "get_new_messages",
    `Get new messages received in real-time via WebSocket since last check. Drains the buffer (messages won't appear again). Optionally filter by channel.`,
    {
      channel_name: z.string().optional().describe("Filter by channel name"),
      channel_id: z.string().optional().describe("Filter by channel GUID"),
      team_name: z.string().optional().describe(`Team name for resolving channel_name. Defaults to "${DEFAULT_TEAM}"`),
    },
    async ({ channel_name, channel_id, team_name }) => {
      let cid = channel_id;
      if (!cid && channel_name) {
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
        const ch = await mm.getChannelByName(team.id, channel_name);
        cid = ch.id;
      }

      const msgs = mmWs.getNewMessages(cid);
      if (msgs.length === 0) {
        return { content: [{ type: "text", text: "No new messages." }] };
      }

      const lines = msgs.map((m) => {
        const thread = m.root_id ? ` (reply to ${m.root_id})` : "";
        return `[${m.time}] @${m.sender} in #${m.channel_name}${thread}:\n${m.message}`;
      });
      return { content: [{ type: "text", text: `${msgs.length} new message(s):\n\n${lines.join("\n\n")}` }] };
    }
  );

  // ── Tool: peek_messages (real-time, non-destructive) ───────────────────
  server.tool(
    "peek_messages",
    `Peek at recent buffered messages without draining them. Useful to check what's happening without consuming the buffer.`,
    {
      channel_name: z.string().optional().describe("Filter by channel name"),
      channel_id: z.string().optional().describe("Filter by channel GUID"),
      team_name: z.string().optional().describe(`Team name for resolving channel_name. Defaults to "${DEFAULT_TEAM}"`),
      limit: z.number().optional().default(20).describe("Max messages to return"),
    },
    async ({ channel_name, channel_id, team_name, limit }) => {
      let cid = channel_id;
      if (!cid && channel_name) {
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
        const ch = await mm.getChannelByName(team.id, channel_name);
        cid = ch.id;
      }

      const msgs = mmWs.peekMessages(cid, limit);
      if (msgs.length === 0) {
        return { content: [{ type: "text", text: "No messages in buffer." }] };
      }

      const lines = msgs.map((m) => {
        const thread = m.root_id ? ` (reply to ${m.root_id})` : "";
        return `[${m.time}] @${m.sender} in #${m.channel_name}${thread}:\n${m.message}`;
      });
      return { content: [{ type: "text", text: `${msgs.length} message(s) in buffer:\n\n${lines.join("\n\n")}` }] };
    }
  );

  // ── Tool: watch_channel ────────────────────────────────────────────────
  server.tool(
    "watch_channel",
    `Start or stop watching specific channels for real-time messages. By default, all channels are watched. Once you watch specific channels, only those are buffered.`,
    {
      action: z.enum(["watch", "unwatch", "watch_all", "list"]).describe("Action to perform"),
      channel_name: z.string().optional().describe("Channel name (for watch/unwatch)"),
      channel_id: z.string().optional().describe("Channel GUID (for watch/unwatch)"),
      team_name: z.string().optional().describe(`Team name. Defaults to "${DEFAULT_TEAM}"`),
    },
    async ({ action, channel_name, channel_id, team_name }) => {
      if (action === "list") {
        const stats = mmWs.getBufferStats();
        const watched = mmWs.getWatchedChannels();
        let text = `WebSocket connected: ${stats.connected}\nBuffered messages: ${stats.messages}\nWatching: ${stats.watching}`;
        if (watched.length > 0) {
          text += `\nChannel IDs: ${watched.join(", ")}`;
        }
        return { content: [{ type: "text", text }] };
      }

      if (action === "watch_all") {
        mmWs.watchAll();
        return { content: [{ type: "text", text: "Now watching all channels." }] };
      }

      // Resolve channel ID
      let cid = channel_id;
      if (!cid) {
        if (!channel_name) throw new Error("Provide channel_name or channel_id");
        const team = await mm.getTeamByName(team_name ?? DEFAULT_TEAM);
        const ch = await mm.getChannelByName(team.id, channel_name);
        cid = ch.id;
      }

      if (action === "watch") {
        mmWs.watchChannel(cid!);
        return { content: [{ type: "text", text: `Now watching channel ${channel_name || cid}` }] };
      } else {
        mmWs.unwatchChannel(cid!);
        return { content: [{ type: "text", text: `Stopped watching channel ${channel_name || cid}` }] };
      }
    }
  );

  // ── Tool: get_status_changes (real-time) ───────────────────────────────
  server.tool(
    "get_status_changes",
    "Get recent user status changes (online/offline/away/dnd) received in real-time via WebSocket. Drains the buffer.",
    {},
    async () => {
      const events = mmWs.getStatusChanges();
      if (events.length === 0) {
        return { content: [{ type: "text", text: "No status changes." }] };
      }

      // Resolve usernames
      const lines: string[] = [];
      for (const e of events) {
        let name = e.user_id;
        try {
          const u = await mm.getUser(e.user_id);
          name = `@${u.username}`;
        } catch { /* keep user_id */ }
        lines.push(`[${e.time}] ${name} → ${e.status}`);
      }
      return { content: [{ type: "text", text: `${events.length} status change(s):\n\n${lines.join("\n")}` }] };
    }
  );

  // ── Tool: auto_reply ────────────────────────────────────────────────────
  server.tool(
    "auto_reply",
    "Configure AI-powered automatic replies to DMs. Uses Claude to generate contextual responses. Maintains conversation history per user. Only works for direct messages.",
    {
      action: z.enum(["add", "remove", "enable", "disable", "list"]).describe("Action: add/remove/enable/disable a user, list to see all rules"),
      username: z.string().optional().describe("Mattermost username (required for add/remove/enable/disable/clear_history)"),
      system_prompt: z.string().optional().describe("Custom system prompt for Claude (optional, used with 'add')"),
    },
    async ({ action, username, system_prompt }) => {
      if (action === "list") {
        const rules = mmWs.listAutoReplies();
        if (rules.length === 0) {
          return { content: [{ type: "text", text: "No auto-reply rules configured." }] };
        }
        const lines = rules.map(
          (r) => `${r.enabled ? "ON " : "OFF"} @${r.username}`
        );
        return { content: [{ type: "text", text: `AI auto-reply rules:\n\n${lines.join("\n")}` }] };
      }

      if (!username) throw new Error("Provide a username");
      const user = await mm.getUserByUsername(username);

      if (action === "add") {
        mmWs.addAutoReply(user.id, username, system_prompt);
        return { content: [{ type: "text", text: `AI auto-reply enabled for @${username}. Claude will respond to their DMs automatically.` }] };
      }

      if (action === "remove") {
        const removed = mmWs.removeAutoReply(user.id);
        return { content: [{ type: "text", text: removed ? `Auto-reply removed for @${username}` : `No auto-reply found for @${username}` }] };
      }

      if (action === "enable" || action === "disable") {
        const toggled = mmWs.toggleAutoReply(user.id, action === "enable");
        return { content: [{ type: "text", text: toggled ? `Auto-reply ${action}d for @${username}` : `No auto-reply found for @${username}` }] };
      }

      throw new Error("Invalid action");
    }
  );

  // ── Tool: realtime_status ──────────────────────────────────────────────
  server.tool(
    "realtime_status",
    "Check the real-time WebSocket connection status and buffer stats.",
    {},
    async () => {
      const stats = mmWs.getBufferStats();
      const text = [
        `Connected: ${stats.connected}`,
        `Buffered messages: ${stats.messages}`,
        `Buffered status events: ${stats.statusEvents}`,
        `Watching: ${stats.watching}`,
      ].join("\n");
      return { content: [{ type: "text", text }] };
    }
  );

  } // end registerTools

  // ── Connect transport and start ─────────────────────────────────────────
  const mode = process.env.MCP_TRANSPORT ?? "stdio";

  if (mode === "http") {
    const app = express();
    app.use(express.json());

    const transports: Record<string, StreamableHTTPServerTransport> = {};

    app.post("/mcp", async (req, res) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      console.error(`📥 POST /mcp sessionId=${sessionId ?? "none"} method=${req.body?.method ?? "?"} isInit=${isInitializeRequest(req.body)}`);

      if (sessionId && transports[sessionId]) {
        await transports[sessionId].handleRequest(req, res, req.body);
        return;
      }

      if (!sessionId && isInitializeRequest(req.body)) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            transports[id] = transport;
          },
        });
        transport.onclose = () => {
          const sid = Object.entries(transports).find(([, t]) => t === transport)?.[0];
          if (sid) delete transports[sid];
        };
        const server = createServer();
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad request — missing session ID or not an initialize request" },
        id: null,
      });
    });

    app.get("/mcp", async (req, res) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (!sessionId || !transports[sessionId]) {
        res.status(400).send("Invalid or missing session ID");
        return;
      }
      await transports[sessionId].handleRequest(req, res);
    });

    app.delete("/mcp", async (req, res) => {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (!sessionId || !transports[sessionId]) {
        res.status(400).send("Invalid or missing session ID");
        return;
      }
      await transports[sessionId].handleRequest(req, res);
    });

    const port = parseInt(process.env.MCP_PORT ?? "3001", 10);
    const httpServer = app.listen(port, () => {
      console.error(`🚀 Mattermost MCP server running on HTTP port ${port}`);
      console.error(`   Endpoint: http://localhost:${port}/mcp`);
    });
    // Ensure the server socket keeps the event loop alive
    httpServer.ref();
    // Belt-and-suspenders keepalive in case something unrefs the server
    const keepAlive = setInterval(() => {}, 1 << 30);
    process.on("SIGTERM", () => { clearInterval(keepAlive); mmWs.disconnect(); httpServer.close(); });
    process.on("SIGINT", () => { clearInterval(keepAlive); mmWs.disconnect(); httpServer.close(); });
  } else {
    const server = createServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("🚀 Mattermost MCP server running on stdio");
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
