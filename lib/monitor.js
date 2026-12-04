// Cross-session subagent inventory.
//
// Live descendants come from `subagents.listDescendants` (catalog reads, no
// Agent activation); cold children come from the persistence snapshots. The
// optional model column reuses the repairer's read path so it never activates
// an Agent either.

import { readProjectedModelSelection } from "./fast-status.js";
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

export function createInventory({ subagents, sessions, persistence, repairer, projections, logger }) {
	const persistenceOf = () => (typeof persistence === "function" ? persistence() : persistence);
	const projectionsOf = () => {
		try {
			return typeof projections === "function" ? projections() : (projections ?? null);
		} catch {
			return null;
		}
	};

	/**
	 * Route of one listed session, projection first.
	 *
	 * The model column used to call `readEvents` for EVERY row before the page
	 * was sliced, so `?models=1` on a 785-session profile decompressed the whole
	 * store in one request — the same failure class as /status. The projection
	 * answers without touching a compressed frame; only a miss reads the log.
	 */
	async function modelOf(sessionId, header) {
		if (repairer === null || repairer === undefined || typeof repairer.readEvents !== "function") return null;
		if (header !== null && header !== undefined) {
			const cache = projectionsOf();
			if (cache !== null) {
				const view = await readProjectedModelSelection(cache, header);
				if (view !== null) return view.next ?? view.lastUsed ?? null;
			}
		}
		try {
			const { events } = await repairer.readEvents(sessionId);
			return effectiveRoute(events);
		} catch {
			return null;
		}
	}
	async function list({ rootId, includeCold = true, includeModel = false, limit = 100 } = {}) {
		const rows = [];
		const seen = new Set();
		// Headers are the projection cache's identity witness; keep them so the
		// model column can answer from the cache instead of the log.
		const headers = new Map();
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
					headers.set(header.id, header);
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
		rows.sort((left, right) => (left.depth ?? 1) - (right.depth ?? 1) || String(left.name).localeCompare(String(right.name)));
		const page = rows.slice(0, Math.max(1, Math.min(500, limit)));
		if (includeModel) {
			// Only the page. The model column is never rendered for rows the caller
			// cannot see, so decompressing their logs bought nothing — and the loop
			// used to run before the slice, over the whole store.
			for (const row of page) {
				const route = await modelOf(row.sessionId, headers.get(row.sessionId) ?? null);
				row.route = route === null ? null : formatRoute(route);
			}
		}
		return {
			total: rows.length,
			live: rows.filter((row) => row.live).length,
			cold: rows.filter((row) => row.cold).length,
			rows: page,
			truncated: rows.length > limit,
		};
	}

	return { list };
}