import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCapacity } from "../lib/capacity.js";
import { createCleanup } from "../lib/cleanup.js";
import { createInventory } from "../lib/monitor.js";
import { normalizeConfig } from "../lib/normalize.js";

// ---------------------------------------------------------------- capacity

function settingsHarness({ value = 8, revision = 3, writable = true } = {}) {
	const calls = [];
	const settings = {
		describe: () => [{ ns: "subagent", value: { maxActiveSubagents: value }, revision, writable }],
		async update(ns, patch, expected) {
			calls.push({ ns, patch, expected });
			return { ns, value: patch, revision: revision + 1, writable };
		},
	};
	return { settings, calls };
}

test("capacity reads the official namespace", () => {
	const { settings } = settingsHarness();
	const capacity = createCapacity({ settings });
	assert.deepEqual(capacity.read(), { available: true, value: 8, revision: 3, writable: true });
});

test("capacity writes through settings.update", async () => {
	const { settings, calls } = settingsHarness();
	const capacity = createCapacity({ settings });
	const result = await capacity.write(16);
	assert.equal(result.ok, true);
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], { ns: "subagent", patch: { maxActiveSubagents: 16 }, expected: 3 });
});

test("capacity rejects invalid and read-only writes", async () => {
	const invalid = createCapacity({ settings: settingsHarness().settings });
	assert.equal((await invalid.write(0)).mode, "invalid");
	assert.equal((await invalid.write(999)).mode, "invalid");
	const readOnly = createCapacity({ settings: settingsHarness({ writable: false }).settings });
	assert.equal((await readOnly.write(16)).mode, "read-only");
});

test("capacity reports unavailable without the namespace", () => {
	const capacity = createCapacity({ settings: { describe: () => [] } });
	assert.equal(capacity.read().available, false);
});

// ---------------------------------------------------------------- cleanup

function cleanupHarness({ live = false, parent = true, children = [], location } = {}) {
	const calls = { drain: [], archive: [], unarchive: [], rm: [] };
	const header = { id: "child-1", parentSession: "root-1", delegationDepth: 1 };
	const sessions = { get: (id) => (live && id === "child-1" ? { header } : undefined) };
	const agents = { get: (id) => (parent && id === "root-1" ? { id: "root-1" } : undefined) };
	const subagents = {
		async drainChildren(parentAgent, ids) {
			calls.drain.push({ parent: parentAgent.id, ids });
		},
	};
	const workspaceRegistry = {
		async archiveSession(id, options) {
			calls.archive.push({ id, options });
		},
		async unarchiveSession(id) {
			calls.unarchive.push(id);
		},
	};
	const persistence = {
		async stat() {
			return { header, location: location === undefined ? undefined : { kind: "jsonl", path: location } };
		},
		async list() {
			return children.map((id) => ({ header: { id, parentSession: "child-1" } }));
		},
	};
	const cleanup = createCleanup({ subagents, agents, sessions, persistence, workspaceRegistry });
	return { cleanup, calls };
}

test("close releases a resident child through drainChildren", async () => {
	const { cleanup, calls } = cleanupHarness({ live: true });
	assert.deepEqual(await cleanup.close("child-1"), { ok: true, mode: "closed" });
	assert.deepEqual(calls.drain[0], { parent: "root-1", ids: ["child-1"] });
});

test("close is a no-op for a non-resident child", async () => {
	const { cleanup } = cleanupHarness({ live: false });
	assert.deepEqual(await cleanup.close("child-1"), { ok: true, mode: "not-resident" });
});

test("archive and unarchive go through the workspace registry", async () => {
	const { cleanup, calls } = cleanupHarness();
	assert.equal((await cleanup.archive("child-1")).mode, "archived");
	assert.equal((await cleanup.unarchive("child-1")).mode, "unarchived");
	assert.deepEqual(calls.archive[0], { id: "child-1", options: { stopActivity: true } });
});

test("delete requires confirm and refuses live or parented targets", async () => {
	const { cleanup } = cleanupHarness();
	assert.equal((await cleanup.remove("child-1", {})).mode, "needs-confirm");
	const live = cleanupHarness({ live: true }).cleanup;
	assert.equal((await live.remove("child-1", { confirm: true })).mode, "live");
	const withChildren = cleanupHarness({ children: ["grand-1"] }).cleanup;
	assert.equal((await withChildren.remove("child-1", { confirm: true })).mode, "has-children");
});

test("delete refuses a root session", async () => {
	const root = {
		async stat() {
			return { header: { id: "root-1" } };
		},
		async list() {
			return [];
		},
	};
	const cleanup = createCleanup({ persistence: root, workspaceRegistry: { archiveSession: async () => {}, unarchiveSession: async () => {} } });
	assert.equal((await cleanup.remove("root-1", { confirm: true })).mode, "not-subagent");
});

test("delete removes the artifact directory after the guards pass", async () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-delete-"));
	const artifact = join(dir, "session.v4.jsonl.zstd");
	writeFileSync(artifact, "x");
	const { cleanup, calls } = cleanupHarness({ location: artifact });
	const result = await cleanup.remove("child-1", { confirm: true });
	assert.equal(result.ok, true);
	assert.equal(result.mode, "deleted");
	assert.equal(existsSync(dir), false);
	assert.deepEqual(calls.unarchive, ["child-1"]);
	rmSync(dir, { recursive: true, force: true });
});

test("delete without a materialized location is refused", async () => {
	const { cleanup } = cleanupHarness({});
	assert.equal((await cleanup.remove("child-1", { confirm: true })).mode, "no-location");
});

// ---------------------------------------------------------------- inventory

test("inventory merges live descendants and cold stored children", async () => {
	const subagents = {
		async listDescendants() {
			return [
				{ kind: "child", id: "child-1", path: "reviewer", depth: 1, parentId: "root-1", hasChildren: true },
				{ kind: "diagnostic", id: "bad", reason: "corrupt" },
			];
		},
	};
	const sessions = { list: () => [{ header: { id: "root-1", isSeeded: false } }] };
	const persistence = {
		async list() {
			return [
				{ header: { id: "child-1", parentSession: "root-1" } },
				{ header: { id: "child-2", parentSession: "root-1", createdAt: 1 } },
				{ header: { id: "root-2", isSeeded: false } },
			];
		},
	};
	const inventory = createInventory({ subagents, sessions, persistence });
	const result = await inventory.list({});
	assert.equal(result.total, 2);
	assert.equal(result.live, 1);
	assert.equal(result.cold, 1);
	assert.equal(result.rows.find((row) => row.sessionId === "child-1").name, "reviewer");
	assert.equal(result.rows.find((row) => row.sessionId === "child-2").cold, true);
});
// ---------------------------------------------------------------- catalog filter

import { filterCatalogRows } from "../lib/catalog-filter.js";

test("catalog filter drops rows whose child session is gone", () => {
	const rows = [
		{ id: "alive", mode: "continuable" },
		{ id: "gone", mode: "continuable" },
	];
	const filtered = filterCatalogRows(rows, new Set(["gone"]));
	assert.deepEqual(filtered.map((row) => row.id), ["alive"]);
});

test("catalog filter keeps the original array when nothing matches", () => {
	const rows = [{ id: "alive" }];
	assert.equal(filterCatalogRows(rows, new Set(["other"])), rows);
	assert.equal(filterCatalogRows(rows, new Set()), rows);
});

test("catalog filter tolerates non-array input", () => {
	assert.equal(filterCatalogRows(undefined, new Set(["x"])), undefined);
	assert.equal(filterCatalogRows(null, new Set(["x"])), null);
});

// ---------------------------------------------------------------- query parsing

import { queryParam } from "../lib/http.js";

test("queryParam parses a relative URL without new URL()", () => {
	assert.equal(queryParam("/api/subagent-rescue/inventory?rootId=session-1", "rootId"), "session-1");
	assert.equal(queryParam("/api/x?a=1&models=1", "models"), "1");
	assert.equal(queryParam("/api/x", "rootId"), undefined);
	assert.equal(queryParam(undefined, "rootId"), undefined);
});

test("queryParam decodes and tolerates a bare flag", () => {
	assert.equal(queryParam("/api/x?rootId=session%2D1", "rootId"), "session-1");
	assert.equal(queryParam("/api/x?flag", "flag"), "");
});

// ------------------------------------------------------- route contract guard

import { readFileSync } from "node:fs";

test("every HTTP route declares path, methods and requestBody", () => {
	// HostConnectionFetch.register requires all three; a missing requestBody
	// makes the transport answer a bare HTTP 400 with no body, which the client
	// can only report as "non-JSON".
	const source = readFileSync(new URL("../lib/http.js", import.meta.url), "utf8");
	const blocks = [...source.matchAll(/path:\s*"(\/api\/[^"]+)"[\s\S]{0,400}?fetch:/g)];
	assert.ok(blocks.length >= 4, "expected at least 4 routes, found " + blocks.length);
	for (const block of blocks) {
		const chunk = block[0];
		assert.match(chunk, /methods:\s*\[/, block[1] + " must declare methods");
		assert.match(chunk, /requestBody:\s*"(buffered|streaming)"/, block[1] + " must declare requestBody");
	}
});

// ---------------------------------------------------------------- preset rescue

import { effectivePreset } from "../lib/routes.js";
import { createPresetRescue } from "../lib/preset.js";
import { buildTree } from "../lib/scan.js";

const HEADER = (id, extra = {}) => ({ header: { id, cwd: "/x", delegationDepth: extra.parent ? 1 : 0, ...extra } });

function presetHarness({ presets, events, target = "standard", repairRoots = true }) {
	const calls = [];
	const repairer = {
		async readEvents(id) {
			return { events: events[id] ?? [] };
		},
		async repairPreset(id, preset, options) {
			calls.push({ id, preset, dryRun: options?.dryRun });
			return { ok: true, mode: options?.dryRun ? "dry-run" : "persisted" };
		},
	};
	const registry = {
		async remoteExportList() {
			return { presets };
		},
	};
	const config = normalizeConfig({ presetTarget: target, presetRepairRoots: repairRoots });
	const rescue = createPresetRescue({ registry, repairer, getConfig: () => config });
	return { rescue, calls };
}

test("effectivePreset prefers the header and lets a later selection win", () => {
	assert.equal(effectivePreset([{ type: "session", data: { agentPreset: "a" } }]), "a");
	assert.equal(
		effectivePreset([
			{ type: "session", data: { agentPreset: "a" } },
			{ type: "agent-preset/selected", data: { agentPreset: "b" } },
		]),
		"b",
	);
	assert.equal(effectivePreset([]), null);
});

test("preset plan flags a preset that is not registered", async () => {
	const snapshots = [HEADER("r"), HEADER("s", { parent: "r", origin: "subagent" })];
	const events = {
		r: [{ type: "session", data: { agentPreset: "flash-lean-ptc-v3" } }],
		s: [{ type: "session", data: { agentPreset: "standard" } }],
	};
	const { rescue } = presetHarness({ presets: [{ id: "standard" }], events });
	const plan = await rescue.plan({ tree: buildTree(snapshots) });
	assert.equal(plan.stats.dead, 1);
	assert.equal(plan.stats.healthy, 1);
	assert.equal(plan.candidates[0].sessionId, "r");
	assert.equal(plan.candidates[0].target, "standard");
});

test("a declared-but-broken preset counts as dead, not healthy", async () => {
	const snapshots = [HEADER("r")];
	const events = { r: [{ type: "session", data: { agentPreset: "flash-lean-ptc-v3" } }] };
	const { rescue } = presetHarness({ presets: [{ id: "standard" }, { id: "flash-lean-ptc-v3", broken: "mount failed" }], events });
	const plan = await rescue.plan({ tree: buildTree(snapshots) });
	assert.equal(plan.stats.dead, 1);
	assert.match(plan.rows[0].reason, /failed to activate/);
});

test("main sessions are included only when repairRoots allows it", async () => {
	const snapshots = [HEADER("r"), HEADER("s", { parent: "r", origin: "subagent" })];
	const events = {
		r: [{ type: "session", data: { agentPreset: "gone" } }],
		s: [{ type: "session", data: { agentPreset: "gone" } }],
	};
	const on = await presetHarness({ presets: [{ id: "standard" }], events, repairRoots: true }).rescue.plan({ tree: buildTree(snapshots), includeRoots: true });
	assert.equal(on.stats.scanned, 2);
	const off = await presetHarness({ presets: [{ id: "standard" }], events, repairRoots: false }).rescue.plan({ tree: buildTree(snapshots), includeRoots: false });
	assert.equal(off.stats.scanned, 1);
	assert.equal(off.rows[0].sessionId, "s");
});

test("a missing registry reports unknown instead of rewriting everything", async () => {
	const snapshots = [HEADER("r")];
	const events = { r: [{ type: "session", data: { agentPreset: "x" } }] };
	const rescue = createPresetRescue({
		registry: { async remoteExportList() { throw new Error("down"); } },
		repairer: { async readEvents() { return { events: events.r }; } },
		getConfig: () => normalizeConfig({ presetTarget: "standard" }),
	});
	const plan = await rescue.plan({ tree: buildTree(snapshots) });
	assert.equal(plan.rosterMissing, true);
	assert.equal(plan.stats.dead, 0);
	assert.equal(plan.stats.unknown, 1);
});

test("preset apply writes the fallback and honours dryRun", async () => {
	const snapshots = [HEADER("r")];
	const events = { r: [{ type: "session", data: { agentPreset: "gone" } }] };
	const { rescue, calls } = presetHarness({ presets: [{ id: "standard" }], events });
	const plan = await rescue.plan({ tree: buildTree(snapshots) });
	await rescue.apply(plan, { dryRun: true });
	assert.deepEqual(calls[0], { id: "r", preset: "standard", dryRun: true });
	await rescue.apply(plan, { dryRun: false });
	assert.deepEqual(calls[1], { id: "r", preset: "standard", dryRun: false });
});

test("preset comes from the persistence header even when readEvents loses it", async () => {
	const snapshots = [{ header: { id: "r", cwd: "/x", delegationDepth: 0, agentPreset: "flash-lean-ptc-v3" } }];
	// readEvents returns NO header at all — the exact runtime symptom that made
	// 658 sessions look preset-less. The header on the snapshot must still win.
	const rescue = createPresetRescue({
		registry: { async remoteExportList() { return { presets: [{ id: "standard" }] }; } },
		repairer: { async readEvents() { return { events: [] }; }, async repairPreset() { return { ok: true }; } },
		getConfig: () => normalizeConfig({ presetTarget: "standard" }),
	});
	const plan = await rescue.plan({ tree: buildTree(snapshots) });
	assert.equal(plan.stats.noPreset, 0);
	assert.equal(plan.stats.dead, 1);
	assert.equal(plan.rows[0].preset, "flash-lean-ptc-v3");
	assert.equal(plan.candidates[0].target, "standard");
});

// ------------------------------------------------ root-scoped batch operations

test("cleanup.remove refuses a root session, so delete-descendants never touches it", async () => {
	const rootLike = {
		async stat() { return { header: { id: "root-1" } }; },
		async list() { return []; },
	};
	const cleanup = createCleanup({ persistence: rootLike, workspaceRegistry: { unarchiveSession: async () => {} } });
	const result = await cleanup.remove("root-1", { confirm: true });
	assert.equal(result.mode, "not-subagent");
	assert.equal(result.ok, false);
});

test("descendant walk collects multi-level children only", () => {
	const tree = buildTree([
		{ header: { id: "root", cwd: "/x", delegationDepth: 0 } },
		{ header: { id: "a", parentSession: "root", origin: "subagent" } },
		{ header: { id: "b", parentSession: "a", origin: "subagent" } },
		{ header: { id: "other", cwd: "/y", delegationDepth: 0 } },
	]);
	const ids = [];
	const walk = (parent) => {
		for (const snapshot of tree.byId.values()) {
			if (snapshot.header?.parentSession !== parent) continue;
			ids.push(snapshot.header.id);
			walk(snapshot.header.id);
		}
	};
	walk("root");
	assert.deepEqual(ids.sort(), ["a", "b"]);
	assert.equal(ids.includes("root"), false, "root itself is never included");
});
