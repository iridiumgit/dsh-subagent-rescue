import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAudit, defaultAuditPath } from "../lib/audit.js";

test("writes one parseable JSON object per record", () => {
	const dir = mkdtempSync(join(tmpdir(), "rescue-audit-"));
	const path = join(dir, "nested", "audit.jsonl");
	try {
		const audit = createAudit({ path, clock: () => new Date("2026-01-02T03:04:05.000Z") });
		audit.write({ sessionId: "s1", mode: "persisted", ok: true });
		audit.write({ sessionId: "s2", mode: "dry-run", ok: true });
		const lines = readFileSync(path, "utf8").trim().split("\n");
		assert.equal(lines.length, 2);
		const first = JSON.parse(lines[0]);
		assert.equal(first.ts, "2026-01-02T03:04:05.000Z");
		assert.equal(first.sessionId, "s1");
		assert.equal(first.mode, "persisted");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("disabled auditing writes nothing", () => {
	const dir = mkdtempSync(join(tmpdir(), "rescue-audit-off-"));
	const path = join(dir, "audit.jsonl");
	try {
		const audit = createAudit({ enabled: false, path });
		audit.write({ sessionId: "s1" });
		assert.throws(() => readFileSync(path), /ENOENT/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an unwritable path warns instead of throwing", () => {
	const warnings = [];
	const audit = createAudit({ path: "/dev/null/nope/audit.jsonl", logger: { warn: (line) => warnings.push(line) } });
	assert.doesNotThrow(() => audit.write({ sessionId: "s1" }));
	assert.equal(warnings.length, 1);
});

test("the default path lives under ~/.dsh/logs", () => {
	assert.match(defaultAuditPath(), /\.dsh[\\/]logs[\\/]subagent-model-rescue[\\/]audit\.jsonl$/);
});