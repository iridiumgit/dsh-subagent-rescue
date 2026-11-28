// Append-only decision log. One JSON object per line.
//
// The audit log never carries conversation content: only the session identity,
// the route that was replaced, the route that replaced it, and why. A write
// failure is logged and ignored — auditing must never break a repair.

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export function defaultAuditPath() {
	return join(homedir(), ".dsh", "logs", "subagent-model-rescue", "audit.jsonl");
}

export function createAudit({ enabled = true, path = "", logger, clock = () => new Date() } = {}) {
	const target = typeof path === "string" && path.trim() !== "" ? path.trim() : defaultAuditPath();

	function write(record) {
		if (!enabled) return;
		try {
			mkdirSync(dirname(target), { recursive: true });
			appendFileSync(target, JSON.stringify({ ts: clock().toISOString(), ...record }) + "\n", "utf8");
		} catch (error) {
			logger?.warn?.("[subagent-model-rescue] audit write failed: " + (error?.message ?? String(error)));
		}
	}

	return { write, path: target };
}