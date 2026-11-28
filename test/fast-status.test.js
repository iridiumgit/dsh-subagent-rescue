import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import { createFastStatus } from "../lib/fast-status.js";

const snapshot = (id, extra = {}) => ({
	header: { version: 4, id, createdAt: 0, ...extra },
});

// Wire view from the cache layer: { lastUsed, next } where next = pending ?? lastUsed.
const projection = (route) => ({ values: { modelSelection: route ? { lastUsed: route, next: route } : null } });

function harness({ snapshots, projections = {}, events = {}, statusByRoute = {}, config = {} } = {}) {
	const readEventsCalls = [];
	const availability = {
		async probe(route) {
			return statusByRoute[route.provider + "/" + route.model] ?? { status: "unknown" };
		},
	};
	const repairer = {
		async readEvents(id) {
			readEventsCalls.push(id);
			return { events: events[id] ?? [] };
		},
	};
	const persistence = { async list() { return snapshots ?? []; } };
	const projectionsSvc = {
		async cachedSnapshot(header, keys) {
			if (!keys.includes("modelSelection")) return null;
			return projections[header.id] ?? null;
		},
	};
	return {
		fastStatus: createFastStatus({
			persistence,
			projections: projectionsSvc,
			availability,
			repairer,
			getConfig: () => normalizeConfig(config),
			rootRouteOf: async () => null,
		}),
		readEventsCalls,
	};
}

const AB = { provider: "alpha", model: "beta" };

test("projection hits: readEvents called 0 times, fast=true, fallbackCount=0", async () => {
	const { fastStatus, readEventsCalls } = harness({
		snapshots: [snapshot("a"), snapshot("b"), snapshot("c")],
		projections: { a: projection(AB), b: projection(AB), c: projection(AB) },
		statusByRoute: { "alpha/beta": { status: "ok" } },
	});
	const result = await fastStatus.status();
	assert.equal(readEventsCalls.length, 0, "投影命中路径必须 0 次 readEvents");
	assert.equal(result.fast, true);
	assert.equal(result.fallbackCount, 0);
	assert.equal(result.scanned, 3);
});

test("one hit + one miss: readEvents called once, fallbackCount=1", async () => {
	const { fastStatus, readEventsCalls } = harness({
		snapshots: [snapshot("hit"), snapshot("miss")],
		projections: { hit: projection(AB) },
		events: { miss: [{ type: "model/selection", data: AB }] },
		statusByRoute: { "alpha/beta": { status: "ok" } },
	});
	const result = await fastStatus.status();
	assert.equal(readEventsCalls.length, 1);
	assert.deepEqual(readEventsCalls, ["miss"]);
	assert.equal(result.fallbackCount, 1);
	assert.equal(result.fast, true);
});

test("dead/invalid, unknown, healthy: dead=1, byRoute only dead, structure intact", async () => {
	const { fastStatus } = harness({
		snapshots: [snapshot("dead"), snapshot("unknown"), snapshot("healthy")],
		projections: {
			dead: projection({ provider: "gone", model: "old" }),
			unknown: projection({ provider: "alpha", model: "timeout" }),
			healthy: projection(AB),
		},
		statusByRoute: {
			"gone/old": { status: "invalid", reason: "provider-missing" },
			"alpha/timeout": { status: "unknown" },
			"alpha/beta": { status: "ok" },
		},
		config: { fallbackChain: [{ provider: "alpha", model: "beta" }] },
	});
	const result = await fastStatus.status();
	assert.equal(result.scanned, 3);
	assert.equal(result.dead, 1);
	assert.deepEqual(result.byRoute, { "gone/old": 1 });
	assert.equal(typeof result.repairable, "number");
	assert.equal(typeof result.deferred, "number");
	assert.equal(result.fast, true);
});

test("maxRepairsPerRun splits candidates into repairable/deferred", async () => {
	const dead = { provider: "gone", model: "old" };
	const { fastStatus } = harness({
		snapshots: [snapshot("a"), snapshot("b"), snapshot("c")],
		projections: { a: projection(dead), b: projection(dead), c: projection(dead) },
		statusByRoute: {
			"gone/old": { status: "invalid", reason: "provider-missing" },
			"alpha/beta": { status: "ok" },
		},
		config: { maxRepairsPerRun: 1, fallbackChain: [{ provider: "alpha", model: "beta" }] },
	});
	const result = await fastStatus.status();
	assert.equal(result.dead, 3);
	assert.equal(result.repairable, 1);
	assert.equal(result.deferred, 2);
	assert.deepEqual(result.byRoute, { "gone/old": 3 });
});
