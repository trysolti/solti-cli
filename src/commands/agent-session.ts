/**
 * `solti agent-session` — Agent Sessions (change 134, WS-CLIENTS; plan.md §7
 * REST contract + §7.1 chat WS protocol + §12 CLI section).
 *
 * REST surface (api.solti.run/1, project-scoped via X-Solti-Project-Id — the
 * shared `request()` client handles scoping/auth):
 *   POST   /1/agent-sessions                     create
 *   GET    /1/agent-sessions?status&limit&offset list (newest first)
 *   GET    /1/agent-sessions/{idOrName}          get (idOrName, UUID precedence)
 *   DELETE /1/agent-sessions/{idOrName}          delete (terminal only)
 *   POST   /1/agent-sessions/{idOrName}/stop     graceful stop
 *   GET    /1/agent-sessions/{idOrName}/logs     seq-cursor reader (jobs pattern)
 *   GET    /1/agent-sessions/{idOrName}/metrics  linked job's CPU/mem series
 *   GET    /1/agent-sessions/{idOrName}/usage    usage summary (get renders it
 *                                                when the session row omits it)
 *
 * Chat (interactive attach) — `wss://<gateway>/1/agent-sessions/{id}/stream`
 * (plan §7.1). The gateway edge-authenticates the user: the CLI cannot set
 * custom headers on the platform WebSocket, so the credential is passed via
 * the Sec-WebSocket-Protocol subprotocol — the same mechanism the dashboard
 * uses for its short-lived access token. `protocol_version=1` rides the URL
 * as the compat gate; after connect the CLI sends `sync {fromSeq:0}` to
 * replay history, streams `message.delta` inline, prints finalized
 * `message.completed` blocks, dimmed `tool.update` / `session.state` lines,
 * and forwards stdin lines as `send` records. Ctrl-C detaches (never stops
 * the session). Roles: writes (create/send/stop) require admin/developer,
 * reads viewer+ — the server enforces, the CLI only documents.
 *
 * CONTRACT-GAP NOTE (change 134 WS-CLIENTS): the exact subprotocol spelling
 * (raw token vs. prefixed) and the handshake carrier for protocol_version
 * (query param here) are being finalized in the OpenAPI/protocol doc; both
 * are isolated below (AUTH_SUBPROTOCOL_TOKEN / PROTOCOL_VERSION) so they can
 * follow the landed gateway contract without touching the command logic.
 */

import { ApiError, request, resolveApiUrlOverride, resolveCredentials } from "../api/client.js";
import { ensureFreshAccessToken } from "../auth/oauth.js";
import { normalizeLogContent } from "./job.js";
import { parsePositiveInt } from "../lib/parse.js";

// Response field spellings per plan §6/§7: snake_case base columns with the
// observability-camelCase exceptions the get route is specified to include
// (imageTag, idleDeadlineAt, lastActivityAt, usage).
export interface AgentSession {
  id: string;
  name: string;
  status: string;
  termination_reason?: string | null;
  model?: string;
  imageTag?: string;
  idleDeadlineAt?: string | null;
  lastActivityAt?: string | null;
  error_message?: string | null;
  job_id?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  usage?: Record<string, unknown> | null;
}

/** GET /1/agent-sessions/{id}/logs response (jobs LogPage shape, sessionId keyed). */
export interface AgentSessionLogPage {
  sessionId?: string;
  objects: Array<{ seq: number; bytes?: number; content: string }>;
  lastSeq: number;
}

interface MetricPoint {
  ts: string;
  cpuPercent: number;
  memBytes: number;
}

export const SESSION_TERMINAL_STATES = new Set(["terminated", "failed"]);

// --- create -------------------------------------------------------------------

export async function agentSessionCreate(
  options: {
    name?: string;
    model?: string;
    cpu?: string;
    memory?: string;
    volume?: string;
    json?: boolean;
  } = {},
): Promise<void> {
  const resources: { cpu?: number; memory?: string } = {};
  if (options.cpu !== undefined) {
    const cpu = Number(options.cpu);
    if (!Number.isFinite(cpu) || cpu <= 0) throw new Error(`Invalid --cpu '${options.cpu}' — expected a positive number`);
    resources.cpu = cpu;
  }
  if (options.memory !== undefined) resources.memory = options.memory;

  // POST /1/agent-sessions body (plan §7): name?, model?, resources?,
  // storage? (storage connection name; omitted → the project's auto-managed
  // `agent-sessions` volume, created on first use).
  const payload: Record<string, unknown> = {
    name: options.name,
    model: options.model,
    storage: options.volume,
  };
  if (Object.keys(resources).length > 0) payload.resources = resources;

  const session = (await request("agent-sessions/", { method: "POST", body: payload })) as AgentSession;
  if (options.json) {
    console.log(JSON.stringify(session, null, 2));
    return;
  }
  console.log("NAME | ID | STATUS | MODEL");
  console.log(`${session.name} | ${session.id} | ${session.status} | ${session.model ?? "—"}`);
}

// --- list ---------------------------------------------------------------------

export async function agentSessionList(
  options: { status?: string; limit?: string; offset?: string; json?: boolean } = {},
): Promise<void> {
  // ?status= / ?limit (default 50, max 200) / ?offset — forwarded verbatim;
  // the API validates (workflows/cronjobs precedent).
  const query = new URLSearchParams();
  if (options.status !== undefined) query.set("status", options.status);
  if (options.limit !== undefined) query.set("limit", options.limit);
  if (options.offset !== undefined) query.set("offset", options.offset);
  const qs = query.toString();
  // Trailing slash: collection routes live at /1/agent-sessions/ (jobs
  // precedent — a bare /1/agent-sessions 307-redirects behind the TLS LB).
  const data = (await request(`agent-sessions/${qs ? `?${qs}` : ""}`)) as { sessions?: AgentSession[] };
  const sessions = data.sessions ?? [];
  if (options.json) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  if (sessions.length === 0) {
    console.log("No agent sessions. Create one with `solti agent-session create --name <n>`.");
    return;
  }
  console.log("ID | NAME | STATUS | MODEL | CREATED | ENDED");
  for (const session of sessions) {
    console.log(
      `${session.id} | ${session.name} | ${session.status} | ${session.model ?? "—"} | ${
        session.created_at ?? "—"
      } | ${session.ended_at ?? "—"}`,
    );
  }
}

// --- get ----------------------------------------------------------------------

export async function agentSessionGet(idOrName: string, options: { json?: boolean } = {}): Promise<void> {
  const session = (await request(`agent-sessions/${idOrName}`)) as AgentSession;
  if (options.json) {
    console.log(JSON.stringify(session, null, 2));
    return;
  }
  console.log(`Name:         ${session.name}`);
  console.log(`ID:           ${session.id}`);
  console.log(`Status:       ${session.status}`);
  if (session.termination_reason) console.log(`Ended due to: ${session.termination_reason}`);
  console.log(`Model:        ${session.model ?? "—"}`);
  console.log(`Image tag:    ${session.imageTag ?? "—"}`);
  console.log(`Created:      ${session.created_at ?? "—"}`);
  console.log(`Last activity:${session.lastActivityAt ? ` ${session.lastActivityAt}` : " —"}`);
  console.log(`Idle deadline:${session.idleDeadlineAt ? ` ${session.idleDeadlineAt}` : " —"}`);
  console.log(`Ended:        ${session.ended_at ?? "—"}`);
  if (session.error_message) console.log(`Error:        ${session.error_message}`);

  // Usage summary: prefer the session row's `usage`; when the row omits it,
  // try the dedicated reader and ignore 404 (usage may not be collected yet).
  let usage = session.usage ?? null;
  if (usage === null) {
    try {
      usage = (await request(`agent-sessions/${session.id}/usage`)) as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }
  if (usage !== null && Object.keys(usage).length > 0) {
    console.log("\nUsage:");
    console.log(JSON.stringify(usage, null, 2));
  }
}

// --- stop / delete ------------------------------------------------------------

export async function agentSessionStop(idOrName: string): Promise<void> {
  await request(`agent-sessions/${idOrName}/stop`, { method: "POST" });
  console.log(`Stop requested for ${idOrName}.`);
}

export async function agentSessionDelete(
  idOrName: string,
  options: { yes?: boolean } = {},
): Promise<void> {
  // Confirmation pattern mirrors projectDelete/organizationDelete/workflow
  // cancel: no interactive prompt — refuse until --yes. Deletion is hard and
  // clears the session's area on its volume (auto-managed: whole area;
  // user-supplied volume: the .solti-agent metadata prefix only).
  if (!options.yes) {
    console.error(
      "This permanently deletes the session and its session area on the volume. Re-run with --yes to confirm.",
    );
    process.exitCode = 1;
    return;
  }
  await request(`agent-sessions/${idOrName}`, { method: "DELETE" });
  console.log(`Deleted ${idOrName}.`);
}

// --- logs (jobs --follow cursor pattern) ---------------------------------------

export interface SessionLogsDeps {
  /** First seq to fetch (default 1; `--from-seq`). */
  startSeq?: number;
  /** Fetches a page; `null` = no logs ingested yet (404). */
  fetchPage: (fromSeq: number) => Promise<AgentSessionLogPage | null>;
  /** Returns the session status for the terminal-state auto-stop, if available. */
  fetchStatus?: () => Promise<string | undefined>;
  onEntries: (entries: AgentSessionLogPage["objects"], json: boolean) => void;
  onPending?: () => void;
  follow: boolean;
  json: boolean;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Cursor-polling loop over the seq-cursor log reader (plan §7: "same reader
 * pattern as jobs"). Pages seq-ascending objects with fromSeq <= seq; the
 * cursor resumes at lastSeq + 1. With --follow it polls every 4 s and
 * auto-stops when the session reaches a terminal state; Ctrl-C interrupts. */
export async function pollSessionLogs(deps: SessionLogsDeps): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const pollMs = deps.pollMs ?? 4000;
  let cursor = deps.startSeq ?? 1;
  for (;;) {
    let page: AgentSessionLogPage | null = null;
    try {
      page = await deps.fetchPage(cursor);
    } catch (error) {
      if (error instanceof ApiError && error.status === 503) {
        console.error("Log streaming is not configured.");
        process.exitCode = 1;
        return;
      }
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      // 404 = no logs ingested yet: a one-shot empty state, or (with
      // --follow) keep waiting for the first batch.
    }
    if (page !== null && page.objects.length > 0) {
      deps.onEntries(page.objects, deps.json);
      cursor = page.lastSeq + 1;
    } else if (page === null) {
      deps.onPending?.();
    }
    if (!deps.follow) return;
    const status = await deps.fetchStatus?.();
    if (status !== undefined && SESSION_TERMINAL_STATES.has(status)) return;
    await sleep(pollMs);
  }
}

function printLogEntries(entries: AgentSessionLogPage["objects"], json: boolean): void {
  if (json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  for (const entry of entries) {
    // Session-server runtime logs ride the same fluent-bit/docker-json relay
    // as jobs (LOG_SCOPE=platform) — normalize identically.
    process.stdout.write(normalizeLogContent(entry.content));
  }
}

export async function agentSessionLogs(
  idOrName: string,
  options: { follow?: boolean; fromSeq?: string; limit?: string; json?: boolean } = {},
): Promise<void> {
  const fromSeq = parsePositiveInt(options.fromSeq, "--from-seq", 1);
  const limit = parsePositiveInt(options.limit, "--limit", 20);
  await pollSessionLogs({
    startSeq: fromSeq,
    follow: options.follow === true,
    json: options.json === true,
    fetchPage: async (cursor) => {
      try {
        return (await request(
          `agent-sessions/${idOrName}/logs?fromSeq=${cursor}&limit=${limit}`,
        )) as AgentSessionLogPage;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    fetchStatus: options.follow
      ? async () => {
          const session = (await request(`agent-sessions/${idOrName}`)) as { status?: string };
          return session.status;
        }
      : undefined,
    onEntries: printLogEntries,
    onPending: () => {
      console.log("No logs yet.");
    },
    pollMs: 4000,
  });
}

// --- metrics --------------------------------------------------------------------

export async function agentSessionMetrics(
  idOrName: string,
  options: { json?: boolean } = {},
): Promise<void> {
  let data: { sessionId?: string; points: MetricPoint[] };
  try {
    data = (await request(`agent-sessions/${idOrName}/metrics`)) as { points: MetricPoint[] };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      console.log("No metrics collected.");
      return;
    }
    throw error;
  }
  if (options.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (data.points.length === 0) {
    console.log("No metrics collected.");
    return;
  }
  console.log("TIMESTAMP | CPU % | MEM (MB)");
  for (const point of data.points) {
    const memMb = (point.memBytes / 1048576).toFixed(1);
    console.log(`${point.ts} | ${point.cpuPercent.toFixed(1)} | ${memMb}`);
  }
}

// --- chat (interactive attach, plan §7.1) ---------------------------------------

/** Compat gate for the chat handshake (plan §7.1: protocol_version 1). */
export const CHAT_PROTOCOL_VERSION = 1;
/** Keepalive cadence — the gateway idle-closes connections silent for 10 min. */
const CHAT_PING_MS = 30_000;

export function chatWsUrl(gatewayUrl: string, sessionId: string): string {
  return `${gatewayUrl.replace(/\/$/, "")}/1/agent-sessions/${sessionId}/stream?protocol_version=${CHAT_PROTOCOL_VERSION}`;
}

/** Derives the session-gateway base URL from the API base (plan §14 host
 * rules: api.solti.run → wss://agents.solti.run; preview.api.solti.run →
 * wss://preview.agents.solti.run). A --gateway override wins; localhost-style
 * dev hosts downgrade to ws://. */
export function deriveGatewayUrl(apiBaseOverride: string | null, gatewayOverride?: string): string {
  if (gatewayOverride !== undefined && gatewayOverride !== "") {
    return gatewayOverride.replace(/\/+$/, "");
  }
  const base = (apiBaseOverride ?? "https://api.solti.run").replace(/\/+$/, "").replace(/\/1$/, "");
  let host = "api.solti.run";
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(base) ? base : `https://${base}`).host;
  } catch {
    // keep the default host on an unparseable override
  }
  if (host.startsWith("preview.api.")) host = `preview.agents.${host.slice("preview.api.".length)}`;
  else if (host.startsWith("api.")) host = `agents.${host.slice("api.".length)}`;
  const insecure =
    host.startsWith("localhost") || host.startsWith("127.") || host.startsWith("[::1") || host.startsWith("0.0.0.0");
  return `${insecure ? "ws" : "wss"}://${host}`;
}

/** Rendering state for the chat record loop. */
export interface ChatRenderState {
  /** Highest seq seen (drives reconnect re-sync in future harnesses). */
  lastSeq: number;
  /** Seq whose deltas are currently streaming inline. */
  activeSeq: number | null;
  /** Whether a delta prefix (`[assistant] `) has already been written. */
  streaming: boolean;
}

export function initialChatRenderState(): ChatRenderState {
  return { lastSeq: 0, activeSeq: null, streaming: false };
}

export interface ChatRecordView {
  /** Complete lines (printed as-is, each already newline-terminated). */
  lines: string[];
  /** Text to stream inline (no newline). */
  inline?: string;
  /** Set on an `error` record (the server closes on fatal errors). */
  fatal?: boolean;
}

const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

function dimLine(text: string): string {
  return `${DIM}${text}${RESET}\n`;
}

function dimNote(text: string): string {
  return `${DIM}${text}${RESET}`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return JSON.stringify(content);
}

/** Pure renderer for VM→client chat records (plan §7.1). Returns the output
 * fragments and the next state; the caller does the I/O. Semantics:
 * `message.delta` streams inline after a `[assistant] ` prefix; a
 * `message.completed` that was streamed closes the line (the deltas already
 * shown are superseded by the completed content), otherwise it prints as a
 * full block; `tool.update` and `session.state` are dimmed status lines; an
 * `error` record flags fatal (the server closes on fatal errors). */
export function renderChatRecord(
  record: Record<string, unknown>,
  state: ChatRenderState,
): { view: ChatRecordView; state: ChatRenderState } {
  const next: ChatRenderState = { ...state };
  const type = record.type;
  const lines: string[] = [];
  let inline: string | undefined;
  let fatal = false;

  if (type === "message.accepted") {
    const seq = typeof record.seq === "number" ? record.seq : undefined;
    if (seq !== undefined) next.lastSeq = Math.max(next.lastSeq, seq);
    lines.push(dimLine(`→ sent (seq ${seq ?? "?"})`));
  } else if (type === "message.delta") {
    const seq = typeof record.seq === "number" ? record.seq : undefined;
    const delta = typeof record.delta === "string" ? record.delta : "";
    if (seq !== undefined && next.activeSeq !== seq) {
      // Begin a new assistant block.
      inline = `[assistant] ${delta}`;
      next.activeSeq = seq;
      next.streaming = true;
    } else {
      inline = delta;
    }
    if (seq !== undefined) next.lastSeq = Math.max(next.lastSeq, seq);
  } else if (type === "message.completed") {
    const seq = typeof record.seq === "number" ? record.seq : undefined;
    if (seq !== undefined) next.lastSeq = Math.max(next.lastSeq, seq);
    if (next.streaming && next.activeSeq === seq) {
      // Close the streamed line; the delta text already shown is superseded.
      lines.push("\n");
    } else {
      const role = typeof record.role === "string" ? record.role : "assistant";
      lines.push(`[${role}] ${contentText(record.content)}\n`);
    }
    next.streaming = false;
    next.activeSeq = null;
  } else if (type === "tool.update") {
    if (next.streaming) {
      // Keep tool lines clean below the streamed text.
      lines.push("\n");
      next.streaming = false;
    }
    const tool = typeof record.tool === "string" ? record.tool : "tool";
    const phase = typeof record.phase === "string" ? record.phase : "";
    const summary = typeof record.summary === "string" ? record.summary : "";
    lines.push(dimLine(`  · ${tool}${phase ? ` (${phase})` : ""}${summary ? `: ${summary}` : ""}`));
  } else if (type === "session.state") {
    if (next.streaming) {
      lines.push("\n");
      next.streaming = false;
    }
    const status = typeof record.status === "string" ? record.status : "?";
    const idle = typeof record.idleDeadlineAt === "string" ? record.idleDeadlineAt : undefined;
    const model = typeof record.model === "string" ? record.model : undefined;
    lines.push(
      dimLine(`— session ${status}${idle ? ` · idle until ${idle}` : ""}${model ? ` · model ${model}` : ""}`),
    );
  } else if (type === "error") {
    if (next.streaming) {
      lines.push("\n");
      next.streaming = false;
    }
    const code = typeof record.code === "string" ? record.code : "error";
    const message = typeof record.message === "string" ? record.message : "";
    lines.push(`error: ${code}${message ? `: ${message}` : ""}\n`);
    fatal = true;
  }
  // `ping`/`pong` and unknown record types are ignored (protocol evolution).

  return { view: { lines, inline, fatal }, state: next };
}

export async function agentSessionChat(
  idOrName: string,
  options: { gateway?: string } = {},
): Promise<void> {
  if (typeof WebSocket === "undefined") {
    throw new Error("`solti agent-session chat` requires Node.js >= 22 (global WebSocket support).");
  }

  // The gateway wants the session id in the path — resolve idOrName via the
  // REST get (UUID precedence there).
  const session = (await request(`agent-sessions/${idOrName}`)) as AgentSession;

  const target = await resolveCredentials();
  if (target.credentials === null) {
    throw new Error(
      "No credentials found. Run `solti account login`, or set SOLTI_API_KEY and SOLTI_PROJECT_ID.",
    );
  }
  const credentials = target.credentials;
  const token =
    credentials.kind === "api_key"
      ? credentials.apiKey!
      : await ensureFreshAccessToken(credentials.account!);

  const gateway = deriveGatewayUrl(await resolveApiUrlOverride(), options.gateway);
  // The platform WebSocket client cannot set an Authorization header, so the
  // credential rides the Sec-WebSocket-Protocol subprotocol — the same
  // mechanism the dashboard uses for its short-lived access token (plan §7.1).
  const ws = new WebSocket(chatWsUrl(gateway, session.id), [token]);

  let state = initialChatRenderState();
  let ping: ReturnType<typeof setInterval> | undefined;

  const detach = (fatal: boolean) => {
    if (ping !== undefined) clearInterval(ping);
    try {
      ws.close(1000, "client detach");
    } catch {
      // already closing/closed
    }
    process.exitCode = fatal ? 1 : 0;
    // Detach must not linger on the readline/stdin handles.
    process.exit(fatal ? 1 : 0);
  };

  // Ctrl-C detaches cleanly — it never stops the session (plan §7.1).
  process.on("SIGINT", () => detach(false));

  ws.addEventListener("open", () => {
    console.error(
      dimNote(
        `attached to ${session.name} (${session.status}) — Ctrl-C to detach; sending requires developer+ role`,
      ),
    );
    // Initial load / reconnect catch-up: replay everything from seq 0.
    ws.send(JSON.stringify({ type: "sync", fromSeq: 0 }));
    ping = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "ping" }));
    }, CHAT_PING_MS);
  });

  ws.addEventListener("message", (event) => {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
    } catch {
      return; // non-JSON frame — ignore
    }
    const { view, state: next } = renderChatRecord(record, state);
    state = next;
    if (view.inline !== undefined) process.stdout.write(view.inline);
    for (const line of view.lines) process.stdout.write(line);
    if (view.fatal) detach(true);
  });

  ws.addEventListener("error", () => {
    // The close event follows; the protocol-level `error` record (rendered
    // above) carries the server's message.
  });

  ws.addEventListener("close", () => {
    console.error(dimNote("detached — the session keeps running"));
    if (ping !== undefined) clearInterval(ping);
    process.exit(0);
  });

  // Read stdin lines → `send` records (the REST send POST .../messages is the
  // equivalent; both go through the VM chat server, which assigns seq).
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const text = line.trim();
    if (text === "") return;
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "send", text }));
  });
  rl.on("close", () => detach(false));
}

