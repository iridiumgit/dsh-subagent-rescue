// Agent-facing tools.
//
// `subagent_model_status` is strictly read-only.
// `subagent_model_repair` defaults to a dry run; pass dryRun:false (and leave
// the global dryRun switch off) to actually append.

import { formatRoute } from "./routes.js";

export const TOOL_STATUS = "subagent_model_status";
export const TOOL_REPAIR = "subagent_model_repair";
export const TOOL_CONFIG = "subagent_model_config";

function clamp(value, fallback, min, max) {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function routeLabel(route) {
	return route === null || route === undefined ? null : formatRoute(route);
}

function rowView(row) {
	return {
		sessionId: row.sessionId,
		parentSession: row.parentSession ?? null,
		route: row.route ?? "(none)",
		status: row.status,
		reason: row.reason ?? "",
		own: row.own === true,
		target: routeLabel(row.target),
		targetReason: row.targetReason ?? "",
	};
}

function statusText(value) {
	const lines = [
		"子代理模型状态：存储会话 " + value.stored + "，扫描 " + value.scanned + "，健康 " + value.healthy + "，失效 " + value.invalid + "，未知 " + value.unknown + "，不可读 " + value.unreadable + "，可修 " + value.candidates + "（延后 " + value.deferred + "）",
	];
	for (const row of value.rows) {
		const target = row.target === null ? "" : "  → " + row.target;
		lines.push("- " + row.sessionId + "  " + row.route + "  [" + row.status + "] " + (row.reason === "" ? "" : "(" + row.reason + ")") + target);
	}
	if (value.truncated) lines.push("… 明细已截断，调大 limit 或缩小范围。");
	return lines.join("\n");
}

function repairText(value) {
	const lines = [
		(value.dryRun ? "演练" : "执行") + "完成：扫描 " + value.scanned + "，候选 " + value.candidates + "，写入 " + value.written + "，已是目标 " + value.noop + "，演练 " + value.dryRunCount + "，失败 " + value.failed + "，延后 " + value.skipped,
	];
	for (const row of value.details) {
		const to = row.to === null ? "" : " → " + row.to;
		lines.push("- " + row.sessionId + "  " + row.from + to + "  [" + row.mode + "] " + (row.ok ? "ok" : "FAILED: " + row.error));
	}
	if (value.details.length === 0) lines.push("没有需要修复的会话。");
	return lines.join("\n");
}

export function createTools({ scanner, repairer, getConfig, onOutcome, settings, entryId }) {
	const cfg = () => (typeof getConfig === "function" ? getConfig() : getConfig);
	const statusTool = {
		name: TOOL_STATUS,
		description:
			"List stored DSH subagent sessions with their effective model route and whether that route is still available. Read-only: never writes. " +
			"Use it before repairing to see which sessions are dead, and which ones cannot be judged because the provider probe timed out.",
		parameters: {
			type: "object",
			properties: {
				includeHealthy: { type: "boolean", description: "Also list sessions whose route is healthy. Default false." },
				limit: { type: "number", description: "Maximum detail rows, 1-200. Default 50." },
			},
			additionalProperties: false,
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: statusText(value) }],
		},
		async execute(args) {
			const includeHealthy = args?.includeHealthy === true;
			const limit = clamp(args?.limit, 50, 1, 200);
			const plan = await scanner.plan({});
			const all = includeHealthy ? plan.rows : plan.rows.filter((row) => row.status !== "healthy" && row.status !== "inherited-ok");
			const rows = all.slice(0, limit).map(rowView);
			return {
				...plan.stats,
				rows,
				truncated: all.length > rows.length,
				dryRunConfigured: cfg().dryRun,
				enabled: cfg().enabled,
				fallbackChain: cfg().fallbackChain.map((route) => formatRoute(route)),
			};
		},
	};

	const repairTool = {
		name: TOOL_REPAIR,
		description:
			"Repair DSH subagent sessions whose recorded model route is dead by appending one model/selection event. " +
			"Defaults to a dry run: it reports what it would write. Pass dryRun:false to write. " +
			"Pass sessionIds together with target to force a specific route on those sessions (manual switch). " +
			"Never rewrites request/header history, never creates subagents.",
		parameters: {
			type: "object",
			properties: {
				rootId: {
					type: "string",
					description:
						"Limit the sweep to one root session and all of its descendants (this is how you retarget every subagent of the conversation you are in). Combines with target to force that exact route on them.",
				},
				sessionIds: { type: "array", items: { type: "string" }, description: "Optional exact session ids. Omit to sweep every stored subagent session." },
				target: {
					type: "object",
					properties: {
						provider: { type: "string", minLength: 1 },
						model: { type: "string", minLength: 1 },
						reasoningEffort: { type: "string" },
					},
					required: ["provider", "model"],
					additionalProperties: false,
					description: "Force this route on sessionIds (manual switch). Requires sessionIds.",
				},
				dryRun: { type: "boolean", description: "Report only. Defaults to true; the global dryRun switch also forces a dry run." },
				reason: { type: "string", description: "Free-form reason recorded in the audit log." },
			},
			additionalProperties: false,
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => [{ type: "text", text: repairText(value) }],
		},
		async execute(args) {
			const sessionIds = Array.isArray(args?.sessionIds) ? args.sessionIds.filter((id) => typeof id === "string" && id !== "") : [];
			const target = args?.target;
			const requestedDryRun = args?.dryRun === undefined ? true : args.dryRun === true;
			const dryRun = requestedDryRun || cfg().dryRun;
			const trigger = typeof args?.reason === "string" && args.reason !== "" ? args.reason : "manual";
			const rootId = typeof args?.rootId === "string" && args.rootId !== "" ? args.rootId : "";

			// rootId + target: force that route on every descendant of one root.
			// This is the "change all subagents of THIS conversation" operation —
			// it writes even when the recorded route is still healthy, because the
			// caller asked for that exact route, not for a repair.
			if (rootId !== "" && target !== undefined && target !== null) {
				const scoped = await scanner.plan({ rootId });
				const ids = scoped.rows.map((row) => row.sessionId).filter((id) => id !== rootId);
				const details = [];
				for (const sessionId of ids) {
					const outcome = await repairer.repairRoute(sessionId, target, { dryRun });
					const detail = {
						sessionId,
						parentSession: null,
						routeObject: null,
						from: routeLabel(null),
						to: routeLabel(target),
						target,
						targetReason: "manual",
						status: "manual",
						outcome,
					};
					details.push(detail);
					try {
						onOutcome?.(detail, trigger);
					} catch {
						// Auditing must not break the tool.
					}
				}
				return {
					forced: true,
					scope: "root-descendants",
					rootId,
					dryRun,
					scanned: ids.length,
					candidates: ids.length,
					written: details.filter((detail) => detail.outcome.mode === "persisted" || detail.outcome.mode === "live").length,
					noop: details.filter((detail) => detail.outcome.mode === "noop").length,
					dryRunCount: details.filter((detail) => detail.outcome.mode === "dry-run").length,
					failed: details.filter((detail) => detail.outcome.ok === false).length,
					skipped: 0,
					details: details.map((detail) => ({
						sessionId: detail.sessionId,
						from: detail.from,
						to: detail.to,
						mode: detail.outcome.mode,
						ok: detail.outcome.ok !== false,
						error: detail.outcome.error ?? null,
					})),
				};
			}

			if (sessionIds.length > 0 && target !== undefined && target !== null) {
				const details = [];
				for (const sessionId of sessionIds) {
					const outcome = await repairer.repairRoute(sessionId, target, { dryRun });
					const detail = {
						sessionId,
						parentSession: null,
						routeObject: null,
						from: routeLabel(null),
						to: routeLabel(target),
						target,
						targetReason: "manual",
						status: "manual",
						outcome,
					};
					details.push(detail);
					try {
						onOutcome?.(detail, trigger);
					} catch {
						// Auditing must not break the tool.
					}
				}
				return {
					forced: true,
					dryRun,
					scanned: sessionIds.length,
					candidates: sessionIds.length,
					written: details.filter((detail) => detail.outcome.mode === "persisted" || detail.outcome.mode === "live").length,
					noop: details.filter((detail) => detail.outcome.mode === "noop").length,
					dryRunCount: details.filter((detail) => detail.outcome.mode === "dry-run").length,
					failed: details.filter((detail) => detail.outcome.ok === false).length,
					skipped: 0,
					details: details.map((detail) => ({
						sessionId: detail.sessionId,
						from: detail.from,
						to: detail.to,
						mode: detail.outcome.mode,
						ok: detail.outcome.ok !== false,
						error: detail.outcome.error ?? null,
					})),
				};
			}

			const plan = await scanner.plan({
				rootId: rootId !== "" ? rootId : undefined,
				sessionIds: sessionIds.length > 0 ? sessionIds : undefined,
			});
			const summary = await scanner.apply(plan, {
				dryRun,
				onOutcome: (detail) => onOutcome?.(detail, trigger),
			});
			return {
				forced: false,
				dryRun,
				scanned: plan.stats.scanned,
				candidates: plan.stats.candidates,
				written: summary.written,
				noop: summary.noop,
				dryRunCount: summary.dryRun,
				failed: summary.failed,
				skipped: summary.skipped,
				details: summary.details.map((detail) => ({
					sessionId: detail.sessionId,
					from: routeLabel(detail.routeObject) ?? detail.route,
					to: routeLabel(detail.target),
					mode: detail.outcome.mode,
					ok: detail.outcome.ok !== false,
					error: detail.outcome.error ?? null,
				})),
			};
		},
	};

	const configTool = {
		name: TOOL_CONFIG,
		description:
			"Read or update the subagent-model-rescue configuration without the Settings UI. " +
			"Call with no arguments to read the current effective configuration. " +
			"Pass fallbackChain to replace the ordered fallback list (empty array = follow the root session's current model), " +
			"or failureThreshold / failureWindowMinutes / autoSwitchOnFailure / dryRun to change one value. " +
			"The write goes through the Host settings service and takes effect immediately.",
		parameters: {
			type: "object",
			properties: {
				fallbackChain: {
					type: "array",
					items: {
						type: "object",
						properties: {
							provider: { type: "string", minLength: 1 },
							model: { type: "string", minLength: 1 },
							reasoningEffort: { type: "string" },
						},
						required: ["provider", "model"],
						additionalProperties: false,
					},
					description: "Ordered fallback list. Empty array means follow the root session's current model.",
				},
				failureThreshold: { type: "number", minimum: 1, maximum: 50, description: "Failures before switching. Default 5." },
				failureWindowMinutes: { type: "number", minimum: 1, maximum: 1440, description: "Rolling failure window in minutes. Default 30." },
				autoSwitchOnFailure: { type: "boolean", description: "Enable automatic switching on repeated failures." },
				dryRun: { type: "boolean", description: "When true, every automatic path only reports what it would write." },
			},
			additionalProperties: false,
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => {
				const chain = Array.isArray(value.config?.fallbackChain) && value.config.fallbackChain.length > 0
					? value.config.fallbackChain.map((route) => formatRoute(route)).join(" → ")
					: "跟随主会话当前模型";
				return [{ type: "text", text: (value.updated ? "已更新 " + value.updated.join("/") + "。" : "") + "当前切换列表：" + chain + "；阈值 " + value.config?.failureThreshold + "；演练 " + (value.config?.dryRun ? "开" : "关") }];
			},
		},
		async execute(args) {
			const current = cfg();
			const patch = {};
			if (Array.isArray(args?.fallbackChain)) {
				patch.fallbackChain = args.fallbackChain
					.filter((entry) => entry !== null && typeof entry === "object")
					.map((entry) => {
						const route = { provider: String(entry.provider ?? "").trim(), model: String(entry.model ?? "").trim() };
						const effort = typeof entry.reasoningEffort === "string" ? entry.reasoningEffort.trim() : "";
						if (effort !== "") route.reasoningEffort = effort;
						return route;
					})
					.filter((route) => route.provider !== "" && route.model !== "");
			}
			if (typeof args?.failureThreshold === "number") patch.failureThreshold = args.failureThreshold;
			if (typeof args?.failureWindowMinutes === "number") patch.failureWindowMinutes = args.failureWindowMinutes;
			if (typeof args?.autoSwitchOnFailure === "boolean") patch.autoSwitchOnFailure = args.autoSwitchOnFailure;
			if (typeof args?.dryRun === "boolean") patch.dryRun = args.dryRun;
			if (args?.fallbackChain === undefined && args?.failureThreshold === undefined && args?.failureWindowMinutes === undefined && args?.autoSwitchOnFailure === undefined && args?.dryRun === undefined) {
				return { ok: true, config: current };
			}
			if (settings === undefined || settings === null || typeof entryId !== "string" || entryId === "") {
				throw new Error("settings service or plugin entry id is not available");
			}
			const view = await settings.update(entryId, patch);
			return { ok: true, updated: Object.keys(patch), config: cfg(), revision: view?.revision };
		},
	};

	return [statusTool, repairTool, configTool];
}