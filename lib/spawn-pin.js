// Pinning a subagent's route at the moment it is created.
//
// The sweep in scan.js is a *post-hoc* repair: it runs when the operator opens
// the panel (or a timer fires), which is after the child has already spent its
// first requests on whatever model it inherited from the parent. The user sees
// exactly that in the event log: both the first and the last `request/header`
// of a spawned child name the main session's expensive route.
//
// `agent/created` is the one window where the route can still be chosen before
// the child's first request: the host publishes it with
//   await this.ctx.serial(entry.carrier, "agent/created", {...})
// (`dsh-agent/lib/index.js` announce()), so a listener that awaits its write
// completes before creation returns. Queueing the write (`void enqueue(...)`)
// would race the first request, which is why this path awaits.
//
// Three rules keep it cheap and safe:
//   - a route already in fallbackChain is left alone: one log read, no probe;
//   - the same id is handled at most once per window, because `announce` runs
//     again for resume/clear/compact on the same id;
//   - nothing here may throw. A failed pin must never break creation.

import { effectiveRoute } from "./routes.js";

const DEDUPE_MS = 30_000;

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

/**
 * @param {object} options
 * @param {() => object|object} options.getConfig - live normalized config.
 * @param {object} options.repairer - createRepairer(): the only write path.
 * @param {object} options.scanner - createScanner(): owns resolveTarget().
 * @param {object} [options.logger]
 * @param {() => number} [options.now]
 * @param {number} [options.dedupeMs]
 */
export function createSpawnPin({ getConfig, repairer, scanner, logger, now = Date.now, dedupeMs = DEDUPE_MS }) {
	const cfg = () => (typeof getConfig === "function" ? getConfig() : getConfig);
	// Kept separate from the root session map in index.js on purpose: a root
	// open and a child creation must not evict each other's bookkeeping.
	const recent = new Map();

	/**
	 * Membership in fallbackChain, provider/model only.
	 *
	 * Reasoning effort is deliberately ignored here: it matches the scanner's
	 * `inChain`, so a chain row with an explicit effort still counts as "the
	 * route the operator allows" for a child running the adapter default.
	 */
	function inChain(route) {
		if (route === null || route === undefined) return false;
		for (const entry of cfg().fallbackChain) {
			if (entry.provider === route.provider && entry.model === route.model) return true;
		}
		return false;
	}

	function sweep(at) {
		for (const [id, when] of recent) {
			if (at - when > dedupeMs) recent.delete(id);
		}
	}

	/**
	 * Move one just-created subagent onto the first usable fallbackChain entry
	 * when the route it inherited is off-chain. Never throws.
	 *
	 * @param {{id: string, session?: object}} agent - the live Agent being created.
	 * @returns {Promise<{changed: boolean, reason: string, target?: object, outcome?: object}>}
	 */
	async function pin(agent) {
		try {
			if (agent === null || agent === undefined || typeof agent.id !== "string") {
				return { changed: false, reason: "no-agent" };
			}
			const at = now();
			sweep(at);
			const last = recent.get(agent.id);
			if (last !== undefined && at - last < dedupeMs) return { changed: false, reason: "deduped" };
			recent.set(agent.id, at);

			// `snapshotEvents(0)` includes the fork-inherited prefix, so a child that
			// never recorded a selection still folds to the parent's route — which is
			// exactly the case this path exists for.
			const events = agent.session?.snapshotEvents?.(0) ?? [];
			const current = effectiveRoute(events);
			if (current === null) return { changed: false, reason: "no-route" };
			if (inChain(current)) return { changed: false, reason: "in-chain" };

			// null: do not seed the walk with a root route. With an empty chain the
			// resolver falls back to the root session's current model (follow-root);
			// an explicit route would silently override that policy.
			const target = await scanner.resolveTarget(current, null);
			if (target === null) {
				logger?.warn?.(
					"[subagent-model-rescue] " + agent.id + " spawn-pin: no usable fallback route for " + current.provider + "/" + current.model,
				);
				return { changed: false, reason: "no-target" };
			}
			if (cfg().dryRun === true) {
				logger?.info?.(
					"[subagent-model-rescue] " + agent.id + " spawn-pin dry-run: would move " + current.provider + "/" + current.model + " -> " + target.route.provider + "/" + target.route.model,
				);
				return { changed: false, reason: "dry-run", target: target.route };
			}

			const outcome = await repairer.repairRoute(agent.id, target.route, { dryRun: false });
			if (outcome?.ok !== true) {
				logger?.warn?.(
					"[subagent-model-rescue] " +
						agent.id +
						" spawn-pin failed (" +
						(outcome?.mode ?? "unknown") +
						"): " +
						(outcome?.error ?? "unknown error"),
				);
				return { changed: false, reason: "failed", target: target.route, outcome };
			}
			logger?.info?.(
				"[subagent-model-rescue] " + agent.id + " spawn-pinned " + current.provider + "/" + current.model + " -> " + target.route.provider + "/" + target.route.model,
			);
			return { changed: true, reason: "pinned", target: target.route, outcome };
		} catch (error) {
			// A creation listener failure rejects `announce()`, which fails the whole
			// spawn. Pinning is an optimisation: it must never be able to do that.
			logger?.warn?.("[subagent-model-rescue] " + (agent?.id ?? "?") + " spawn-pin failed: " + messageOf(error));
			return { changed: false, reason: "error" };
		}
	}

	return { pin, inChain };
}