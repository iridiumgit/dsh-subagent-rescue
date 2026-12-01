import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import { createScanner } from "../lib/scan.js";

// A subagent with no recorded selection of its own inherits the parent's live
// route. That is correct while the inherited route is the one you want; it is
// wrong when the main session runs an expensive model and the subagents should
// stay on the cheap chain. `forceSubagentRoute` switches the criterion from
// "is the inherited route usable" to "is it in fallbackChain".

const snapshot = (id, parent) => ({
	header: { version: 4, id, createdAt: 0, isSeeded: true, parentSession: parent, origin: "subagent" },
});
const rootSnapshot = (id) => ({ header: { version: 4, id, createdAt: 0 } });
const header = (provider, model) => ({
	type: "request/header",
	seq: 0,
	time: 0,
	data: { header: { config: { provider, model } } },
});

// root runs an expensive model that is perfectly usable; child records nothing.
const SNAPSHOTS = [rootSnapshot("root"), snapshot("child", "root")];
const EVENTS = { root: [header("llmhub", "claude-opus-5-5")], child: [] };
const OK = (reason = "ok") => ({ status: "ok", reason, detail: "" });

function harness(config, statusByRoute) {
	const availability = {
		async probe(route) {
			return statusByRoute[route.provider + "/" + route.model] ?? OK();
		},
	};
	const repairer = {
		async readEvents(id) {
			return { events: EVENTS[id] ?? [], channel: "persisted" };
		},
		async repairRoute(id, target, options) {
			return { ok: true, mode: options?.dryRun ? "dry-run" : "persisted", seq: 1 };
		},
	};
	const persistence = { async list() { return SNAPSHOTS; } };
	const resolved = normalizeConfig({ fallbackChain: [{ provider: "alpha", model: "flash" }], ...config });
	const scanner = createScanner({ persistence, availability, repairer, getConfig: () => resolved, rootRouteOf: async () => null });
	return scanner;
}

const CHAIN = { "alpha/flash": OK() };

async function childRow(config, statusByRoute = CHAIN) {
	const scanner = harness(config, statusByRoute);
	const plan = await scanner.plan({ sessionIds: ["child"] });
	return plan.rows.find((row) => row.sessionId === "child");
}

test("by default a usable inherited route is left alone", async () => {
	const row = await childRow({});
	assert.equal(row.status, "inherited-ok", "a working parent route must not be rewritten");
	assert.equal(row.target, null);
	assert.match(row.route, /llmhub\/claude-opus-5-5 \(inherited\)/);
});

test("forcing the route pins the child off the parent's expensive model", async () => {
	const row = await childRow({ forceSubagentRoute: true });
	assert.equal(row.status, "inherited-needs-pin", "a usable but unwanted route must be pinned");
	assert.deepEqual(row.target, { provider: "alpha", model: "flash" });
});

test("forcing does not reshuffle a child that already sits on the chain head", async () => {
	// Same shape, but the parent runs the chain head itself: pinning to it is a
	// no-op, and the walk must start at the top rather than skip to entry #2.
	const snapshots = [rootSnapshot("root"), snapshot("child", "root")];
	const availability = { async probe() { return OK(); } };
	const repairer = {
		async readEvents(id) { return { events: id === "root" ? [header("alpha", "flash")] : [], channel: "persisted" }; },
		async repairRoute() { return { ok: true, mode: "noop", seq: 1 }; },
	};
	const config = normalizeConfig({
		forceSubagentRoute: true,
		fallbackChain: [{ provider: "alpha", model: "flash" }, { provider: "beta", model: "slow" }],
	});
	const scanner = createScanner({
		persistence: { async list() { return snapshots; } },
		availability,
		repairer,
		getConfig: () => config,
		rootRouteOf: async () => null,
	});
	const row = (await scanner.plan({ sessionIds: ["child"] })).rows[0];
	assert.deepEqual(row.target, { provider: "alpha", model: "flash" }, "must pin to the chain head, not the second entry");
});

test("forcing never invents a target when the chain is unusable", async () => {
	const row = await childRow({ forceSubagentRoute: true }, { "alpha/flash": { status: "invalid", reason: "model-rejected", detail: "" } });
	assert.equal(row.target, null, "no usable chain entry means no target");
	assert.match(row.status, /no-target/);
});

test("the policy is off unless explicitly enabled", () => {
	assert.equal(normalizeConfig({}).forceSubagentRoute, false);
	assert.equal(normalizeConfig({ forceSubagentRoute: true }).forceSubagentRoute, true);
	assert.equal(normalizeConfig({ forceSubagentRoute: "yes" }).forceSubagentRoute, false, "only a real boolean turns it on");
});
// The second half of force mode: a child that recorded its OWN selection can
// still be on a model the operator does not want subagents to use. DSH writes
// the parent route into the child at spawn time, so this — not the inherited
// case — is what actually happens in practice.
test("a child carrying its own off-chain selection is repinned in force mode", async () => {
	const availability = { async probe() { return OK(); } };
	const repairer = {
		async readEvents(id) {
			return {
				events: id === "child" ? [header("llmhub", "claude-opus-5-5")] : [header("llmhub", "claude-opus-5-5")],
				channel: "persisted",
			};
		},
		async repairRoute() { return { ok: true, mode: "persisted", seq: 9 }; },
	};
	const run = async (force) => {
		const config = normalizeConfig({ forceSubagentRoute: force, fallbackChain: [{ provider: "alpha", model: "flash" }] });
		const scanner = createScanner({
			persistence: { async list() { return SNAPSHOTS; } },
			availability,
			repairer,
			getConfig: () => config,
			rootRouteOf: async () => null,
		});
		return (await scanner.plan({ sessionIds: ["child"] })).rows[0];
	};

	const off = await run(false);
	assert.equal(off.status, "healthy", "an explicit selection must be respected when force mode is off");
	assert.equal(off.target, null);

	const on = await run(true);
	assert.equal(on.status, "off-chain", "an off-chain own selection must be pinned in force mode");
	assert.deepEqual(on.target, { provider: "alpha", model: "flash" });
});

test("a child already on a chain entry stays healthy in force mode", async () => {
	const availability = { async probe() { return OK(); } };
	const repairer = {
		async readEvents(id) { return { events: id === "child" ? [header("alpha", "flash")] : [], channel: "persisted" }; },
		async repairRoute() { return { ok: true, mode: "noop", seq: 1 }; },
	};
	const config = normalizeConfig({ forceSubagentRoute: true, fallbackChain: [{ provider: "alpha", model: "flash" }] });
	const scanner = createScanner({
		persistence: { async list() { return SNAPSHOTS; } },
		availability,
		repairer,
		getConfig: () => config,
		rootRouteOf: async () => null,
	});
	const row = (await scanner.plan({ sessionIds: ["child"] })).rows[0];
	assert.equal(row.status, "healthy");
	assert.equal(row.target, null);
});
