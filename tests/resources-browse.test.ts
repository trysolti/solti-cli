/**
 * Change 133 WS4 — `solti resources storage ls` + `solti resources registry
 * repositories|tags` (read-only browsing of first-party resources).
 *
 * Pins the request contracts (GET /1/resources/storages/{name}/objects,
 * /1/resources/registries/{name}/repositories, /1/resources/registries/{name}/tags
 * with prefix/cursor/limit query params, X-Solti-Project-Id scoping), the
 * --limit default 100 with client-side 1–1000 clamping, the human output
 * shapes (folder rows before object rows, one name per line), the
 * copy-pasteable --cursor continuation hint on truncated pages, --json
 * printing the raw response envelope only, the required --repository
 * validation on tags, and the error mapping (404 → not-found, 403 →
 * permissions, 503 → backend-not-configured; everything else propagates).
 */

import { describe, expect, test } from "bun:test";
import { afterEach, beforeEach } from "bun:test";

import { ApiError } from "../src/api/client.js";
import {
	registryRepositories,
	registryTags,
	storageObjects,
} from "../src/commands/resources.js";

// --- request captures via stubbed fetch ---------------------------------------

type CapturedRequest = { url: string; method: string; headers: Record<string, string> };

let captured: CapturedRequest[] = [];
let nextResponse: unknown = {};
let nextStatus = 200;
const originalFetch = globalThis.fetch;

beforeEach(() => {
	captured = [];
	nextResponse = {};
	nextStatus = 200;
	process.env.SOLTI_API_KEY = "test-key";
	process.env.SOLTI_PROJECT_ID = "proj-1";
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		captured.push({
			url: String(input),
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
		});
		return new Response(JSON.stringify(nextResponse), { status: nextStatus });
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	process.exitCode = 0;
});

function captureLog(): { lines: string[]; restore: () => void } {
	const lines: string[] = [];
	const originalLog = console.log;
	console.log = (msg?: unknown) => lines.push(String(msg));
	return { lines, restore: () => (console.log = originalLog) };
}

async function captureStdout(run: () => Promise<void>): Promise<string[]> {
	const { lines, restore } = captureLog();
	try {
		await run();
	} finally {
		restore();
	}
	return lines;
}

async function captureStderr(run: () => Promise<void>): Promise<string[]> {
	const lines: string[] = [];
	const originalError = console.error;
	console.error = (msg?: unknown) => lines.push(String(msg));
	try {
		await run();
	} finally {
		console.error = originalError;
	}
	return lines;
}

// --- storage ls ----------------------------------------------------------------

describe("storage ls request contract", () => {
	test("GETs /1/resources/storages/{name}/objects with default limit=100", async () => {
		nextResponse = { objects: [], common_prefixes: [], next_cursor: null, truncated: false };
		await captureStdout(() => storageObjects("my-storage"));
		expect(captured).toHaveLength(1);
		expect(captured[0]?.method).toBe("GET");
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/resources/storages/my-storage/objects");
		expect(url.searchParams.get("limit")).toBe("100");
		expect(url.searchParams.has("prefix")).toBe(false);
		expect(url.searchParams.has("cursor")).toBe(false);
	});

	test("project-scoped reads carry X-Solti-Project-Id", async () => {
		nextResponse = { objects: [], common_prefixes: [], next_cursor: null, truncated: false };
		await captureStdout(() => storageObjects("my-storage"));
		expect(captured[0]?.headers["X-Solti-Project-Id"]).toBe("proj-1");
	});

	test("forwards --prefix and --cursor", async () => {
		nextResponse = { objects: [], common_prefixes: [], next_cursor: null, truncated: false };
		await captureStdout(() =>
			storageObjects("my-storage", { prefix: "outputs/", cursor: "tok-1" }),
		);
		const url = new URL(captured[0]!.url);
		expect(url.searchParams.get("prefix")).toBe("outputs/");
		expect(url.searchParams.get("cursor")).toBe("tok-1");
	});

	test("clamps --limit to 1–1000", async () => {
		nextResponse = { objects: [], common_prefixes: [], next_cursor: null, truncated: false };
		await captureStdout(() => storageObjects("my-storage", { limit: "5000" }));
		expect(new URL(captured[0]!.url).searchParams.get("limit")).toBe("1000");
		await captureStdout(() => storageObjects("my-storage", { limit: "0" }));
		expect(new URL(captured[1]!.url).searchParams.get("limit")).toBe("1");
	});

	test("a non-integer --limit fails with the flag named before any request", async () => {
		await expect(storageObjects("my-storage", { limit: "abc" })).rejects.toThrow("--limit");
		expect(captured).toHaveLength(0);
	});
});

describe("storage ls human output", () => {
	const page = {
		objects: [
			{ key: "outputs/run-42/result.json", size_bytes: 1234, last_modified: "2026-12-07T01:23:45Z" },
			{ key: "outputs/run-42/tiny.log", size_bytes: 7, last_modified: "2026-12-07T01:24:00Z" },
		],
		common_prefixes: ["outputs/run-43/", "outputs/run-44/"],
		next_cursor: null,
		truncated: false,
	};

	test("prints folder rows first, then key/human-size/last-modified rows", async () => {
		nextResponse = page;
		const lines = await captureStdout(() => storageObjects("my-storage"));
		expect(lines).toEqual([
			"FOLDER  outputs/run-43/",
			"FOLDER  outputs/run-44/",
			"outputs/run-42/result.json  1.2 KB  2026-12-07T01:23:45Z",
			"outputs/run-42/tiny.log  7 B  2026-12-07T01:24:00Z",
		]);
	});

	test("an empty page prints the empty state", async () => {
		nextResponse = { objects: [], common_prefixes: [], next_cursor: null, truncated: false };
		const lines = await captureStdout(() => storageObjects("my-storage"));
		expect(lines).toEqual(["No objects in storage my-storage."]);
	});

	test("a truncated page with a next_cursor prints a copy-pasteable hint", async () => {
		nextResponse = {
			objects: [{ key: "a.txt", size_bytes: 1, last_modified: "2026-12-07T00:00:00Z" }],
			common_prefixes: [],
			next_cursor: "cur-9",
			truncated: true,
		};
		const lines = await captureStdout(() =>
			storageObjects("my-storage", { prefix: "outputs/" }),
		);
		expect(lines.at(-1)).toBe(
			"More results — continue with `solti resources storage ls my-storage --prefix outputs/ --cursor cur-9`",
		);
	});

	test("no hint when truncated without a next_cursor", async () => {
		nextResponse = {
			objects: [{ key: "a.txt", size_bytes: 1, last_modified: "2026-12-07T00:00:00Z" }],
			common_prefixes: [],
			next_cursor: null,
			truncated: true,
		};
		const lines = await captureStdout(() => storageObjects("my-storage"));
		expect(lines.join("\n")).not.toContain("More results");
	});
});

// --- registry repositories / tags ----------------------------------------------

describe("registry repositories", () => {
	test("GETs /1/resources/registries/{name}/repositories and prints one per line", async () => {
		nextResponse = { repositories: ["app", "worker"], next_cursor: null, truncated: false };
		const lines = await captureStdout(() => registryRepositories("my-reg"));
		expect(captured).toHaveLength(1);
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/resources/registries/my-reg/repositories");
		expect(url.searchParams.get("limit")).toBe("100");
		expect(lines).toEqual(["app", "worker"]);
	});

	test("an empty list prints the empty state", async () => {
		nextResponse = { repositories: [], next_cursor: null, truncated: false };
		const lines = await captureStdout(() => registryRepositories("my-reg"));
		expect(lines).toEqual(["No repositories in registry my-reg."]);
	});

	test("a truncated page prints the continuation hint", async () => {
		nextResponse = { repositories: ["app"], next_cursor: "cur-2", truncated: true };
		const lines = await captureStdout(() => registryRepositories("my-reg"));
		expect(lines.at(-1)).toBe(
			"More results — continue with `solti resources registry repositories my-reg --cursor cur-2`",
		);
	});
});

describe("registry tags", () => {
	test("GETs /1/resources/registries/{name}/tags?repository=… and prints one per line", async () => {
		nextResponse = { tags: ["latest", "v1.2.0"], next_cursor: null, truncated: false };
		const lines = await captureStdout(() =>
			registryTags("my-reg", { repository: "app" }),
		);
		const url = new URL(captured[0]!.url);
		expect(url.pathname).toBe("/1/resources/registries/my-reg/tags");
		expect(url.searchParams.get("repository")).toBe("app");
		expect(url.searchParams.get("limit")).toBe("100");
		expect(lines).toEqual(["latest", "v1.2.0"]);
	});

	test("a missing --repository fails clearly before any request", async () => {
		await expect(registryTags("my-reg", {})).rejects.toThrow("--repository is required");
		expect(captured).toHaveLength(0);
	});

	test("a truncated page prints the continuation hint including --repository", async () => {
		nextResponse = { tags: ["latest"], next_cursor: "cur-3", truncated: true };
		const lines = await captureStdout(() =>
			registryTags("my-reg", { repository: "app", cursor: "cur-2" }),
		);
		const url = new URL(captured[0]!.url);
		expect(url.searchParams.get("cursor")).toBe("cur-2");
		expect(lines.at(-1)).toBe(
			"More results — continue with `solti resources registry tags my-reg --repository app --cursor cur-3`",
		);
	});

	test("an empty list prints the empty state", async () => {
		nextResponse = { tags: [], next_cursor: null, truncated: false };
		const lines = await captureStdout(() => registryTags("my-reg", { repository: "app" }));
		expect(lines).toEqual(["No tags for app in registry my-reg."]);
	});
});

// --- --json --------------------------------------------------------------------

describe("--json prints the raw response envelope only", () => {
	test("storage ls --json", async () => {
		const envelope = {
			objects: [{ key: "a.txt", size_bytes: 1, last_modified: "2026-12-07T00:00:00Z" }],
			common_prefixes: ["dir/"],
			next_cursor: "cur-9",
			truncated: true,
		};
		nextResponse = envelope;
		const lines = await captureStdout(() => storageObjects("my-storage", { json: true }));
		expect(JSON.parse(lines.join(""))).toEqual(envelope);
		// Envelope only: no human rows, no continuation hint.
		expect(lines.join("\n")).not.toContain("More results");
		expect(lines.join("\n")).not.toContain("FOLDER");
	});

	test("registry repositories --json", async () => {
		const envelope = { repositories: ["app"], next_cursor: null, truncated: false };
		nextResponse = envelope;
		const lines = await captureStdout(() => registryRepositories("my-reg", { json: true }));
		expect(JSON.parse(lines.join(""))).toEqual(envelope);
	});

	test("registry tags --json", async () => {
		const envelope = { tags: ["latest"], next_cursor: null, truncated: false };
		nextResponse = envelope;
		const lines = await captureStdout(() =>
			registryTags("my-reg", { repository: "app", json: true }),
		);
		expect(JSON.parse(lines.join(""))).toEqual(envelope);
	});
});

// --- error mapping ---------------------------------------------------------------

describe("browse error mapping", () => {
	test("404 prints the API detail with exitCode 1 (change 133 e2e: repository-vs-registry 404s differ)", async () => {
		nextStatus = 404;
		nextResponse = { detail: "repository not found in this project's registry" };
		const errors = await captureStderr(() => storageObjects("ghost-storage"));
		expect(errors).toEqual(["repository not found in this project's registry."]);
		expect(process.exitCode).toBe(1);
	});

	test("404 without a detail falls back to the generic not-found message", async () => {
		nextStatus = 404;
		nextResponse = null;
		const errors = await captureStderr(() => storageObjects("ghost-storage"));
		expect(errors).toEqual(["Storage ghost-storage not found."]);
		expect(process.exitCode).toBe(1);
	});

	test("403 prints a permissions message with exitCode 1", async () => {
		nextStatus = 403;
		nextResponse = { detail: "forbidden" };
		const errors = await captureStderr(() => registryRepositories("locked-reg"));
		expect(errors).toEqual(["You do not have permission to access registry locked-reg."]);
		expect(process.exitCode).toBe(1);
	});

	test("503 prints the backend-not-configured message with exitCode 1", async () => {
		nextStatus = 503;
		nextResponse = { detail: "backend not configured" };
		const errors = await captureStderr(() => storageObjects("my-storage"));
		expect(errors).toEqual(["Storage backend is not configured."]);
		expect(process.exitCode).toBe(1);
	});

	test("registry 404 prints the API detail (repository-not-found, not a registry-not-found rewrite)", async () => {
		nextStatus = 404;
		nextResponse = { detail: "repository not found in this project's registry" };
		const errors = await captureStderr(() => registryTags("ghost-reg", { repository: "app" }));
		expect(errors).toEqual(["repository not found in this project's registry."]);
		expect(process.exitCode).toBe(1);
	});

	test("unexpected statuses propagate as ApiError", async () => {
		nextStatus = 500;
		nextResponse = { detail: "boom" };
		await expect(storageObjects("my-storage")).rejects.toBeInstanceOf(ApiError);
	});

	test("network failures propagate (root fail() handler renders them)", async () => {
		globalThis.fetch = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		await expect(storageObjects("my-storage")).rejects.toThrow("fetch failed");
	});
});
