import fs from "node:fs";

import { ApiError, request } from "../api/client.js";
import { parseEnvFile, parsePositiveInt, parseResources, parseRunAfter, parseStringList, parseVolumeShorthand } from "../lib/parse.js";

interface Job {
  id: string;
  name: string;
  status: string;
  image?: string;
  estimated_cost?: number;
  actual_cost?: number;
  retry_count?: number;
  max_retries?: number;
}

export async function jobList(
  options: { tag?: string[] | string; label?: string[] | string } = {},
): Promise<void> {
  // API filters (jobs/dtos.py ListJobsRequest): repeatable `tag=` and
  // `label=` query params; labels are "key:value" ("key=value" accepted).
  // Commander keeps a non-collect option as a scalar when used once, so
  // coerce to arrays here (a bare string would otherwise iterate chars).
  const tags = parseStringList(options.tag);
  const labels = parseStringList(options.label);
  const query = new URLSearchParams();
  for (const tag of tags) query.append("tag", tag);
  for (const label of labels) {
    if (!label.includes(":") && !label.includes("=")) {
      throw new Error(`Invalid --label '${label}' — expected key:value (or key=value)`);
    }
    query.append("label", label);
  }
  const qs = query.toString();
  // Trailing slash: collection routes live at /1/jobs/ (a bare /1/jobs 307-redirects
  // to an http:// Location behind the TLS-terminating LB, mangling requests).
  const data = (await request(`jobs/${qs ? `?${qs}` : ""}`)) as { jobs: Job[] };
  if (data.jobs.length === 0) {
    console.log("No jobs. Submit one with `solti job run --image <image> -- <cmd>`.");
    return;
  }
  console.log("NAME | STATUS | IMAGE | COST (EST/ACT)");
  for (const job of data.jobs) {
    console.log(
      `${job.name} | ${job.status} | ${job.image ?? "—"} | ${
        job.estimated_cost ?? "—"
      }/${job.actual_cost ?? "—"}`,
    );
  }
}

export async function jobStatus(jobIdOrName: string, options: { watch?: boolean } = {}): Promise<void> {
  const terminalStates = new Set(["succeeded", "failed", "cancelled"]);
  const render = (job: Record<string, unknown> & Job) => {
    console.log(`Name:         ${job.name}`);
    console.log(`ID:           ${job.id}`);
    console.log(`Status:       ${job.status}`);
    console.log(`VM Status:    ${job.vm_status ?? "—"}`);
    console.log(`Cost (EST):   ${job.estimated_cost ?? "—"}`);
    console.log(`Cost (ACT):   ${job.actual_cost ?? "—"}`);
    console.log(`Retries:      ${job.retry_count ?? 0}/${job.max_retries ?? 0}`);
    if (job.error_summary) console.log(`Error:        ${job.error_summary}`);
  };

  if (!options.watch) {
    render((await request(`jobs/${jobIdOrName}`)) as Record<string, unknown> & Job);
    return;
  }

  // §3.9: stream status updates in place until a terminal state — the CLI
  // counterpart of the SDKs' `wait_until_complete`.
  process.stdout.write("\x1b[2J\x1b[H");
  let lastStatus: string | null = null;
  for (;;) {
    const job = (await request(`jobs/${jobIdOrName}`)) as Record<string, unknown> & Job;
    if (job.status !== lastStatus) {
      process.stdout.write("\x1b[2J\x1b[H");
      render(job);
      lastStatus = job.status;
    }
    if (terminalStates.has(job.status)) {
      console.log(`\nJob reached terminal state: ${job.status}`);
      process.exitCode = job.status === "succeeded" ? 0 : 1;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

export async function jobCancel(jobIdOrName: string): Promise<void> {
  await request(`jobs/${jobIdOrName}/cancel`, { method: "POST" });
  console.log(`Cancellation requested for ${jobIdOrName}.`);
}

// --- Change 108 C1/C2: job logs + metrics observability ----------------------

interface LogEntry {
  seq: number;
  bytes: number;
  content: string;
}

/** GET /1/jobs/{id_or_name}/logs response (api joblogs.LogPage). */
interface LogPage {
  jobId: string;
  objects: LogEntry[];
  lastSeq: number;
}

interface MetricPoint {
  ts: string;
  cpuPercent: number;
  memBytes: number;
}

const JOB_TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);

/** Change 108 C1: the fluent-bit platform output frames each container line
 * as `{"date":<unix>,"log":"<docker-json line>","job_id":"…"}` (the log
 * value itself being `{"log":"…","stream":"…","time":"RFC3339"}` —
 * Docker_Mode On). Normalize to plain `HH:MM:SS message` lines — the
 * two-layer unwrap mirrors the dashboard's normalizeLogContent; anything
 * unparseable (plain stdout lines) passes through unchanged. */
export function normalizeLogContent(content: string): string {
  return content
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      try {
        const outer = JSON.parse(line) as { date?: number; log?: unknown };
        if (typeof outer.log !== "string") return line.endsWith("\n") ? line : `${line}\n`;
        let message = outer.log;
        let ts: number | string | undefined = outer.date;
        try {
          const inner = JSON.parse(outer.log) as { log?: unknown; time?: string };
          if (typeof inner.log === "string") {
            message = inner.log;
            if (inner.time) ts = inner.time;
          }
        } catch {
          // outer.log was already the plain message.
        }
        const stamp =
          typeof ts === "number"
            ? new Date(ts * 1000).toISOString().slice(11, 19)
            : typeof ts === "string" && ts.length >= 19
              ? ts.slice(11, 19)
              : "";
        const prefix = stamp === "" ? "" : `${stamp} `;
        return message.endsWith("\n") ? `${prefix}${message}` : `${prefix}${message}\n`;
      } catch {
        return line.endsWith("\n") ? line : `${line}\n`;
      }
    })
    .join("");
}

export async function jobLogs(
  jobIdOrName: string,
  options: { follow?: boolean; fromSeq?: string; limit?: string; json?: boolean } = {},
): Promise<void> {
  const fromSeq = parsePositiveInt(options.fromSeq, "--from-seq", 1);
  const limit = parsePositiveInt(options.limit, "--limit", 20);

  // The API pages seq-ascending objects with fromSeq <= seq; lastSeq is the
  // highest seq returned (0 when the cursor is past every batch), so the
  // follow cursor resumes at lastSeq + 1.
  let cursor = fromSeq;
  for (;;) {
    let page: LogPage | null = null;
    try {
      page = (await request(`jobs/${jobIdOrName}/logs?fromSeq=${cursor}&limit=${limit}`)) as LogPage;
    } catch (error) {
      if (error instanceof ApiError && error.status === 503) {
        console.error("Log streaming is not configured.");
        process.exitCode = 1;
        return;
      }
      if (!(error instanceof ApiError && error.status === 404)) throw error;
      // 404 = no logs ingested yet: a one-shot empty state, or (with
      // --follow) keep waiting for the first batch.
      if (!options.follow) {
        console.log("No logs yet.");
        return;
      }
    }
    if (page !== null && page.objects.length > 0) {
      if (options.json) {
        console.log(JSON.stringify(page.objects, null, 2));
      } else {
        for (const entry of page.objects) {
          process.stdout.write(normalizeLogContent(entry.content));
        }
      }
      cursor = page.lastSeq + 1;
    }
    if (!options.follow) return;
    // Auto-stop once the job reaches a terminal state (same endpoint as
    // `solti job status`); Ctrl-C still interrupts the tail.
    const job = (await request(`jobs/${jobIdOrName}`)) as { status?: string };
    if (job.status !== undefined && JOB_TERMINAL_STATES.has(job.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

export async function jobMetrics(
  jobIdOrName: string,
  options: { json?: boolean } = {},
): Promise<void> {
  let data: { jobId: string; points: MetricPoint[] };
  try {
    data = (await request(`jobs/${jobIdOrName}/metrics`)) as { jobId: string; points: MetricPoint[] };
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

export async function jobRun(options: {
  file?: string;
  image?: string;
  command?: string[];
  args?: string[];
  name?: string;
  namePrefix?: string;
  maxRetries?: string;
  runAfter?: string;
  env?: string[];
  envFromFile?: string;
  volume?: string[];
  volumeName?: string;
  resources?: string;
  label?: string[];
  tag?: string[];
  cloud?: string[] | string;
  region?: string[] | string;
  positional: string[];
}): Promise<void> {
  let payload: Record<string, unknown>;

  if (options.file !== undefined) {
    const raw = fs.readFileSync(options.file, "utf8");
    // Minimal YAML/JSON support: JSON parses directly; YAML requires the yaml
    // package. Try JSON first, then fall back to a lazy import of yaml.
    try {
      payload = JSON.parse(raw);
    } catch {
      const { parse } = await import("yaml");
      payload = parse(raw) as Record<string, unknown>;
    }
  } else {
    if (options.image === undefined) {
      console.error("--image is required (or pass -f <workload.yaml>).");
      process.exitCode = 1;
      return;
    }
    payload = {
      image: options.image,
      command: options.command,
      args: options.args ?? (options.positional.length > 0 ? options.positional : undefined),
      name: options.name,
      namePrefix: options.namePrefix,
      maxRetries: options.maxRetries !== undefined ? Number(options.maxRetries) : undefined,
      // Change 090: validated timezone-aware datetime — the job stays queued
      // (no VM, zero cost) until the instant passes. Sent verbatim; the API
      // normalizes aware values to UTC.
      runAfter: options.runAfter !== undefined ? parseRunAfter(options.runAfter) : undefined,
      env: {
        // --env-from-file provides the base set; explicit --env flags win.
        ...(options.envFromFile !== undefined ? parseEnvFile(readEnvFile(options.envFromFile)) : {}),
        ...Object.fromEntries((options.env ?? []).map((e) => e.split("=", 2))),
      },
      volumes: Object.fromEntries(
        (options.volume ?? []).map((v) => {
          // Three formats per tools/cli.md: shorthand `<bucket>[/<prefix>]:<mountPath>`
          // or the structured `bucket=<b>,mountPath=<p>[,connection=...][,prefix=...]`.
          // The volume name (map key) defaults to the bucket name unless
          // `--volume-name <name>` is given.
          let volume: { bucket: string; mountPath: string; connection?: string; prefix?: string };
          if (v.includes("=")) {
            const parts = Object.fromEntries(
              v.split(",").map((pair) => pair.split("=", 2) as [string, string]),
            );
            if (!parts.bucket || !parts.mountPath) {
              throw new Error(
                `Invalid --volume spec '${v}' — expected bucket=<b>,mountPath=<p>[,connection=...][,prefix=...]`,
              );
            }
            volume = { bucket: parts.bucket, mountPath: parts.mountPath };
            if (parts.connection) volume.connection = parts.connection;
            if (parts.prefix) volume.prefix = parts.prefix;
          } else {
            volume = parseVolumeShorthand(v);
          }
          return [options.volumeName ?? volume.bucket, volume];
        }),
      ),
      labels: Object.fromEntries((options.label ?? []).map((l) => l.split("=", 2))),
      tags: options.tag,
      // Arrays only — Change 048: the API accepts the documented scalar form
      // (`cloud: aws`) but a scalar JSON string in jobs.cloud 500s every
      // /1/jobs* read, so the CLI always sends arrays.
      cloud: parseStringList(options.cloud).length > 0 ? parseStringList(options.cloud) : undefined,
      region: parseStringList(options.region).length > 0 ? parseStringList(options.region) : undefined,
    };
    if (options.resources !== undefined) {
      const parsed = parseResources(options.resources);
      payload.resources = {
        ...(parsed.cpu !== undefined ? { cpu: parsed.cpu } : {}),
        ...(parsed.memory !== undefined ? { memory: parsed.memory } : {}),
        // Change 100: boot-disk override (integer GiB or Gi/Mi quantity).
        ...(parsed.storage !== undefined ? { storage: parsed.storage } : {}),
        ...(parsed.gpu !== undefined ? { gpu: parsed.gpu } : {}),
      };
    }
  }

  // Trailing slash: collection routes live at /1/jobs/ (see jobList).
  const job = (await request("jobs/", { method: "POST", body: payload })) as {
    job_id?: string;
    id?: string;
    name: string;
    status: string;
  };
  console.log(`Job submitted: ${job.name} (${job.job_id ?? job.id}) — ${job.status}`);
}

function readEnvFile(path: string): string {
  try {
    return fs.readFileSync(path, "utf8");
  } catch {
    throw new Error(`--env-from-file: cannot read '${path}' — check that the file exists`);
  }
}
