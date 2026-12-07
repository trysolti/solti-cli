/**
 * Change 123 WS4 — `solti resources storage|registry create/list/delete` +
 * `token reveal|rotate`.
 *
 * Mirrors the workflow/job command tests (fetch-stub payload captures):
 * create POSTs { provider: "solti", name, quota_note? } to
 * /1/resources/storages | /1/resources/registries (quota_note only on the
 * storage kind and only when provided); delete sends DELETE
 * /1/resources/{kind}/{name} (= revoke, WS3); token reveal is GET
 * /1/resources/{kind}/{name}/token and rotate POSTs .../token/rotate (OpenAPI 0.5.2).
 * /1/resources/{kind}/{name}/token/{reveal|rotate} and print the token
 * (lenient response keys, like `key create`); list reads the existing
 * connections list and keeps only first-party rows (provider === 'solti',
 * or type === 'solti_registry' for registries) — BYO r2 rows never leak in.
 */

import { describe, expect, test } from "bun:test";
import { afterEach, beforeEach } from "bun:test";

import {
	firstPartyCreate,
	firstPartyDelete,
	firstPartyList,
	firstPartyToken,
} from "../src/commands/resources.js";

// --- request captures via stubbed fetch ---------------------------------------

type CapturedRequest = { url: string; method: string; body: unknown };

let captured: CapturedRequest[] = [];
let nextResponse: unknown = {};
const originalFetch = globalThis.fetch;

beforeEach(() => {
	captured = [];
	nextResponse = {};
	process.env.SOLTI_API_KEY = "test-key";
	process.env.SOLTI_PROJECT_ID = "proj-1";
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		captured.push({
			url: String(input),
			method: init?.method ?? "GET",
			body: init?.body === undefined ? null : JSON.parse(String(init.body)),
		});
		return new Response(JSON.stringify(nextResponse), { status: 200 });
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

// --- create -------------------------------------------------------------------

describe("first-party create payload", () => {
	test("storage create POSTs provider/name (+quota_note) to /1/resources/storages", async () => {
		nextResponse = { name: "my-storage", type: "r2", provider: "solti" };
		const { lines, restore } = captureLog();
		try {
			await firstPartyCreate("storage", {
				name: "my-storage",
				quotaNote: "keep under 5 GB",
			});
		} finally {
			restore();
		}
		expect(captured).toHaveLength(1);
		expect(captured[0]?.method).toBe("POST");
		expect(new URL(captured[0]!.url).pathname).toBe("/1/resources/storages");
		expect(captured[0]?.body).toEqual({
			provider: "solti",
			name: "my-storage",
			quota_note: "keep under 5 GB",
		});
		expect(lines.join("\n")).toContain("my-storage");
		expect(lines.join("\n")).toContain("r2");
	});

	test("storage create omits quota_note when not provided", async () => {
		await firstPartyCreate("storage", { name: "bare" });
		expect(captured[0]?.body).toEqual({ provider: "solti", name: "bare" });
		expect(captured[0]?.body).not.toHaveProperty("quota_note");
	});

	test("registry create posts only provider/name to /1/resources/registries", async () => {
		nextResponse = { name: "my-registry", type: "solti_registry" };
		await firstPartyCreate("registry", { name: "my-registry" });
		expect(captured[0]?.method).toBe("POST");
		expect(new URL(captured[0]!.url).pathname).toBe("/1/resources/registries");
		expect(captured[0]?.body).toEqual({ provider: "solti", name: "my-registry" });
	});

	test("create tolerates a {connection: …} wrapped response", async () => {
		nextResponse = {
			connection: { name: "wrapped", type: "r2", provider: "solti" },
		};
		const { lines, restore } = captureLog();
		try {
			await firstPartyCreate("storage", { name: "wrapped" });
		} finally {
			restore();
		}
		expect(lines.join("\n")).toContain("wrapped");
		expect(lines.join("\n")).toContain("r2");
	});
});

// --- list ---------------------------------------------------------------------

describe("first-party list filters the connections list", () => {
	test("storage list keeps provider=solti r2 rows and drops BYO r2 rows", async () => {
		nextResponse = {
			connections: [
				{ name: "byo-r2", type: "r2" },
				{ name: "solti-storage", type: "r2", provider: "solti" },
				{ name: "byo-aws", type: "aws" },
			],
		};
		const { lines, restore } = captureLog();
		try {
			await firstPartyList("storage");
		} finally {
			restore();
		}
		// One GET to the existing connections list, nothing else.
		expect(captured).toHaveLength(1);
		expect(captured[0]?.method).toBe("GET");
		expect(new URL(captured[0]!.url).pathname).toBe("/1/connections/");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("solti-storage");
		expect(lines[0]).toContain("First-party");
		expect(lines.join("\n")).not.toContain("byo-r2");
		expect(lines.join("\n")).not.toContain("byo-aws");
	});

	test("registry list keeps solti_registry rows and shows the registry host", async () => {
		nextResponse = {
			connections: [
				{ name: "byo-r2", type: "r2", provider: "solti" },
				{
					name: "solti-reg",
					type: "solti_registry",
					registry_host: "registry.solti.run",
				},
			],
		};
		const { lines, restore } = captureLog();
		try {
			await firstPartyList("registry");
		} finally {
			restore();
		}
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("solti-reg");
		expect(lines[0]).toContain("registry.solti.run");
	});

	test("empty list prints the create hint", async () => {
		nextResponse = { connections: [{ name: "byo-r2", type: "r2" }] };
		const { lines, restore } = captureLog();
		try {
			await firstPartyList("storage");
		} finally {
			restore();
		}
		expect(lines.join("\n")).toContain("solti resources storage create");
	});
});

// --- delete -------------------------------------------------------------------

describe("first-party delete revokes", () => {
	test("storage delete sends DELETE /1/resources/storages/{name}", async () => {
		const { lines, restore } = captureLog();
		try {
			await firstPartyDelete("storage", "my-storage");
		} finally {
			restore();
		}
		expect(captured).toHaveLength(1);
		expect(captured[0]?.method).toBe("DELETE");
		expect(new URL(captured[0]!.url).pathname).toBe(
			"/1/resources/storages/my-storage",
		);
		expect(lines.join("\n")).toContain("revoked");
	});

	test("registry delete sends DELETE /1/resources/registries/{name}", async () => {
		await firstPartyDelete("registry", "my-reg");
		expect(captured[0]?.method).toBe("DELETE");
		expect(new URL(captured[0]!.url).pathname).toBe(
			"/1/resources/registries/my-reg",
		);
	});
});

// --- token reveal / rotate ----------------------------------------------------

describe("first-party token reveal/rotate", () => {
	test("reveal GETs the token endpoint and prints the S3 credential pair", async () => {
		nextResponse = {
			name: "my-storage",
			bucket: "solti-storage",
			prefix: "proj/my-storage",
			endpoint: "https://account.r2.cloudflarestorage.com",
			token: { access_key_id: "akid-1", secret_access_key: "sak-1", session_token: "st-1" },
		};
		const { lines, restore } = captureLog();
		try {
			await firstPartyToken("storage", "reveal", "my-storage");
		} finally {
			restore();
		}
		expect(captured).toHaveLength(1);
		expect(captured[0]?.method).toBe("GET");
		expect(new URL(captured[0]!.url).pathname).toBe(
			"/1/resources/storages/my-storage/token",
		);
		const output = lines.join("\n");
		expect(output).toContain("akid-1");
		expect(output).toContain("sak-1");
		expect(output).toContain("st-1");
		expect(output).toContain("proj/my-storage");
	});

	test("rotate POSTs to the token rotate endpoint and notes the revocation", async () => {
		nextResponse = { token: "tok-next" };
		const { lines, restore } = captureLog();
		try {
			await firstPartyToken("registry", "rotate", "my-reg");
		} finally {
			restore();
		}
		expect(new URL(captured[0]!.url).pathname).toBe(
			"/1/resources/registries/my-reg/token/rotate",
		);
		expect(lines.join("\n")).toContain("tok-next");
		expect(lines.join("\n")).toContain("previous token is revoked");
	});

	test("registry reveal prints a docker login hint with the response host", async () => {
		nextResponse = {
			name: "my-reg",
			registry_host: "registry.solti.run",
			namespace: "proj-123",
			username: "solti",
			token: "sk_live_reg",
		};
		const { lines, restore } = captureLog();
		try {
			await firstPartyToken("registry", "reveal", "my-reg");
		} finally {
			restore();
		}
		expect(lines.join("\n")).toContain("docker login registry.solti.run");
	});

	test("a token-less response fails with exitCode 1 (never prints a blank secret)", async () => {
		nextResponse = { detail: "nope" };
		await firstPartyToken("storage", "reveal", "my-storage");
		expect(process.exitCode).toBe(1);
	});

	test("a registry token-less response fails with exitCode 1", async () => {
		nextResponse = { detail: "nope" };
		process.exitCode = 0;
		await firstPartyToken("registry", "reveal", "my-reg");
		expect(process.exitCode).toBe(1);
	});
});
