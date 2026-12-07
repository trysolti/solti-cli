import { ApiError, request } from "../api/client.js";

/**
 * Change 123 WS4 — first-party (Solti-provisioned) storages and registries.
 *
 * A first-party storage is provisioned server-side as an ordinary
 * `connections` row of type 'r2' (scoped R2 token, Fernet-sealed) and a
 * first-party registry as type 'solti_registry' (registry.solti.run) — so
 * `--volume <bucket>:<mountPath>` / `connection=<name>` keep working
 * unchanged (plan.md §4 WS4).
 *
 * API contract (solti-docs/api/openapi.json 0.5.2; landed in solti-api-go
 * `internal/controlapi/server.go` / `firstparty.go`):
 *   POST   /1/resources/storages | /1/resources/registries   { provider: "solti", name, ... }
 *          → returns a connection object (type 'r2' resp. 'solti_registry')
 *   DELETE /1/resources/{storages|registries}/{name}         = revoke (WS3)
 *   GET    /1/resources/{storages|registries}/{name}/token          — reveal (admin role)
 *   POST   /1/resources/{storages|registries}/{name}/token/rotate   — rotate (admin role)
 *
 * Reveal/rotate response shapes (OpenAPI FirstPartyStorageToken /
 * FirstPartyRegistryToken):
 *   storage  { name, bucket, prefix, endpoint, token: { access_key_id, secret_access_key[, session_token] } }
 *   registry { name, registry_host, namespace, username, token }  — token is the docker-login password (an sk_ key)
 */

/** Connections-list rows are the first-party source of truth: first-party
 * rows render in the existing lists (plan WS4), discriminated by the
 * `provider: "solti"` marker (ASSUMED — create bodies set it, list rows
 * carry it); the 'solti_registry' type is first-party-only by construction
 * and counts even before the provider field lands. */
interface ConnectionRow {
	name?: string;
	type?: string;
	provider?: string;
	registry_host?: string;
}

export type FirstPartyKind = "storage" | "registry";

const ROUTES: Record<
	FirstPartyKind,
	{ route: string; connectionType: string; label: string }
> = {
	storage: { route: "storages", connectionType: "r2", label: "storage" },
	registry: {
		route: "registries",
		connectionType: "solti_registry",
		label: "registry",
	},
};

function isFirstParty(kind: FirstPartyKind, row: ConnectionRow): boolean {
	// Kind-scoped first: a first-party storage (r2) must never surface in the
	// registry list or vice versa.
	if (row.type !== ROUTES[kind].connectionType) return false;
	if (row.provider === "solti") return true;
	return kind === "registry" && row.type === "solti_registry";
}

/** Create responses are connection objects; tolerate a {connection: …} wrap. */
function unwrapConnection(payload: unknown): ConnectionRow {
	if (
		payload !== null &&
		typeof payload === "object" &&
		"connection" in (payload as Record<string, unknown>)
	) {
		return (payload as { connection: ConnectionRow }).connection ?? {};
	}
	return (payload ?? {}) as ConnectionRow;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

export async function firstPartyCreate(
	kind: FirstPartyKind,
	options: { name: string; quotaNote?: string },
): Promise<void> {
	const { route, connectionType, label } = ROUTES[kind];
	// Storage = name + optional quota note; registry = name only (the repo
	// namespace is auto-provisioned) — plan WS4 / research §7.
	const body: Record<string, unknown> = { provider: "solti", name: options.name };
	if (kind === "storage" && options.quotaNote !== undefined) {
		body.quota_note = options.quotaNote;
	}
	const created = unwrapConnection(
		await request(`resources/${route}`, { method: "POST", body }),
	);
	console.log(
		`First-party ${label} created: ${created.name ?? options.name} (${created.type ?? connectionType})`,
	);
}

export async function firstPartyList(kind: FirstPartyKind): Promise<void> {
	const { route, label } = ROUTES[kind];
	// First-party rows are connections, so the existing connections list
	// carries them (plan WS4: "connections rows render in existing lists").
	const data = (await request("connections/")) as {
		connections?: ConnectionRow[];
	};
	const rows = (data.connections ?? []).filter((row) =>
		isFirstParty(kind, row),
	);
	if (rows.length === 0) {
		console.log(
			`No first-party ${label}s. Create one with \`solti resources ${label} create --name <n>\`.`,
		);
		return;
	}
	for (const row of rows) {
		// Marker matches the dashboard's first-party card badge.
		const detail =
			kind === "registry" && row.registry_host
				? ` · ${row.registry_host}`
				: kind === "storage"
					? " · R2-backed"
					: "";
		console.log(`${row.name}  (${row.type ?? label} · First-party${detail})`);
	}
}

export async function firstPartyDelete(
	kind: FirstPartyKind,
	name: string,
): Promise<void> {
	const { route, label } = ROUTES[kind];
	// DELETE revokes: the scoped R2 token dies with the connection (WS3);
	// bucket-prefix data cleanup follows the API's safety window.
	await request(`resources/${route}/${name}`, { method: "DELETE" });
	console.log(`First-party ${label} ${name} deleted (access revoked).`);
}

export async function firstPartyToken(
	kind: FirstPartyKind,
	action: "reveal" | "rotate",
	name: string,
): Promise<void> {
	const { route } = ROUTES[kind];
	// Reveal is a plain authenticated read (GET); rotate mints a replacement
	// credential and revokes the previous one (POST). Both are admin-only
	// server-side.
	const payload = (await request(
		action === "reveal"
			? `resources/${route}/${name}/token`
			: `resources/${route}/${name}/token/rotate`,
		{ method: action === "reveal" ? "GET" : "POST" },
	)) as Record<string, unknown>;

	if (kind === "registry") {
		const token = asString(payload.token);
		if (token === undefined) {
			console.error(`The API response carried no token for ${name} ${action}.`);
			process.exitCode = 1;
			return;
		}
		const host = asString(payload.registry_host) ?? "registry.solti.run";
		console.log(`Registry token for ${name} (docker login ${host}):`);
		const username = asString(payload.username);
		if (username !== undefined) console.log(`  username: ${username}`);
		const namespace = asString(payload.namespace);
		if (namespace !== undefined) console.log(`  namespace: ${namespace}`);
		console.log(`\n${token}\n`);
	} else {
		// Storage tokens are the S3 credential pair (session_token rides
		// along for scoped-temporary R2 credentials when the API minted one).
		const pair = (payload.token ?? {}) as Record<string, unknown>;
		const accessKeyId = asString(pair.access_key_id);
		const secretAccessKey = asString(pair.secret_access_key);
		if (accessKeyId === undefined || secretAccessKey === undefined) {
			console.error(`The API response carried no S3 credential pair for ${name} ${action}.`);
			process.exitCode = 1;
			return;
		}
		console.log(`Storage token for ${name}:`);
		const endpoint = asString(payload.endpoint);
		if (endpoint !== undefined) console.log(`  endpoint: ${endpoint}`);
		const bucket = asString(payload.bucket);
		if (bucket !== undefined) console.log(`  bucket: ${bucket}`);
		const prefix = asString(payload.prefix);
		if (prefix !== undefined) console.log(`  prefix: ${prefix}`);
		console.log(`  access_key_id: ${accessKeyId}`);
		console.log(`  secret_access_key: ${secretAccessKey}`);
		const sessionToken = asString(pair.session_token);
		if (sessionToken !== undefined) console.log(`  session_token: ${sessionToken}`);
		console.log("");
	}
	if (action === "rotate") {
		console.log("(the previous token is revoked)");
	} else {
		console.log("(keep it secret — treat it like a password)");
	}
}

// --- Change 133 WS4 — read-only browsing of first-party storage/registry -----
//
// New solti-api endpoints (deployed separately, plan WS4 follow-up):
//   GET /1/resources/storages/{name}/objects?prefix=&cursor=&limit=
//   GET /1/resources/registries/{name}/repositories?cursor=&limit=
//   GET /1/resources/registries/{name}/tags?repository=&cursor=&limit=
// Pages share the { <collection>, next_cursor, truncated } envelope; storage
// pages add common_prefixes (folder rows, rendered before object rows).

interface StorageObjectRow {
	key?: string;
	size_bytes?: number;
	last_modified?: string;
}

interface StorageObjectsPage {
	objects?: StorageObjectRow[];
	common_prefixes?: string[];
	next_cursor?: string | null;
	truncated?: boolean;
}

interface RegistryNamePage {
	repositories?: string[];
	tags?: string[];
	next_cursor?: string | null;
	truncated?: boolean;
}

const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 1000;

/** `--limit` for the WS4 browse endpoints: default 100, clamped client-side
 * to 1–1000; non-integer values throw with the flag named (parsePositiveInt
 * style) while out-of-range integers clamp. */
function parsePageLimit(value: string | undefined): number {
	if (value === undefined || value === "") return DEFAULT_PAGE_LIMIT;
	const parsed = Number(value);
	if (!Number.isInteger(parsed)) {
		throw new Error(`Invalid --limit '${value}' — expected a positive integer`);
	}
	return Math.min(Math.max(parsed, 1), MAX_PAGE_LIMIT);
}

/** Byte count → human-readable size (1234 → "1.2 KB"; <1024 stays in B). */
function formatBytes(sizeBytes: number | undefined): string {
	if (sizeBytes === undefined || !Number.isFinite(sizeBytes)) return "—";
	if (sizeBytes < 1024) return `${sizeBytes} B`;
	const units = ["KB", "MB", "GB", "TB", "PB"];
	let size = sizeBytes;
	let unit = -1;
	while (size >= 1024 && unit < units.length - 1) {
		size /= 1024;
		unit += 1;
	}
	return `${size.toFixed(1)} ${units[unit]}`;
}

/** Shared error mapping for the WS4 browse reads: 404 → not-found, 403 →
 * permissions, 503 → backend-not-configured (each a console.error + exit 1,
 * like `job logs`' 503 handling); everything else — network failures
 * included — propagates to the root fail() handler. Returns true when the
 * error was mapped and handled. */
function mapFirstPartyBrowseError(
	error: unknown,
	kind: FirstPartyKind,
	name: string,
): boolean {
	if (!(error instanceof ApiError)) return false;
	const Label = kind === "storage" ? "Storage" : "Registry";
	if (error.status === 404) {
		// Prefer the API's detail — the tags endpoint distinguishes unknown
		// repository ("repository not found in this project's registry") from
		// unknown registry ("Solti-provisioned registry with name … not found");
		// a generic rewrite would misreport the former (change 133 e2e).
		const detail =
			typeof error.payload === "object" && error.payload !== null && "detail" in error.payload
				? String((error.payload as { detail: unknown }).detail)
				: undefined;
		console.error(detail && detail !== "" ? `${detail}.` : `${Label} ${name} not found.`);
	} else if (error.status === 403) {
		console.error(`You do not have permission to access ${kind} ${name}.`);
	} else if (error.status === 503) {
		console.error(`${Label} backend is not configured.`);
	} else {
		return false;
	}
	process.exitCode = 1;
	return true;
}

/** Copy-pasteable continuation hint, printed when a page reports
 * `truncated: true` with a non-null `next_cursor`. */
function printCursorHint(command: string, nextCursor: string): void {
	console.log(`More results — continue with \`${command} --cursor ${nextCursor}\``);
}

export async function storageObjects(
	name: string,
	options: { prefix?: string; limit?: string; cursor?: string; json?: boolean } = {},
): Promise<void> {
	const query = new URLSearchParams();
	if (options.prefix !== undefined && options.prefix !== "") {
		query.set("prefix", options.prefix);
	}
	if (options.cursor !== undefined && options.cursor !== "") {
		query.set("cursor", options.cursor);
	}
	query.set("limit", String(parsePageLimit(options.limit)));
	let page: StorageObjectsPage;
	try {
		page = (await request(
			`resources/storages/${name}/objects?${query}`,
		)) as StorageObjectsPage;
	} catch (error) {
		if (mapFirstPartyBrowseError(error, "storage", name)) return;
		throw error;
	}
	if (options.json) {
		// --json prints the raw response envelope only (no hint line).
		console.log(JSON.stringify(page, null, 2));
		return;
	}
	const folders = page.common_prefixes ?? [];
	const objects = page.objects ?? [];
	if (folders.length === 0 && objects.length === 0) {
		console.log(`No objects in storage ${name}.`);
		return;
	}
	for (const folder of folders) console.log(`FOLDER  ${folder}`);
	for (const object of objects) {
		console.log(
			`${object.key ?? "—"}  ${formatBytes(object.size_bytes)}  ${object.last_modified ?? "—"}`,
		);
	}
	if (page.truncated === true && page.next_cursor) {
		const prefixFlag =
			options.prefix !== undefined && options.prefix !== ""
				? ` --prefix ${options.prefix}`
				: "";
		printCursorHint(
			`solti resources storage ls ${name}${prefixFlag}`,
			page.next_cursor,
		);
	}
}

export async function registryRepositories(
	name: string,
	options: { limit?: string; cursor?: string; json?: boolean } = {},
): Promise<void> {
	const query = new URLSearchParams();
	if (options.cursor !== undefined && options.cursor !== "") {
		query.set("cursor", options.cursor);
	}
	query.set("limit", String(parsePageLimit(options.limit)));
	let page: RegistryNamePage;
	try {
		page = (await request(
			`resources/registries/${name}/repositories?${query}`,
		)) as RegistryNamePage;
	} catch (error) {
		if (mapFirstPartyBrowseError(error, "registry", name)) return;
		throw error;
	}
	if (options.json) {
		console.log(JSON.stringify(page, null, 2));
		return;
	}
	const repositories = page.repositories ?? [];
	if (repositories.length === 0) {
		console.log(`No repositories in registry ${name}.`);
		return;
	}
	for (const repository of repositories) console.log(repository);
	if (page.truncated === true && page.next_cursor) {
		printCursorHint(
			`solti resources registry repositories ${name}`,
			page.next_cursor,
		);
	}
}

export async function registryTags(
	name: string,
	options: { repository?: string; limit?: string; cursor?: string; json?: boolean } = {},
): Promise<void> {
	// `--repository` is required (change 133 WS4): commander enforces it at
	// parse time; this guard gives direct callers the same clear failure.
	if (options.repository === undefined || options.repository === "") {
		throw new Error(
			"--repository is required — pass the repository whose tags to list",
		);
	}
	const query = new URLSearchParams();
	query.set("repository", options.repository);
	if (options.cursor !== undefined && options.cursor !== "") {
		query.set("cursor", options.cursor);
	}
	query.set("limit", String(parsePageLimit(options.limit)));
	let page: RegistryNamePage;
	try {
		page = (await request(
			`resources/registries/${name}/tags?${query}`,
		)) as RegistryNamePage;
	} catch (error) {
		if (mapFirstPartyBrowseError(error, "registry", name)) return;
		throw error;
	}
	if (options.json) {
		console.log(JSON.stringify(page, null, 2));
		return;
	}
	const tags = page.tags ?? [];
	if (tags.length === 0) {
		console.log(`No tags for ${options.repository} in registry ${name}.`);
		return;
	}
	for (const tag of tags) console.log(tag);
	if (page.truncated === true && page.next_cursor) {
		printCursorHint(
			`solti resources registry tags ${name} --repository ${options.repository}`,
			page.next_cursor,
		);
	}
}
