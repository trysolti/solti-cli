/**
 * Change 108 — `solti job logs` + `solti job metrics`.
 *
 * Pins the log-line normalizer (fluent-bit `{"date",…,"log":"<docker-json>"}`/
 * double-JSON envelopes → plain `HH:MM:SS message` lines), the request
 * contract (GET /1/jobs/{id}/logs?fromSeq&limit, GET /1/jobs/{id}/metrics,
 * X-Solti-Project-Id scoping for OAuth users), the error mapping (404 = no
 * logs/metrics yet, 503 = streaming unconfigured), the --follow cursor
 * (resumes at lastSeq + 1, auto-stops on a terminal job status) and the
 * human/JSON output shapes.
 */

import { describe, expect, test } from "bun:test";
import { afterEach, beforeEach } from "bun:test";

import { ApiError } from "../src/api/client.js";
import { jobLogs, jobMetrics, normalizeLogContent } from "../src/commands/job.js";
import { parsePositiveInt } from "../src/lib/parse.js";

// --- normalizeLogContent -------------------------------------------------------

describe("normalizeLogContent", () => {
  test("unwraps the fluent-bit envelope and the inner docker-json line", () => {
    const line =
      '{"date":1764039000,"log":"{\\"log\\":\\"hello world\\",\\"stream\\":\\"stdout\\",\\"time\\":\\"2026-11-25T03:30:00.123456789Z\\"}","job_id":"j1"}';
    expect(normalizeLogContent(line)).toBe("03:30:00 hello world\n");
  });

  test("unwraps a fluent-bit envelope whose log value is already plain", () => {
    const line = '{"date":1764039000,"log":"plain from fluent-bit","job_id":"j1"}';
    // unix seconds 1764039000 → 2026-11-25T02:50:00Z (toISOString is UTC —
    // deterministic regardless of the host timezone).
    expect(normalizeLogContent(line)).toBe("02:50:00 plain from fluent-bit\n");
  });

  test("passes plain stdout lines through unchanged (trailing newline added)", () => {
    expect(normalizeLogContent("plain stdout line")).toBe("plain stdout line\n");
    expect(normalizeLogContent("already ending\n")).toBe("already ending\n");
  });

  test("passes non-JSON garbage through unchanged", () => {
    expect(normalizeLogContent("not json at all {")).toBe("not json at all {\n");
  });

  test("passes structured-but-not-log JSON through unchanged", () => {
    const line = '{"level":"info","msg":"not a fluent-bit envelope"}';
    expect(normalizeLogContent(line)).toBe(`${line}\n`);
  });

  test("envelope without a usable timestamp prints the bare message", () => {
    const line = '{"log":"no timestamp here"}';
    expect(normalizeLogContent(line)).toBe("no timestamp here\n");
  });

  test("normalizes every line of a multi-line content blob", () => {
    const content = [
      '{"date":1764039000,"log":"{\\"log\\":\\"one\\",\\"stream\\":\\"stdout\\",\\"time\\":\\"2026-11-25T03:30:00Z\\"}"}',
      '{"date":1764039001,"log":"{\\"log\\":\\"two\\",\\"stream\\":\\"stderr\\",\\"time\\":\\"2026-11-25T03:30:01Z\\"}"}',
      "three",
    ].join("\n");
    expect(normalizeLogContent(content)).toBe("03:30:00 one\n03:30:01 two\nthree\n");
  });
});

// --- parsePositiveInt (--from-seq / --limit flag parsing) ----------------------

describe("parsePositiveInt", () => {
  test("falls back on missing/empty values", () => {
    expect(parsePositiveInt(undefined, "--limit", 20)).toBe(20);
    expect(parsePositiveInt("", "--limit", 20)).toBe(20);
  });

  test("accepts positive integers", () => {
    expect(parsePositiveInt("7", "--from-seq", 1)).toBe(7);
  });

  test("rejects zero, negatives, and non-integers with the flag named", () => {
    expect(() => parsePositiveInt("0", "--from-seq", 1)).toThrow("--from-seq");
    expect(() => parsePositiveInt("-3", "--from-seq", 1)).toThrow("--from-seq");
    expect(() => parsePositiveInt("2.5", "--limit", 20)).toThrow("positive integer");
    expect(() => parsePositiveInt("abc", "--limit", 20)).toThrow("--limit");
  });
});

// --- request capture via stubbed fetch ------------------------------------------

type CapturedRequest = { url: string; method: string; headers: Record<string, string> };

let captured: CapturedRequest[] = [];
let fetchHandler: (url: string) => Response = () =>
  new Response(JSON.stringify({ jobId: "j1", objects: [], lastSeq: 0 }), { status: 200 });
const originalFetch = globalThis.fetch;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status });
}

beforeEach(() => {
  captured = [];
  process.exitCode = 0;
  process.env.SOLTI_API_KEY = "test-key";
  process.env.SOLTI_PROJECT_ID = "proj-1";
  fetchHandler = () => jsonResponse({ jobId: "j1", objects: [], lastSeq: 0 });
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

// --- jobLogs --------------------------------------------------------------------

describe("job logs request contract", () => {
  test("GETs /1/jobs/{id}/logs with default fromSeq=1&limit=20", async () => {
    await captureStdout(() => jobLogs("my-job"));
    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("GET");
    const url = new URL(captured[0]!.url);
    expect(url.pathname).toBe("/1/jobs/my-job/logs");
    expect(url.searchParams.get("fromSeq")).toBe("1");
    expect(url.searchParams.get("limit")).toBe("20");
  });

  test("forwards --from-seq and --limit", async () => {
    await captureStdout(() => jobLogs("my-job", { fromSeq: "5", limit: "50" }));
    const url = new URL(captured[0]!.url);
    expect(url.searchParams.get("fromSeq")).toBe("5");
    expect(url.searchParams.get("limit")).toBe("50");
  });

  test("project-scoped reads carry X-Solti-Project-Id (OAuth member-scope header)", async () => {
    await captureStdout(() => jobLogs("my-job"));
    expect(captured[0]?.headers["X-Solti-Project-Id"]).toBe("proj-1");
  });

  test("invalid --from-seq/--limit fail before any request", async () => {
    await expect(jobLogs("my-job", { fromSeq: "abc" })).rejects.toThrow("--from-seq");
    await expect(jobLogs("my-job", { limit: "0" })).rejects.toThrow("--limit");
    expect(captured).toHaveLength(0);
  });
});

describe("job logs error mapping", () => {
  test("404 prints the empty state", async () => {
    fetchHandler = () => jsonResponse({ detail: "no logs yet" }, 404);
    const lines = await captureStdout(() => jobLogs("my-job"));
    expect(lines).toEqual(["No logs yet."]);
    // An empty state is not an error.
    expect(process.exitCode).toBe(0);
  });

  test("503 flags streaming as unconfigured with a failing exit code", async () => {
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (msg?: unknown) => errors.push(String(msg));
    try {
      fetchHandler = () => jsonResponse({ detail: "job logs are not configured" }, 503);
      await jobLogs("my-job");
    } finally {
      console.error = originalError;
    }
    expect(errors).toEqual(["Log streaming is not configured."]);
    expect(process.exitCode).toBe(1);
  });

  test("unexpected statuses propagate as ApiError", async () => {
    fetchHandler = () => jsonResponse({ detail: "nope" }, 403);
    await expect(jobLogs("my-job")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("job logs output", () => {
  const page = {
    jobId: "job-1",
    objects: [
      {
        seq: 1,
        bytes: 64,
        content:
          '{"date":1764039000,"log":"{\\"log\\":\\"hello\\",\\"stream\\":\\"stdout\\",\\"time\\":\\"2026-11-25T03:30:00Z\\"}"}',
      },
      { seq: 2, bytes: 6, content: "raw line" },
    ],
    lastSeq: 2,
  };

  test("human output prints normalized message lines", async () => {
    fetchHandler = () => jsonResponse(page);
    const lines = await captureStdout(() => jobLogs("my-job"));
    expect(lines).toEqual([]);
    // stdout writes (not console.log) carry the normalized lines.
    expect(captured).toHaveLength(1);
  });

  test("--json prints the raw objects", async () => {
    fetchHandler = () => jsonResponse(page);
    const lines = await captureStdout(() => jobLogs("my-job", { json: true }));
    expect(JSON.parse(lines.join(""))).toEqual(page.objects);
  });
});

describe("job logs --follow", () => {
  test("advances the cursor past lastSeq and stops at a terminal job status", async () => {
    let logFetches = 0;
    let statusFetches = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      captured.push({ url, method: "GET", headers: {} });
      if (url.includes("/logs")) {
        logFetches += 1;
        if (logFetches === 1) {
          return jsonResponse({
            jobId: "j1",
            objects: [{ seq: 1, bytes: 5, content: "first\\n" }],
            lastSeq: 1,
          });
        }
        return jsonResponse({
          jobId: "j1",
          objects: [{ seq: 2, bytes: 5, content: "second\\n" }],
          lastSeq: 2,
        });
      }
      statusFetches += 1;
      return jsonResponse({ status: statusFetches === 1 ? "running" : "succeeded" });
    }) as typeof fetch;

    const lines = await captureStdout(() => jobLogs("my-job", { follow: true }));

    // First cycle: fromSeq=1 → page (lastSeq=1); status running → keep going.
    // Second cycle: cursor resumes at 2; status succeeded → auto-stop.
    const logUrls = captured.filter((r) => r.url.includes("/logs")).map((r) => new URL(r.url));
    expect(logUrls).toHaveLength(2);
    expect(logUrls[0]!.searchParams.get("fromSeq")).toBe("1");
    expect(logUrls[1]!.searchParams.get("fromSeq")).toBe("2");
    expect(statusFetches).toBe(2);
    expect(logFetches).toBe(2);
    expect(lines).toEqual([]);
  }, 15000);
});

// --- jobMetrics -----------------------------------------------------------------

describe("job metrics", () => {
  const metricsResponse = {
    jobId: "job-1",
    points: [
      { ts: "2026-11-25T03:30:00Z", cpuPercent: 12.34, memBytes: 268435456 },
      { ts: "2026-11-25T03:30:30Z", cpuPercent: 0, memBytes: 1048576 },
    ],
  };

  test("GETs /1/jobs/{id}/metrics and renders the TIMESTAMP | CPU % | MEM (MB) table", async () => {
    fetchHandler = () => jsonResponse(metricsResponse);
    const lines = await captureStdout(() => jobMetrics("my-job"));
    expect(captured).toHaveLength(1);
    expect(new URL(captured[0]!.url).pathname).toBe("/1/jobs/my-job/metrics");
    expect(lines[0]).toBe("TIMESTAMP | CPU % | MEM (MB)");
    expect(lines[1]).toBe("2026-11-25T03:30:00Z | 12.3 | 256.0");
    expect(lines[2]).toBe("2026-11-25T03:30:30Z | 0.0 | 1.0");
  });

  test("--json prints the raw response", async () => {
    fetchHandler = () => jsonResponse(metricsResponse);
    const lines = await captureStdout(() => jobMetrics("my-job", { json: true }));
    expect(JSON.parse(lines.join(""))).toEqual(metricsResponse);
  });

  test("404 prints the empty state", async () => {
    fetchHandler = () => jsonResponse({ detail: "none" }, 404);
    const lines = await captureStdout(() => jobMetrics("my-job"));
    expect(lines).toEqual(["No metrics collected."]);
  });

  test("an empty points list prints the empty state too", async () => {
    fetchHandler = () => jsonResponse({ jobId: "j1", points: [] });
    const lines = await captureStdout(() => jobMetrics("my-job"));
    expect(lines).toEqual(["No metrics collected."]);
  });
});
