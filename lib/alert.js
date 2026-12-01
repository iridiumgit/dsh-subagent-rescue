// Failure advice injected into the prompt, modelled on the reuse advisor.
//
// A rescue that only repairs silently leaves the lead blind: a teammate's route
// dies, the lead retries the same role, the child fails again, and nobody learns
// that a repair tool exists. This module keeps the recent invalid-route events
// and renders one short paragraph telling the main session what broke and which
// call fixes it.
//
// Two rules keep it from becoming noise:
//   - nothing is rendered when there is no recent failure;
//   - events expire after a short window, because a stale warning is worse than
//     no warning (the same rule the reuse advisor follows).

const WINDOW_MS = 15 * 60_000;
const MAX_LISTED = 4;

function messageOf(error) {
	if (error === null || error === undefined) return "";
	if (typeof error === "string") return error;
	return typeof error.message === "string" ? error.message : String(error);
}

function keyOf(route) {
	if (route === null || route === undefined) return "(unknown)";
	return String(route.provider ?? "?") + "/" + String(route.model ?? "?");
}

export function createRescueAlert({ getConfig, logger, now = Date.now }) {
	const events = new Map();
	let cached = "";
	let cachedAt = 0;

	const cfg = () => (typeof getConfig === "function" ? getConfig() : getConfig);

	function enabled() {
		const config = cfg();
		return config?.enabled !== false;
	}

	function prune(at) {
		for (const [id, event] of events) {
			if (at - event.at > WINDOW_MS) events.delete(id);
		}
	}

	/**
	 * Record one invalid-route observation for a subagent.
	 * `repaired` distinguishes "we switched it" from "we could not".
	 * `root` marks the main session, which is only recorded for a failure that
	 * cannot heal (an exhausted quota or an unusable credential).
	 */
	function note({ sessionId, route, parentSession = null, repaired, target = null, detail = "", root = false }) {
		if (typeof sessionId !== "string" || sessionId === "") return;
		const at = now();
		events.set(sessionId, {
			at,
			route,
			parentSession,
			repaired: repaired === true,
			target,
			detail: messageOf(detail),
			root: root === true,
		});
		cachedAt = 0;
	}

	function clear() {
		events.clear();
		cachedAt = 0;
	}

	function render(rows) {
		if (rows.length === 0) return "";
		// Group by route so three failing members on one dead model read as one line.
		const byRoute = new Map();
		for (const row of rows) {
			const key = keyOf(row.route);
			const bucket = byRoute.get(key);
			if (bucket === undefined) {
				byRoute.set(key, {
					route: row.route,
					count: 1,
					repaired: row.repaired,
					target: row.target,
					detail: row.detail,
					root: row.root === true,
				});
			} else {
				bucket.count += 1;
				bucket.repaired = bucket.repaired || row.repaired;
				bucket.target = bucket.target ?? row.target;
				bucket.detail = bucket.detail || row.detail;
				bucket.root = bucket.root || row.root === true;
			}
		}

		const lines = [];
		lines.push("## 子代理自救 · 检测到失效模型路由");
		lines.push("");
		lines.push(
			"最近 " +
				Math.round(WINDOW_MS / 60_000) +
				" 分钟内有会话的模型路由不可用（provider 不再提供该模型、provider 已不存在、额度耗尽或凭证失效）：",
		);
		lines.push("");
		let shown = 0;
		for (const [key, bucket] of byRoute) {
			if (shown >= MAX_LISTED) {
				lines.push("- 另有 " + (byRoute.size - shown) + " 条失效路由未列出");
				break;
			}
			shown += 1;
			const tail = bucket.repaired ? " → 已自动切到 " + keyOf(bucket.target) : " → 无可用备用路由，尚未修复";
			// A root session is worth naming: the reader is that session.
			const who =
				bucket.root === true
					? bucket.count > 1
						? bucket.count + " 个会话（含主会话）"
						: "主会话"
					: bucket.count + " 个子代理";
			lines.push("- `" + key + "`（" + who + "）" + tail);
			if (bucket.detail !== "") lines.push("  - 报错：" + bucket.detail.slice(0, 160));
		}
		lines.push("");
		lines.push("**修复方法**（务必先修，再重试同一角色，否则会再失败一次）：");
		lines.push("- 工具 `subagent_model_repair`：传 `rootId` 可批量改写该主会话下全部子代理；不传则全量扫描；传 `target: { provider, model }` 指定目标，省略则按 `fallbackChain` 第一个可用项。");
		lines.push("- 只看不改先传 `dryRun: true`。");
		lines.push("- 若失效来自 **Team 预设成员**（例如 reviewer），会话级修复只改已存在的子代理，下一次 spawn 仍会用预设里的死路由；请在 `cordis.patch.yml` 的 `agent-team-presets.teams[].members[]` 里改 `provider`/`model`，或用面板「修复清理」。");
		return lines.join("\n");
	}

	function text() {
		if (!enabled()) return "";
		const at = now();
		prune(at);
		if (events.size === 0) {
			cached = "";
			return "";
		}
		// Re-render at most once per second: the prompt is assembled on every step.
		if (cachedAt !== 0 && at - cachedAt < 1000) return cached;
		cached = render([...events.values()]);
		cachedAt = at;
		return cached;
	}

	return { note, text, clear, size: () => events.size };
}

export { WINDOW_MS };