import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import {
	buildTree,
	createScanner,
	descendantsOf,
	isRootHeader,
	isSubagentHeader,
} from "../lib/scan.js";

const snapshot = (id, parent, extra = {}) => ({
	header: {
		version: 4,
		id,
		createdAt: 0,
		isSeeded: parent !== undefined,
		...(parent === undefined ? {} : { parentSession: parent, origin: "subagent" }),
		...extra,
	},
});

const selection = (provider, model) => ({
	type: "model/selection",
	seq: 0,
	time: 0,
	data: { provider, model },
});
const header = (provider, model) => ({
	type: "request/header",
	seq: 0,
	time: 0,
	data: { header: { config: { provider, model } } },
});

const SNAPSHOTS = [
	snapshot("root"),
	snapshot("child-dead", "root"),
	snapshot("child-ok", "root"),
	snapshot("grand-inherit", "child-dead"),
];

const EVENTS = {
	root: [header("alpha", "root-model")],
	"child-dead": [header("old", "gone")],
	"child-ok": [header("alpha", "flash")],
	"grand-inherit": [],
};

const STATUS_BY_ROUTE = {
	"old/gone": { status: "invalid", reason: "provider-missing", detail: "provider 'old' is not registered" },
	"alpha/flash": { status: "ok", reason: "ok", detail: "" },
	"alpha/root-model": { status: "ok", reason: "ok", detail: "" },
};

function harness(overrides = {}) {
	const probeCalls = [];
	const availability = {
		async probe(route) {
			probeCalls.push(route.provider + "/" + route.model);
			return STATUS_BY_ROUTE[route.provider + "/" + route.model] ?? { status: "unknown", reason: "timeout", detail: "" };
		},
	};
	const repaired = [];
	const repairer = {
		async readEvents(id) {
			return { events: EVENTS[id] ?? [], channel: "persisted" };
		},
		async repairRoute(id, target, options) {
			repaired.push({ id, target, options });
			return { ok: true, mode: options?.dryRun ? "dry-run" : "persisted", seq: 1 };
		},
	};
	const persistence = { async list() { return overrides.snapshots ?? SNAPSHOTS; } };
	const config = normalizeConfig({
		fallbackChain: [{ provider: "alpha", model: "flash" }],
		...overrides.config,
	});
	const rootRouteOf = overrides.rootRouteOf ?? (async () => null);
	const scanner = createScanner({ persistence, availability, repairer, getConfig: () => config, rootRouteOf });
	return { scanner, probeCalls, repaired, config };
}

test("buildTree indexes snapshots and parent links", () => {
	const tree = buildTree(SNAPSHOTS);
	assert.equal(tree.byId.size, 4);
	assert.deepEqual(tree.childrenByParent.get("root"), ["child-dead", "child-ok"]);
	assert.deepEqual(tree.childrenByParent.get("child-dead"), ["grand-inherit"]);
});

test("descendantsOf walks every generation and ignores cycles", () => {
	const tree = buildTree([...SNAPSHOTS, snapshot("cycle", "cycle")]);
	assert.deepEqual(descendantsOf(tree, "root"), ["child-dead", "child-ok", "grand-inherit"]);
	assert.deepEqual(descendantsOf(tree, "missing"), []);
});

test("header classification", () => {
	assert.equal(isSubagentHeader(snapshot("a", "root").header), true);
	assert.equal(isSubagentHeader(snapshot("a").header), false);
	assert.equal(isSubagentHeader(snapshot("a", "root", { origin: undefined }).header), true);
	assert.equal(isRootHeader(snapshot("a").header), true);
});

test("plan marks a dead child as repairable with a fallback target", async () => {
	const { scanner } = harness();
	const result = await scanner.plan({ rootId: "root" });
	const dead = result.rows.find((row) => row.sessionId === "child-dead");
	assert.equal(dead.status, "dead");
	assert.deepEqual(dead.target, { provider: "alpha", model: "flash" });
	assert.equal(dead.targetReason, "fallback-chain");
});

test("plan leaves a healthy child alone", async () => {
	const { scanner } = harness();
	const result = await scanner.plan({ rootId: "root" });
	const healthy = result.rows.find((row) => row.sessionId === "child-ok");
	assert.equal(healthy.status, "healthy");
	assert.equal(healthy.target, null);
});

test("plan pins an inherited child whose parent route is dead", async () => {
	const { scanner } = harness();
	const result = await scanner.plan({ rootId: "root" });
	const inherited = result.rows.find((row) => row.sessionId === "grand-inherit");
	assert.equal(inherited.status, "inherited-needs-pin");
	assert.deepEqual(inherited.target, { provider: "alpha", model: "flash" });
	assert.match(inherited.route, /inherited/);
});

test("scope=subagents excludes the root session when repairRootSessions is off", async () => {
	// repairRootSessions now defaults to true (post-fact repair covers roots).
	// This reverse case must turn it off explicitly to keep proving the gate.
	const { scanner } = harness({ config: { repairRootSessions: false } });
	const result = await scanner.plan({});
	assert.equal(result.rows.some((row) => row.sessionId === "root"), false);
	assert.equal(result.rows.length, 3);
});

test("scope=all-sessions includes the root only when repairRootSessions is on", async () => {
	const off = harness({ config: { scope: "all-sessions", repairRootSessions: false } });
	const offResult = await off.scanner.plan({ scope: "all-sessions" });
	assert.equal(offResult.rows.some((row) => row.sessionId === "root"), false);

	const on = harness({ config: { scope: "all-sessions", repairRootSessions: true } });
	const onResult = await on.scanner.plan({ scope: "all-sessions" });
	assert.equal(onResult.rows.some((row) => row.sessionId === "root"), true);
});

test("repairRootSessions covers the root even under the default scope=subagents", async () => {
	const on = harness({ config: { scope: "subagents", repairRootSessions: true } });
	const onResult = await on.scanner.plan({});
	assert.equal(onResult.rows.some((row) => row.sessionId === "root"), true);
	assert.equal(onResult.rows.length, 4);

	const off = harness({ config: { scope: "subagents", repairRootSessions: false } });
	const offResult = await off.scanner.plan({});
	assert.equal(offResult.rows.some((row) => row.sessionId === "root"), false);
	assert.equal(offResult.rows.length, 3);
});

test("explicit sessionIds bypass scope selection", async () => {
	const { scanner } = harness();
	const result = await scanner.plan({ sessionIds: ["root"] });
	assert.equal(result.rows.length, 1);
	assert.equal(result.rows[0].sessionId, "root");
});

test("maxRepairsPerRun splits candidates into selected and deferred", async () => {
	const { scanner } = harness({ config: { maxRepairsPerRun: 1 } });
	const result = await scanner.plan({ rootId: "root" });
	assert.equal(result.candidates.length, 1);
	assert.equal(result.deferred.length, 1);
	assert.equal(result.stats.candidates, 2);
	assert.equal(result.stats.deferred, 1);
});

test("apply repairs only the selected candidates and reports counts", async () => {
	const { scanner, repaired } = harness({ config: { maxRepairsPerRun: 1 } });
	const result = await scanner.plan({ rootId: "root" });
	const summary = await scanner.apply(result, { dryRun: false });
	assert.equal(repaired.length, 1);
	assert.equal(summary.written, 1);
	assert.equal(summary.skipped, 1);
});

test("apply honors dry-run", async () => {
	const { scanner, repaired } = harness();
	const result = await scanner.plan({ rootId: "root" });
	const summary = await scanner.apply(result, { dryRun: true });
	assert.ok(repaired.every((call) => call.options.dryRun === true));
	assert.equal(summary.dryRun, 2);
	assert.equal(summary.written, 0);
});

test("an empty chain follows the root route", async () => {
	const { scanner } = harness({
		config: { fallbackChain: [], emptyChainPolicy: "follow-root" },
		rootRouteOf: async () => ({ provider: "alpha", model: "root-model" }),
	});
	const result = await scanner.plan({ rootId: "root" });
	const dead = result.rows.find((row) => row.sessionId === "child-dead");
	assert.equal(dead.status, "dead");
	assert.deepEqual(dead.target, { provider: "alpha", model: "root-model" });
	assert.equal(dead.targetReason, "follow-root");
});

test("an empty chain with diagnose-only never proposes a target", async () => {
	const { scanner } = harness({
		config: { fallbackChain: [], emptyChainPolicy: "diagnose-only" },
		rootRouteOf: async () => ({ provider: "alpha", model: "root-model" }),
	});
	const result = await scanner.plan({ rootId: "root" });
	const dead = result.rows.find((row) => row.sessionId === "child-dead");
	assert.equal(dead.status, "dead");
	assert.equal(dead.target, null);
	assert.equal(result.candidates.length, 0);
});

test("a chain entry equal to the current route is skipped", async () => {
	const { scanner } = harness({
		config: {
			fallbackChain: [
				{ provider: "old", model: "gone" },
				{ provider: "alpha", model: "flash" },
			],
		},
	});
	const result = await scanner.plan({ rootId: "root" });
	const dead = result.rows.find((row) => row.sessionId === "child-dead");
	assert.deepEqual(dead.target, { provider: "alpha", model: "flash" });
});

test("an unreachable provider directory yields unknown, not dead", async () => {
	const availability = {
		async probe() {
			return { status: "unknown", reason: "timeout", detail: "probe exceeded 3000ms" };
		},
	};
	const repairer = { async readEvents(id) { return { events: EVENTS[id] ?? [], channel: "persisted" }; } };
	const config = normalizeConfig({ fallbackChain: [{ provider: "alpha", model: "flash" }] });
	const scanner = createScanner({
		persistence: { async list() { return SNAPSHOTS; } },
		availability,
		repairer,
		getConfig: () => config,
		rootRouteOf: async () => null,
	});
	const result = await scanner.plan({ rootId: "root" });
	assert.ok(result.rows.every((row) => row.status === "unknown" || row.status === "inherited-unknown"));
	assert.equal(result.candidates.length, 0);
});