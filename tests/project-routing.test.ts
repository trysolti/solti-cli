/**
 * Change 108 — routing mode on `solti project create` / the new
 * `solti project update` / the `Routing mode:` line in `solti project show`.
 *
 * The project commands hit GLOBAL endpoints (`global: true` in
 * src/api/client.ts), which are OAuth-only — so the happy paths run the real
 * CLI in a subprocess (SOLTI_HOME state isolation + SOLTI_API_URL_GLOBAL
 * pointed at a local stub API, the same discipline as
 * tests/profile-set-persistence.test.ts). Flag validation runs in-process.
 * Also pins the OAuth project-scope header (X-Solti-Project-Id) that
 * project-scoped job-log reads must carry (change 107 finding).
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { projectCreate, projectUpdate } from "../src/commands/project.js";

const CLI_ENTRY = new URL("../src/index.ts", import.meta.url).pathname;
const ACCOUNT = "tester@solti.run"; // sanitizeEmail keeps it verbatim (paths.ts)

// --- in-process flag validation (no I/O — resolveRoutingMode rejects first) -----

describe("routing-mode flag validation (in-process)", () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  beforeEach(() => {
    fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("create rejects invalid modes before any request", async () => {
    await expect(projectCreate("examples", { org: "org-1", routingMode: "hybrid" })).rejects.toThrow(
      "Invalid routing mode 'hybrid' — expected byoc | serverless",
    );
    expect(fetchCalls).toBe(0);
  });

  test("update rejects invalid modes (case-sensitive) before any request", async () => {
    await expect(projectUpdate("proj-9", { routingMode: "BYOC" })).rejects.toThrow(
      "Invalid routing mode 'BYOC'",
    );
    expect(fetchCalls).toBe(0);
  });
});

// --- subprocess harness ----------------------------------------------------------

interface StubRequest {
  method: string;
  pathname: string;
  body: unknown;
  headers: Record<string, string>;
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

let stubRequests: StubRequest[] = [];
let stubResponder: (req: StubRequest) => { status: number; payload: unknown } = () => ({
  status: 200,
  payload: {},
});

const stubServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const text = await request.text();
    stubRequests.push({
      method: request.method,
      pathname: url.pathname,
      body: text === "" ? null : JSON.parse(text),
      headers: Object.fromEntries(request.headers.entries()),
    });
    const { status, payload } = stubResponder(stubRequests[stubRequests.length - 1]!);
    return new Response(JSON.stringify(payload), { status });
  },
});

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "solti-cli-project-routing-"));
  // active.json layout: src/config/store.ts ActiveStore.
  fs.writeFileSync(
    path.join(home, "active.json"),
    JSON.stringify({ active_account: ACCOUNT, active_profile: "default" }, null, 2) + "\n",
  );
  // auth.json layout: AuthStore — a JWT-shaped access_token (3 dot-split
  // parts) with far-future expiry short-circuits ensureFreshAccessToken.
  const authDir = path.join(home, "accounts", ACCOUNT);
  fs.mkdirSync(authDir, { recursive: true });
  fs.writeFileSync(
    path.join(authDir, "auth.json"),
    JSON.stringify(
      {
        access_token: "aaa.bbb.ccc",
        refresh_token: "refresh",
        expires_at: "2036-01-01T00:00:00.000Z",
        token_type: "Bearer",
      },
      null,
      2,
    ) + "\n",
  );
  // profiles/default/config.json layout: ProfileConfig — supplies the active
  // project binding (X-Solti-Project-Id source for project-scoped reads).
  const profileDir = path.join(authDir, "profiles", "default");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, "config.json"),
    JSON.stringify({ project_id: "proj-9", api_key: null, api_url: null }, null, 2) + "\n",
  );
  return home;
}

async function runCli(args: string[]): Promise<RunResult> {
  const home = makeHome();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.SOLTI_API_KEY;
  delete env.SOLTI_PROFILE;
  delete env.SOLTI_API_URL;
  delete env.SOLTI_PROJECT_ID;
  env.SOLTI_HOME = home;
  // Point GLOBAL_API_URL (read at subprocess module load) at the stub server:
  // global endpoints AND project-scoped requests both land there (keep the
  // /1 prefix — request() joins paths onto the base verbatim).
  env.SOLTI_API_URL_GLOBAL = `http://127.0.0.1:${stubServer.port}/1`;
  // Async spawn (not spawnSync): a blocked event loop would freeze the stub
  // server running in THIS process and deadlock the child.
  const child = spawn(process.execPath, [CLI_ENTRY, ...args], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const code = await new Promise<number | null>((resolve) => {
    child.on("exit", (c) => resolve(c));
  });
  clearTimeout(timer);
  fs.rmSync(home, { recursive: true, force: true });
  return { status: code ?? -1, stdout, stderr };
}

const projectResponse = {
  id: "proj-9",
  displayName: "examples",
  organizationId: "org-1",
  routingMode: "serverless",
};
const orgListResponse = { organizations: [{ id: "org-1", displayName: "examples-org" }] };

function stubRoute(pathname: string, payload: unknown): void {
  stubRequests = [];
  stubResponder = (req) =>
    req.pathname === pathname ? { status: 200, payload } : { status: 200, payload: orgListResponse };
}

afterAll(() => {
  stubServer.stop(true);
});

describe("solti project create --routing-mode (OAuth subprocess)", () => {
  test("forwards routingMode in the POST body and prints the resulting mode", async () => {
    stubRoute("/1/organizations/org-1/projects", { ...projectResponse, routingMode: "byoc" });
    const run = await runCli(["project", "create", "examples", "--org", "examples-org", "--routing-mode", "byoc"]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const create = stubRequests.find((r) => r.method === "POST");
    expect(create?.pathname).toBe("/1/organizations/org-1/projects");
    expect(create?.body).toEqual({ name: "examples", routingMode: "byoc" });
    // OAuth user token (the org/project surface is OAuth-only — no API key header).
    expect(create?.headers["authorization"]).toBe("Bearer aaa.bbb.ccc");
    expect(run.stdout).toContain("Project created: examples (proj-9)");
    expect(run.stdout).toContain("Routing mode: byoc");
  });

  test("defaults to serverless when the flag is omitted", async () => {
    stubRoute("/1/organizations/org-1/projects", projectResponse);
    const run = await runCli(["project", "create", "examples", "--org", "org-1"]);
    expect(run.status).toBe(0);
    const create = stubRequests.find((r) => r.method === "POST");
    expect(create?.body).toEqual({ name: "examples", routingMode: "serverless" });
  });
});

describe("solti project update --routing-mode (OAuth subprocess)", () => {
  test("PATCHes /1/projects/{id} and prints the mode from the response", async () => {
    stubRoute("/1/projects/proj-9", { ...projectResponse, routingMode: "byoc" });
    const run = await runCli(["project", "update", "proj-9", "--routing-mode", "byoc"]);
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(stubRequests).toHaveLength(1);
    expect(stubRequests[0]?.method).toBe("PATCH");
    expect(stubRequests[0]?.pathname).toBe("/1/projects/proj-9");
    expect(stubRequests[0]?.body).toEqual({ routingMode: "byoc" });
    expect(stubRequests[0]?.headers["authorization"]).toBe("Bearer aaa.bbb.ccc");
    expect(run.stdout).toContain("Routing mode set to byoc.");
  });
});

describe("solti project show (OAuth subprocess)", () => {
  test("prints the Routing mode line from the response", async () => {
    stubRoute("/1/projects/proj-9", { ...projectResponse, routingMode: "byoc" });
    const run = await runCli(["project", "show", "proj-9"]);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("Routing mode:    byoc");
  });
});

describe("OAuth project-scope header on job-log reads (subprocess)", () => {
  test("job logs carries X-Solti-Project-Id from the active profile", async () => {
    stubRoute("/1/jobs/my-job/logs", {
      jobId: "job-1",
      objects: [{ seq: 1, bytes: 6, content: "hello" }],
      lastSeq: 1,
    });
    const run = await runCli(["job", "logs", "my-job"]);
    expect(run.status).toBe(0);
    const logs = stubRequests.find((r) => r.pathname === "/1/jobs/my-job/logs");
    expect(logs?.headers["x-solti-project-id"]).toBe("proj-9");
    expect(logs?.headers["authorization"]).toBe("Bearer aaa.bbb.ccc");
    // Normalized human output (plain line passes through).
    expect(run.stdout).toContain("hello\n");
  });
});
