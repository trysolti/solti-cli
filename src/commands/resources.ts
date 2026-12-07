import { request } from "../api/client.js";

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
