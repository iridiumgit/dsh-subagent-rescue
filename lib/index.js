// dsh-subagent-model-rescue — Host plugin entry.
//
// Trigger map:
//   agent/created        a subagent was created -> pin it to fallbackChain at
//                        once (forceSubagentRoute), before its first request;
//                        a root session opened/resumed -> repair its stored
//                        descendants
//   agent/request-error  a route fails -> switch at once when the failure is fatal
//                        (quota exhausted / credential unusable), otherwise after N
//   agent/error          a thrown error -> probe the route and switch when it is dead;
//                        a fatal failure skips the probe, which cannot see a balance
//   session/event        a request/header landed -> that session's failure counter is cleared
//   llm/*-updated        provider topology changed -> drop capability cache
//   startup timer        one delayed global sweep
//
// Every write goes through `createRepairer`: `Session.append` for live
// sessions, `SessionPersistence.open(id,'write')` for cold ones. No zstd, no
// history rewrite, no new subagents.

import { Config, normalizeConfig } from "./config.js";
import { createAvailability } from "./availability.js";
import { createRepairer } from "./repair.js";
import { createAudit } from "./audit.js";
import { createScanner, isSubagentHeader } from "./scan.js";
import { createFailureTracker, failureKey } from "./failure.js";
import { createReuseAdvisor } from "./reuse.js";
import { createRescueAlert } from "./alert.js";
import { createCleanup } from "./cleanup.js";
import { createCapacity } from "./capacity.js";
import { createInventory } from "./monitor.js";
import { createOpsTools } from "./ops-tools.js";
import { createRescueRoutes } from "./http.js";
import { createCatalogFilter } from "./catalog-filter.js";
import { createPresetRescue } from "./preset.js";
import { createTools } from "./tools.js";
import { createFastStatus } from "./fast-status.js";
import { createSpawnPin } from "./spawn-pin.js";
import { effectiveRoute, pickRoute } from "./routes.js";
import { classifyRouteError, fatalReasonLabel } from "./route-error.js";

export { Config };

// `connection` must be declared here: Cordis throws when a service is read
// without being injected ("cannot get property without inject"), and a
// try/catch around the read would silently disable the HTTP routes.
// `inject` gates START-UP readiness (Cordis waits for these before apply), it is
// not an access check: `ctx.get(name)` works for any name but returns undefined
// while the provider is not mounted. Declaring the ones we capture eagerly keeps
// them from being undefined forever.
export const inject = ["tools", "llm", "connection", "sessionProjectionCache", "workspaceRegistry", "settings"];

const LOG = "[subagent-model-rescue]";
const ROOT_DEDUPE_MS = 5 * 60 * 1000;
const ROOT_DEDUPE_SWEEP_MS = 60 * 60 * 1000;

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

export function apply(ctx, rawConfig) {
	const readConfig = () => normalizeConfig(rawConfig);
	const config = readConfig();
	const logger = ctx.logger ?? {};
	const llm = ctx.get("llm");
	const systemPrompt = ctx.get("systemPrompt");
	const subagents = ctx.get("subagents");
	const agents = ctx.get("agents");
	// Lazy: a provider that mounts after this plugin must still be reachable.
	const workspaceRegistry = () => ctx.get("workspaceRegistry");
	const settings = () => ctx.get("settings");
	const entryId = ctx.fiber?.entry?.options?.id;
	const sessions = ctx.get("sessions");
	const agentDefaultModel = ctx.get("agentDefaultModel");
	// Resolved lazily: the persistence backend may mount after this plugin.
	const persistence = () => ctx.get("sessionPersistence");

	const availability = createAvailability({
		llm,
		timeoutMs: readConfig().capabilityTimeoutMs,
		cacheTtlMs: readConfig().cacheTtlSeconds * 1000,
	});
	const repairer = createRepairer({ sessions, persistence, logger });
	const audit = createAudit({ enabled: readConfig().auditLog, path: readConfig().auditPath, logger });
	const cleanup = createCleanup({ subagents, agents, sessions, persistence, workspaceRegistry, logger });
	const capacity = createCapacity({ settings, logger });
	// `projections` is bound further down (the service is read lazily), so hand the
	// inventory a thunk: it resolves on the first list() call, long after init.
	const inventory = createInventory({ subagents, sessions, persistence, repairer, projections: () => projections, logger });
	const catalogFilter = createCatalogFilter({ ctx, persistence, logger });
	// Records invalid-route events so the prompt can tell the main session which
	// call repairs them (the reuse advisor's counterpart for failures).
	const alert = createRescueAlert({ getConfig: readConfig, logger });

	// `agentPresets` is optional: a deployment without the preset registry simply
	// reports the roster as unavailable instead of failing the plugin.
	const presetRegistry = (() => {
		try {
			return ctx.get("agentPresets") ?? null;
		} catch {
			return null;
		}
	})();
	const presetRescue = createPresetRescue({ registry: presetRegistry, repairer, getConfig: readConfig, logger });
	const connection = (() => {
		try {
			return ctx.get("connection") ?? null;
		} catch {
			return null;
		}
	})();
	// sessionProjectionCache is optional: a Host without it still gets the
	// original event-log fallback for /status.
	const projections = (() => {
		try {
			return ctx.get("sessionProjectionCache") ?? null;
		} catch {
			return null;
		}
	})();

	const reuse = createReuseAdvisor({
		subagents,
		sessions,
		config: readConfig,
		logger,
	});

	const tracker = createFailureTracker({
		threshold: readConfig().failureThreshold,
		windowMs: readConfig().failureWindowMinutes * 60 * 1000,
	});

	async function defaultRootRoute() {
		try {
			return pickRoute(agentDefaultModel?.currentSelection?.() ?? null);
		} catch {
			return null;
		}
	}

	const scanner = createScanner({
		persistence,
		availability,
		repairer,
		// Projection tier: cold sessions are judged from the cached
		// `modelSelection` view, so a sweep no longer decompresses every log.
		projections,
		getConfig: readConfig,
		logger,
		rootRouteOf: defaultRootRoute,
	});
	// Creation-time pinning. Shares the scanner's resolver and the single write
	// path, so it cannot invent a route the sweep would not also choose.
	const spawnPin = createSpawnPin({ getConfig: readConfig, repairer, scanner, logger });
	const fastStatus = createFastStatus({
		persistence,
		projections,
		availability,
		repairer,
		getConfig: readConfig,
		logger,
		rootRouteOf: defaultRootRoute,
	});

	function report(detail, trigger) {
		audit.write({
			trigger,
			sessionId: detail.sessionId ?? null,
			parentSession: detail.parentSession ?? null,
			from: detail.routeObject ?? null,
			to: detail.target ?? null,
			reason: detail.targetReason || detail.reason || detail.status || "",
			mode: detail.outcome?.mode ?? null,
			channel: detail.outcome?.channel ?? null,
			seq: detail.outcome?.seq ?? null,
			ok: detail.outcome?.ok !== false,
			error: detail.outcome?.error ?? null,
		});
	}

	let tail = Promise.resolve();
	function enqueue(label, task) {
		const run = tail.then(task).catch((error) => {
			logger.warn?.("" + LOG + " " + label + " failed: " + messageOf(error));
		});
		tail = run;
		return run;
	}

	// ---------------------------------------------------------------- sweeps
	async function applyAllCandidates(plan, trigger) {
		// `deferred` mixes two kinds of row: candidates over the rewrite limit
		// (they carry a target) and sessions the scan cap never reached (they carry
		// none). Only the first kind may be handed to the writer — a null target
		// would come back as an "invalid target" failure.
		const all = plan.candidates.concat(plan.deferred).filter((row) => row?.target !== null && row?.target !== undefined);
		const cap = readConfig().maxRepairsPerRun * 10;
		const selected = all.slice(0, cap);
		const totals = { written: 0, noop: 0, dryRun: 0, failed: 0, total: all.length, deferred: all.length - selected.length };
		for (let index = 0; index < selected.length; index += readConfig().maxRepairsPerRun) {
			const chunk = selected.slice(index, index + readConfig().maxRepairsPerRun);
			const summary = await scanner.apply(
				{ ...plan, candidates: chunk, deferred: [] },
				{ onOutcome: (detail) => report(detail, trigger) },
			);
			totals.written += summary.written;
			totals.noop += summary.noop;
			totals.dryRun += summary.dryRun;
			totals.failed += summary.failed;
		}
		return totals;
	}

	async function repairRoot(rootId, trigger) {
		const plan = await scanner.plan({ rootId });
		if (plan.candidates.length === 0 && plan.deferred.length === 0) return;
		const totals = await applyAllCandidates(plan, trigger);
		logger.info?.(
			"" + LOG + " " + trigger + " " + rootId + ": candidates=" + totals.total + " written=" + totals.written + " dry=" + totals.dryRun + " failed=" + totals.failed + " over-cap=" + totals.deferred,
		);
	}

	async function globalSweep(trigger) {
		const provider = persistence();
		if (provider === null || provider === undefined) {
			logger.warn?.("" + LOG + " sweep skipped: session persistence is not mounted");
			return;
		}
		const plan = await scanner.plan({});
		if (plan.candidates.length === 0 && plan.deferred.length === 0) {
			logger.info?.("" + LOG + " " + trigger + " sweep: no repairable session (" + JSON.stringify(plan.stats) + ")");
			return;
		}
		const totals = await applyAllCandidates(plan, trigger);
		logger.info?.(
			"" + LOG + " " + trigger + " sweep: candidates=" + totals.total + " written=" + totals.written + " dry=" + totals.dryRun + " failed=" + totals.failed + " over-cap=" + totals.deferred,
		);
	}

	// ------------------------------------------------- fatal route failures
	//
	// A quota/credential failure is not a flaky network: retrying the same route
	// cannot succeed until the operator tops up or fixes the key. Waiting for
	// `failureThreshold` therefore burns requests for nothing, and the capability
	// probe cannot help either — it only resolves provider/model metadata and
	// sends no request, so it answers `ok` while every real call returns 402.
	// Fatal failures skip both the probe and the threshold and switch at once.
	//
	// Both listeners observe the same failure at different boundaries
	// (`agent/request-error` first, then the thrown error in `agent/error`), so
	// the cooldown keys on the session and one failure is repaired once.
	const fatalCooldown = new Map();
	const FATAL_COOLDOWN_MS = 30_000;

	function fatalDetail(verdict) {
		const label = fatalReasonLabel(verdict.reason);
		const head = label + "（" + verdict.reason + "）";
		return verdict.detail === "" ? head : head + "：" + verdict.detail;
	}

	async function rescueFatalRoute({ agent, header, route, verdict, trigger }) {
		const now = Date.now();
		for (const [id, at] of fatalCooldown) {
			if (now - at > FATAL_COOLDOWN_MS) fatalCooldown.delete(id);
		}
		const last = fatalCooldown.get(agent.id);
		if (last !== undefined && now - last < FATAL_COOLDOWN_MS) return undefined;
		fatalCooldown.set(agent.id, now);

		const isRoot = isSubagentHeader(header) === false;
		const parentSession = header.parentSession ?? null;
		const detail = fatalDetail(verdict);
		// Note it before the switch, so a session we cannot switch still surfaces
		// the reason (the prompt-side row renders unrepaired as 尚未修复).
		alert.note({ sessionId: agent.id, route, parentSession, repaired: false, detail, root: isRoot });
		// The cached `ok` for the failed route is now a lie: it says the route
		// resolves, not that it can be billed.
		availability.invalidate();
		const target = await scanner.resolveTarget(route);
		if (target === null) {
			logger.warn?.("" + LOG + " " + agent.id + " " + verdict.reason + " but no fallback route is available");
			return undefined;
		}
		const outcome = await repairer.repairRoute(agent.id, target.route, { dryRun: readConfig().dryRun });
		report(
			{
				sessionId: agent.id,
				parentSession,
				routeObject: route,
				target: target.route,
				targetReason: target.reason,
				status: trigger,
				outcome,
			},
			trigger,
		);
		alert.note({
			sessionId: agent.id,
			route,
			parentSession,
			repaired: outcome.ok === true,
			target: outcome.ok === true ? target.route : null,
			detail,
			root: isRoot,
		});
		logger.info?.(
			"" + LOG + " " + agent.id + ": " + verdict.reason + " -> " + (outcome.ok ? outcome.mode : "failed") + " " + target.route.provider + "/" + target.route.model,
		);
		return outcome;
	}

	// -------------------------------------------------------------- listeners
	const recentlyOpened = new Map();

	function pruneDedupe(now) {
		for (const [id, at] of recentlyOpened) {
			if (now - at > ROOT_DEDUPE_SWEEP_MS) recentlyOpened.delete(id);
		}
	}

	// Subagents: the host emits `agent/created` through
	//   await this.ctx.serial(carrier, "agent/created", {...})
	// (`dsh-agent/lib/index.js` announce()), so an awaited switch lands before
	// creation returns — i.e. before the child's first request. Queueing it
	// (`void enqueue(...)`) would race that first request, which is the whole bug
	// this branch exists to fix: a child used to inherit the main session's model
	// and keep it until someone ran the sweep by hand.
	ctx.on("agent/created", async (payload) => {
		try {
			const config = readConfig();
			if (!config.enabled) return;
			const agent = payload?.agent;
			if (agent === null || agent === undefined || typeof agent.id !== "string") return;
			const header = agent.session?.header;
			if (header === undefined || header === null) return;

			if (isSubagentHeader(header)) {
				// Opt-in: without forceSubagentRoute a child keeps whatever route it
				// inherited, exactly as before. `pin()` never throws, so a failed pin
				// cannot reject the creation announcement.
				if (config.forceSubagentRoute !== true) return;
				await spawnPin.pin(agent);
				return;
			}

			if (!config.autoRepairOnSessionOpen) return;
			const source = payload?.source;
			if (!["startup", "resume", "clear", "compact"].includes(source)) return;
			const now = Date.now();
			pruneDedupe(now);
			const last = recentlyOpened.get(agent.id);
			if (last !== undefined && now - last < ROOT_DEDUPE_MS) return;
			recentlyOpened.set(agent.id, now);
			void enqueue("open-repair " + agent.id, () => repairRoot(agent.id, "session-open"));
		} catch (error) {
			logger.warn?.("" + LOG + " agent/created handler failed: " + messageOf(error));
		}
	});

	ctx.on("agent/request-error", async (payload, next) => {
		try {
			if (!readConfig().enabled || !readConfig().autoSwitchOnFailure) return next();
			const agent = payload?.agent;
			if (agent === null || agent === undefined || typeof agent.id !== "string") return next();
			const header = agent.session?.header;
			if (header === undefined || header === null) return next();
			// This waterfall carries the serialisable failure facts, not a live
			// Error, so `failure` is read first; `error` covers an emitter that
			// hands us the thrown value instead.
			const verdict = classifyRouteError(payload?.failure ?? payload?.error);
			// Conservative by default: a main session is only rewritten for a
			// failure that cannot heal on its own. A transient one would swap the
			// model the user chose, in the middle of their conversation.
			if (isSubagentHeader(header) === false && verdict.fatal !== true) return next();
			const events = agent.session?.snapshotEvents?.(0) ?? [];
			const current = effectiveRoute(events);
			if (current === null) return next();

			if (verdict.fatal === true) {
				// Quota exhausted or credential unusable: no probe, no threshold.
				await rescueFatalRoute({ agent, header, route: current, verdict, trigger: "request-error-fatal" });
				// Repairing the route must not hide the failure from the loop: it
				// retries on the next step, now on the replacement route.
				return next();
			}

			const key = failureKey(agent.id, current);
			const count = tracker.record(key);
			if (count < readConfig().failureThreshold) return next();

			const target = await scanner.resolveTarget(current);
			if (target === null) {
				tracker.clear(key);
				report(
					{
						sessionId: agent.id,
						parentSession: header.parentSession ?? null,
						routeObject: current,
						target: null,
						targetReason: "no-target",
						status: "failure-threshold",
						outcome: { ok: false, mode: "skipped", error: "no available fallback route" },
					},
					"failure-threshold",
				);
				logger.warn?.("" + LOG + " " + agent.id + " reached " + count + " failures but no fallback route is available");
				return next();
			}

			const outcome = await repairer.repairRoute(agent.id, target.route, { dryRun: readConfig().dryRun });
			tracker.clear(key);
			report(
				{
					sessionId: agent.id,
					parentSession: header.parentSession ?? null,
					routeObject: current,
					target: target.route,
					targetReason: target.reason,
					status: "failure-threshold",
					outcome,
				},
				"failure-threshold",
			);
			logger.info?.(
				"" + LOG + " " + agent.id + ": " + count + " failures -> " + (outcome.ok ? outcome.mode : "failed") + " " + target.route.provider + "/" + target.route.model,
			);
			if (outcome.ok && (outcome.mode === "persisted" || outcome.mode === "live")) return undefined;
			return next();
		} catch (error) {
			logger.warn?.("" + LOG + " agent/request-error handler failed: " + messageOf(error));
			return next();
		}
	});

	// Error-driven rescue: a subagent error triggers a fresh capability probe of
	// the route it is sitting on, and only an `invalid` verdict rewrites it to
	// the next usable route. `ok` and `unknown` never rewrite, so a transient
	// outage does not reshuffle every subagent. This covers failures that never
	// reach agent/request-error, such as a provider losing the model entirely
	// (UNKNOWN_MODEL) after the user disables it.
	//
	// An exhausted quota is the exception: the probe answers `ok` for it (no
	// request, no balance check), so the classifier decides instead and the
	// switch happens without probing.
	const errorCooldown = new Map();
	const ERROR_COOLDOWN_MS = 60_000;
	ctx.on("agent/error", (payload) => {
		try {
			if (!readConfig().enabled || !readConfig().autoSwitchOnFailure) return;
			const agent = payload?.agent;
			if (agent === null || agent === undefined || typeof agent.id !== "string") return;
			const header = agent.session?.header;
			if (header === undefined || header === null) return;
			const verdict = classifyRouteError(payload?.error);
			// Same rule as agent/request-error: the main session is only rewritten
			// for a failure that cannot heal, never for a transient one.
			if (isSubagentHeader(header) === false && verdict.fatal !== true) return;
			const now = Date.now();
			const last = errorCooldown.get(agent.id);
			if (last !== undefined && now - last < ERROR_COOLDOWN_MS) return;
			errorCooldown.set(agent.id, now);
			void enqueue("error-repair " + agent.id, async () => {
				const events = agent.session?.snapshotEvents?.(0) ?? [];
				const current = effectiveRoute(events);
				if (current === null) return;
				if (verdict.fatal === true) {
					await rescueFatalRoute({ agent, header, route: current, verdict, trigger: "error-fatal" });
					return;
				}
				// The route just failed, so any cached `ok` for it is stale.
				availability.invalidate();
				const probe = await availability.probe(current);
				if (probe.status !== "invalid") return;
				alert.note({
					sessionId: agent.id,
					route: current,
					parentSession: header.parentSession ?? null,
					repaired: false,
					detail: probe.detail,
				});
				const target = await scanner.resolveTarget(current);
				if (target === null) {
					logger.warn?.("" + LOG + " " + agent.id + " route invalid (" + probe.reason + ") but no fallback route is available");
					return;
				}
				const outcome = await repairer.repairRoute(agent.id, target.route, { dryRun: readConfig().dryRun });
				report(
					{
						sessionId: agent.id,
						parentSession: header.parentSession ?? null,
						routeObject: current,
						target: target.route,
						targetReason: target.reason,
						status: "error-invalid-route",
						outcome,
					},
					"error-invalid-route",
				);
				alert.note({
					sessionId: agent.id,
					route: current,
					parentSession: header.parentSession ?? null,
					repaired: outcome.ok === true,
					target: outcome.ok === true ? target.route : null,
					detail: probe.detail,
				});
				logger.info?.(
					"" + LOG + " " + agent.id + ": route invalid (" + probe.reason + ") -> " + (outcome.ok ? outcome.mode : "failed") + " " + target.route.provider + "/" + target.route.model,
				);
			});
		} catch (error) {
			logger.warn?.("" + LOG + " agent/error handler failed: " + messageOf(error));
		}
	});

	ctx.on("session/event", (session, event) => {
		try {
			if (event?.type !== "request/header") return;
			const id = session?.id;
			if (typeof id === "string") tracker.clearSession(id);
		} catch {
			// Never let bookkeeping break a commit.
		}
	});

	// ------------------------------------------------------ catalog visibility
	ctx.effect(() => {
		const dispose = catalogFilter.install();
		void catalogFilter.refresh();
		return () => dispose();
	});
	ctx.effect(() => {
		const timer = setInterval(() => {
			void catalogFilter.refresh();
		}, 60_000);
		return () => clearInterval(timer);
	});
	ctx.on("agent/created", () => {
		void catalogFilter.refresh();
	});
	ctx.on("subagent/start", () => {
		void catalogFilter.refresh();
	});
	ctx.on("subagent/end", () => {
		void catalogFilter.refresh();
	});

	// ------------------------------------------------------------- HTTP routes
	ctx.effect(() => {
		const routes = createRescueRoutes({ connection, inventory, cleanup, capacity, scanner, fastStatus, presetRescue, repairer, persistence, projections, workspaceRegistry, getConfig: readConfig, logger });
		return () => routes.dispose();
	});

	// ------------------------------------------------- failure advice (inject)
	// Independent of the reuse advisor: it must still speak when the reuse
	// advisor is unavailable, because a dead route is the more urgent fact.
	if (systemPrompt !== undefined && typeof systemPrompt.context === "function") {
		ctx.effect(() =>
			systemPrompt.context({
				name: "subagent-rescue-alert",
				order: 58,
				interpolate: false,
				text: () => alert.text(),
			}),
		);
	}

	// ------------------------------------------------------------ reuse advice
	if (systemPrompt !== undefined && subagents !== undefined && typeof systemPrompt.context === "function") {
		ctx.effect(() =>
			systemPrompt.context({
				name: "subagent-reuse",
				order: 60,
				interpolate: false,
				text: () => reuse.text(),
			}),
		);
		void reuse.refresh();
		ctx.effect(() => {
			const timer = setInterval(() => {
				void reuse.refresh();
			}, Math.max(5, config.reuseCacheSeconds) * 1000);
			return () => clearInterval(timer);
		});
		ctx.on("agent/created", () => {
			void reuse.refresh();
		});
		ctx.on("subagent/start", () => {
			void reuse.refresh();
		});
		ctx.on("subagent/end", () => {
			void reuse.refresh();
		});
		ctx.on("tools/pre-execute", async (exec, next) => {
			try {
				const denial = await reuse.gate(exec?.name, exec?.agent, exec?.arguments);
				if (denial !== undefined) return denial;
			} catch (error) {
				logger.warn?.("" + LOG + " reuse gate failed: " + messageOf(error));
			}
			return next();
		});
	} else {
		logger.warn?.("" + LOG + " reuse advisor skipped: systemPrompt or subagents service is not mounted");
	}

	ctx.on("llm/adapters-updated", () => availability.invalidate());
	ctx.on("llm/models-updated", () => availability.invalidate());

	// ------------------------------------------------------------------ tools
	ctx.effect(() => {
		const definitions = [
			...createTools({
				scanner,
				repairer,
				getConfig: readConfig,
				settings,
				entryId,
				onOutcome: (detail, trigger) => report(detail, trigger),
			}),
			...createOpsTools({ inventory, cleanup, capacity, presetRescue, persistence, repairer, getConfig: readConfig }),
		];
		const disposers = definitions.map((definition) => ctx.tools.register(definition));
		return () => {
			for (const dispose of disposers) {
				try {
					dispose();
				} catch {
					// Disposal is best-effort.
				}
			}
		};
	});

	// ---------------------------------------------------------- startup sweep
	ctx.effect(() => {
		if (!readConfig().enabled || !readConfig().repairOnStartup) return;
		const timer = setTimeout(() => {
			void enqueue("startup-sweep", () => globalSweep("startup"));
		}, readConfig().startupDelaySeconds * 1000);
		return () => clearTimeout(timer);
	});
}