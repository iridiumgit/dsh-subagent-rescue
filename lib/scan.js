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

export function createScanner({ persistence, availability, repairer, getConfig, logger, rootRouteOf }) {
	const cfg = () => (typeof getConfig === "function" ? getConfig() : getConfig);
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

	async function routeOf(sessionId) {
		try {
			const { events } = await repairer.readEvents(sessionId);
			return effectiveRoute(events);
		} catch {
			return null;
		}
	}

	async function inheritedRouteOf(tree, header) {
		let parentId = header.parentSession;
		const seen = new Set();
		while (typeof parentId === "string" && parentId !== "" && !seen.has(parentId)) {
			seen.add(parentId);
			const snapshot = tree.byId.get(parentId);
			if (snapshot === undefined) return { route: null, via: parentId };
			try {
				const { events } = await repairer.readEvents(parentId);
				const route = effectiveRoute(events);
				if (route !== null) return { route, via: parentId };
			} catch {
				return { route: null, via: parentId };
			}
			parentId = snapshot.header.parentSession;
		}
		return { route: null, via: null };
	}

	async function inspectOne(tree, sessionId, snapshot, rootRoute) {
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
			status: "unknown",
			reason: "",
			target: null,
			targetReason: "",
			policyDead: false,
		};

		let events;
		try {
			({ events } = await repairer.readEvents(sessionId));
		} catch (error) {
			row.status = "unreadable";
			row.reason = messageOf(error);
			return row;
		}

		const route = effectiveRoute(events);
		const own = hasOwnSelection(events);
		row.own = own;
		row.routeObject = route;
		if (route !== null) row.route = formatRoute(route);

		if (cfg().repairSelectionPolicy) {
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

		if (route === null) {
			// No recorded route at all: the session inherits its parent's live
			// composition. Judge the parent, then decide whether pinning a route
			// on the child is required.
			const inherited = await inheritedRouteOf(tree, header);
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

	async function plan({ rootId, sessionIds, scope = cfg().scope, concurrency = 4 } = {}) {
		const snapshots = await listSnapshots();
		const tree = buildTree(snapshots);
		const ids = selectIds(tree, { rootId, sessionIds, scope });
		const rootRoute = typeof rootId === "string" && rootId !== "" ? await routeOf(rootId) : null;
		const rows = await mapLimit(ids, concurrency, async (id) => {
			const snapshot = tree.byId.get(id);
			if (snapshot === undefined) return null;
			try {
				return await inspectOne(tree, id, snapshot, rootRoute);
			} catch (error) {
				return {
					sessionId: id,
					parentSession: snapshot.header?.parentSession ?? null,
					origin: snapshot.header?.origin ?? null,
					route: "(error)",
					routeObject: null,
					own: false,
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
		const deferred = candidates.slice(limit);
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
		return summary;
	}

	return { plan, apply, resolveTarget, listSnapshots, inspectOne };
}