// The one and only write path: append a selection event.
//
// Two selection kinds share this channel because the mechanics are identical —
// only the event type and the payload differ:
//   model/selection        { provider, model, reasoningEffort? }
//   agent-preset/selected  { agentPreset }
//
// Two channels, chosen by whether the Agent loop currently owns the session:
//   live       — ctx.sessions.get(id) exists; Session.append() assigns seq/time
//                and the session-log writer persists it.
//   persisted  — the session is cold; SessionPersistence.open(id,'write')
//                claims single-writer ownership and the backend owns framing,
//                compression, fsync and blank-line policy.
//
// The plugin never writes zstd frames and never rewrites an existing event.
// Historical `request/header` records stay untouched: they are evidence of
// what actually ran, not configuration.

import { effectivePreset, effectiveRoute, pickRoute, sameRoute } from "./routes.js";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PRESET_EVENT = "agent-preset/selected";

function presetDataOf(presetId) {
	return { agentPreset: presetId };
}

function dataOf(route) {
	return {
		provider: route.provider,
		model: route.model,
		...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
	};
}

function serviceOf(value) {
	return typeof value === "function" ? value() : value;
}

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	const name = typeof error.name === "string" ? error.name + ": " : "";
	const message = typeof error.message === "string" ? error.message : String(error);
	return name + message;
}

const LIVE_EVENTS = (session) => {
	// The full logical stream, including any seeded parent prefix, matches the
	// projection the Agent actually reads. ownEvents() would hide an inherited
	// selection and make an inherited child look route-less.
	if (typeof session.snapshotEvents === "function") return session.snapshotEvents(0);
	if (typeof session.ownEvents === "function") return session.ownEvents();
	return [];
};

export function createRepairer({
	sessions,
	persistence,
	logger,
	now = Date.now,
	sleep = defaultSleep,
	retryDelayMs = 200,
}) {
	function liveOf(sessionId) {
		try {
			return sessions?.get?.(sessionId) ?? undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Append one selection event through the live channel.
	 * @param {object} session - live Session.
	 * @param {{eventType: string, data: object, current: () => any, same: (a: any, b: any) => boolean, to: any}} spec
	 * @param {boolean} dryRun
	 */
	function appendLive(session, spec, dryRun) {
		// Contract: spec.current(events) judges a supplied stream, so the live and
		// persisted channels share one shape. Passing no argument here silently
		// made every live judgement see an empty stream and rewrite healthy
		// sessions.
		const before = spec.current(LIVE_EVENTS(session));
		if (spec.same(before, spec.to)) {
			return { ok: true, mode: "noop", channel: "live", reason: "already-current", from: before, to: spec.to };
		}
		if (dryRun) {
			return { ok: true, mode: "dry-run", channel: "live", from: before, to: spec.to };
		}
		const event = session.append(spec.eventType, spec.data);
		return { ok: true, mode: "live", channel: "live", from: before, to: spec.to, seq: event?.seq };
	}

	/** Live channel, model route. */
	function appendLiveRoute(session, route, dryRun) {
		return appendLive(
			session,
			{ eventType: "model/selection", data: dataOf(route), current: (events) => effectiveRoute(events), same: sameRoute, to: route },
			dryRun,
		);
	}

	/** Live channel, agent preset. */
	function appendLivePreset(session, presetId, dryRun) {
		return appendLive(
			session,
			{ eventType: PRESET_EVENT, data: presetDataOf(presetId), current: (events) => effectivePreset(events), same: (a, b) => a === b, to: presetId },
			dryRun,
		);
	}

	/**
	 * Whether an Agent loop currently owns this session in memory.
	 *
	 * The sweeper uses this to skip the projection tier where it is not needed:
	 * a live session's stream is `session.snapshotEvents(0)`, no decompression at
	 * all, so the exact log is both cheaper and fresher than a cached summary.
	 * Only COLD sessions are worth reading through the projection cache.
	 */
	function isLive(sessionId) {
		return liveOf(sessionId) !== undefined;
	}

	/**
	 * Read one session's full event stream without mutating it.
	 * @returns {{ events: readonly object[], channel: 'live'|'persisted', release?: () => Promise<void> }}
	 */
	async function readEvents(sessionId) {
		const live = liveOf(sessionId);
		if (live !== undefined) return { events: LIVE_EVENTS(live), channel: "live" };
		const service = serviceOf(persistence);
		if (service === null || service === undefined) {
			const error = new Error("session persistence is not mounted");
			error.code = "NO_PERSISTENCE";
			throw error;
		}
		const handle = await service.open(sessionId, "read");
		try {
			// `read()` returns a SessionInspection: the validated header travels
			// in `meta`, and `events` holds only the body. The header carries
			// `agentPreset`, so dropping it made every cold session look
			// preset-less. Re-attach it as a synthetic `session` event so callers
			// can keep one event-stream shape.
			const inspection = await handle.read();
			const meta = inspection?.meta;
			const body = Array.isArray(inspection?.events) ? inspection.events : [];
			const events =
				meta !== undefined && meta !== null
					? [{ type: "session", seq: -1, time: meta.createdAt ?? 0, data: meta }, ...body]
					: body;
			return { events, channel: "persisted", meta };
		} finally {
			await handle.close().catch(() => {});
		}
	}

	/**
	 * Append one selection event to one session, choosing the channel.
	 * @param {string} sessionId
	 * @param {object} spec - {eventType, data, current(events), same(a,b), to}
	 * @param {boolean} dryRun
	 */
	async function appendSelection(sessionId, spec, dryRun) {
		const live = liveOf(sessionId);
		if (live !== undefined) return appendLive(live, spec, dryRun);

		const service = serviceOf(persistence);
		if (service === null || service === undefined) {
			return { ok: false, mode: "unavailable", error: "session persistence is not mounted" };
		}

		let handle;
		try {
			handle = await service.open(sessionId, "write");
		} catch (error) {
			if (error?.name === "SessionAlreadyOwnedError") {
				const raced = liveOf(sessionId);
				if (raced !== undefined) return appendLive(raced, spec, dryRun);
				await sleep(retryDelayMs);
				const again = liveOf(sessionId);
				if (again !== undefined) return appendLive(again, spec, dryRun);
				try {
					handle = await service.open(sessionId, "write");
				} catch (retryError) {
					return { ok: false, mode: "busy", error: messageOf(retryError) };
				}
			} else if (error?.name === "SessionPersistenceNotFoundError") {
				return { ok: false, mode: "missing", error: messageOf(error) };
			} else {
				logger?.warn?.("[subagent-model-rescue] open(write) failed for " + sessionId + ": " + messageOf(error));
				return { ok: false, mode: "failed", error: messageOf(error) };
			}
		}

		try {
			const { events } = await handle.read();
			const before = spec.current(events);
			if (spec.same(before, spec.to)) {
				return { ok: true, mode: "noop", channel: "persisted", reason: "already-current", from: before, to: spec.to };
			}
			const seq = events.length === 0 ? 0 : events[events.length - 1].seq + 1;
			const event = { type: spec.eventType, seq, time: now(), data: spec.data };
			if (dryRun) {
				return { ok: true, mode: "dry-run", channel: "persisted", from: before, to: spec.to, seq, event };
			}
			await handle.append([event]);
			await handle.flush();
			// Refresh the `modelSelection` projection right away. Without this the
			// cached summary keeps advertising the route the log no longer uses, and
			// the monitoring badge looks frozen no matter how many repairs ran.
			try {
				await sessions?.refreshProjections?.(sessionId);
			} catch {
				// A projection refresh is an optimisation; the write already landed.
			}
			return { ok: true, mode: "persisted", channel: "persisted", from: before, to: spec.to, seq };
		} catch (error) {
			logger?.warn?.("[subagent-model-rescue] append failed for " + sessionId + ": " + messageOf(error));
			return { ok: false, mode: "failed", error: messageOf(error) };
		} finally {
			await handle.close().catch((error) => {
				logger?.warn?.("[subagent-model-rescue] close failed for " + sessionId + ": " + messageOf(error));
			});
		}
	}

	/**
	 * Append the target route to one session.
	 * @param {string} sessionId
	 * @param {{provider: string, model: string, reasoningEffort?: string}} target
	 * @param {{dryRun?: boolean}} options
	 * @returns {Promise<object>} a discriminated outcome; never throws for expected conditions.
	 */
	async function repairRoute(sessionId, target, options = {}) {
		const route = pickRoute(target);
		if (route === null) {
			return { ok: false, mode: "invalid", error: "target route needs a provider and a model" };
		}
		return await appendSelection(
			sessionId,
			{ eventType: "model/selection", data: dataOf(route), current: (events) => effectiveRoute(events), same: sameRoute, to: route },
			options.dryRun === true,
		);
	}

	/**
	 * Append the target agent preset to one session.
	 * @param {string} sessionId
	 * @param {string} presetId
	 * @param {{dryRun?: boolean}} options
	 * @returns {Promise<object>} a discriminated outcome.
	 */
	async function repairPreset(sessionId, presetId, options = {}) {
		if (typeof presetId !== "string" || presetId.trim() === "") {
			return { ok: false, mode: "invalid", error: "target preset needs a non-empty id" };
		}
		const target = presetId.trim();
		return await appendSelection(
			sessionId,
			{ eventType: PRESET_EVENT, data: presetDataOf(target), current: (events) => effectivePreset(events), same: (a, b) => a === b, to: target },
			options.dryRun === true,
		);
	}

	return { repairRoute, repairPreset, readEvents, isLive, dataOf, presetDataOf };
}

export { dataOf, presetDataOf, PRESET_EVENT };