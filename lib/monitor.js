// Cross-session subagent inventory.
//
// Live descendants come from `subagents.listDescendants` (catalog reads, no
// Agent activation); cold children come from the persistence snapshots. The
// optional model column reuses the repairer's read path so it never activates
// an Agent either.

import { effectiveRoute, formatRoute } from "./routes.js";

function isRoot(session) {
	const header = session?.header;
	if (header === null || header === undefined) return false;
	if (header.origin === "subagent") return false;
	return typeof header.parentSession !== "string" || header.parentSession === "";
}

function label(entry) {
	if (typeof entry?.path === "string" && entry.path !== "") return entry.path;
	if (typeof entry?.label === "string" && entry.label !== "") return entry.label;
	return typeof entry?.id === "string" ? entry.id : "(unnamed)";
}

export function createInventory({ subagents, sessions, persistence, repairer, logger }) {
	const persistenceOf = () => (typeof persistence === "function" ? persistence() : persistence);
	async function list({ rootId, includeCold = true, includeModel = false, limit = 100 } = {}) {
		const rows = [];
		const seen = new Set();
		const liveRoots =
			typeof rootId === "string" && rootId !== ""
				? [{ id: rootId }]
				: (sessions?.list?.() ?? []).filter(isRoot);
		for (const root of liveRoots) {
			try {
				const entries = await subagents.listDescendants(root.id);
				for (const entry of Array.isArray(entries) ? entries : []) {
					if (entry?.kind === "diagnostic" || typeof entry?.id !== "string" || seen.has(entry.id)) continue;
					seen.add(entry.id);
					rows.push({
						sessionId: entry.id,
						name: label(entry),
						parentSession: entry.parentId ?? null,
						depth: entry.depth ?? 1,
						hasChildren: entry.hasChildren === true,
						live: true,
						cold: false,
						createdAt: entry.createdAt ?? null,
					});
				}
			} catch (error) {
				logger?.warn?.("[subagent-rescue] inventory live read failed: " + (error?.message ?? error));
			}
		}
		if (includeCold) {
			try {
				const snapshots = await (persistenceOf()?.list?.() ?? []);
				for (const snapshot of snapshots) {
					const header = snapshot?.header;
					if (header === null || header === undefined) continue;
					if (typeof header.parentSession !== "string" || header.parentSession === "") continue;
					if (seen.has(header.id)) continue;
					seen.add(header.id);
					rows.push({
						sessionId: header.id,
						name: header.id,
						parentSession: header.parentSession,
						depth: header.delegationDepth ?? 1,
						hasChildren: false,
						live: false,
						cold: true,
						createdAt: header.createdAt ?? null,
						eventCount: snapshot.eventCount ?? null,
					});
				}
			} catch (error) {
				logger?.warn?.("[subagent-rescue] inventory cold list failed: " + (error?.message ?? error));
			}
		}
		if (includeModel && repairer !== null && repairer !== undefined && typeof repairer.readEvents === "function") {
			for (const row of rows) {
				try {
					const { events } = await repairer.readEvents(row.sessionId);
					const route = effectiveRoute(events);
					row.route = route === null ? null : formatRoute(route);
				} catch {
					row.route = null;
				}
			}
		}
		rows.sort((left, right) => (left.depth ?? 1) - (right.depth ?? 1) || String(left.name).localeCompare(String(right.name)));
		return {
			total: rows.length,
			live: rows.filter((row) => row.live).length,
			cold: rows.filter((row) => row.cold).length,
			rows: rows.slice(0, Math.max(1, Math.min(500, limit))),
			truncated: rows.length > limit,
		};
	}

	return { list };
}