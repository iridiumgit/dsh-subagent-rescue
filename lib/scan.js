// Sweep planning: which stored subagent sessions use a dead route, and what
// they should move to.
//
// The scanner never writes. It reads each candidate's event log through the
// same `readEvents` the repairer uses, folds the effective route, probes the
// provider directory, and produces a plan. `apply` then hands each candidate
// to the single write path.

import {
	effectiveRoute,
	formatRoute,
	hasOwnSelection,
	lastSelectionPolicy,
	sameRoute,
} from "./routes.js";
// Projection tier shared with /status: reading the `modelSelection` wire view
// costs zero log decompression. One implementation, two callers — a second
// copy here is exactly how the two paths drifted apart before.
import { readProjectedModelSelection } from "./fast-status.js";

export function buildTree(snapshots) {
	const byId = new Map();
	const childrenByParent = new Map();
	for (const snapshot of snapshots ?? []) {
		const header = snapshot?.header;
		if (header === null || header === undefined || typeof header.id !== "string") continue;
		byId.set(header.id, snapshot);
	}
	for (const snapshot of byId.values()) {
		const parent = snapshot.header.parentSession;
		if (typeof parent !== "string" || parent === "") continue;
		const list = childrenByParent.get(parent) ?? [];
		list.push(snapshot.header.id);
		childrenByParent.set(parent, list);
	}
	return { byId, childrenByParent };
}

export function descendantsOf(tree, rootId) {
	const out = [];
	const queue = [...(tree.childrenByParent.get(rootId) ?? [])];
	const seen = new Set(queue);
	while (queue.length > 0) {
		const id = queue.shift();
		out.push(id);
		for (const child of tree.childrenByParent.get(id) ?? []) {
			if (seen.has(child)) continue;
			seen.add(child);
			queue.push(child);
		}
	}
	return out;
}

export function isSubagentHeader(header) {
	if (header === null || header === undefined) return false;
	if (header.origin === "subagent") return true;
	return typeof header.parentSession === "string" && header.parentSession !== "";
}

export function isRootHeader(header) {
	return !isSubagentHeader(header);
}

async function mapLimit(items, limit, fn) {
	const results = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
		while (true) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await fn(items[index], index);
		}
	});
	await Promise.all(workers);
	return results;
}

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

const REPAIRABLE = new Set(["dead", "inherited-needs-pin", "off-chain"]);

export function createScanner({ persistence, availability, repairer, projections, getConfig, logger, rootRouteOf, now = Date.now }) {
	const cfg = () => (typeof getConfig === "function" ? getConfig() : getConfig);

	/** Resolve a service that may be handed in directly or as a lazily-bound thunk. */
	function serviceOf(value) {
		try {
			return typeof value === "function" ? value() : value;
		} catch {
			return null;
		}
	}

	/**
	 * Projection tier for one session: the cached `modelSelection` wire view.
	 *
	 * Returns null on a cache MISS (no cached row, an unusable watermark, or no
	 * cache service at all) — the caller must then read the log. A hit with a
	 * null route is NOT a miss: it is the recorded state "this session never
	 * selected a route", which is exactly what an empty fold yields.
	 */
	async function projectedModel(header) {
		const cache = serviceOf(projections);
		if (cache === null || cache === undefined) return null;
		const view = await readProjectedModelSelection(cache, header);
		if (view === null) return null;
		// A watermark that is not a real seq means the block cannot be related to
		// any log position: treat it as a miss rather than trusting it.
		if (typeof view.asOfSeq !== "number" || view.asOfSeq < -1) return null;
		// `next` is `pending ?? lastUsed`, so own === (next !== null) already. The
		// lastUsed arm is defensive against a future wire view that stops
		// collapsing them: both events in the fold (`model/selection`,
		// `request/header`) are what `hasOwnSelection` looks for.
		const own = view.next !== null || view.lastUsed !== null;
		return { route: view.next ?? view.lastUsed, own, asOfSeq: view.asOfSeq };
	}

	/** Per-plan memo: one session's route is resolved at most once per sweep. */
	function createMemo() {
		return { routes: new Map() };
	}

	/**
	 * Route of one session, two-tier, memoised for the lifetime of one plan.
	 *
	 * Tier 1 — the projection (cold sessions): zero decompression.
	 * Tier 2 — the event log. Chosen when the projection misses, OR when the
	 * session is LIVE: a live session's stream is already in memory
	 * (`repairer.readEvents` returns `session.snapshotEvents(0)`, no zstd), so
	 * the exact log is both cheaper than a stale cache row and correct.
	 *
	 * `ok:false` means the log could not be read at all; the inherited-route
	 * walk uses it to stop climbing (a broken parent is not a route).
	 */
	async function tieredRoute(tree, sessionId, memo) {
		const memoised = memo.routes.get(sessionId);
		if (memoised !== undefined) return memoised;
		const pending = (async () => {
			let live = false;
			try {
				live = repairer?.isLive?.(sessionId) === true;
			} catch {
				live = false;
			}
			const snapshot = tree?.byId?.get?.(sessionId);
			if (!live && snapshot !== undefined) {
				const projected = await projectedModel(snapshot.header);
				if (projected !== null) {
					return { ok: true, route: projected.route, own: projected.own, source: "projection", events: null };
				}
			}
			try {
				const { events } = await repairer.readEvents(sessionId);
				return { ok: true, route: effectiveRoute(events), own: hasOwnSelection(events), source: "log", events };
			} catch {
				return { ok: false, route: null, own: false, source: "log", events: null };
			}
		})();
		memo.routes.set(sessionId, pending);
		return pending;
	}

	async function listSnapshots() {
		const service = typeof persistence === "function" ? persistence() : persistence;
		if (service === null || service === undefined) return [];
		try {
			return await service.list();
		} catch (error) {
			logger?.warn?.("[subagent-model-rescue] session list failed: " + messageOf(error));
			return [];
		}
	}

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

	/** Is this exact route one of the chain entries the operator allows? */
	function inChain(route) {
		if (route === null || route === undefined) return false;
		for (const entry of cfg().fallbackChain) {
			if (entry.provider === route.provider && entry.model === route.model) return true;
		}
		return false;
	}

	async function routeOf(tree, sessionId, memo) {
		const read = await tieredRoute(tree, sessionId, memo);
		return read.ok ? read.route : null;
	}

	async function inheritedRouteOf(tree, header, memo) {
		let parentId = header.parentSession;
		const seen = new Set();
		while (typeof parentId === "string" && parentId !== "" && !seen.has(parentId)) {
			seen.add(parentId);
			const snapshot = tree.byId.get(parentId);
			if (snapshot === undefined) return { route: null, via: parentId };
			const read = await tieredRoute(tree, parentId, memo);
			if (!read.ok) return { route: null, via: parentId };
			if (read.route !== null) return { route: read.route, via: parentId };
			parentId = snapshot.header.parentSession;
		}
		return { route: null, via: null };
	}

	async function inspectOne(tree, sessionId, snapshot, rootRoute, memo = createMemo()) {
		const header = snapshot.header;
		const row = {
			sessionId,
			parentSession: header.parentSession ?? null,
			origin: header.origin ?? null,
			delegationDepth: header.delegationDepth ?? null,
			cwd: header.cwd ?? null,
			route: "(none)",
			routeObject: null,
			own: false,
			// Which tier answered for this row. "log" means a full event-log
			// decompression happened; a sweep whose rows are all "projection"
			// touched no compressed frame at all.
			routeSource: "log",
			status: "unknown",
			reason: "",
			target: null,
			targetReason: "",
			policyDead: false,
		};

		// Projection first: the cached `modelSelection` view answers route and
		// `own` without decompressing anything. Only a cache miss (no cached row
		// for this lifecycle) falls through to the log.
		const projected = await projectedModel(header);
		let events = null;
		let route;
		let own;
		if (projected !== null) {
			route = projected.route;
			own = projected.own;
			row.routeSource = "projection";
		} else {
			try {
				({ events } = await repairer.readEvents(sessionId));
			} catch (error) {
				row.status = "unreadable";
				row.reason = messageOf(error);
				row.routeSource = "log";
				return row;
			}
			route = effectiveRoute(events);
			own = hasOwnSelection(events);
			row.routeSource = "log";
		}

		row.own = own;
		row.routeObject = route;
		if (route !== null) row.route = formatRoute(route);

		// The allow-list audit is the one judgement the projection cannot answer:
		// it needs the last `subagent/model-selection-policy` event. Off by
		// default, so a default sweep never pays for it.
		if (cfg().repairSelectionPolicy) {
			if (events === null) {
				try {
					({ events } = await repairer.readEvents(sessionId));
				} catch {
					events = null;
				}
			}
			if (events !== null) {
				const policy = lastSelectionPolicy(events);
				if (Array.isArray(policy)) {
					for (const candidate of policy) {
						const probe = await availability.probe(candidate);
						if (probe.status === "invalid") {
							row.policyDead = true;
							break;
						}
					}
				}
			}
		}

		if (route === null) {
			// No recorded route at all: the session inherits its parent's live
			// composition. Judge the parent, then decide whether pinning a route
			// on the child is required.
			const inherited = await inheritedRouteOf(tree, header, memo);
			if (inherited.route === null) {
				row.status = "inherited-unresolved";
				row.reason = "no parent route could be resolved";
				if (cfg().pinInheritedChildren) {
					const target = await resolveTarget(null, rootRoute);
					row.status = target === null ? "inherited-unresolved" : "inherited-needs-pin";
					row.target = target?.route ?? null;
					row.targetReason = target?.reason ?? "no-target";
				}
				return row;
			}
			row.route = formatRoute(inherited.route) + " (inherited)";
			const probe = await availability.probe(inherited.route);
			// Forced pinning: the inherited route may be perfectly usable and still
			// unwanted (the main session happens to run an expensive model). In that
			// mode "usable" is not the criterion — membership in fallbackChain is.
			if (!cfg().forceSubagentRoute) {
				if (probe.status === "ok") {
					row.status = "inherited-ok";
					return row;
				}
				if (probe.status === "unknown") {
					row.status = "inherited-unknown";
					row.reason = probe.reason;
					return row;
				}
			}
			if (!cfg().pinInheritedChildren) {
				row.status = "inherited-dead-pin-off";
				row.reason = probe.reason;
				return row;
			}
			// Forced mode walks the chain from the top; otherwise skip the route the
			// child already inherits (there is nothing to gain by re-pinning to it).
			const target = await resolveTarget(cfg().forceSubagentRoute ? null : inherited.route, rootRoute);
			row.status = target === null ? "inherited-dead-no-target" : "inherited-needs-pin";
			row.reason = probe.status === "invalid" ? probe.reason : "forced-pin";
			row.target = target?.route ?? null;
			row.targetReason = target?.reason ?? "no-target";
			return row;
		}

		const probe = await availability.probe(route);
		if (probe.status === "ok") {
			// Force mode, second half: a child that carries its OWN selection can
			// still sit on a model the operator does not want subagents to use
			// (the main session's expensive model, written down at spawn time).
			// "Usable" is not the criterion then — membership in fallbackChain is.
			if (cfg().forceSubagentRoute && !inChain(route)) {
				const target = await resolveTarget(null, rootRoute);
				if (target !== null) {
					row.status = "off-chain";
					row.reason = "route is not in fallbackChain";
					row.target = target.route;
					row.targetReason = "forced-pin";
					return row;
				}
			}
			row.status = "healthy";
			return row;
		}
		if (probe.status === "unknown") {
			row.status = "unknown";
			row.reason = probe.reason + (probe.detail === "" ? "" : ": " + probe.detail);
			return row;
		}

		row.status = "dead";
		row.reason = probe.reason + (probe.detail === "" ? "" : ": " + probe.detail);
		const target = await resolveTarget(route, rootRoute);
		row.target = target?.route ?? null;
		row.targetReason = target?.reason ?? "no-target";
		return row;
	}

	function selectIds(tree, { rootId, sessionIds, scope }) {
		if (Array.isArray(sessionIds) && sessionIds.length > 0) {
			return sessionIds.filter((id) => tree.byId.has(id));
		}
		if (typeof rootId === "string" && rootId !== "") {
			return descendantsOf(tree, rootId);
		}
		const ids = [];
		for (const snapshot of tree.byId.values()) {
			if (isSubagentHeader(snapshot.header)) {
				ids.push(snapshot.header.id);
				continue;
			}
			if (cfg().repairRootSessions) ids.push(snapshot.header.id);
		}
		return ids;
	}

	// ------------------------------------------------------ sweep memoisation
	//
	// A 785-session profile made `plan()` the single most expensive call in the
	// plugin: every invocation re-listed, re-selected and re-inspected every
	// session, and two overlapping invocations (panel refresh + startup sweep +
	// a tool call) ran two full sweeps at once. The concurrency knob only bounds
	// the fan-out INSIDE one sweep, never the number of sweeps. Two guards:
	//
	//   single-flight — a second caller while a sweep is running joins it.
	//   TTL cache     — a completed sweep is reused for `planCacheSeconds`
	//                   (default 30). Failures are never cached.
	//
	// Both are keyed by the arguments that change the result set, so a scoped
	// plan never answers for an unscoped one.
	const planCache = new Map();
	const planInflight = new Map();
	// Rotation cursor for capped global sweeps (see computePlan).
	let capOffset = 0;

	function planKey({ rootId, sessionIds, scope, concurrency }) {
		const ids = Array.isArray(sessionIds) ? sessionIds.join(",") : "";
		const root = typeof rootId === "string" ? rootId : "";
		return "root=" + root + "|ids=" + ids + "|scope=" + String(scope ?? "") + "|conc=" + String(concurrency ?? "");
	}

	function planCacheMs() {
		const seconds = Number(cfg().planCacheSeconds);
		if (!Number.isFinite(seconds) || seconds < 0) return 30000;
		return seconds * 1000;
	}

	function cachedPlan(key) {
		const ttl = planCacheMs();
		// 0 is documented as "cache disabled", not "expires after 0 ms": the latter
		// would still serve a hit inside the same millisecond.
		if (ttl <= 0) return null;
		const entry = planCache.get(key);
		if (entry === undefined) return null;
		if (now() - entry.at > ttl) {
			planCache.delete(key);
			return null;
		}
		return entry.value;
	}

	/** Drop every cached sweep. Called after a write changes a recorded route. */
	function invalidatePlanCache() {
		planCache.clear();
	}

	async function plan({ rootId, sessionIds, scope = cfg().scope, concurrency = 4 } = {}) {
		const key = planKey({ rootId, sessionIds, scope, concurrency });
		const cached = cachedPlan(key);
		if (cached !== null) return cached;
		const running = planInflight.get(key);
		if (running !== undefined) return running;
		const flight = (async () => {
			try {
				const value = await computePlan({ rootId, sessionIds, scope, concurrency });
				if (planCacheMs() > 0) planCache.set(key, { at: now(), value });
				return value;
			} finally {
				planInflight.delete(key);
			}
		})();
		planInflight.set(key, flight);
		return flight;
	}

	async function computePlan({ rootId, sessionIds, scope, concurrency }) {
		const snapshots = await listSnapshots();
		const tree = buildTree(snapshots);
		const ids = selectIds(tree, { rootId, sessionIds, scope });
		// Defensive ceiling. A sweep that touches thousands of sessions cannot
		// finish before the panel asks again, so it never ends — capping keeps one
		// run bounded and pushes the remainder to the next sweep. A capped run is
		// reported honestly instead of pretending it saw everything.
		const cap = Math.max(1, Math.floor(Number(cfg().maxScanSessions) || 400));
		const explicitScope = (typeof rootId === "string" && rootId !== "") || (Array.isArray(sessionIds) && sessionIds.length > 0);
		let inspected = ids;
		let unscanned = [];
		if (ids.length > cap) {
			// Rotate the window on a global sweep. A fixed first-N slice would
			// examine the same N sessions forever and starve the tail: on a
			// 785-session profile with a 400 cap, 385 sessions would never be judged
			// by any automatic sweep. An explicit scope (rootId / sessionIds) is NOT
			// rotated: the caller named exactly what it wants, and hiding part of it
			// behind a cursor would be wrong.
			const start = explicitScope ? 0 : capOffset % ids.length;
			const window = explicitScope ? ids : ids.slice(start).concat(ids.slice(0, start));
			inspected = window.slice(0, cap);
			const taken = new Set(inspected);
			// Report every id this sweep did not examine, in store order.
			unscanned = ids.filter((id) => !taken.has(id));
			// Advance the cursor by exactly one window: consecutive sweeps tile the
			// store instead of re-reading the same head.
			capOffset = (capOffset + cap) % ids.length;
		}
		const memo = createMemo();
		const rootRoute = typeof rootId === "string" && rootId !== "" ? await routeOf(tree, rootId, memo) : null;
		const rows = await mapLimit(inspected, concurrency, async (id) => {
			const snapshot = tree.byId.get(id);
			if (snapshot === undefined) return null;
			try {
				return await inspectOne(tree, id, snapshot, rootRoute, memo);
			} catch (error) {
				return {
					sessionId: id,
					parentSession: snapshot.header?.parentSession ?? null,
					origin: snapshot.header?.origin ?? null,
					route: "(error)",
					routeObject: null,
					own: false,
					routeSource: "log",
					status: "error",
					reason: messageOf(error),
					target: null,
					targetReason: "",
					policyDead: false,
				};
			}
		});
		const clean = rows.filter((row) => row !== null);
		const candidates = clean.filter((row) => REPAIRABLE.has(row.status) && row.target !== null);
		const limit = cfg().maxRepairsPerRun;
		const selected = candidates.slice(0, limit);
		// `deferred` carries both kinds of "not this run": candidates over the
		// rewrite limit (they have a target) and sessions the scan cap never
		// reached (they have none). Apply skips anything without a target.
		const deferred = [
			...candidates.slice(limit),
			...unscanned.map((id) => ({
				sessionId: id,
				parentSession: tree.byId.get(id)?.header?.parentSession ?? null,
				origin: tree.byId.get(id)?.header?.origin ?? null,
				route: "(not scanned)",
				routeObject: null,
				own: false,
				routeSource: "none",
				status: "deferred-unscanned",
				reason: "scan cap " + cap + " reached; deferred to the next sweep",
				target: null,
				targetReason: "",
				policyDead: false,
			})),
		];
		return {
			tree,
			rows: clean,
			candidates: selected,
			deferred,
			stats: {
				stored: tree.byId.size,
				scanned: clean.length,
				healthy: clean.filter((row) => row.status === "healthy" || row.status === "inherited-ok").length,
				invalid: clean.filter((row) => row.status === "dead" || row.status === "inherited-needs-pin").length,
				unknown: clean.filter((row) => row.status === "unknown" || row.status === "inherited-unknown").length,
				unresolved: clean.filter((row) => row.status.startsWith("inherited-") && row.status !== "inherited-ok" && row.status !== "inherited-unknown").length,
				unreadable: clean.filter((row) => row.status === "unreadable" || row.status === "error").length,
				candidates: candidates.length,
				deferred: deferred.length,
				// Cost accounting: how much of this sweep decompressed a log, and
				// whether the cap truncated the session list.
				logReads: clean.filter((row) => row.routeSource === "log").length,
				projectionHits: clean.filter((row) => row.routeSource === "projection").length,
				capped: unscanned.length > 0,
				unscanned: unscanned.length,
				cap,
			},
		};
	}

	async function apply(planResult, { dryRun = cfg().dryRun, onOutcome } = {}) {
		const details = [];
		for (const candidate of planResult.candidates) {
			const outcome = await repairer.repairRoute(candidate.sessionId, candidate.target, { dryRun });
			const detail = { ...candidate, outcome };
			details.push(detail);
			try {
				onOutcome?.(detail);
			} catch {
				// Observers must not break the sweep.
			}
		}
		const summary = {
			written: details.filter((detail) => detail.outcome.mode === "persisted" || detail.outcome.mode === "live").length,
			noop: details.filter((detail) => detail.outcome.mode === "noop").length,
			dryRun: details.filter((detail) => detail.outcome.mode === "dry-run").length,
			failed: details.filter((detail) => detail.outcome.ok === false).length,
			skipped: planResult.deferred.length,
			details,
			deferred: planResult.deferred,
		};
		// A write changed recorded routes: a cached sweep would keep advertising
		// the old ones for up to planCacheSeconds, and every consumer would
		// re-offer a candidate that is already fixed.
		if (details.some((detail) => detail.outcome?.mode === "persisted" || detail.outcome?.mode === "live")) {
			invalidatePlanCache();
		}
		return summary;
	}

	return { plan, apply, resolveTarget, listSnapshots, inspectOne, invalidatePlanCache };
}