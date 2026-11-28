// Reading a session's effective model route from its event log.
//
// This mirrors the official `modelSelection` projection exactly:
//   - a `model/selection` event becomes the pending choice;
//   - a `request/header` records `lastUsed` and retires a pending choice that
//     names the same route.
//   - the effective route is `pending ?? lastUsed`.
// Keeping the fold here (instead of reading a live projection) lets the plugin
// judge cold, not-yet-resumed sessions without loading an Agent.

/** Normalize one selection-shaped payload. Empty/absent effort is omitted. */
export function pickRoute(data) {
	if (data === null || typeof data !== "object") return null;
	const provider = typeof data.provider === "string" ? data.provider : "";
	const model = typeof data.model === "string" ? data.model : "";
	if (provider === "" || model === "") return null;
	const route = { provider, model };
	if (typeof data.reasoningEffort === "string" && data.reasoningEffort !== "") {
		route.reasoningEffort = data.reasoningEffort;
	}
	return route;
}

export function sameRoute(left, right) {
	if (left === null || left === undefined || right === null || right === undefined) {
		return left === right;
	}
	return (
		left.provider === right.provider &&
		left.model === right.model &&
		(left.reasoningEffort ?? "") === (right.reasoningEffort ?? "")
	);
}

export function routeKey(route) {
	return route === null || route === undefined ? "" : route.provider + "/" + route.model;
}

export function formatRoute(route) {
	if (route === null || route === undefined) return "(none)";
	const effort = route.reasoningEffort === undefined ? "" : " effort=" + route.reasoningEffort;
	return route.provider + "/" + route.model + effort;
}

/** Effective route of one event stream, or null when the session never recorded one. */
export function effectiveRoute(events) {
	let pending = null;
	let lastUsed = null;
	for (const event of events ?? []) {
		if (event === null || typeof event !== "object") continue;
		if (event.type === "model/selection") {
			pending = pickRoute(event.data);
			continue;
		}
		if (event.type !== "request/header") continue;
		const header = event.data?.header;
		const config = header?.config;
		if (config === null || typeof config !== "object") continue;
		const effort = header?.adapterDefaults?.reasoningEffort === true ? undefined : config.reasoningEffort;
		lastUsed = pickRoute({ provider: config.provider, model: config.model, reasoningEffort: effort });
		if (sameRoute(pending, lastUsed)) pending = null;
	}
	return pending ?? lastUsed ?? null;
}

/** Whether the session ever recorded a selection of its own (vs. inheriting its parent). */
export function hasOwnSelection(events) {
	for (const event of events ?? []) {
		if (event?.type === "model/selection" || event?.type === "request/header") return true;
	}
	return false;
}

/** Last `subagent/model-selection-policy` allow-list, when the session recorded one. */
export function lastSelectionPolicy(events) {
	let policy = null;
	for (const event of events ?? []) {
		if (event?.type !== "subagent/model-selection-policy") continue;
		const allowed = event.data?.allowedModels;
		if (!Array.isArray(allowed)) continue;
		policy = allowed.map(pickRoute).filter((route) => route !== null);
	}
	return policy;
}

/** True when an allow-list names a route that is no longer available. */
export function policyNamesDeadRoute(policy, isDead) {
	if (!Array.isArray(policy)) return false;
	return policy.some((route) => isDead(route));
}
/**
 * Effective agent preset of one event stream.
 *
 * Mirrors the official `agentPreset` projection: the creation header names the
 * preset a session started with, and `agent-preset/selected` advances it when a
 * still-blank session changed preset. Later selections win.
 *
 * @param {readonly object[]} events - the session's logical event stream, whose
 *   first entry is normally the `session` header.
 * @returns {string|null} the preset id, or null when the session never had one.
 */
export function effectivePreset(events) {
	let preset = null;
	let seen = false;
	for (const event of events ?? []) {
		if (event === null || typeof event !== "object") continue;
		if (!seen && event.type === "session") {
			seen = true;
			const fromHeader = event.data?.agentPreset ?? event.agentPreset;
			if (typeof fromHeader === "string" && fromHeader !== "") preset = fromHeader;
			continue;
		}
		if (event.type !== "agent-preset/selected") continue;
		const next = event.data?.agentPreset;
		if (typeof next === "string" && next !== "") preset = next;
	}
	return preset;
}
