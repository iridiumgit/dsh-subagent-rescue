// Lifecycle tools: inventory, close, archive, delete, capacity.
//
// `subagent_inventory` is read-only. `subagent_close` releases a resident
// child without deleting anything. `subagent_delete` is permanent and requires
// confirm:true plus a non-live, childless subagent.

export const TOOL_INVENTORY = "subagent_inventory";
export const TOOL_CLOSE = "subagent_close";
export const TOOL_ARCHIVE = "subagent_archive";
export const TOOL_UNARCHIVE = "subagent_unarchive";
export const TOOL_DELETE = "subagent_delete";
export const TOOL_CAPACITY = "subagent_capacity";
export const TOOL_PRESET = "subagent_preset_status";

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

function outcome(value) {
	if (value?.ok === true) return "ok (" + value.mode + ")";
	return "FAILED (" + value?.mode + ")" + (value?.error ? ": " + value.error : "");
}

export function createOpsTools({ inventory, cleanup, capacity, presetRescue, persistence, repairer, getConfig }) {
	const cfgOf = () => (typeof getConfig === "function" ? getConfig() : getConfig);
	const persistenceOf = () => (typeof persistence === "function" ? persistence() : persistence);
	const cfg = cfgOf;
	const repairerRef = repairer;
	const denied = (mode, reason) => ({ ok: false, mode, error: reason });
	const inventoryTool = {
		name: TOOL_INVENTORY,
		description:
			"List subagents across the live tree and stored (cold) sessions: name, id, parent, depth, live state, and optionally the recorded model route. Read-only; never activates or changes an Agent.",
		parameters: {
			type: "object",
			properties: {
				rootId: { type: "string", description: "Optional root session id. Omit to scan every live root." },
				includeCold: { type: "boolean", description: "Also list stored children that are not live. Default true." },
				includeModel: { type: "boolean", description: "Read each child's recorded model route (slower). Default false." },
				limit: { type: "number", description: "Maximum rows, 1-500. Default 100." },
			},
			additionalProperties: false,
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => {
				const lines = ["子代理清单：共 " + value.total + "（live " + value.live + " / cold " + value.cold + "）"];
				for (const row of value.rows) {
					lines.push(
						"- " + row.name + "  " + row.sessionId + "  depth " + row.depth + "  " + (row.live ? "live" : "cold") + (row.route ? "  " + row.route : "") + (row.hasChildren ? "  +children" : ""),
					);
				}
				if (value.truncated) lines.push("… 明细已截断，调大 limit。");
				return [{ type: "text", text: lines.join("\n") }];
			},
		},
		async execute(args) {
			return await inventory.list({
				rootId: typeof args?.rootId === "string" ? args.rootId : undefined,
				includeCold: args?.includeCold !== false,
				includeModel: args?.includeModel === true,
				limit: Number.isFinite(args?.limit) ? args.limit : 100,
			});
		},
	};

	const closeTool = {
		name: TOOL_CLOSE,
		description:
			"Release one resident continuable subagent (stops holding its AgentHandle and frees its slot). Does not delete its session; it can be resumed later. A non-resident target is an accepted no-op.",
		parameters: {
			type: "object",
			properties: { sessionId: { type: "string", minLength: 1, description: "The child session id." } },
			required: ["sessionId"],
			additionalProperties: false,
		},
		output: { schema: { type: "object" }, render: (_a, v) => [{ type: "text", text: "close: " + outcome(v) }] },
		async execute(args) {
			if (cfg().cleanupEnabled === false || cfg().allowClose === false) return denied("disabled", "cleanup.close is disabled by settings");
			try {
				return await cleanup.close(String(args?.sessionId ?? ""));
			} catch (error) {
				return { ok: false, mode: "exception", error: messageOf(error) };
			}
		},
	};

	const archiveTool = {
		name: TOOL_ARCHIVE,
		description: "Archive one subagent: stops its activity and hides its session. Reversible with subagent_unarchive; the session data is retained.",
		parameters: {
			type: "object",
			properties: { sessionId: { type: "string", minLength: 1 } },
			required: ["sessionId"],
			additionalProperties: false,
		},
		output: { schema: { type: "object" }, render: (_a, v) => [{ type: "text", text: "archive: " + outcome(v) }] },
		async execute(args) {
			if (cfg().cleanupEnabled === false || cfg().allowArchive === false) return denied("disabled", "cleanup.archive is disabled by settings");
			try {
				return await cleanup.archive(String(args?.sessionId ?? ""));
			} catch (error) {
				return { ok: false, mode: "exception", error: messageOf(error) };
			}
		},
	};

	const unarchiveTool = {
		name: TOOL_UNARCHIVE,
		description: "Undo subagent_archive for one session id.",
		parameters: {
			type: "object",
			properties: { sessionId: { type: "string", minLength: 1 } },
			required: ["sessionId"],
			additionalProperties: false,
		},
		output: { schema: { type: "object" }, render: (_a, v) => [{ type: "text", text: "unarchive: " + outcome(v) }] },
		async execute(args) {
			if (cfg().cleanupEnabled === false || cfg().allowArchive === false) return denied("disabled", "cleanup.archive is disabled by settings");
			try {
				return await cleanup.unarchive(String(args?.sessionId ?? ""));
			} catch (error) {
				return { ok: false, mode: "exception", error: messageOf(error) };
			}
		},
	};

	const deleteTool = {
		name: TOOL_DELETE,
		description:
			"PERMANENTLY delete one subagent's session directory. Requires confirm:true. Refused for root sessions, live/resident children, and children that still have descendants. Attachments and workspace records are not cleaned.",
		parameters: {
			type: "object",
			properties: {
				sessionId: { type: "string", minLength: 1 },
				confirm: { type: "boolean", description: "Must be true; deletion is irreversible." },
			},
			required: ["sessionId", "confirm"],
			additionalProperties: false,
		},
		output: { schema: { type: "object" }, render: (_a, v) => [{ type: "text", text: "delete: " + outcome(v) + (v?.path ? " → " + v.path : "") }] },
		async execute(args) {
			if (cfg().cleanupEnabled === false || cfg().allowDelete !== true) return denied("disabled", "cleanup.delete is disabled by settings");
			try {
				return await cleanup.remove(String(args?.sessionId ?? ""), { confirm: args?.confirm === true });
			} catch (error) {
				return { ok: false, mode: "exception", error: messageOf(error) };
			}
		},
	};

	const capacityTool = {
		name: TOOL_CAPACITY,
		description:
			"Read or set the official subagent capacity `subagent.maxActiveSubagents` (1-256, default 8). This bounds live + materializing children per subagent tree; root consumes no slot. Omit the argument to read.",
		parameters: {
			type: "object",
			properties: { maxActiveSubagents: { type: "number", minimum: 1, maximum: 256, description: "New capacity. Omit to read." } },
			additionalProperties: false,
		},
		output: {
			schema: { type: "object" },
			render: (_a, v) =>
				[{ type: "text", text: v?.available === false ? "容量设置不可用：" + (v?.error ?? "namespace missing") : "maxActiveSubagents = " + v.value + "（revision " + v.revision + "，" + (v.writable ? "可写" : "只读") + "）" + (v.mode === "written" ? "，已写入" : "") }],
		},
		async execute(args) {
			if (typeof args?.maxActiveSubagents === "number") {
				if (cfg().capacityEnabled === false) return denied("disabled", "capacity writes are disabled by settings");
				const result = await capacity.write(args.maxActiveSubagents);
				return { ...result, ...(result.ok ? capacity.read() : {}) };
			}
			return capacity.read();
		},
	};

	const presetTool = {
		name: TOOL_PRESET,
		description:
			"List sessions whose recorded agent preset is no longer registered (or failed to activate), and optionally rewrite them to a fallback preset. A dead preset blocks a session from starting, for main sessions and subagents alike. Read-only unless repair:true.",
		parameters: {
			type: "object",
			properties: {
				rootId: { type: "string", description: "Limit to one root session and its descendants." },
				target: { type: "string", description: "Fallback preset id. Defaults to the configured presetTarget." },
				includeRoots: { type: "boolean", description: "Also judge main sessions. Default true." },
				repair: { type: "boolean", description: "Write the fallback preset. Default false (report only)." },
				dryRun: { type: "boolean", description: "With repair:true, report what would be written." },
				limit: { type: "number", description: "Maximum sessions to repair in this call." },
			},
			additionalProperties: false,
		},
		output: {
			schema: { type: "object" },
			render: (_args, value) => {
				if (value?.available === false) return [{ type: "text", text: "Agent 预设自救不可用：" + (value.error ?? "registry missing") }];
				const lines = [
					"Agent 预设自救：扫描 " + value.scanned + " · 健康 " + value.healthy + " · 失效 " + value.dead + " · 可修 " + value.repairable,
				];
				const other = [
					value.noPreset ? "无预设 " + value.noPreset : "",
					value.unreadable ? "不可读 " + value.unreadable : "",
					value.unknown ? "未知 " + value.unknown : "",
				].filter((part) => part !== "");
				if (other.length > 0) lines.push("其他：" + other.join(" · "));
				if (value.rosterMissing) lines.push("⚠ preset registry 未挂载，无法判定。");
				if (value.diagnostic) lines.push("诊断：" + JSON.stringify(value.diagnostic));
				for (const [preset, count] of Object.entries(value.byPreset ?? {})) lines.push("- " + preset + "  " + count + " 个");
				if (value.repair !== undefined) {
					lines.push(
						(value.dryRun ? "演练：" : "修复：") + "写入 " + value.repair.written + " · 已是目标 " + value.repair.noop + " · 失败 " + value.repair.failed + " · 延后 " + value.repair.skipped,
					);
				}
				return [{ type: "text", text: lines.join("\n") }];
			},
		},
		async execute(args) {
			if (presetRescue === undefined || presetRescue === null) return { available: false, error: "preset rescue is not mounted" };
			const settings = cfgOf();
			if (settings.presetRescueEnabled === false) return { available: false, error: "preset rescue is disabled by settings" };
			const { buildTree } = await import("./scan.js");
			const service = persistenceOf();
			const snapshots = service === null || service === undefined || typeof service.list !== "function" ? [] : await service.list();
			const tree = buildTree(snapshots ?? []);
			const includeRoots = args?.includeRoots !== false && settings.presetRepairRoots !== false;
			const plan = await presetRescue.plan({
				tree,
				rootId: typeof args?.rootId === "string" ? args.rootId : undefined,
				includeRoots,
				target: typeof args?.target === "string" ? args.target : undefined,
				limit: Number.isFinite(args?.limit) ? args.limit : undefined,
			});
			const byPreset = {};
			for (const row of plan.rows) {
				if (row.status !== "dead") continue;
				const key = String(row.preset ?? "(none)");
				byPreset[key] = (byPreset[key] ?? 0) + 1;
			}
			const base = { ...plan.stats, byPreset, rosterMissing: plan.rosterMissing };
			// Diagnostic: one sampled row shows exactly what the plugin read, so a
			// "no preset" verdict can be traced to the event stream instead of
			// guessed at.
			const sampleRow = plan.rows.find((row) => row.preset === null) ?? plan.rows[0];
			if (sampleRow !== undefined) {
				try {
					const { events } = await repairerRef.readEvents(sampleRow.sessionId);
					const first = events?.[0];
					base.diagnostic = {
						sessionId: sampleRow.sessionId,
						status: sampleRow.status,
						eventCount: Array.isArray(events) ? events.length : -1,
						firstType: first?.type ?? null,
						firstDataKeys: first?.data !== null && typeof first?.data === "object" ? Object.keys(first.data).slice(0, 12) : null,
						firstPreset: first?.data?.agentPreset ?? null,
					};
				} catch (error) {
					base.diagnostic = { sessionId: sampleRow.sessionId, error: String(error?.message ?? error) };
				}
			}
			if (args?.repair !== true) return base;
			const applied = await presetRescue.apply(plan, { dryRun: args?.dryRun === true || settings.dryRun === true });
			return { ...base, repair: { written: applied.written, noop: applied.noop, failed: applied.failed, skipped: applied.skipped }, dryRun: applied.dryRun };
		},
	};

	return [inventoryTool, closeTool, archiveTool, unarchiveTool, deleteTool, capacityTool, presetTool];
}