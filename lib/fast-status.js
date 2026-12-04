// Fast status for `GET /api/subagent-rescue/status`.
//
// The old status route folded every session's effective route by decompressing
// its event log through `repairer.readEvents`. On a profile with thousands of
// sessions that made the settings UI hang on "模型失效 读取中…". This module
// reads the `modelSelection` projection from sessionProjectionCache instead —
// a pure disk read, no log decompression. Only projection misses fall back to
// the slow event-log path.
//
// Why the counts used to look frozen ("怎么修都是那么多"): a projection is a
// *cached summary* of the log. A repair appends a fresh `model/selection`, but
// the cached value kept advertising the dead route, so the badge never moved
// even though `subagent_model_repair` reported zero candidates left.
//
// The fix lives on the write side, not here: a successful repair now calls
// `sessions.refreshProjections(id)` (see lib/repair.js), so the summary is
// corrected at the moment it changes. Re-reading hundreds of logs inside this
// endpoint was tried and rejected — it pinned the Host's connection pool and
// starved every other route, `/roots` included.

import { pickRoute, sameRoute, formatRoute, effectiveRoute } from "./routes.js";

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (error instanceof Error) return (typeof error.name === "string" ? error.name + ": " : "") + error.message;
	if (typeof error === "string") return error;
	return String(error);
}

/** Run `worker` over `items` with a fixed number of in-flight tasks. */
async function mapLimit(items, limit, worker) {
	const width = Math.max(1, Math.min(limit, items.length));
	const results = new Array(items.length);
	let cursor = 0;
	await Promise.all(
		Array.from({ length: width }, async () => {
			while (cursor < items.length) {
				const index = cursor++;
				results[index] = await worker(items[index], index);
			}
		}),
	);
	return results;
}

/**
 * Read the cached `modelSelection` wire view for one session: zero log
 * decompression.
 *
 * Returns null on a MISS — no cache service, no cached row for this lifecycle,
 * or no row for this key. A non-null `next`/`lastUsed` pair of nulls is NOT a
 * miss: it is the recorded state "this session never selected a route".
 *
 * Exported because the sweeper needs the same read: `lib/scan.js` answers "which
 * route does this session carry" from this view instead of decompressing the
 * log. One implementation, two callers — a second copy is exactly how the two
 * paths drifted apart before.
 */
export async function readProjectedModelSelection(cache, header) {
	if (cache === null || cache === undefined || typeof cache.cachedSnapshot !== "function") return null;
	try {
		const snapshot = await cache.cachedSnapshot(header, ["modelSelection"]);
		if (snapshot === null || snapshot === undefined) return null;
		const view = snapshot.values?.modelSelection;
		if (view === null || typeof view !== "object") return null;
		return { next: pickRoute(view.next), lastUsed: pickRoute(view.lastUsed), asOfSeq: snapshot.asOfSeq };
	} catch {
		return null;
	}
}

export function createFastStatus({ persistence, projections, availability, repairer, getConfig, logger, rootRouteOf }) {
	const cfg = () => (typeof getConfig === "function" ? getConfig() : getConfig);

	async function listSnapshots() {
		const service = typeof persistence === "function" ? persistence() : persistence;
		if (service === null || service === undefined) return [];
		try {
			return await service.list();
		} catch (error) {
			logger?.warn?.("[subagent-model-rescue] fast-status session list failed: " + messageOf(error));
			return [];
		}
	}

	// Copied from lib/scan.js resolveTarget — kept local so scan.js is untouched.
	async function resolveTarget(current, rootRouteOverride = undefined) {
		for (const route of cfg().fallbackChain) {
			if (sameRoute(route, current)) continue;
			const probe = await availability.probe(route);
			if (probe.status === "ok") return { route, reason: "fallback-chain" };
		}
		if (cfg().fallbackChain.length === 0 && cfg().emptyChainPolicy === "follow-root") {
			let rootRoute = rootRouteOverride ?? null;
			if (rootRoute === null) {
				try {
					rootRoute = (await rootRouteOf?.()) ?? null;
				} catch {
					rootRoute = null;
				}
			}
			if (rootRoute !== null && !sameRoute(rootRoute, current)) {
				const probe = await availability.probe(rootRoute);
				if (probe.status === "ok") return { route: rootRoute, reason: "follow-root" };
			}
		}
		return null;
	}

	// Projection wire view is `{ lastUsed, next }` (the cache layer turns the
	// on-disk `pending` into `next`).
	//
	// Two routes matter and they answer different questions:
	//   next ?? lastUsed — what the session will run if it resumes. A dead value
	//                      here still breaks the next start, so it must be repaired.
	//   lastUsed         — what the session actually ran. A repair appends a
	//                      selection without ever replaying history, so this value
	//                      keeps pointing at the old provider forever. Counting it
	//                      as "dead" made the badge look frozen: the number could
	//                      not move because the past cannot be rewritten.
	// Both are returned and classified apart by the caller.
	async function projectedRoutes(header) {
		const view = await readProjectedModelSelection(projections, header);
		if (view === null) return null;
		return { next: view.next, lastUsed: view.lastUsed };
	}

	async function loggedRoute(header) {
		try {
			const { events } = await repairer.readEvents(header.id);
			return effectiveRoute(events);
		} catch {
			return null;
		}
	}

	async function status() {
		const snapshots = await listSnapshots();
		let scanned = 0;
		let dead = 0;
		let fallbackCount = 0;
		const byRoute = {};
		const deadRoutes = [];

		let historical = 0;
		const historicalByRoute = {};

		for (const snapshot of snapshots) {
			const header = snapshot?.header;
			if (header === null || header === undefined || typeof header.id !== "string") continue;
			scanned++;

			// Fast path: projection hit. Never calls readEvents.
			const projected = await projectedRoutes(header);
			let route = projected === null ? null : (projected.next ?? projected.lastUsed);
			let lastUsed = projected === null ? null : projected.lastUsed;

			// Slow path: only on a projection miss.
			if (route === null) {
				fallbackCount++;
				route = await loggedRoute(header);
				lastUsed = route;
			}

			// probe(null) reports "invalid" in availability.js, which would
			// misclassify a route-less session as dead. Guard it explicitly.
			if (route === null) continue;

			let probe;
			try {
				probe = await availability.probe(route);
			} catch {
				continue;
			}
			// Only `invalid` is dead. `ok`, `unknown` and exceptions are not.
			if (probe?.status === "invalid") {
				dead++;
				const key = formatRoute(route);
				byRoute[key] = (byRoute[key] ?? 0) + 1;
				deadRoutes.push({ sessionId: header.id, route });
				continue;
			}

			// The session is fixed: it will resume on a healthy route. Its
			// history may still name a provider that no longer exists, which is
			// information, not a defect — reported apart so the badge can move.
			if (lastUsed === null || sameRoute(lastUsed, route)) continue;
			let historicalProbe;
			try {
				historicalProbe = await availability.probe(lastUsed);
			} catch {
				continue;
			}
			if (historicalProbe?.status !== "invalid") continue;
			historical++;
			const historicalKey = formatRoute(lastUsed);
			historicalByRoute[historicalKey] = (historicalByRoute[historicalKey] ?? 0) + 1;
		}

		// Probe fallback availability for the slice a repair would actually take.
		// Probing every dead route made this endpoint take tens of seconds; the
		// remainder is deferred either way, so its target is never used.
		const limit = cfg().maxRepairsPerRun;
		const head = deadRoutes.slice(0, limit);
		const evaluated = await mapLimit(head, 8, async (entry) => {
			return { target: await resolveTarget(entry.route) };
		});
		const repairable = evaluated.filter((entry) => entry.target !== null).length;

		return {
			scanned,
			dead,
			repairable,
			deferred: Math.max(0, deadRoutes.length - repairable),
			byRoute,
			// Sessions whose next start is healthy but whose history names a
			// provider that no longer exists. Informational only — nothing to fix.
			historical,
			historicalByRoute,
			fast: true,
			fallbackCount,
		};
	}

	return { status, resolveTarget };
}