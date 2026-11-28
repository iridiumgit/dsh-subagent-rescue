// Fast status for `GET /api/subagent-rescue/status`.
//
// The old status route folded every session's effective route by decompressing
// its event log through `repairer.readEvents`. On a profile with thousands of
// sessions that made the settings UI hang on "模型失效 读取中…". This module
// reads the `modelSelection` projection from sessionProjectionCache instead —
// a pure disk read, no log decompression. Only projection misses fall back to
// the slow event-log path.

import { pickRoute, sameRoute, formatRoute, effectiveRoute } from "./routes.js";

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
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
	// on-disk `pending` into `next`). A valid modelSelection that yields a
	// route is a hit; anything else is a miss and must use the slow path.
	async function projectedRoute(header) {
		if (projections === null || projections === undefined || typeof projections.cachedSnapshot !== "function") return null;
		try {
			const snapshot = await projections.cachedSnapshot(header, ["modelSelection"]);
			const view = snapshot?.values?.modelSelection;
			if (view === null || typeof view !== "object") return null;
			return pickRoute(view.next ?? view.lastUsed);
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
		const candidates = [];

		for (const snapshot of snapshots) {
			const header = snapshot?.header;
			if (header === null || header === undefined || typeof header.id !== "string") continue;
			scanned++;

			// Fast path: projection hit. Never calls readEvents.
			let route = await projectedRoute(header);

			// Slow path: only on a projection miss.
			if (route === null) {
				fallbackCount++;
				try {
					const { events } = await repairer.readEvents(header.id);
					route = effectiveRoute(events);
				} catch {
					route = null;
				}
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
			if (probe?.status !== "invalid") continue;

			dead++;
			const key = formatRoute(route);
			byRoute[key] = (byRoute[key] ?? 0) + 1;

			const target = await resolveTarget(route);
			if (target !== null) candidates.push({ sessionId: header.id, route, target });
		}

		const limit = cfg().maxRepairsPerRun;
		return {
			scanned,
			dead,
			repairable: candidates.slice(0, limit).length,
			deferred: Math.max(0, candidates.length - limit),
			byRoute,
			fast: true,
			fallbackCount,
		};
	}

	return { status, resolveTarget };
}
