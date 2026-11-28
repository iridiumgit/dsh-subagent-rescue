import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import { createTools, TOOL_CONFIG, TOOL_REPAIR, TOOL_STATUS } from "../lib/tools.js";

const PLAN = {
	stats: {
		stored: 3,
		scanned: 2,
		healthy: 1,
		invalid: 1,
		unknown: 0,
		unresolved: 0,
		unreadable: 0,
		candidates: 1,
		deferred: 0,
	},
	rows: [
		{ sessionId: "child-dead", parentSession: "root", route: "old/gone", routeObject: { provider: "old", model: "gone" }, status: "dead", reason: "provider-missing", own: true, target: { provider: "alpha", model: "flash" }, targetReason: "fallback-chain" },
		{ sessionId: "child-ok", parentSession: "root", route: "alpha/flash", routeObject: { provider: "alpha", model: "flash" }, status: "healthy", reason: "", own: true, target: null, targetReason: "" },
	],
	candidates: [
		{ sessionId: "child-dead", parentSession: "root", route: "old/gone", routeObject: { provider: "old", model: "gone" }, status: "dead", target: { provider: "alpha", model: "flash" }, targetReason: "fallback-chain" },
	],
	deferred: [],
};

function harness(configOverrides = {}) {
	const calls = { plan: 0, apply: 0, repair: [] };
	const scanner = {
		async plan(options) {
			calls.plan += 1;
			return PLAN;
		},
		async apply(plan, options) {
			calls.apply += 1;
			options?.onOutcome?.({
				...plan.candidates[0],
				outcome: { ok: true, mode: options.dryRun ? "dry-run" : "persisted", seq: 7 },
			});
			return { written: options.dryRun ? 0 : 1, noop: 0, dryRun: options.dryRun ? 1 : 0, failed: 0, skipped: 0, details: [{ ...plan.candidates[0], outcome: { ok: true, mode: options.dryRun ? "dry-run" : "persisted", seq: 7 } }] };
		},
	};
	const repairer = {
		async repairRoute(id, target, options) {
			calls.repair.push({ id, target, options });
			return { ok: true, mode: options?.dryRun ? "dry-run" : "persisted", seq: 1 };
		},
	};
	const outcomes = [];
	const tools = createTools({ scanner, repairer, getConfig: () => normalizeConfig(configOverrides), onOutcome: (detail, trigger) => outcomes.push({ detail, trigger }) });
	return { tools, calls, outcomes };
}

function byName(tools, name) {
	return tools.find((tool) => tool.name === name);
}

test("both tools are registered with the documented names", () => {
	const { tools } = harness();
	assert.deepEqual(tools.map((tool) => tool.name), [TOOL_STATUS, TOOL_REPAIR, TOOL_CONFIG]);
	assert.equal(typeof byName(tools, TOOL_STATUS).execute, "function");
	assert.equal(typeof byName(tools, TOOL_REPAIR).execute, "function");
});

test("status lists only unhealthy rows by default and stays read-only", async () => {
	const { tools, calls } = harness();
	const value = await byName(tools, TOOL_STATUS).execute({});
	assert.equal(calls.plan, 1);
	assert.equal(calls.apply, 0);
	assert.equal(value.rows.length, 1);
	assert.equal(value.rows[0].sessionId, "child-dead");
	assert.equal(value.rows[0].target, "alpha/flash");
	assert.match(value.rows[0].reason, /provider-missing/);
});

test("status can include healthy rows", async () => {
	const { tools } = harness();
	const value = await byName(tools, TOOL_STATUS).execute({ includeHealthy: true });
	assert.equal(value.rows.length, 2);
});

test("status truncates detail rows", async () => {
	const { tools } = harness();
	const value = await byName(tools, TOOL_STATUS).execute({ includeHealthy: true, limit: 1 });
	assert.equal(value.rows.length, 1);
	assert.equal(value.truncated, true);
});

test("repair defaults to a dry run", async () => {
	const { tools, calls } = harness();
	const value = await byName(tools, TOOL_REPAIR).execute({});
	assert.equal(value.dryRun, true);
	assert.equal(value.dryRunCount, 1);
	assert.equal(calls.apply, 1);
});

test("repair writes when dryRun:false and the global switch is off", async () => {
	const { tools, calls, outcomes } = harness();
	const value = await byName(tools, TOOL_REPAIR).execute({ dryRun: false });
	assert.equal(value.dryRun, false);
	assert.equal(value.written, 1);
	assert.equal(outcomes.length, 1);
	assert.equal(outcomes[0].trigger, "manual");
	assert.ok(calls.apply >= 1);
});

test("the global dryRun switch forces a dry run even when the call asks to write", async () => {
	const { tools } = harness({ dryRun: true });
	const value = await byName(tools, TOOL_REPAIR).execute({ dryRun: false });
	assert.equal(value.dryRun, true);
});

test("sessionIds plus target forces that route without planning", async () => {
	const { tools, calls } = harness();
	const value = await byName(tools, TOOL_REPAIR).execute({
		sessionIds: ["s-a", "s-b"],
		target: { provider: "alpha", model: "flash" },
		dryRun: false,
		reason: "manual-switch",
	});
	assert.equal(value.forced, true);
	assert.equal(calls.repair.length, 2);
	assert.deepEqual(calls.repair[0].target, { provider: "alpha", model: "flash" });
	assert.equal(calls.apply, 0);
	assert.equal(value.written, 2);
});

test("renderers produce human-readable text", async () => {
	const { tools } = harness();
	const status = await byName(tools, TOOL_STATUS).execute({});
	const statusText = byName(tools, TOOL_STATUS).output.render({}, status)[0].text;
	assert.match(statusText, /子代理模型状态/);
	assert.match(statusText, /child-dead/);

	const repair = await byName(tools, TOOL_REPAIR).execute({});
	const repairText = byName(tools, TOOL_REPAIR).output.render({}, repair)[0].text;
	assert.match(repairText, /演练完成/);
});