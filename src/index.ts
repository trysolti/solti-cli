#!/usr/bin/env node
import { Command } from "commander";

import * as account from "./commands/account.js";
import * as agentSession from "./commands/agent-session.js";
import * as connection from "./commands/connection.js";
import * as cronjob from "./commands/cronjob.js";
import * as job from "./commands/job.js";
import * as key from "./commands/key.js";
import * as organization from "./commands/organization.js";
import * as profile from "./commands/profile.js";
import * as project from "./commands/project.js";
import * as resource from "./commands/resource.js";
import * as resources from "./commands/resources.js";
import * as workflow from "./commands/workflow.js";

const program = new Command();

program
  .name("solti")
  .description("Solti Platform CLI — schedule and run asynchronous workloads without managing infrastructure.")
  .version("0.5.0")
  .option("--profile <name>", "override the active profile (or set SOLTI_PROFILE)")
  .option("--api-key <key>", "override the API key (or set SOLTI_API_KEY)")
  // Positional options: the root only consumes its options BEFORE the
  // subcommand. Without this, commander's root-level parse swallows an
  // occurrence of --api-key after the subcommand too, so `profile set` (which
  // declares its own --api-key) never sees the value and silently persists
  // null (change 073 follow-up, item 20).
  .enablePositionalOptions();

// Global override flags must take effect before any command resolves its
// credentials: every resolution path reads SOLTI_PROFILE / SOLTI_API_KEY from
// the environment (resolveCredentials, profile stores), so map the explicit
// flags onto the env vars here. Explicit flags win over a pre-set env var —
// they are the more specific user intent.
// Read the ROOT options, not thisCommand's: with enablePositionalOptions a
// subcommand-local --api-key (`profile set`) never lands here (it must not
// leak into the global override), and flags placed before the subcommand are
// stored at the root.
program.hook("preAction", () => {
  const globalOptions = program.opts() as { profile?: string; apiKey?: string };
  if (globalOptions.profile) process.env.SOLTI_PROFILE = globalOptions.profile;
  if (globalOptions.apiKey) process.env.SOLTI_API_KEY = globalOptions.apiKey;
});

function fail(error: unknown): never {
  console.error(`error: ${(error as Error).message}`);
  process.exit(1);
}

/** Commander collector for repeatable valued options: each occurrence appends
 * (plain non-collect options overwrite — last value wins). Comma-separated
 * values stay joined here; commands split them via parseStringList. */
function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

// --- account ----------------------------------------------------------------

const accountCommand = program.command("account").description("Manage logged-in accounts");

accountCommand
  .command("login")
  .description("Log in via your browser (Solti ID)")
  .option("--no-launch-browser", "print the sign-in URL instead of opening a browser")
  .action(async (_args, command) => {
    const { launchBrowser } = command.opts() as { launchBrowser?: boolean };
    await account.accountLogin({ launchBrowser }).catch(fail);
  });

accountCommand
  .command("logout")
  .description("Log out the active account")
  .action(async () => {
    await account.accountLogout().catch(fail);
  });

accountCommand
  .command("list")
  .description("List locally logged-in accounts")
  .action(async () => {
    await account.accountList().catch(fail);
  });

accountCommand
  .command("switch <email>")
  .description("Switch the active account")
  .action(async (email: string) => {
    await account.accountSwitch(email).catch(fail);
  });

accountCommand
  .command("show [email]")
  .description("Show account information (defaults to the active account)")
  .action(async (email?: string) => {
    await account.accountShow(email).catch(fail);
  });

// --- profile ----------------------------------------------------------------

const profileCommand = program
  .command("profile")
  .description("Manage project profiles of the active account");

profileCommand
  .command("list")
  .description("List profiles of the active account")
  .action(async () => {
    await profile.profileList().catch(fail);
  });

profileCommand
  .command("set <profile_name>")
  .description("Create or update a profile")
  .requiredOption("--project-id <id>", "the project UUID")
  .option("--api-key <key>", "the Solti API key (Zitadel PAT); omit to use OAuth tokens")
  .option("--api-url <url>", "custom base API URL override")
  .action(async (profileName: string, options: { projectId: string; apiKey?: string; apiUrl?: string }) => {
    await profile.profileSet(profileName, options).catch(fail);
  });

profileCommand
  .command("use <profile_name>")
  .description("Switch the active profile (prints `export SOLTI_PROFILE=...` for eval)")
  .action(async (profileName: string) => {
    await profile.profileUse(profileName).catch(fail);
  });

profileCommand
  .command("show [profile_name]")
  .description("Show profile details (API key is redacted)")
  .action(async (profileName?: string) => {
    await profile.profileShow(profileName).catch(fail);
  });

profileCommand
  .command("delete <profile_name>")
  .description("Delete a profile")
  .action(async (profileName: string) => {
    await profile.profileDelete(profileName).catch(fail);
  });

// --- organization -----------------------------------------------------------

const orgCommand = program
	.command("organization")
	.description("Manage organizations (requires OAuth login)");

orgCommand
	.command("list")
	.description("List organizations you belong to")
	.action(async () => {
		await organization.organizationList().catch(fail);
	});

orgCommand
	.command("create <name>")
	.description("Create an organization (you become its owner)")
	.action(async (name: string) => {
		await organization.organizationCreate(name).catch(fail);
	});

orgCommand
	.command("show <org_id_or_name>")
	.description("Show organization details, including members")
	.action(async (orgIdOrName: string) => {
		await organization.organizationShow(orgIdOrName).catch(fail);
	});

orgCommand
	.command("delete <org_id_or_name>")
	.description("Delete an organization (owner only)")
	.option("--yes", "skip the confirmation prompt")
	.action(async (orgIdOrName: string, options: { yes?: boolean }) => {
		await organization.organizationDelete(orgIdOrName, options).catch(fail);
	});

// --- project ----------------------------------------------------------------

const projectCommand = program
	.command("project")
	.description("Manage projects (requires OAuth login)");

projectCommand
	.command("list")
	.description("List projects (across your organizations, or --org to filter)")
	.option("--org <org_id_or_name>", "filter by organization")
	.action(async (options: { org?: string }) => {
		await project.projectList(options).catch(fail);
	});

projectCommand
	.command("create <name>")
	.description("Create a project in an organization")
	.requiredOption("--org <org_id_or_name>", "target organization")
	.option("--routing-mode <mode>", "compute routing mode (byoc | serverless; default serverless)")
	.action(async (name: string, options: { org: string; routingMode?: string }) => {
		await project.projectCreate(name, options).catch(fail);
	});

projectCommand
	.command("update <project_id>")
	.description("Update project settings (project admin only)")
	.requiredOption("--routing-mode <mode>", "compute routing mode (byoc | serverless)")
	.action(async (projectId: string, options: { routingMode: string }) => {
		await project.projectUpdate(projectId, options).catch(fail);
	});

projectCommand
	.command("show <project_id>")
	.description("Show project details")
	.action(async (projectId: string) => {
		await project.projectShow(projectId).catch(fail);
	});

projectCommand
	.command("use <project_id>")
	.description("Set the active project of the current profile")
	.action(async (projectId: string) => {
		await project.projectUse(projectId).catch(fail);
	});

projectCommand
	.command("delete <project_id>")
	.description("Delete a project (org owner only)")
	.option("--yes", "skip the confirmation prompt")
	.action(async (projectId: string, options: { yes?: boolean }) => {
		await project.projectDelete(projectId, options).catch(fail);
	});

// --- resource ---------------------------------------------------------------

program
	.command("resource")
	.description("Discover cloud resources of the active project")
	.command("list")
	.option("--type <type>", "storages | repositories | vm-pools")
	.option("--connection <name>", "filter by connection name")
	.description("List discovered resources")
	.action(async (options: { type?: string; connection?: string }) => {
		await resource.resourceList(options).catch(fail);
	});

// --- resources (first-party, change 123 WS4) --------------------------------

// Solti-provisioned storages (R2-backed, surface as type 'r2' connections)
// and registries (type 'solti_registry'). Delete revokes access; token
// reveal/rotate manage the provisioned access credential.
const resourcesCommand = program
	.command("resources")
	.description("Manage first-party (Solti-provisioned) storages and registries");

const storageCommand = resourcesCommand
	.command("storage")
	.description("Manage Solti-provisioned R2 storages (usable via --volume like any r2 connection)");

storageCommand
	.command("create")
	.description("Create a first-party storage (name + optional quota note)")
	.requiredOption("--name <name>", "storage (connection) name")
	.option("--quota-note <note>", "optional quota note")
	.action(async (options: { name: string; quotaNote?: string }) => {
		await resources.firstPartyCreate("storage", options).catch(fail);
	});

storageCommand
	.command("list")
	.description("List first-party storages")
	.action(async () => {
		await resources.firstPartyList("storage").catch(fail);
	});

storageCommand
	.command("delete <name>")
	.description("Delete a first-party storage (revokes its access token)")
	.action(async (name: string) => {
		await resources.firstPartyDelete("storage", name).catch(fail);
	});

const storageTokenCommand = storageCommand
	.command("token")
	.description("Manage a first-party storage's access token");

storageTokenCommand
	.command("reveal <name>")
	.description("Reveal the storage's access token")
	.action(async (name: string) => {
		await resources.firstPartyToken("storage", "reveal", name).catch(fail);
	});

storageTokenCommand
	.command("rotate <name>")
	.description("Rotate the storage's access token (the previous token is revoked)")
	.action(async (name: string) => {
		await resources.firstPartyToken("storage", "rotate", name).catch(fail);
	});

const registryCommand = resourcesCommand
	.command("registry")
	.description("Manage Solti-provisioned container registries (registry.solti.run)");

registryCommand
	.command("create")
	.description("Create a first-party registry (the repo namespace is provisioned automatically)")
	.requiredOption("--name <name>", "registry (connection) name")
	.action(async (options: { name: string }) => {
		await resources.firstPartyCreate("registry", options).catch(fail);
	});

registryCommand
	.command("list")
	.description("List first-party registries")
	.action(async () => {
		await resources.firstPartyList("registry").catch(fail);
	});

registryCommand
	.command("delete <name>")
	.description("Delete a first-party registry (revokes its access token)")
	.action(async (name: string) => {
		await resources.firstPartyDelete("registry", name).catch(fail);
	});

const registryTokenCommand = registryCommand
	.command("token")
	.description("Manage a first-party registry's access token");

registryTokenCommand
	.command("reveal <name>")
	.description("Reveal the registry's token (password for docker login registry.solti.run)")
	.action(async (name: string) => {
		await resources.firstPartyToken("registry", "reveal", name).catch(fail);
	});

registryTokenCommand
	.command("rotate <name>")
	.description("Rotate the registry's token (the previous token is revoked)")
	.action(async (name: string) => {
		await resources.firstPartyToken("registry", "rotate", name).catch(fail);
	});

// Browse first-party resource contents (change 133 WS4): read-only listings
// against /1/resources/{storages|registries}/{name}/... — limit defaults to
// 100 and is clamped 1–1000 client-side; --cursor resumes a truncated page.
storageCommand
	.command("ls <name>")
	.description("List objects in a first-party storage (folder rows first)")
	.option("--prefix <prefix>", "list objects under this key prefix")
	.option("--limit <n>", "maximum objects per page (default 100)")
	.option("--cursor <token>", "continue from a previous page's next_cursor")
	.option("--json", "print the raw response envelope as JSON")
	.action(
		async (
			name: string,
			options: { prefix?: string; limit?: string; cursor?: string; json?: boolean },
		) => {
			await resources.storageObjects(name, options).catch(fail);
		},
	);

registryCommand
	.command("repositories <name>")
	.description("List repositories in a first-party registry")
	.option("--limit <n>", "maximum repositories per page (default 100)")
	.option("--cursor <token>", "continue from a previous page's next_cursor")
	.option("--json", "print the raw response envelope as JSON")
	.action(async (name: string, options: { limit?: string; cursor?: string; json?: boolean }) => {
		await resources.registryRepositories(name, options).catch(fail);
	});

registryCommand
	.command("tags <name>")
	.description("List tags of one repository in a first-party registry")
	.requiredOption("--repository <repo>", "the repository whose tags to list")
	.option("--limit <n>", "maximum tags per page (default 100)")
	.option("--cursor <token>", "continue from a previous page's next_cursor")
	.option("--json", "print the raw response envelope as JSON")
	.action(
		async (
			name: string,
			options: { repository: string; limit?: string; cursor?: string; json?: boolean },
		) => {
			await resources.registryTags(name, options).catch(fail);
		},
	);

// --- job --------------------------------------------------------------------

const jobCommand = program.command("job").description("Manage workloads");

jobCommand
	.command("run")
	.description("Submit a workload (-f workload.yaml, or --image with a command)")
	.option("-f, --file <path>", "declarative workload YAML/JSON file")
	.option("--image <image>", "container image")
	.option("--command <cmd...>", "container command override")
	.option("--args <args...>", "container command arguments")
	.option("--name <name>", "explicit job name")
	.option("--name-prefix <prefix>", "prefix for auto-generated names")
	.option("--max-retries <n>", "maximum container retries")
	.option("--run-after <datetime>", "start the job only after this RFC 3339 datetime (timezone required, e.g. 2026-11-25T02:00:00Z) — it stays queued with no VM until the instant passes")
	.option("--env <key=value>", "environment variable (repeatable)")
	.option("--env-from-file <path>", "load KEY=VALUE lines from a .env file (explicit --env flags win)")
	.option("--volume <spec>", "storage volume mount: <bucket>[/<prefix>]:<mountPath> or bucket=<b>,mountPath=<p>[,connection=...][,prefix=...] (repeatable)")
	.option("--volume-name <name>", "explicit volume name (map key) for --volume")
	.option("--resources <spec>", "e.g. cpu=4,memory=16Gi,storage=100Gi,gpu=24Gi or gpu.model=A100,gpu.count=2")
	.option("--label <key=value>", "label (repeatable)")
	.option("--tag <tag>", "tag (repeatable)")
	.option("--cloud <provider>", "cloud constraint (aws | gcp | azure; repeatable or comma-separated)", collectValues, [])
	.option("--region <region>", "region constraint (repeatable or comma-separated)", collectValues, [])
	.allowUnknownOption(true)
	.argument("[operands...]", "positional command and args (after --)")
	.action(async (_operands, options, command) => {
		const positional = (command.args ?? []).filter((a: string) => a !== "--");
		await job.jobRun({ ...options, positional }).catch(fail);
	});

jobCommand
	.command("list")
	.description("List recent workloads")
	.option("--tag <tag>", "filter by tag (repeatable)")
	.option("--label <key:value>", "filter by label (repeatable; key=value accepted)")
	.action(async (options: { tag?: string[]; label?: string[] }) => {
		await job.jobList(options).catch(fail);
	});

jobCommand
	.command("status <job_id_or_name>")
	.description("Show detailed status of a workload (--watch streams until a terminal state)")
	.option("--watch", "poll and stream status until the job reaches a terminal state")
	.action(async (jobIdOrName: string, options: { watch?: boolean }) => {
		await job.jobStatus(jobIdOrName, { watch: options.watch }).catch(fail);
	});

jobCommand
	.command("cancel <job_id_or_name>")
	.description("Cancel a workload")
	.action(async (jobIdOrName: string) => {
		await job.jobCancel(jobIdOrName).catch(fail);
	});

jobCommand
	.command("logs <job_id_or_name>")
	.description("Print a workload's logs (fluent-bit/docker-json envelopes are normalized to plain lines)")
	.option("--follow", "poll every 3 s for new lines until the job reaches a terminal state (Ctrl-C to stop)")
	.option("--from-seq <n>", "first log sequence number to fetch (default 1)")
	.option("--limit <n>", "maximum log objects per page (default 20)")
	.option("--json", "print the raw log objects as JSON")
	.action(async (jobIdOrName: string, options: { follow?: boolean; fromSeq?: string; limit?: string; json?: boolean }) => {
		await job.jobLogs(jobIdOrName, options).catch(fail);
	});

jobCommand
	.command("metrics <job_id_or_name>")
	.description("Show a workload's CPU/memory usage series")
	.option("--json", "print the raw metrics response as JSON")
	.action(async (jobIdOrName: string, options: { json?: boolean }) => {
		await job.jobMetrics(jobIdOrName, options).catch(fail);
	});

// --- workflow ---------------------------------------------------------------

const workflowCommand = program
	.command("workflow")
	.description("Manage DAG workflows (templates of standard jobs)");

workflowCommand
	.command("submit <file>")
	.description("Submit a workflow from a YAML/JSON file (Argo-ish templates payload)")
	.option("--name <name>", "explicit workflow name (overrides the file)")
	.option("--name-prefix <prefix>", "prefix for auto-generated names (overrides the file)")
	.action(async (file: string, options: { name?: string; namePrefix?: string }) => {
		await workflow.workflowSubmit(file, options).catch(fail);
	});

workflowCommand
	.command("get <id_or_name>")
	.description("Show workflow status and its node jobs")
	.action(async (idOrName: string) => {
		await workflow.workflowGet(idOrName).catch(fail);
	});

workflowCommand
	.command("list")
	.description("List recent workflows")
	.option("--status <status>", "filter by status (running | succeeded | failed | cancelled)")
	.option("--limit <n>", "maximum number of workflows to return")
	.option("--offset <n>", "number of workflows to skip")
	.action(async (options: { status?: string; limit?: string; offset?: string }) => {
		await workflow.workflowList(options).catch(fail);
	});

workflowCommand
	.command("cancel <id_or_name>")
	.description("Cancel a workflow (cancels all non-terminal node jobs)")
	.option("--yes", "skip the confirmation prompt")
	.action(async (idOrName: string, options: { yes?: boolean }) => {
		await workflow.workflowCancel(idOrName, options).catch(fail);
	});

// --- cronjob ----------------------------------------------------------------

const cronjobCommand = program
	.command("cronjob")
	.description("Manage cron-based schedulers (schedules evaluated in UTC)");

cronjobCommand
	.command("list")
	.description("List cronjobs")
	.action(async () => {
		await cronjob.cronjobList().catch(fail);
	});

cronjobCommand
	.command("show <id_or_name>")
	.description("Show cronjob details")
	.action(async (idOrName: string) => {
		await cronjob.cronjobShow(idOrName).catch(fail);
	});

cronjobCommand
	.command("workflows <id_or_name>")
	.description("List the workflow runs spawned by a cronjob")
	.option("--status <status>", "filter by status (running | succeeded | failed | cancelled)")
	.option("--limit <n>", "maximum number of workflows to return")
	.option("--offset <n>", "number of workflows to skip")
	.action(async (idOrName: string, options: { status?: string; limit?: string; offset?: string }) => {
		await cronjob.cronjobWorkflows(idOrName, options).catch(fail);
	});

cronjobCommand
	.command("create")
	.description("Create a cronjob (--image form, or --file with a workload YAML/JSON template)")
	.requiredOption("--name <name>", "cronjob name")
	.requiredOption("--schedule <cron>", "UTC crontab expression")
	.option("--file <path>", "workload YAML/JSON file to use as the job definition template")
	.option("--image <image>", "container image (inline form; required without --file)")
	.option("--command <cmd>", "container command (space-separated)")
	.option("--args <args>", "container arguments (space-separated)")
	.option("--active <true|false>", "start active (default true)")
	.action(async (options) => {
		await cronjob.cronjobCreate(options).catch(fail);
	});

cronjobCommand
	.command("update <id_or_name>")
	.description("Update a cronjob without recreating it")
	.option("--schedule <cron>", "new UTC crontab expression")
	.option("--active <true|false>", "toggle active state")
	.option("--image <image>", "new container image")
	.action(async (idOrName: string, options) => {
		await cronjob.cronjobUpdate(idOrName, options).catch(fail);
	});

cronjobCommand
	.command("delete <id_or_name>")
	.description("Delete a cronjob")
	.action(async (idOrName: string) => {
		await cronjob.cronjobDelete(idOrName).catch(fail);
	});

// --- agent-session ---------------------------------------------------------

// Agent Sessions (change 134, plan §12): long-lived interactive pi sessions on
// a Solti VM. Writes (create/stop/delete/chat-send) require admin/developer,
// reads (list/get/logs/metrics/chat-watch) viewer+ — the server enforces the
// role model; the CLI only documents it.
const agentSessionCommand = program
	.command("agent-session")
	.description("Manage interactive agent sessions (create requires developer+)");

agentSessionCommand
	.command("create")
	.description("Open a new agent session (VM boots; attach with `solti agent-session chat`)")
	.option("--name <name>", "session name (default auto sess-<id8>; unique per project)")
	.option("--model <model>", "pi model id (default jev/auto via the project's model-provider connection)")
	.option("--cpu <n>", "CPU cores (default 2)")
	.option("--memory <spec>", "memory, e.g. 8Gi (default 8Gi)")
	.option("--volume <name>", "storage connection name to use as the workspace volume (default: the project's auto-managed `agent-sessions` storage)")
	.option("--json", "print the created session as JSON")
	.action(async (options: { name?: string; model?: string; cpu?: string; memory?: string; volume?: string; json?: boolean }) => {
		await agentSession.agentSessionCreate(options).catch(fail);
	});

agentSessionCommand
	.command("list")
	.description("List agent sessions (newest first)")
	.option("--status <status>", "filter by status (creating | starting | ready | terminating | terminated | failed)")
	.option("--limit <n>", "maximum number of sessions to return")
	.option("--offset <n>", "number of sessions to skip")
	.option("--json", "print sessions as JSON")
	.action(async (options: { status?: string; limit?: string; offset?: string; json?: boolean }) => {
		await agentSession.agentSessionList(options).catch(fail);
	});

agentSessionCommand
	.command("get <id_or_name>")
	.description("Show session details, including idle deadline and usage summary")
	.option("--json", "print the full session as JSON")
	.action(async (idOrName: string, options: { json?: boolean }) => {
		await agentSession.agentSessionGet(idOrName, options).catch(fail);
	});

agentSessionCommand
	.command("stop <id_or_name>")
	.description("Gracefully stop a running session (developer+)")
	.action(async (idOrName: string) => {
		await agentSession.agentSessionStop(idOrName).catch(fail);
	});

agentSessionCommand
	.command("delete <id_or_name>")
	.description("Delete a terminated session and its session area on the volume")
	.option("--yes", "skip the confirmation prompt")
	.action(async (idOrName: string, options: { yes?: boolean }) => {
		await agentSession.agentSessionDelete(idOrName, options).catch(fail);
	});

agentSessionCommand
	.command("logs <id_or_name>")
	.description("Print the session server's runtime logs")
	.option("--follow", "poll every 4 s for new lines until the session reaches a terminal state (Ctrl-C to stop)")
	.option("--from-seq <n>", "first log sequence number to fetch (default 1)")
	.option("--limit <n>", "maximum log objects per page (default 20)")
	.option("--json", "print the raw log objects as JSON")
	.action(async (idOrName: string, options: { follow?: boolean; fromSeq?: string; limit?: string; json?: boolean }) => {
		await agentSession.agentSessionLogs(idOrName, options).catch(fail);
	});

agentSessionCommand
	.command("metrics <id_or_name>")
	.description("Show the session's CPU/memory usage series")
	.option("--json", "print the raw metrics response as JSON")
	.action(async (idOrName: string, options: { json?: boolean }) => {
		await agentSession.agentSessionMetrics(idOrName, options).catch(fail);
	});

agentSessionCommand
	.command("chat <id_or_name>")
	.description("Attach to a session's chat (streams replies, reads stdin lines as messages; Ctrl-C detaches — it does NOT stop the session; sending requires developer+ role)")
	.option("--gateway <url>", "session gateway base URL override (default: derived from the API host — api.solti.run → wss://agents.solti.run)")
	.action(async (idOrName: string, options: { gateway?: string }) => {
		await agentSession.agentSessionChat(idOrName, options).catch(fail);
	});

// --- connection -------------------------------------------------------------

const connectionCommand = program
	.command("connection")
	.description("Manage cloud credential connections (admin only)");

connectionCommand
	.command("list")
	.description("List connections")
	.action(async () => {
		await connection.connectionList().catch(fail);
	});

connectionCommand
	.command("get <name>")
	.description("Show connection details (credentials redacted)")
	.action(async (name: string) => {
		await connection.connectionGet(name).catch(fail);
	});

connectionCommand
	.command("create")
	.description("Create a cloud connection")
	.requiredOption("--name <name>", "connection name")
	.requiredOption("--type <type>", "aws | gcp | azure | r2 | github")
	.option("--access-key <key>", "access key id (aws) / client id (azure)")
	.option("--secret-key <key>", "secret access key (aws) / client secret (azure)")
	.option("--keyfile <path>", "GCP service-account keyfile (gcp)")
	.option("--project-id <id>", "GCP project id (gcp) / Azure subscription id (azure)")
	.option("--tenant-id <id>", "Azure tenant id")
	.option("--account <id>", "Cloudflare account id (r2)")
	.option("--token <token>", "GitHub personal access token (github)")
	.action(async (options) => {
		await connection.connectionCreate(options).catch(fail);
	});

connectionCommand
	.command("delete <name>")
	.description("Delete a connection")
	.action(async (name: string) => {
		await connection.connectionDelete(name).catch(fail);
	});

// --- key --------------------------------------------------------------------

const keyCommand = program.command("key").description("Manage API keys (admin only)");

keyCommand
	.command("list")
	.description("List API keys")
	.action(async () => {
		await key.keyList().catch(fail);
	});

keyCommand
	.command("create")
	.description("Create an API key (the token is shown only once)")
	.requiredOption("--name <name>", "key name")
	.requiredOption("--role <role>", "admin | developer | viewer")
	.option("--expires-at <date>", "optional expiration (ISO date)")
	.action(async (options) => {
		await key.keyCreate(options).catch(fail);
	});

keyCommand
	.command("delete <id_or_name>")
	.description("Delete an API key")
	.action(async (idOrName: string) => {
		await key.keyDelete(idOrName).catch(fail);
	});

program.parseAsync(process.argv).catch(fail);
