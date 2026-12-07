/**
 * Change 134 WS-CLIENTS — `solti agent-session` (plan.md §7 REST contract +
 * §7.1 chat protocol + §12 CLI section).
 *
 * Pins the request contract (POST/GET /1/agent-sessions, {idOrName} paths,
 * stop/delete/usage sub-resources, X-Solti-Project-Id scoping), the
 * create/list/get human+JSON output shapes, the delete --yes confirmation
 * pattern, the logs --follow cursor polling loop (startSeq, lastSeq+1 resume,
 * terminal-state auto-stop) and the chat render helpers (delta streaming,
 * completed blocks, dimmed tool/session lines, error fatality) plus the
 * session-gateway host derivation.
 */

import { describe, expect, test } from "bun:test";
import { afterEach, beforeEach } from "bun:test";

import { ApiError } from "../src/api/client.js";
import {
	AgentSessionLogPage,
	agentSessionCreate,
	agentSessionDelete,
	agentSessionGet,
	agentSessionList,
	agentSessionLogs,
	agentSessionMetrics,
	agentSessionStop,
	chatWsUrl,
	deriveGatewayUrl,
	initialChatRenderState,
	pollSessionLogs,
	renderChatRecord,
} from "../src/commands/agent-session.js";

// --- request capture via stubbed fetch ------------------------------------------

type CapturedRequest = { url: string; method: string; headers: Record<string, string> };

let captured: CapturedRequest[] = [];
let fetchHandler: (url: string) => Response = () =>
	new Response(JSON.stringify({ id: "s1", name: "demo", status: "creating" }), { status: 200 });
const originalFetch = globalThis.fetch;

function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), { status });
}

const DEMO_SESSION = {
	id: "01987654-3210-7abc-def0-1234567890ab",
	name: "demo",
	status: "ready",
	model: "jev/auto",
	imageTag: "1.4.0",
	idleDeadlineAt: "2026-12-08T12:00:00Z",
	lastActivityAt: "2026-12-08T11:45:00Z",
	created_at: "2026-12-08T11:30:00Z",
	ended_at: null,
};

beforeEach(() => {
	captured = [];
	process.exitCode = 0;
	process.env.SOLTI_API_KEY = "test-key";
	process.env.SOLTI_PROJECT_ID = "proj-1";
	fetchHandler = () => jsonResponse(DEMO_SESSION);
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		captured.push({
			url,
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
		});
		return fetchHandler(url);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.exitCode = 0;
});

async function captureStdout(run: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	const originalLog = console.log;
	console.log = (msg?: unknown) => lines.push(String(msg));
	try {
		await run();
	} finally {
		console.log = originalLog;
	}
	return lines;
}

// --- create ----------------------------------------------------------------------

describe("agent-session create", () => {
	test("POSTs /1/agent-sessions/ with project scoping (trailing slash)", async () => {
		await captureStdout(() =>
			agentSessionCreate({ name: "demo", model: "jev/auto", cpu: "4", memory: "16Gi", volume: "my-storage" }),
		);
		expect(captured).toHaveLength(1);
		expect(captured[0]!.method).toBe("POST");
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/agent-sessions/");
		expect(captured[0]!.headers["X-Solti-Project-Id"]).toBe("proj-1");
	});

	test("create payload carries name/model/resources/storage", async () => {
		let capturedBody: unknown = null;
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body));
			return jsonResponse(DEMO_SESSION, 200);
		}) as typeof fetch;
		await captureStdout(() =>
			agentSessionCreate({ name: "demo", cpu: "4", memory: "16Gi", volume: "my-storage" }),
		);
		expect(capturedBody).toMatchObject({
			name: "demo",
			storage: "my-storage",
			resources: { cpu: 4, memory: "16Gi" },
		});
		expect(capturedBody).not.toHaveProperty("model");
	});

	test("omitting flags sends a body without resources (auto-managed volume default)", async () => {
		let capturedBody: unknown = null;
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			capturedBody = JSON.parse(String(init?.body));
			return jsonResponse(DEMO_SESSION, 200);
		}) as typeof fetch;
		await captureStdout(() => agentSessionCreate({}));
		expect(capturedBody).toEqual({ name: undefined, model: undefined, storage: undefined });
		expect(capturedBody).not.toHaveProperty("resources");
	});

	test("rejects non-positive --cpu", async () => {
		await expect(agentSessionCreate({ cpu: "0" })).rejects.toThrow("--cpu");
	});

	test("--json prints the raw session response", async () => {
		const lines = await captureStdout(() => agentSessionCreate({ json: true }));
		expect(JSON.parse(lines[0]!)).toMatchObject({ id: DEMO_SESSION.id, status: "ready" });
	});

	test("human output is a one-row table", async () => {
		const lines = await captureStdout(() => agentSessionCreate({}));
		expect(lines[0]).toBe("NAME | ID | STATUS | MODEL");
		expect(lines[1]).toContain("demo");
		expect(lines[1]).toContain("ready");
	});
});

// --- list ------------------------------------------------------------------------

describe("agent-session list", () => {
	test("GETs /1/agent-sessions/ and forwards status/limit/offset", async () => {
		fetchHandler = () => jsonResponse({ sessions: [DEMO_SESSION] });
		const lines = await captureStdout(() =>
			agentSessionList({ status: "ready", limit: "10", offset: "5" }),
		);
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/agent-sessions/");
		expect(url.searchParams.get("status")).toBe("ready");
		expect(url.searchParams.get("limit")).toBe("10");
		expect(url.searchParams.get("offset")).toBe("5");
		expect(lines[0]).toBe("ID | NAME | STATUS | MODEL | CREATED | ENDED");
		expect(lines[1]).toContain("demo");
		expect(lines[1]).toContain("ready");
	});

	test("empty list prints a hint (no table)", async () => {
		fetchHandler = () => jsonResponse({ sessions: [] });
		const lines = await captureStdout(() => agentSessionList({}));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("No agent sessions");
	});

	test("--json prints the sessions array", async () => {
		fetchHandler = () => jsonResponse({ sessions: [DEMO_SESSION] });
		const lines = await captureStdout(() => agentSessionList({ json: true }));
		expect(JSON.parse(lines[0]!)).toHaveLength(1);
	});
});

// --- get -------------------------------------------------------------------------

describe("agent-session get", () => {
	test("GETs /1/agent-sessions/{idOrName} and renders the human detail incl. usage", async () => {
		fetchHandler = (url) =>
			url.endsWith("/usage")
				? jsonResponse({ run_minutes: 42, storage_gb_month: 1.5 })
				: jsonResponse(DEMO_SESSION);
		const lines = await captureStdout(() => agentSessionGet("demo"));
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/agent-sessions/demo");
		expect(captured).toHaveLength(2); // session + usage reader
		expect(new URL(captured[1]!.url).pathname).toBe("/1/agent-sessions/01987654-3210-7abc-def0-1234567890ab/usage");
		const text = lines.join("\n");
		expect(text).toContain("Status:       ready");
		expect(text).toContain("Model:        jev/auto");
		expect(text).toContain("Image tag:    1.4.0");
		expect(text).toContain("Idle deadline: 2026-12-08T12:00:00Z");
		expect(text).toContain("run_minutes");
	});

	test("in-row usage skips the usage request; a usage-reader 404 is tolerated", async () => {
		fetchHandler = (url) =>
			url.endsWith("/usage")
				? new Response(JSON.stringify({ error: { code: "not_found", message: "no usage" } }), { status: 404 })
				: jsonResponse({ ...DEMO_SESSION, usage: { run_minutes: 7 } });
		let lines = await captureStdout(() => agentSessionGet("demo"));
		expect(captured).toHaveLength(1);
		expect(lines.join("\n")).toContain("run_minutes");

		captured = [];
		fetchHandler = (url) =>
			url.endsWith("/usage")
				? new Response(JSON.stringify({ error: { code: "not_found", message: "no usage" } }), { status: 404 })
				: jsonResponse(DEMO_SESSION);
		lines = await captureStdout(() => agentSessionGet("demo"));
		expect(captured).toHaveLength(2);
		expect(lines.join("\n")).not.toContain("Usage:");
	});

	test("--json prints the full session row", async () => {
		const lines = await captureStdout(() => agentSessionGet("demo", { json: true }));
		expect(captured).toHaveLength(1);
		expect(JSON.parse(lines[0]!)).toMatchObject({ name: "demo", imageTag: "1.4.0" });
	});
});

// --- stop / delete ---------------------------------------------------------------

describe("agent-session stop and delete", () => {
	test("stop POSTs {idOrName}/stop", async () => {
		const lines = await captureStdout(() => agentSessionStop("demo"));
		expect(captured[0]!.method).toBe("POST");
		expect(new URL(captured[0]!.url).pathname).toBe("/1/agent-sessions/demo/stop");
		expect(lines.join("\n")).toContain("Stop requested for demo.");
	});

	test("delete without --yes refuses (repo confirmation pattern)", async () => {
		const errors: string[] = [];
		const originalError = console.error;
		console.error = (msg?: unknown) => errors.push(String(msg));
		try {
			await captureStdout(() => agentSessionDelete("demo"));
		} finally {
			console.error = originalError;
		}
		expect(captured).toHaveLength(0);
		expect(process.exitCode).toBe(1);
		expect(errors.join("\n")).toContain("--yes");
	});

	test("delete with --yes DELETEs {idOrName}", async () => {
		await captureStdout(() => agentSessionDelete("demo", { yes: true }));
		expect(captured[0]!.method).toBe("DELETE");
		expect(new URL(captured[0]!.url).pathname).toBe("/1/agent-sessions/demo");
	});
});

// --- logs: cursor polling loop ---------------------------------------------------

describe("pollSessionLogs (logs --follow cursor loop)", () => {
	function page(lastSeq: number, contents: string[]): AgentSessionLogPage {
		return { sessionId: "s1", lastSeq, objects: contents.map((content, i) => ({ seq: lastSeq - contents.length + i + 1, content })) };
	}

	test("non-follow fetches one page from startSeq and stops", async () => {
		const fetched: number[] = [];
		const printed: string[][] = [];
		await pollSessionLogs({
			startSeq: 5,
			follow: false,
			json: false,
			fetchPage: async (fromSeq) => {
				fetched.push(fromSeq);
				return page(7, ["a", "b"]);
			},
			onEntries: (entries) => printed.push(entries.map((e) => e.content)),
		});
		expect(fetched).toEqual([5]);
		expect(printed).toEqual([["a", "b"]]);
	});

	test("follow resumes at lastSeq + 1 and advances the cursor", async () => {
		const fetched: number[] = [];
		let polls = 0;
		await pollSessionLogs({
			follow: true,
			json: false,
			pollMs: 0,
			sleep: async () => {},
			fetchPage: async (fromSeq) => {
				fetched.push(fromSeq);
				polls += 1;
				if (polls === 1) return page(3, ["one"]);
				if (polls === 2) return page(3, []); // no new lines: same cursor retried
				if (polls === 3) return page(5, ["two", "three"]);
				return page(5, []);
			},
			fetchStatus: async () => (polls >= 4 ? "terminated" : "ready"),
			onEntries: () => {},
		});
		expect(fetched).toEqual([1, 4, 4, 6]);
	});

	test("follow auto-stops on a terminal session status", async () => {
		const fetched: number[] = [];
		await pollSessionLogs({
			follow: true,
			json: false,
			pollMs: 0,
			sleep: async () => {},
			fetchPage: async (fromSeq) => {
				fetched.push(fromSeq);
				return page(1, ["line"]);
			},
			fetchStatus: async () => "failed",
			onEntries: () => {},
		});
		expect(fetched).toHaveLength(1);
	});

	test("follow keeps polling through 404 (no logs yet)", async () => {
		let polls = 0;
		const fetched: number[] = [];
		let pending = 0;
		await pollSessionLogs({
			follow: true,
			json: false,
			pollMs: 0,
			sleep: async () => {},
			fetchPage: async (fromSeq) => {
				fetched.push(fromSeq);
				polls += 1;
				if (polls === 1) throw new ApiError(404, {});
				if (polls === 2) return page(2, ["late"]);
				return page(2, []);
			},
			fetchStatus: async () => (polls >= 3 ? "terminated" : "starting"),
			onEntries: () => {},
			onPending: () => {
				pending += 1;
			},
		});
		expect(pending).toBe(1);
		expect(fetched).toEqual([1, 1, 3]);
	});

	test("503 sets exitCode 1 with the unconfigured message", async () => {
		const errors: string[] = [];
		const originalError = console.error;
		console.error = (msg?: unknown) => errors.push(String(msg));
		try {
			await pollSessionLogs({
				follow: false,
				json: false,
				fetchPage: async () => {
					throw new ApiError(503, {});
				},
				onEntries: () => {},
			});
		} finally {
			console.error = originalError;
		}
		expect(process.exitCode).toBe(1);
		expect(errors.join("\n")).toContain("Log streaming is not configured.");
	});

	test("forwards --from-seq/--limit and prints normalized lines", async () => {
		fetchHandler = (url) => {
			if (url.includes("/logs")) {
				const u = new URL(url);
				expect(u.searchParams.get("fromSeq")).toBe("3");
				expect(u.searchParams.get("limit")).toBe("10");
				return jsonResponse({ sessionId: "s1", lastSeq: 3, objects: [{ seq: 3, content: "plain line" }] });
			}
			return jsonResponse(DEMO_SESSION);
		};
		// Human output streams via process.stdout.write (jobs pattern), not console.log.
		const written: string[] = [];
		const originalWrite = process.stdout.write;
		process.stdout.write = ((chunk: unknown) => {
			written.push(String(chunk));
			return true;
		}) as typeof process.stdout.write;
		try {
			await agentSessionLogs("demo", { fromSeq: "3", limit: "10" });
		} finally {
			process.stdout.write = originalWrite;
		}
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/agent-sessions/demo/logs");
		expect(written.join("")).toContain("plain line\n");
	});

	test("--json prints the raw log objects", async () => {
		fetchHandler = () => jsonResponse({ sessionId: "s1", lastSeq: 1, objects: [{ seq: 1, content: "x" }] });
		const lines = await captureStdout(() => agentSessionLogs("demo", { json: true }));
		expect(JSON.parse(lines[0]!)).toHaveLength(1);
	});
});

// --- metrics ---------------------------------------------------------------------

describe("agent-session metrics", () => {
	test("GETs {idOrName}/metrics and prints the series", async () => {
		fetchHandler = () =>
			jsonResponse({ sessionId: "s1", points: [{ ts: "2026-12-08T11:45:00Z", cpuPercent: 12.34, memBytes: 209715200 }] });
		const lines = await captureStdout(() => agentSessionMetrics("demo"));
		expect(new URL(captured[0]!.url).pathname).toBe("/1/agent-sessions/demo/metrics");
		expect(lines[0]).toBe("TIMESTAMP | CPU % | MEM (MB)");
		expect(lines[1]).toBe("2026-12-08T11:45:00Z | 12.3 | 200.0");
	});

	test("404 prints 'No metrics collected.'; --json prints the raw response", async () => {
		fetchHandler = () => new Response("{}", { status: 404 });
		let lines = await captureStdout(() => agentSessionMetrics("demo"));
		expect(lines).toEqual(["No metrics collected."]);

		fetchHandler = () => jsonResponse({ sessionId: "s1", points: [] });
		lines = await captureStdout(() => agentSessionMetrics("demo", { json: true }));
		expect(JSON.parse(lines[0]!)).toMatchObject({ sessionId: "s1", points: [] });
	});
});

// --- chat: gateway URL derivation ------------------------------------------------

describe("deriveGatewayUrl", () => {
	test("api.solti.run → wss://agents.solti.run", () => {
		expect(deriveGatewayUrl(null)).toBe("wss://agents.solti.run");
		expect(deriveGatewayUrl("https://api.solti.run")).toBe("wss://agents.solti.run");
		expect(deriveGatewayUrl("https://api.solti.run/1")).toBe("wss://agents.solti.run");
	});

	test("preview.api.solti.run → wss://preview.agents.solti.run", () => {
		expect(deriveGatewayUrl("https://preview.api.solti.run")).toBe("wss://preview.agents.solti.run");
	});

	test("--gateway override wins verbatim", () => {
		expect(deriveGatewayUrl(null, "wss://gw.example.test")).toBe("wss://gw.example.test");
		expect(deriveGatewayUrl(null, "http://localhost:8090/")).toBe("http://localhost:8090");
	});

	test("localhost API hosts downgrade to ws://", () => {
		expect(deriveGatewayUrl("http://localhost:8080")).toBe("ws://localhost:8080");
	});

	test("unrecognized hosts keep the host (self-hosted/dev proxies share the domain)", () => {
		expect(deriveGatewayUrl("https://example.test")).toBe("wss://example.test");
	});
});

describe("chatWsUrl", () => {
	test("builds the stream path with the protocol_version=1 compat gate", () => {
		expect(chatWsUrl("wss://agents.solti.run", "sess-1")).toBe(
			"wss://agents.solti.run/1/agent-sessions/sess-1/stream?protocol_version=1",
		);
	});
});

// --- chat: render helpers --------------------------------------------------------

describe("renderChatRecord", () => {
	test("message.delta starts a labeled inline stream and tracks lastSeq", () => {
		const state = initialChatRenderState();
		const { view, state: next } = renderChatRecord({ type: "message.delta", seq: 3, delta: "Hel" }, state);
		expect(view.inline).toBe("[assistant] Hel");
		expect(view.lines).toEqual([]);
		expect(next).toMatchObject({ lastSeq: 3, activeSeq: 3, streaming: true });
	});

	test("subsequent deltas of the same seq stream unlabeled", () => {
		let { state } = renderChatRecord({ type: "message.delta", seq: 3, delta: "Hel" }, initialChatRenderState());
		const result = renderChatRecord({ type: "message.delta", seq: 3, delta: "lo" }, state);
		expect(result.view.inline).toBe("lo");
		state = result.state;
		expect(state.streaming).toBe(true);
	});

	test("completed after streaming closes the line without duplicating content", () => {
		let { state } = renderChatRecord({ type: "message.delta", seq: 3, delta: "Hel" }, initialChatRenderState());
		const result = renderChatRecord({ type: "message.completed", seq: 3, content: "Hello" }, state);
		expect(result.view.lines).toEqual(["\n"]);
		expect(result.state).toMatchObject({ lastSeq: 3, streaming: false, activeSeq: null });
	});

	test("completed without streaming prints an authoritative block", () => {
		const { view, state } = renderChatRecord(
			{ type: "message.completed", seq: 1, content: "history" },
			initialChatRenderState(),
		);
		expect(view.lines).toEqual(["[assistant] history\n"]);
		expect(state.lastSeq).toBe(1);
	});

	test("message.accepted tracks the sent seq as a dimmed line", () => {
		const { view, state } = renderChatRecord({ type: "message.accepted", seq: 2 }, initialChatRenderState());
		expect(view.lines[0]).toContain("sent (seq 2)");
		expect(view.lines[0]).toContain("\x1b[2m");
		expect(state.lastSeq).toBe(2);
	});

	test("tool.update renders a dimmed line and closes a streamed block first", () => {
		let { state } = renderChatRecord({ type: "message.delta", seq: 3, delta: "ru" }, initialChatRenderState());
		const { view, state: next } = renderChatRecord(
			{ type: "tool.update", seq: 3, tool: "bash", phase: "start", summary: "ls -la" },
			state,
		);
		expect(view.lines).toEqual(["\n", expect.stringContaining("bash (start): ls -la")]);
		expect(view.lines[1]).toContain("\x1b[2m");
		expect(next.streaming).toBe(false);
	});

	test("session.state renders a dimmed status line with idle deadline and model", () => {
		const { view } = renderChatRecord(
			{ type: "session.state", status: "ready", idleDeadlineAt: "2026-12-08T12:00:00Z", model: "jev/auto" },
			initialChatRenderState(),
		);
		expect(view.lines[0]).toContain("session ready");
		expect(view.lines[0]).toContain("idle until 2026-12-08T12:00:00Z");
		expect(view.lines[0]).toContain("model jev/auto");
	});

	test("error records flag fatal and render the code/message", () => {
		const { view } = renderChatRecord({ type: "error", code: "forbidden", message: "developer+ required" }, initialChatRenderState());
		expect(view.lines[0]).toContain("error: forbidden: developer+ required");
		expect(view.fatal).toBe(true);
	});

	test("ping/pong and unknown records produce no output", () => {
		const state = initialChatRenderState();
		for (const record of [{ type: "ping" }, { type: "pong" }, { type: "future.thing", seq: 9 }]) {
			const { view, state: next } = renderChatRecord(record, state);
			expect(view.lines).toEqual([]);
			expect(view.inline).toBeUndefined();
			expect(view.fatal).toBeFalsy();
			expect(next.lastSeq).toBe(state.lastSeq);
		}
	});
});
