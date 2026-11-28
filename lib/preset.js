// Agent-preset rescue: find sessions whose recorded preset no longer exists.
//
// A session records its preset in the creation header and advances it with
// `agent-preset/selected`. When the declaring plugin is disabled or removed the
// id stays in the log but the registry can no longer resolve it, and the
// session fails to start — for main sessions and subagents alike.
//
// The judgement is a set membership test against the registry roster, which is
// exact and needs no network probe. The repair is the same append channel the
// model rescue uses, with `agent-preset/selected` instead of `model/selection`.

import { effectivePreset } from "./routes.js";

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

function isSubagentHeader(header) {
	return header?.origin === "subagent" || typeof header?.parentSession === "string";
}

export function createPresetRescue({ registry, repairer, getConfig, logger }) {
	/**
	 * Live roster, or null when the registry cannot answer.
	 *
	 * A row carrying `broken` is declared but cannot compose a session (its
	 * activation failed), so naming it is exactly as fatal as naming a preset
	 * that is not declared at all — it must not count as usable.
	 *
	 * @returns {Promise<{usable: Set<string>, broken: Map<string,string>, all: Set<string>}|null>}
	 */
	async function roster() {
		if (registry === null || registry === undefined) return null;
		try {
			const view = await registry.remoteExportList();
			const rows = Array.isArray(view?.presets) ? view.presets : Array.isArray(view?.items) ? view.items : [];
			const usable = new Set();
			const broken = new Map();
			const all = new Set();
			for (const row of rows) {
				const id = typeof row === "string" ? row : row?.id;
				if (typeof id !== "string" || id === "") continue;
				all.add(id);
				if (typeof row === "object" && row !== null && typeof row.broken === "string" && row.broken !== "") {
					broken.set(id, row.broken);
					continue;
				}
				usable.add(id);
			}
			return { usable, broken, all };
		} catch (error) {
			logger?.warn?.("[subagent-rescue] preset roster unavailable: " + messageOf(error));
			return null;
		}
	}

	function selectIds(tree, { rootId, sessionIds, includeRoots }) {
		if (Array.isArray(sessionIds) && sessionIds.length > 0) {
			return sessionIds.filter((id) => tree.byId.has(id));
		}
		if (typeof rootId === "string" && rootId !== "") {
			const ids = [rootId];
			const walk = (parent) => {
				for (const snapshot of tree.byId.values()) {
					if (snapshot.header?.parentSession !== parent) continue;
					ids.push(snapshot.header.id);
					walk(snapshot.header.id);
				}
			};
			walk(rootId);
			return ids.filter((id) => tree.byId.has(id));
		}
		const ids = [];
		for (const snapshot of tree.byId.values()) {
			if (isSubagentHeader(snapshot.header)) ids.push(snapshot.header.id);
			else if (includeRoots) ids.push(snapshot.header.id);
		}
		return ids;
	}

	/**
	 * Judge every selected session against the live roster.
	 * @returns {Promise<{rows: object[], candidates: object[], deferred: object[], stats: object, rosterMissing: boolean}>}
	 */
	async function plan({ tree, rootId, sessionIds, includeRoots = true, target = null, limit } = {}) {
		const config = getConfig();
		const live = await roster();
		const rosterMissing = live === null;
		const ids = selectIds(tree, { rootId, sessionIds, includeRoots });
		const rows = [];

		for (const id of ids) {
			const snapshot = tree.byId.get(id);
			if (snapshot === undefined) continue;
			const row = {
				sessionId: id,
				parentSession: snapshot.header?.parentSession ?? null,
				origin: snapshot.header?.origin ?? null,
				isRoot: !isSubagentHeader(snapshot.header),
				preset: null,
				status: "unknown",
				reason: "",
				target: null,
			};
			// The header from sessionPersistence.list() is enough for almost
			// every session. Opening and decompressing each log (readEvents) is
			// O(n) I/O and made a 700-session scan unbearably slow — so do it
			// ONLY when the header lacks a preset (a preset chosen after
			// creation is recorded in the event stream instead).
			const fromHeader = snapshot.header?.agentPreset;
			let preset = typeof fromHeader === "string" && fromHeader !== "" ? fromHeader : null;
			if (preset === null) {
				let events;
				try {
					({ events } = await repairer.readEvents(id));
				} catch (error) {
					row.status = "unreadable";
					row.reason = messageOf(error);
					rows.push(row);
					continue;
				}
				preset = effectivePreset(events);
			}
			row.preset = preset;
			if (preset === null) {
				row.status = "no-preset";
				rows.push(row);
				continue;
			}
			if (rosterMissing) {
				row.status = "unknown";
				row.reason = "preset roster unavailable";
				rows.push(row);
				continue;
			}
			if (live.usable.has(preset)) {
				row.status = "healthy";
				rows.push(row);
				continue;
			}
			row.status = "dead";
			row.reason = live.broken.has(preset)
				? "preset '" + preset + "' failed to activate: " + live.broken.get(preset)
				: "preset '" + preset + "' is not registered";
			// Resolve in order: explicit argument, presetTarget, presetFallback.
			// Parenthesised on purpose: `a ? b : c ?? d` binds the whole `c ?? d`
			// to the false branch, and an empty string is not nullish, so an
			// unset presetFallback would shadow a set presetTarget.
			const configured =
				typeof config.presetTarget === "string" && config.presetTarget !== ""
					? config.presetTarget
					: typeof config.presetFallback === "string" && config.presetFallback !== ""
						? config.presetFallback
						: null;
			const resolved = typeof target === "string" && target !== "" ? target : configured;
			if (typeof resolved === "string" && resolved !== "" && resolved !== preset && live.usable.has(resolved)) {
				row.target = resolved;
			} else if (typeof resolved === "string" && resolved !== "" && resolved !== preset) {
				row.reason += "; fallback '" + resolved + "' is not registered either";
			} else if (resolved === null) {
				row.reason += "; no fallback preset configured";
			}
			rows.push(row);
		}

		const candidates = rows.filter((row) => row.status === "dead" && row.target !== null);
		const cap = Number.isFinite(limit) ? Math.max(1, limit) : Math.max(1, config.maxRepairsPerRun ?? 50);
		return {
			rows,
			candidates: candidates.slice(0, cap),
			deferred: candidates.slice(cap),
			rosterMissing,
			stats: {
				scanned: rows.length,
				healthy: rows.filter((row) => row.status === "healthy").length,
				dead: rows.filter((row) => row.status === "dead").length,
				repairable: candidates.length,
				deferred: Math.max(0, candidates.length - cap),
				noPreset: rows.filter((row) => row.status === "no-preset").length,
				unreadable: rows.filter((row) => row.status === "unreadable").length,
				unknown: rows.filter((row) => row.status === "unknown").length,
			},
		};
	}

	/** Apply one plan through the shared append channel. */
	async function apply(planResult, { dryRun = true } = {}) {
		let written = 0;
		let noop = 0;
		let failed = 0;
		const details = [];
		for (const candidate of planResult.candidates) {
			const outcome = await repairer.repairPreset(candidate.sessionId, candidate.target, { dryRun });
			if (outcome.ok === true && outcome.mode === "noop") noop += 1;
			else if (outcome.ok === true) written += 1;
			else failed += 1;
			details.push({ ...candidate, outcome });
		}
		return { written, noop, failed, skipped: planResult.deferred.length, dryRun, details };
	}

	return { plan, apply, roster };
}