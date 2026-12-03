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
 * API contract (plan.md §4 WS4; the sibling solti-api-go implementation
 * lands in parallel — the build is validated against this documented
 * contract, not against a live API):
 *   POST   /1/resources/storages | /1/resources/registries   { provider: "solti", name, ... }
 *          → returns a connection object (type 'r2' resp. 'solti_registry')
 *   DELETE /1/resources/{storages|registries}/{name}         = revoke (WS3)
 *   POST   /1/resources/{storages|registries}/{name}/token/{reveal|rotate}
 *          → { token } (the access credential handed to the user)
 *
 * ASSUMED (spec leaves the sub-path spellings open): DELETE and the token
 * reveal/rotate endpoints sit under the same /1/resources/{kind} prefix as
 * the documented POSTs, addressed by connection name; reveal is a POST (it
 * may mint/audit a copy of the sealed token, so it is not a plain read).
 * If the API landing deviates, adjust ROUTES below — the rest of the file
 * only reads it.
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

function pickToken(payload: unknown): string | undefined {
	const body = (payload ?? {}) as Record<string, unknown>;
	for (const key of ["token", "access_token_secret", "secret_access_key", "value"]) {
		const value = body[key];
		if (typeof value === "string" && value !== "") return value;
	}
	return undefined;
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
	const { route, label } = ROUTES[kind];
	const payload = (await request(
		`resources/${route}/${name}/token/${action}`,
		{ method: "POST" },
	)) as Record<string, unknown>;
	const token = pickToken(payload);
	if (token === undefined) {
		console.error(`The API response carried no token for ${name} ${action}.`);
		process.exitCode = 1;
		return;
	}
	const host =
		typeof payload.registry_host === "string" && payload.registry_host !== ""
			? payload.registry_host
			: undefined;
	if (kind === "registry") {
		console.log(`Registry token for ${name} (docker login ${host ?? "registry.solti.run"}):`);
	} else {
		console.log(`Storage token for ${name}:`);
	}
	console.log(`\n${token}\n`);
	if (action === "rotate") {
		console.log("(the previous token is revoked)");
	} else {
		console.log("(keep it secret — treat it like a password)");
	}
}
