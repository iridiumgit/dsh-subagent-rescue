import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import { createOpsTools } from "../lib/ops-tools.js";

function harness(overrides = {}) {
	const calls = { close: 0, archive: 0, unarchive: 0, remove: 0, write: 0 };
	const cleanup = {
		async close(id) {
			calls.close += 1;
			return { ok: true, mode: "closed" };
		},
		async archive(id) {
			calls.archive += 1;
			return { ok: true, mode: "archived" };
		},
		async unarchive(id) {
			calls.unarchive += 1;
			return { ok: true, mode: "unarchived" };
		},
		async remove(id, options) {
			calls.remove += 1;
			return { ok: true, mode: options.confirm ? "deleted" : "needs-confirm" };
		},
	};
	const capacity = {
		read: () => ({ available: true, value: 8, revision: 1, writable: true }),
		async write(next) {
			calls.write += 1;
			return { ok: true, mode: "written", value: next, revision: 2 };
		},
	};
	const inventory = { async list() { return { total: 0, live: 0, cold: 0, rows: [], truncated: false }; } };
	const config = normalizeConfig(overrides);
	const tools = createOpsTools({ inventory, cleanup, capacity, getConfig: () => config });
	const byName = (name) => tools.find((tool) => tool.name === name);
	return { byName, calls };
}

test("close is refused when cleanup or allowClose is off", async () => {
	const off = harness({ cleanupEnabled: false });
	const value = await off.byName("subagent_close").execute({ sessionId: "s1" });
	assert.equal(value.mode, "disabled");
	assert.equal(off.calls.close, 0);

	const allowOff = harness({ allowClose: false });
	const value2 = await allowOff.byName("subagent_close").execute({ sessionId: "s1" });
	assert.equal(value2.mode, "disabled");
	assert.equal(allowOff.calls.close, 0);
});

test("close runs when both switches allow it", async () => {
	const { byName, calls } = harness();
	const value = await byName("subagent_close").execute({ sessionId: "s1" });
	assert.equal(value.mode, "closed");
	assert.equal(calls.close, 1);
});

test("archive and unarchive share the allowArchive gate", async () => {
	const off = harness({ allowArchive: false });
	assert.equal((await off.byName("subagent_archive").execute({ sessionId: "s1" })).mode, "disabled");
	assert.equal((await off.byName("subagent_unarchive").execute({ sessionId: "s1" })).mode, "disabled");
	assert.equal(off.calls.archive, 0);
	assert.equal(off.calls.unarchive, 0);
});

test("delete is refused by default and only runs with allowDelete", async () => {
	const off = harness();
	assert.equal((await off.byName("subagent_delete").execute({ sessionId: "s1", confirm: true })).mode, "disabled");
	assert.equal(off.calls.remove, 0);

	const on = harness({ allowDelete: true });
	const value = await on.byName("subagent_delete").execute({ sessionId: "s1", confirm: true });
	assert.equal(value.mode, "deleted");
	assert.equal(on.calls.remove, 1);
});

test("capacity writes are refused when capacityEnabled is off but reads still work", async () => {
	const off = harness({ capacityEnabled: false });
	const denied = await off.byName("subagent_capacity").execute({ maxActiveSubagents: 16 });
	assert.equal(denied.mode, "disabled");
	assert.equal(off.calls.write, 0);
	const read = await off.byName("subagent_capacity").execute({});
	assert.equal(read.value, 8);
});

test("inventory is always available", async () => {
	const off = harness({ cleanupEnabled: false, capacityEnabled: false, rescueEnabled: false, reuseEnabled: false });
	const value = await off.byName("subagent_inventory").execute({});
	assert.equal(value.total, 0);
});