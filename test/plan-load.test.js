// Load guards for `scanner.plan()` — the call that took the Host down.
//
// Incident shape (inspector conditional breakpoints):
//   scan.js:68 mapLimit -> inspectOne(:176) -> repair.readEvents(:134)
//     -> JsonlSessionHandle.read(:85) -> readStoredLog -> whole-log zstd decode
// ~1500 decodes/s, 1-2 cores, RSS 2.6 GB, process killed every 2-5 minutes and
// restarted by the supervisor -> crash loop. 785 stored sessions.
//
// Three defects stacked:
//   1. `GET /status` fell back to `scanner.plan({})` whenever fast-status threw,
//      and the panel polls it on a timer.
//   2. `plan()` had no single-flight guard and no cache, so overlapping callers
//      ran whole sweeps side by side. `concurrency` only bounds the fan-out
//      INSIDE one sweep.
//   3. `inspectOne` read the full event log unconditionally, although the
//      `modelSelection` projection already answers route and `own`.
//
// Every test below fails against the pre-fix code; each one is a distinct
// guarantee so a future refactor cannot quietly restore one of the three.

import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import { createScanner } from "../lib/scan.js";
import { createRescueRoutes } from "../lib/http.js";

const snapshot = (id, extra = {}) => ({ header: { version: 4, id, createdAt: 0, ...extra } });
const child = (id, parent, extra = {}) => snapshot(id, { parentSession: parent, origin: "subagent", ...extra });

const selection = (provider, model) => ({ type: "model/selection", seq: 0, time: 0, data: { provider, model } });
const requestHeader = (provider, model) => ({
	type: "request/header",
	seq: 0,
	time: 0,
	data: { header: { config: { provider, model } } },
});

// Wire view of the `modelSelection` projection: { lastUsed, next }, asOfSeq is
// the served watermark. `null` (the whole value) means "no cached row".
const projection = (route) => ({
	asOfSeq: 7,
	values: { modelSelection: route === null ? { lastUsed: null, next: null } : { lastUsed: route, next: route } },
});

const DEAD = { provider: "old", model: "gone" };
const ALIVE = { provider: "alpha", model: "flash" };

/**
 * @param {object} opts
 * @param {Function} [opts.now] injectable clock (cache expiry)
 * @param {boolean} [opts.readEventsThrows] simulate an unreadable log
 */
function harness({ snapshots = [], projections = null, events = {}, statusByRoute = {}, config = {}, now = Date.now, readEventsThrows = false } = {}) {
	const counts = { list: 0, readEvents: 0, readIds: [] };
	const persistence = {
		async list() {
			counts.list += 1;
			return snapshots;
		},
	};
	const repairer = {
		async readEvents(id) {
			counts.readEvents += 1;
			counts.readIds.push(id);
			if (readEventsThrows) throw new Error("whole-log decode blew up");
			return { events: events[id] ?? [] };
		},
		async repairRoute() {
			return { ok: true, mode: "noop" };
		},
	};
	const availability = {
		async probe(route) {
			return statusByRoute[route.provider + "/" + route.model] ?? { status: "unknown", reason: "timeout", detail: "" };
		},
	};
	const projectionsService =
		projections === null
			? null
			: {
					async cachedSnapshot(header) {
						const entry = projections[header.id];
						return entry === undefined ? undefined : entry;
					},
				};
	const scanner = createScanner({
		persistence,
		availability,
		repairer,
		projections: projectionsService,
		getConfig: () => normalizeConfig(config),
		now,
	});
	return { scanner, counts };
}

const suite = { fallbackChain: [ALIVE], repairRootSessions: false, planCacheSeconds: 30 };

// ---------------------------------------------------------------- 1. single flight
test("single flight: two concurrent plan calls share ONE sweep", async () => {
	const snapshots = [snapshot("root"), child("a", "root"), child("b", "root"), child("c", "root")];
	const events = {
		a: [selection(DEAD.provider, DEAD.model)],
		b: [selection(DEAD.provider, DEAD.model)],
		c: [requestHeader(ALIVE.provider, ALIVE.model)],
	};
	const { scanner, counts } = harness({ snapshots, events, statusByRoute: { "old/gone": { status: "invalid", reason: "provider-missing", detail: "" }, "alpha/flash": { status: "ok", reason: "ok", detail: "" } }, config: suite });

	const first = scanner.plan({});
	const second = scanner.plan({});
	const [left, right] = await Promise.all([first, second]);

	assert.equal(counts.list, 1, "two concurrent sweeps must list once");
	assert.equal(counts.readEvents, 3, "one sweep's worth of log reads (3 sessions), not two");
	assert.equal(left, right, "the second caller must receive the first sweep's result object");
	assert.equal(left.rows.length, 3);
});

// --------------------------------------------------------------------- 2. cache
test("cache: a second call inside the TTL does not rescan; expiry rescans", async () => {
	let clock = 1_000_000;
	const snapshots = [snapshot("root"), child("a", "root")];
	const { scanner, counts } = harness({
		snapshots,
		events: { a: [selection(DEAD.provider, DEAD.model)] },
		statusByRoute: { "old/gone": { status: "invalid", reason: "provider-missing", detail: "" }, "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: suite,
		now: () => clock,
	});

	const first = await scanner.plan({});
	assert.equal(counts.list, 1);
	assert.equal(counts.readEvents, 1);

	// 10s later: still inside the 30s TTL -> served from cache, zero new work.
	clock += 10_000;
	const second = await scanner.plan({});
	assert.equal(second, first, "cached sweep must be the same object");
	assert.equal(counts.list, 1, "cache hit must not re-list");
	assert.equal(counts.readEvents, 1, "cache hit must not re-inspect");

	// Past the TTL -> a real sweep again.
	clock += 25_000;
	const third = await scanner.plan({});
	assert.notEqual(third, first, "expired cache must not be served");
	assert.equal(counts.list, 2);
	assert.equal(counts.readEvents, 2);
});

test("a sweep that throws is not cached and does not wedge the single-flight map", async () => {
	const snapshots = [snapshot("root"), child("a", "root")];
	let broken = true;
	const scanner = createScanner({
		persistence: {
			async list() {
				return snapshots;
			},
		},
		availability: { async probe() { return { status: "ok", reason: "ok", detail: "" }; } },
		repairer: { async readEvents() { return { events: [] }; } },
		getConfig: () => {
			if (broken) throw new Error("config exploded");
			return normalizeConfig(suite);
		},
	});
	await assert.rejects(() => scanner.plan({}), /config exploded/);
	broken = false;
	const after = await scanner.plan({});
	assert.equal(after.rows.length, 1, "the retry must run a real sweep, not replay the failure");
});

// ------------------------------------------------------------- 3. projection first
test("projection first: route and own come from the cache, readEvents is never called", async () => {
	const snapshots = [snapshot("root"), child("a", "root"), child("b", "root")];
	const { scanner, counts } = harness({
		snapshots,
		projections: { root: projection(ALIVE), a: projection(DEAD), b: projection(ALIVE) },
		statusByRoute: { "old/gone": { status: "invalid", reason: "provider-missing", detail: "" }, "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: suite,
		readEventsThrows: true,
	});

	const plan = await scanner.plan({});
	assert.equal(counts.readEvents, 0, "投影命中路径必须 0 次 readEvents（一次整份解压都不许发生）");

	const dead = plan.rows.find((row) => row.sessionId === "a");
	assert.equal(dead.status, "dead");
	assert.equal(dead.routeSource, "projection");
	assert.equal(dead.own, true, "own must be derivable from the wire view");
	assert.deepEqual(dead.target, ALIVE);

	const healthy = plan.rows.find((row) => row.sessionId === "b");
	assert.equal(healthy.status, "healthy");
	assert.equal(healthy.routeSource, "projection");
	assert.equal(plan.stats.projectionHits, 2);
	assert.equal(plan.stats.logReads, 0);
});

test("projection hit with no recorded selection is authoritative: inherited path, still no log read", async () => {
	const snapshots = [snapshot("root", {}), child("a", "root")];
	const { scanner, counts } = harness({
		snapshots,
		projections: { root: projection(ALIVE), a: projection(null) },
		statusByRoute: { "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: suite,
		readEventsThrows: true,
	});
	const plan = await scanner.plan({});
	assert.equal(counts.readEvents, 0);
	const row = plan.rows.find((entry) => entry.sessionId === "a");
	assert.equal(row.own, false);
	assert.equal(row.status, "inherited-ok");
	assert.equal(row.route, "alpha/flash (inherited)");
});

// ------------------------------------------------------------ 4. projection miss
test("projection miss falls back to the event log", async () => {
	const snapshots = [snapshot("root"), child("a", "root")];
	const { scanner, counts } = harness({
		snapshots,
		projections: {}, // undefined for every session -> miss
		events: { a: [selection(DEAD.provider, DEAD.model)] },
		statusByRoute: { "old/gone": { status: "invalid", reason: "provider-missing", detail: "" }, "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: suite,
	});
	const plan = await scanner.plan({});
	assert.equal(counts.readIds.includes("a"), true, "a projection miss must read that session's log");
	const row = plan.rows.find((entry) => entry.sessionId === "a");
	assert.equal(row.routeSource, "log");
	assert.equal(row.status, "dead");
});

test("an unusable asOfSeq is treated as a miss, not a hit", async () => {
	const snapshots = [snapshot("root"), child("a", "root")];
	const broken = { values: { modelSelection: { lastUsed: DEAD, next: DEAD } } }; // no asOfSeq
	const { scanner, counts } = harness({
		snapshots,
		projections: { a: broken },
		events: { a: [selection(ALIVE.provider, ALIVE.model)] },
		statusByRoute: { "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: suite,
	});
	const plan = await scanner.plan({});
	const row = plan.rows.find((entry) => entry.sessionId === "a");
	assert.equal(row.routeSource, "log");
	assert.equal(row.status, "healthy", "the log's healthy route must win over an unusable watermark");
	assert.equal(counts.readEvents, 1);
});

// ------------------------------------------------------- 5. /status has no fallback
test("/status never falls back to a full sweep when fast status throws", async () => {
	const registered = [];
	const connection = { fetch: { register: (route) => { registered.push(route); return () => {}; } } };
	let planCalls = 0;
	const scanner = {
		async plan() {
			planCalls += 1;
			throw new Error("a full sweep must never be reachable from /status");
		},
	};
	const fastStatus = {
		async status() {
			throw new Error("projection cache is not mounted");
		},
	};
	createRescueRoutes({
		connection,
		inventory: null,
		cleanup: null,
		capacity: { read: () => ({ available: false, max: null }) },
		scanner,
		fastStatus,
		presetRescue: null,
		repairer: null,
		persistence: () => ({ async list() { return []; } }),
		projections: null,
		workspaceRegistry: () => null,
		getConfig: () => normalizeConfig({}),
		logger: null,
	});

	const route = registered.find((entry) => entry.path === "/api/subagent-rescue/status");
	assert.ok(route, "status route must be registered");
	const response = await route.fetch(new Request("http://localhost/api/subagent-rescue/status"));
	assert.equal(response.status, 200, "a degraded answer is still a 200");
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.value.degraded, true);
	assert.equal(body.value.scanned, 0);
	assert.equal(body.value.dead, 0);
	assert.match(body.value.error, /projection cache/);
	assert.equal(planCalls, 0, "scanner.plan must not be called even once");
});

test("/status with no fast status service is degraded, not a sweep", async () => {
	const registered = [];
	const connection = { fetch: { register: (route) => { registered.push(route); return () => {}; } } };
	let planCalls = 0;
	createRescueRoutes({
		connection,
		inventory: null,
		cleanup: null,
		capacity: { read: () => ({}) },
		scanner: { async plan() { planCalls += 1; return { rows: [], candidates: [], deferred: [] }; } },
		fastStatus: null,
		presetRescue: null,
		repairer: null,
		persistence: () => ({ async list() { return []; } }),
		projections: null,
		workspaceRegistry: () => null,
		getConfig: () => normalizeConfig({}),
		logger: null,
	});
	const route = registered.find((entry) => entry.path === "/api/subagent-rescue/status");
	const response = await route.fetch(new Request("http://localhost/api/subagent-rescue/status"));
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.value.degraded, true);
	assert.equal(planCalls, 0);
});

// ------------------------------------------------------------------ 6. scan cap
test("maxScanSessions caps one sweep and reports the rest as deferred", async () => {
	const snapshots = [snapshot("root")];
	for (let index = 0; index < 10; index++) snapshots.push(child("s" + index, "root"));
	const events = {};
	for (let index = 0; index < 10; index++) events["s" + index] = [selection(DEAD.provider, DEAD.model)];

	const { scanner, counts } = harness({
		snapshots,
		events,
		statusByRoute: { "old/gone": { status: "invalid", reason: "provider-missing", detail: "" }, "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: { ...suite, maxScanSessions: 3 },
	});

	const plan = await scanner.plan({});
	assert.equal(plan.rows.length, 3, "three sessions inspected, no more");
	assert.equal(counts.readEvents, 3, "the cap must bound the log reads too");
	assert.equal(plan.stats.capped, true);
	assert.equal(plan.stats.unscanned, 7);
	assert.equal(plan.stats.cap, 3);

	const unscanned = plan.deferred.filter((row) => row.status === "deferred-unscanned");
	assert.equal(unscanned.length, 7, "deferred must carry the 7 sessions the cap skipped");
	assert.deepEqual(
		unscanned.map((row) => row.sessionId),
		["s3", "s4", "s5", "s6", "s7", "s8", "s9"],
	);
	assert.equal(plan.candidates.every((row) => row.target !== null), true);
	assert.equal(unscanned.every((row) => row.target === null), true, "unscanned rows carry no target, so apply skips them");
});

test("a capped global sweep rotates its window instead of starving the tail", async () => {
	// planCacheSeconds: 0 disables the cache, so every call is a fresh sweep.
	const snapshots = [snapshot("root")];
	for (let index = 0; index < 10; index++) snapshots.push(child("s" + index, "root"));
	const { scanner } = harness({
		snapshots,
		statusByRoute: { "alpha/flash": { status: "ok", reason: "ok", detail: "" } },
		config: { ...suite, maxScanSessions: 3, planCacheSeconds: 0 },
	});
	const windows = [];
	for (let round = 0; round < 4; round++) {
		windows.push((await scanner.plan({})).rows.map((row) => row.sessionId));
	}
	assert.deepEqual(windows[0], ["s0", "s1", "s2"]);
	assert.deepEqual(windows[1], ["s3", "s4", "s5"], "the next sweep must continue where the cap cut off");
	assert.deepEqual(windows[2], ["s6", "s7", "s8"]);
	assert.deepEqual(windows[3], ["s9", "s0", "s1"], "the window wraps around the store");
	// Together the four sweeps covered every session at least once.
	assert.equal(new Set(windows.flat()).size, 10);
});

test("a capped row is never handed to the writer as a repair candidate", async () => {
	const snapshots = [snapshot("root")];
	for (let index = 0; index < 4; index++) snapshots.push(child("s" + index, "root"));
	const repaired = [];
	const scanner = createScanner({
		persistence: { async list() { return snapshots; } },
		availability: {
			async probe(route) {
				return route.provider === DEAD.provider
					? { status: "invalid", reason: "provider-missing", detail: "" }
					: { status: "ok", reason: "ok", detail: "" };
			},
		},
		repairer: {
			async readEvents() { return { events: [selection(DEAD.provider, DEAD.model)] }; },
			async repairRoute(id, target) { repaired.push({ id, target }); return { ok: true, mode: "persisted" }; },
		},
		getConfig: () => normalizeConfig({ ...suite, maxScanSessions: 1 }),
	});
	const plan = await scanner.plan({});
	assert.equal(plan.rows.length, 1);
	await scanner.apply(plan);
	assert.equal(repaired.length, 1, "only the inspected candidate is written");
	assert.equal(repaired[0].id, "s0");
});