// Client half: seven settings tabs for 子代理自救.
//
// Data:
//   remote.settings.describe()      -> our namespace + the `subagent` capacity namespace
//   remote.session.modelCatalog()   -> configured provider/model groups
//   remote.session.list()           -> fast, projection-cached session rows:
//                                      sessionId / parentSessionId / running /
//                                      projections.values.title (the displayed name)
//   /api/subagent-rescue/*          -> Host-only ops (status, repair, close/archive/delete)
//
// Remote methods answer with { ok, value } or { ok:false, error }; every call
// goes through unwrap().

window.__ModuleLoader__.load({
	id: "dsh-subagent-model-rescue",
	factory(require) {
		const React = require("react");
		const h = React.createElement;
		const { useEffect, useState } = React;

		const NS_HINT = "subagent-model-rescue";
		const TABS = [
			["overview", "概览"],
			["rescue", "模型自救"],
			["preset", "预设自救"],
			["reuse", "复用督促"],
			["cleanup", "清理与容量"],
			["monitor", "监控"],
			["advanced", "高级"],
		];

		// Always a root-relative path. DSH serves the client and its routes from
		// the same origin, and relative paths work in every engine we run in
		// (dsh-tide-theme does the same). Composing an absolute URL from
		// window.location.origin is the fragile option: a WKWebView whose origin
		// is opaque yields "null" and the request URL becomes unparseable.
		function apiUrl(path) {
			return path;
		}

		/** Read one JSON response, reporting the real cause when the body is not JSON. */
		async function readJson(response) {
			const text = await response.text();
			let body;
			try {
				body = JSON.parse(text);
			} catch {
				const head = text.trim().slice(0, 120).replace(/\s+/g, " ");
				throw new Error("HTTP " + response.status + " returned non-JSON: " + head);
			}
			return body;
		}

		function describeError(error) {
			if (error === null || error === undefined) return "unknown error";
			if (typeof error === "string") return error;
			const name = typeof error.name === "string" ? error.name + ": " : "";
			return name + (error.message ?? String(error));
		}

		function unwrap(response) {
			if (response !== null && typeof response === "object" && "ok" in response) {
				if (response.ok === false) throw new Error(response.error?.message ?? "request failed");
				return response.value;
			}
			return response;
		}

		function routeLabel(route) {
			if (route === null || route === undefined) return "";
			return route.provider + " / " + route.model + (route.reasoningEffort ? " · " + route.reasoningEffort : "");
		}

		function shortId(id) {
			return typeof id === "string" && id.length > 12 ? id.slice(0, 12) + "…" : String(id ?? "");
		}

		const S = {
			card: { display: "flex", flexDirection: "column", gap: 18, padding: "8px 0 32px", color: "inherit", maxWidth: 860 },
			tabBar: { display: "flex", flexWrap: "wrap", gap: 4, borderBottom: "1px solid rgba(127,127,127,0.25)", paddingBottom: 2 },
			tab: { padding: "8px 14px", borderRadius: "9px 9px 0 0", border: "1px solid transparent", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 13, opacity: 0.72 },
			tabActive: { padding: "8px 14px", borderRadius: "9px 9px 0 0", border: "1px solid rgba(127,127,127,0.3)", borderBottom: "1px solid transparent", background: "rgba(127,127,127,0.1)", color: "inherit", cursor: "pointer", fontSize: 13, opacity: 1 },
			section: { display: "flex", flexDirection: "column", gap: 10 },
			row: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
			label: { fontSize: 13, opacity: 0.72, margin: 0 },
			value: { fontSize: 15, margin: 0, lineHeight: 1.6 },
			hint: { fontSize: 12, opacity: 0.6, margin: 0, lineHeight: 1.6 },
			input: { width: 96, padding: "7px 10px", borderRadius: 9, border: "1px solid rgba(127,127,127,0.35)", background: "rgba(127,127,127,0.06)", color: "inherit", fontSize: 13 },
			wide: { flex: "1 1 260px", minWidth: 220, padding: "8px 10px", borderRadius: 9, border: "1px solid rgba(127,127,127,0.35)", background: "rgba(127,127,127,0.06)", color: "inherit", fontSize: 13 },
			button: { padding: "7px 14px", borderRadius: 9, border: "1px solid rgba(127,127,127,0.4)", background: "rgba(127,127,127,0.1)", color: "inherit", cursor: "pointer", fontSize: 13 },
			small: { padding: "4px 9px", borderRadius: 8, border: "1px solid rgba(127,127,127,0.3)", background: "transparent", color: "inherit", cursor: "pointer", fontSize: 12 },
			list: { display: "flex", flexDirection: "column", gap: 8 },
			item: { display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", border: "1px solid rgba(127,127,127,0.28)", borderRadius: 10, background: "rgba(127,127,127,0.05)" },
			index: { width: 20, fontSize: 12, opacity: 0.55, textAlign: "right" },
			mono: { flex: 1, fontSize: 13, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" },
			stats: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 },
			stat: { padding: 12, border: "1px solid rgba(127,127,127,0.25)", borderRadius: 10, background: "rgba(127,127,127,0.04)" },
			statValue: { fontSize: 22, margin: "2px 0 0" },
			panel: { display: "flex", flexDirection: "column", gap: 12, padding: 14, border: "1px solid rgba(127,127,127,0.22)", borderRadius: 12, background: "rgba(127,127,127,0.03)" },
			panelHead: { display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" },
			panelTitle: { fontSize: 14, fontWeight: 600 },
			statLabel: { fontSize: 12, opacity: 0.6, margin: 0 },
			routeList: { display: "flex", flexDirection: "column", gap: 4 },
			routeRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "5px 9px", borderRadius: 8, background: "rgba(127,127,127,0.07)" },
			routeText: { fontSize: 12, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			routeCount: { fontSize: 12, opacity: 0.7, fontVariantNumeric: "tabular-nums", flexShrink: 0 },
			primary: { padding: "7px 14px", borderRadius: 9, border: "1px solid rgba(96,165,250,0.55)", background: "rgba(96,165,250,0.16)", color: "inherit", cursor: "pointer", fontSize: 13 },
			message: { fontSize: 12, opacity: 0.8, margin: 0, lineHeight: 1.6 },
			tableWrap: { overflowX: "auto" },
			tr: { borderBottom: "1px solid rgba(127,127,127,0.12)" },
			name: { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			code: { fontSize: 12, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", opacity: 0.75, whiteSpace: "nowrap" },
			thRight: { textAlign: "right", padding: "8px 10px", borderBottom: "1px solid rgba(127,127,127,0.3)", opacity: 0.7, fontWeight: 500, whiteSpace: "nowrap" },
			tdRight: { padding: "8px 10px", borderBottom: "1px solid rgba(127,127,127,0.15)", textAlign: "right", whiteSpace: "nowrap" },
			badgeLive: { fontSize: 11, padding: "1px 7px", borderRadius: 999, background: "rgba(74,222,128,0.18)", color: "rgb(74,222,128)" },
			badgeCold: { fontSize: 11, padding: "1px 7px", borderRadius: 999, background: "rgba(127,127,127,0.18)", opacity: 0.8 },
			table: { width: "100%", borderCollapse: "collapse", fontSize: 13, tableLayout: "fixed" },
			th: { textAlign: "left", padding: "8px 10px", borderBottom: "1px solid rgba(127,127,127,0.3)", opacity: 0.7, fontWeight: 500 },
			td: { padding: "8px 10px", borderBottom: "1px solid rgba(127,127,127,0.15)" },
			disabled: { opacity: 0.45, pointerEvents: "none" },
		};

		function Toggle({ checked, onChange, label, hint }) {
			return h(
				"label",
				{ style: { ...S.row, cursor: "pointer", alignItems: "flex-start" } },
				h("input", { type: "checkbox", checked, onChange: (event) => onChange(event.target.checked) }),
				h("span", { style: { display: "flex", flexDirection: "column", gap: 2 } }, h("span", { style: { fontSize: 13 } }, label), hint ? h("span", { style: S.hint }, hint) : null),
			);
		}

		function NumberField({ label, value, min, max, onChange, suffix }) {
			return h(
				"label",
				{ style: S.row },
				h("span", { style: S.label }, label),
				h("input", { type: "number", style: S.input, min, max, value, onChange: (event) => onChange(Number(event.target.value) || min) }),
				suffix ? h("span", { style: S.hint }, suffix) : null,
			);
		}

		function RescueSection(props) {
			const remote = props.remote;
			const [status, setStatus] = useState("loading");
			const [ns, setNs] = useState(null);
			const [tab, setTab] = useState("overview");
			const [message, setMessage] = useState("");
			const [saving, setSaving] = useState(false);

			const [enabled, setEnabled] = useState(true);
			const [rescueEnabled, setRescueEnabled] = useState(true);
			const [autoRepairOnSessionOpen, setAutoRepairOnSessionOpen] = useState(true);
			const [repairOnStartup, setRepairOnStartup] = useState(true);
			const [startupDelaySeconds, setStartupDelaySeconds] = useState(8);
			const [autoSwitchOnFailure, setAutoSwitchOnFailure] = useState(true);
			const [failureThreshold, setFailureThreshold] = useState(5);
			const [failureWindowMinutes, setFailureWindowMinutes] = useState(30);
			const [dryRun, setDryRun] = useState(false);
			const [chain, setChain] = useState([]);
			const [pick, setPick] = useState("");

			const [reuseEnabled, setReuseEnabled] = useState(true);
			const [reusePolicy, setReusePolicy] = useState("hint");
			const [reuseMaxListed, setReuseMaxListed] = useState(6);
			const [reuseCacheSeconds, setReuseCacheSeconds] = useState(60);

			const [cleanupEnabled, setCleanupEnabled] = useState(true);
			const [allowClose, setAllowClose] = useState(true);
			const [allowArchive, setAllowArchive] = useState(true);
			const [allowDelete, setAllowDelete] = useState(false);
			const [capacityEnabled, setCapacityEnabled] = useState(true);
			const [capacity, setCapacity] = useState(8);
			const [capacityRevision, setCapacityRevision] = useState(null);

			const [repairSelectionPolicy, setRepairSelectionPolicy] = useState(false);
			const [scope, setScope] = useState("subagents");
			const [repairRootSessions, setRepairRootSessions] = useState(false);
			const [pinInheritedChildren, setPinInheritedChildren] = useState(true);
			const [maxRepairsPerRun, setMaxRepairsPerRun] = useState(50);
			const [capabilityTimeoutMs, setCapabilityTimeoutMs] = useState(3000);
			const [cacheTtlSeconds, setCacheTtlSeconds] = useState(60);
			const [auditLog, setAuditLog] = useState(true);
			const [auditPath, setAuditPath] = useState("");

			const [groups, setGroups] = useState([]);
			const [invRows, setInvRows] = useState([]);
			const [invRoot, setInvRoot] = useState("");
			const [invLoading, setInvLoading] = useState(false);
			const [invMessage, setInvMessage] = useState("");
			const [selected, setSelected] = useState({});
			const [deadStatus, setDeadStatus] = useState(null);
			const [presetStatus, setPresetStatus] = useState(null);
			const [presetMessage, setPresetMessage] = useState("");
			const [presetBusy, setPresetBusy] = useState(false);
			const [presetRescueEnabled, setPresetRescueEnabled] = useState(true);
			const [presetTarget, setPresetTarget] = useState("");
			const [presetRepairRoots, setPresetRepairRoots] = useState(true);
			const [presetOptions, setPresetOptions] = useState([]);
			const [deadMessage, setDeadMessage] = useState("");
			const [repairing, setRepairing] = useState(false);

			useEffect(() => {
				let cancelled = false;
				(async () => {
					try {
						const view = unwrap(await remote.settings.describe());
						const found = (view?.namespaces ?? []).find((row) => typeof row?.ns === "string" && row.ns.includes(NS_HINT));
						if (cancelled) return;
						if (found === undefined) {
							setStatus("missing");
							return;
						}
						setNs(found);
						const v = found.value ?? {};
						setEnabled(v.enabled !== false);
						setRescueEnabled(v.rescueEnabled !== false);
						setAutoRepairOnSessionOpen(v.autoRepairOnSessionOpen !== false);
						setRepairOnStartup(v.repairOnStartup !== false);
						setStartupDelaySeconds(v.startupDelaySeconds ?? 8);
						setAutoSwitchOnFailure(v.autoSwitchOnFailure !== false);
						setFailureThreshold(v.failureThreshold ?? 5);
						setFailureWindowMinutes(v.failureWindowMinutes ?? 30);
						setDryRun(v.dryRun === true);
						setChain(Array.isArray(v.fallbackChain) ? v.fallbackChain : []);
						setPresetRescueEnabled(v.presetRescueEnabled !== false);
						setPresetTarget(v.presetTarget ?? "");
						setPresetRepairRoots(v.presetRepairRoots !== false);
						setReuseEnabled(v.reuseEnabled !== false);
						setReusePolicy(v.reusePolicy === "deny" ? "deny" : "hint");
						setReuseMaxListed(v.reuseMaxListed ?? 6);
						setReuseCacheSeconds(v.reuseCacheSeconds ?? 60);
						setCleanupEnabled(v.cleanupEnabled !== false);
						setAllowClose(v.allowClose !== false);
						setAllowArchive(v.allowArchive !== false);
						setAllowDelete(v.allowDelete === true);
						setCapacityEnabled(v.capacityEnabled !== false);
						setRepairSelectionPolicy(v.repairSelectionPolicy === true);
						setScope(v.scope === "all-sessions" ? "all-sessions" : "subagents");
						setRepairRootSessions(v.repairRootSessions === true);
						setPinInheritedChildren(v.pinInheritedChildren !== false);
						setMaxRepairsPerRun(v.maxRepairsPerRun ?? 50);
						setCapabilityTimeoutMs(v.capabilityTimeoutMs ?? 3000);
						setCacheTtlSeconds(v.cacheTtlSeconds ?? 60);
						setAuditLog(v.auditLog !== false);
						setAuditPath(v.auditPath ?? "");

						const subagentNs = (view?.namespaces ?? []).find((row) => row?.ns === "subagent");
						if (subagentNs !== undefined) {
							setCapacity(subagentNs.value?.maxActiveSubagents ?? 8);
							setCapacityRevision(subagentNs.revision ?? null);
						}
						try {
							const catalog = unwrap(await remote.session.modelCatalog());
							if (!cancelled) setGroups(Array.isArray(catalog?.groups) ? catalog.groups : []);
						} catch {
							if (!cancelled) setGroups([]);
						}
						if (!cancelled) {
							setStatus("ready");
							setTimeout(() => {
								void loadInventory("");
								void loadDeadStatus();
								void loadPresetStatus();
							}, 0);
						}
					} catch (error) {
						if (!cancelled) {
							setStatus("error");
							setMessage(String(error?.message ?? error));
						}
					}
				})();
				return () => {
					cancelled = true;
				};
			}, [remote]);

			const subagents = invRows;
			const liveCount = subagents.filter((row) => row.live === true).length;

			// Read sessions through `remote.session.list()` instead of the Host
			// inventory route: it answers from the in-memory projection cache
			// (zero per-session I/O) and carries the session title in
			// `projections.values.title`. This is exactly how the archive-manager
			// settings page gets fast, named rows. The Host action route is still
			// used for close/archive/delete — only the LIST moved client-side.
			async function loadInventory(rootId) {
				setInvLoading(true);
				setInvMessage("");
				try {
					// The RPC variant requires one business argument (an empty
					// SessionListRequest) plus an optional AbortSignal. Calling it
					// with zero arguments throws "expected 1 business argument(s)".
					const listed = unwrap(await remote.session.list({}));
					const items = Array.isArray(listed?.items)
						? listed.items
						: Array.isArray(listed)
							? listed
							: [];
					const byId = new Map(items.map((row) => [row.sessionId, row]));

					// Depth = distance to the nearest ancestor not in the table.
					// `visited` guards against a malformed parent cycle.
					const depthCache = new Map();
					function depthOf(id) {
						if (depthCache.has(id)) return depthCache.get(id);
						let depth = 0;
						const seen = new Set([id]);
						let cur = byId.get(id);
						while (cur !== undefined && typeof cur.parentSessionId === "string" && cur.parentSessionId !== "") {
							if (seen.has(cur.parentSessionId)) break;
							seen.add(cur.parentSessionId);
							depth += 1;
							const parent = byId.get(cur.parentSessionId);
							if (parent === undefined) break;
							if (depthCache.has(parent.sessionId)) {
								depth += depthCache.get(parent.sessionId);
								break;
							}
							cur = parent;
						}
						depthCache.set(id, depth);
						return depth;
					}

					// An in-tree row is itself the root or has the root among its ancestors.
					function underRoot(id) {
						if (!rootId) return true;
						const seen = new Set();
						let cur = byId.get(id);
						while (cur !== undefined) {
							if (cur.sessionId === rootId) return true;
							if (seen.has(cur.sessionId)) return false;
							seen.add(cur.sessionId);
							if (typeof cur.parentSessionId !== "string" || cur.parentSessionId === "") return false;
							cur = byId.get(cur.parentSessionId);
						}
						return id === rootId;
					}

					const rows = items.filter((row) => underRoot(row.sessionId)).map((row) => {
						const title = row.projections?.values?.title;
						return {
							sessionId: row.sessionId,
							name: typeof title === "string" && title !== "" ? title : "(未命名)",
							parentSession: typeof row.parentSessionId === "string" && row.parentSessionId !== "" ? row.parentSessionId : null,
							live: row.running === true || row.agentAvailable === true,
							depth: depthOf(row.sessionId),
							updatedAt: row.updatedAt ?? null,
							cwd: row.cwd ?? null,
						};
					});
					rows.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || String(a.name).localeCompare(String(b.name)));
					setInvRows(rows);
					setSelected({});
				} catch (error) {
					setInvMessage("读取失败：" + describeError(error));
				} finally {
					setInvLoading(false);
				}
			}

			async function loadDeadStatus() {
				setDeadMessage("");
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/status"));
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "status failed");
					setDeadStatus(data.value);
				} catch (error) {
					setDeadMessage("读取失败：" + describeError(error));
				}
			}

			async function runRepair(dryRun) {
				setRepairing(true);
				setDeadMessage(dryRun ? "演练中…" : "修复中…");
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/repair"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ dryRun }),
					});
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "repair failed");
					const v = data.value;
					setDeadMessage(
						(dryRun ? "演练完成：" : "修复完成：") + "写入 " + v.written + " · 跳过 " + v.noop + " · 失败 " + v.failed + " · 延后 " + v.skipped,
					);
					await loadDeadStatus();
				} catch (error) {
					setDeadMessage("修复失败：" + describeError(error));
				} finally {
					setRepairing(false);
				}
			}

			async function loadPresetStatus() {
				setPresetMessage("");
				try {
					const response = await fetch("/api/subagent-rescue/preset-status");
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "preset status failed");
					setPresetStatus(data.value);
				} catch (error) {
					setPresetMessage("读取失败：" + describeError(error));
				}
			}

			async function runPresetRepair(dryRun) {
				setPresetBusy(true);
				setPresetMessage(dryRun ? "演练中…" : "修复中…");
				try {
					const response = await fetch("/api/subagent-rescue/preset-repair", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ dryRun, target: presetTarget }),
					});
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "preset repair failed");
					const v = data.value;
					setPresetMessage(
						(dryRun ? "演练完成：" : "修复完成：") + "写入 " + v.written + " · 跳过 " + v.noop + " · 失败 " + v.failed + " · 延后 " + v.skipped,
					);
					await loadPresetStatus();
				} catch (error) {
					setPresetMessage("修复失败：" + describeError(error));
				} finally {
					setPresetBusy(false);
				}
			}

			async function act(action, sessionId, confirm) {
				const response = await fetch(apiUrl("/api/subagent-rescue/action"), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ action, sessionId, confirm }),
				});
				const data = await readJson(response);
				if (data?.ok !== true) throw new Error(data?.error ?? "action failed");
				return data.value;
			}

			function addPicked() {
				if (pick === "") return;
				let parsed;
				try {
					parsed = JSON.parse(pick);
				} catch {
					return;
				}
				const [provider, model] = parsed;
				if (chain.some((route) => route.provider === provider && route.model === model)) {
					setMessage("已在列表中");
					return;
				}
				setChain((current) => [...current, { provider, model }]);
				setPick("");
				setMessage("");
			}

			function move(index, delta) {
				setChain((current) => {
					const next = [...current];
					const target = index + delta;
					if (target < 0 || target >= next.length) return current;
					const [item] = next.splice(index, 1);
					next.splice(target, 0, item);
					return next;
				});
			}

			function removeAt(index) {
				setChain((current) => current.filter((_, position) => position !== index));
			}

			async function save() {
				if (ns === null || saving) return;
				setSaving(true);
				setMessage("");
				try {
					const next = unwrap(
						await remote.settings.update(
							ns.ns,
							{
								enabled,
								rescueEnabled,
								autoRepairOnSessionOpen,
								repairOnStartup,
								startupDelaySeconds,
								autoSwitchOnFailure,
								failureThreshold,
								failureWindowMinutes,
								dryRun,
								fallbackChain: chain,
								presetRescueEnabled,
								presetTarget,
								presetRepairRoots,
								reuseEnabled,
								reusePolicy,
								reuseMaxListed,
								reuseCacheSeconds,
								cleanupEnabled,
								allowClose,
								allowArchive,
								allowDelete,
								capacityEnabled,
								repairSelectionPolicy,
								scope,
								repairRootSessions,
								pinInheritedChildren,
								maxRepairsPerRun,
								capabilityTimeoutMs,
								cacheTtlSeconds,
								auditLog,
								auditPath,
							},
							ns.revision,
						),
					);
					if (next !== null && typeof next === "object") setNs(next);
					setMessage("已保存，立即生效");
				} catch (error) {
					setMessage("保存失败：" + String(error?.message ?? error));
				} finally {
					setSaving(false);
				}
			}

			async function saveCapacity() {
				setMessage("");
				try {
					const next = unwrap(
						await remote.settings.update("subagent", { maxActiveSubagents: capacity }, capacityRevision ?? undefined),
					);
					if (next !== null && typeof next === "object") {
						setCapacityRevision(next.revision ?? capacityRevision);
						setCapacity(next.value?.maxActiveSubagents ?? capacity);
					}
					setMessage("并发上限已保存");
				} catch (error) {
					setMessage("保存失败：" + String(error?.message ?? error));
				}
			}

			function tabBar() {
				return h(
					"div",
					{ style: S.tabBar },
					TABS.map(([id, label]) =>
						h("button", { key: id, type: "button", style: tab === id ? S.tabActive : S.tab, onClick: () => setTab(id) }, label),
					),
				);
			}

			function statusLine() {
				return h("div", { style: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" } },
					h("span", { style: { fontSize: 13, opacity: 0.8 } }, message),
					h("span", { style: S.hint }, tab === "monitor" ? "监控为只读；释放/归档/删除请用对应工具。" : "改动即时生效，无需重启插件。"),
				);
			}

			function renderOverview() {
				return h(
					"div",
					{ style: S.section },
					h("div", { style: S.stats },
						h("div", { style: S.stat }, h("p", { style: S.label }, "子代理"), h("p", { style: S.statValue }, String(subagents.length)), h("p", { style: S.hint }, "live " + liveCount + " / cold " + (subagents.length - liveCount))),
						h("div", { style: S.stat }, h("p", { style: S.label }, "并发上限"), h("p", { style: S.statValue }, String(capacity)), h("p", { style: S.hint }, capacityEnabled ? "可调整" : "只读")),
						h("div", { style: S.stat }, h("p", { style: S.label }, "模型自救"), h("p", { style: S.statValue }, rescueEnabled ? "开" : "关"), h("p", { style: S.hint }, dryRun ? "演练模式" : "正常")),
						h("div", { style: S.stat }, h("p", { style: S.label }, "复用督促"), h("p", { style: S.statValue }, reuseEnabled ? (reusePolicy === "deny" ? "拒绝新建" : "只提示") : "关"), h("p", { style: S.hint }, "清单 " + reuseMaxListed + " 个")),
					),
					h("div", { style: S.section },
						h("p", { style: S.label }, "插件总开关"),
						h(Toggle, { checked: enabled, onChange: setEnabled, label: "启用子代理自救", hint: "关闭后所有自动行为停止；监控与只读清单仍可用。" }),
					),
					h("div", { style: S.section },
						h("p", { style: S.label }, "快捷"),
						h("p", { style: S.hint }, "扫描/修复/清单/释放/归档/删除都在对话工具里：subagent_model_status、subagent_model_repair、subagent_inventory、subagent_close、subagent_archive、subagent_delete。"),
					),
					statusLine(),
				);
			}

			function renderRescue() {
				const options = [];
				for (const group of groups) {
					const models = Array.isArray(group.models) ? group.models : [];
					if (models.length === 0) continue;
					options.push(
						h("optgroup", { key: group.id, label: group.name + "（" + group.id + "）" },
							models.map((model) => h("option", { key: group.id + "::" + model.id, value: JSON.stringify([group.id, model.id]) }, model.name + " — " + model.id)),
						),
					);
				}
				const disabled = !rescueEnabled ? S.disabled : undefined;
				return h(
					"div",
					{ style: S.section },
					h(Toggle, { checked: rescueEnabled, onChange: setRescueEnabled, label: "启用模型自救", hint: "关闭后自动修复与失败切换停止；手动扫描/修复仍可用。" }),
					h("div", { style: { ...S.section, ...(disabled ?? {}) } },
						h(Toggle, { checked: autoRepairOnSessionOpen, onChange: setAutoRepairOnSessionOpen, label: "打开主会话时自动修复其后代" }),
						h(Toggle, { checked: repairOnStartup, onChange: setRepairOnStartup, label: "启动时全量修复" }),
						h(NumberField, { label: "启动延迟", value: startupDelaySeconds, min: 0, max: 120, onChange: setStartupDelaySeconds, suffix: "秒" }),
						h(Toggle, { checked: autoSwitchOnFailure, onChange: setAutoSwitchOnFailure, label: "请求连续失败后自动切换" }),
						h(NumberField, { label: "失败阈值", value: failureThreshold, min: 1, max: 50, onChange: setFailureThreshold, suffix: "次" }),
						h(NumberField, { label: "统计窗口", value: failureWindowMinutes, min: 1, max: 1440, onChange: setFailureWindowMinutes, suffix: "分钟" }),
						h(Toggle, { checked: dryRun, onChange: setDryRun, label: "演练模式", hint: "只记录准备写什么，不改写任何会话。" }),
					),
					h("div", { style: S.section },
						h("p", { style: S.label }, "切换列表（按顺序尝试；空 = 跟随主会话当前模型）"),
						h("div", { style: S.list },
							chain.length === 0 ? h("p", { style: S.hint }, "还没有添加任何模型。") : chain.map((route, index) =>
								h("div", { key: route.provider + "::" + route.model, style: S.item },
									h("span", { style: S.index }, String(index + 1)),
									h("span", { style: S.mono }, routeLabel(route)),
									h("span", { style: { display: "flex", gap: 6 } },
										h("button", { type: "button", style: S.small, onClick: () => move(index, -1) }, "↑"),
										h("button", { type: "button", style: S.small, onClick: () => move(index, 1) }, "↓"),
										h("button", { type: "button", style: S.small, onClick: () => removeAt(index) }, "移除"),
									),
								),
							),
						),
						h("div", { style: S.row },
							h("select", { style: S.wide, value: pick, onChange: (event) => setPick(event.target.value) },
								h("option", { value: "" }, groups.length === 0 ? "没有已配置的模型" : "选择要添加的模型…"),
								options,
							),
							h("button", { type: "button", style: S.button, onClick: addPicked, disabled: pick === "" }, "添加"),
						),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			function renderReuse() {
				const preview = subagents.slice(0, reuseMaxListed);
				const disabled = !reuseEnabled ? S.disabled : undefined;
				return h(
					"div",
					{ style: S.section },
					h(Toggle, { checked: reuseEnabled, onChange: setReuseEnabled, label: "启用复用督促", hint: "每步注入可复用子代理清单，提示模型优先 send_message。" }),
					h("div", { style: { ...S.section, ...(disabled ?? {}) } },
						h("div", { style: S.row },
							h("span", { style: S.label }, "策略"),
							h("select", { style: S.input, value: reusePolicy, onChange: (event) => setReusePolicy(event.target.value) },
								h("option", { value: "hint" }, "只提示"),
								h("option", { value: "deny" }, "有可复用时拒绝新建"),
							),
						),
						h(NumberField, { label: "清单最多", value: reuseMaxListed, min: 1, max: 20, onChange: setReuseMaxListed, suffix: "个" }),
						h(NumberField, { label: "缓存", value: reuseCacheSeconds, min: 5, max: 600, onChange: setReuseCacheSeconds, suffix: "秒" }),
					),
					h("div", { style: S.section },
						h("p", { style: S.label }, "当前可复用（预览）"),
						preview.length === 0 ? h("p", { style: S.hint }, "当前没有可复用的子代理。") : preview.map((row) =>
							h("div", { key: row.sessionId, style: S.item },
								h("span", { style: S.mono }, shortId(row.sessionId) + "  ·  " + (row.parentSessionId ? "父 " + shortId(row.parentSessionId) : "root")),
								h("span", { style: S.hint }, row.live ? "live" : "cold"),
							),
						),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			function renderCleanup() {
				const disabled = !cleanupEnabled ? S.disabled : undefined;
				const selectedIds = Object.keys(selected).filter((id) => selected[id]);
				const allSelected = invRows.length > 0 && selectedIds.length === invRows.length;
				const toggle = (id, on) => setSelected((cur) => ({ ...cur, [id]: on }));
				const toggleAll = (on) => {
					const next = {};
					for (const row of invRows) next[row.sessionId] = on;
					setSelected(next);
				};
				async function bulk(action) {
					const ids = selectedIds;
					if (ids.length === 0) {
						setInvMessage("先勾选子代理。");
						return;
					}
					if (action === "delete" && !window.confirm("永久删除 " + ids.length + " 个子代理会话？不可恢复。")) return;
					setInvMessage("执行中…");
					let ok = 0;
					const errors = [];
					for (const id of ids) {
						try {
							await act(action, id, action === "delete" ? true : undefined);
							ok += 1;
						} catch (error) {
							errors.push(String(error?.message ?? error));
						}
					}
					setInvMessage("完成：" + ok + " 成功" + (errors.length ? "，" + errors.length + " 失败（" + errors[0] + "）" : ""));
					await loadInventory(invRoot.trim());
				}
				return h(
					"div",
					{ style: S.section },
					h(Toggle, { checked: cleanupEnabled, onChange: setCleanupEnabled, label: "启用清理", hint: "关闭后 close / archive / delete 全部拒绝。" }),
					h("div", { style: { ...S.section, ...(disabled ?? {}) } },
						h(Toggle, { checked: allowClose, onChange: setAllowClose, label: "允许释放驻留（close）", hint: "释放 AgentHandle，不删数据。" }),
						h(Toggle, { checked: allowArchive, onChange: setAllowArchive, label: "允许归档（archive / unarchive）" }),
						h(Toggle, { checked: allowDelete, onChange: setAllowDelete, label: "允许永久删除（delete）", hint: "默认关闭；打开后删除仍需确认。" }),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "批量清理"), h("span", { style: S.hint }, "按父会话列出子代理，勾选后操作")),
						h("div", { style: S.row },
							h("input", {
								type: "text",
								style: S.wide,
								value: invRoot,
								placeholder: "父会话 ID，例如 session-28b84272-…（留空 = 全部子代理）",
								onChange: (event) => setInvRoot(event.target.value),
							}),
							h("button", { type: "button", style: S.small, onClick: () => loadInventory(invRoot.trim()) }, invLoading ? "读取中…" : "列出子代理"),
						),
						invMessage ? h("p", { style: S.hint }, invMessage) : null,
						invRows.length > 0
							? h(
									"div",
									{ style: S.section },
									h("div", { style: S.row },
										h("label", { style: S.row },
											h("input", { type: "checkbox", checked: allSelected, onChange: (event) => toggleAll(event.target.checked) }),
											h("span", { style: S.hint }, "全选（" + invRows.length + "）"),
										),
										h("span", { style: S.hint }, "已选 " + selectedIds.length),
									),
									h("div", { style: S.tableWrap },
										h("table", { style: S.table },
											h("colgroup", null,
												h("col", { style: { width: 36 } }),
												h("col", { style: { width: "30%" } }),
												h("col", { style: { width: "28%" } }),
												h("col", { style: { width: "14%" } }),
												h("col", { style: { width: "10%" } }),
											),
											h("thead", null, h("tr", null,
												h("th", { style: S.th }, ""),
												h("th", { style: S.th }, "名称"),
												h("th", { style: S.th }, "会话"),
												h("th", { style: S.thRight }, "状态"),
												h("th", { style: S.thRight }, "深度"),
											)),
											h("tbody", null, invRows.map((row) =>
												h("tr", { key: row.sessionId, style: S.tr },
													h("td", { style: S.td }, h("input", { type: "checkbox", checked: selected[row.sessionId] === true, onChange: (event) => toggle(row.sessionId, event.target.checked) })),
													h("td", { style: S.td, title: row.name ?? row.sessionId }, h("span", { style: S.name }, row.name ?? "(未命名)")),
													h("td", { style: S.td }, h("code", { style: S.code, title: row.sessionId }, shortId(row.sessionId))),
													h("td", { style: S.tdRight }, h("span", { style: row.live ? S.badgeLive : S.badgeCold }, row.live ? "live" : "cold")),
													h("td", { style: S.tdRight }, String(row.depth ?? "")),
												),
											)),
										),
									),
									h("div", { style: S.row },
										h("button", { type: "button", style: S.small, onClick: () => bulk("close") }, "释放选中"),
										h("button", { type: "button", style: S.small, onClick: () => bulk("archive") }, "归档选中"),
										h("button", { type: "button", style: S.small, onClick: () => bulk("delete"), disabled: !allowDelete }, "删除选中"),
									),
								)
							: h("p", { style: S.hint }, "点「列出子代理」列出全部会话；或填父会话 ID，只看它及其后代。"),
					),
					h(
						"div",
						{ style: S.section },
						h("p", { style: S.label }, "并发上限（maxActiveSubagents）"),
						h("div", { style: S.row },
							h("input", { type: "number", style: S.input, min: 1, max: 256, value: capacity, disabled: !capacityEnabled, onChange: (event) => setCapacity(Math.max(1, Math.min(256, Number(event.target.value) || 1))) }),
							h("button", { type: "button", style: S.small, onClick: saveCapacity, disabled: !capacityEnabled }, "保存上限"),
							h("span", { style: S.hint }, capacityEnabled ? "每个子代理树允许的活跃/物化子代理数。" : "容量管理已关闭（只读）。"),
						),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			function renderPreset() {
				const rows = presetStatus === null ? [] : Object.entries(presetStatus.byPreset ?? {});
				const total = presetStatus === null ? 0 : presetStatus.dead;
				const disabled = !presetRescueEnabled ? S.disabled : undefined;
				return h(
					"div",
					{ style: S.section },
					h(Toggle, {
						checked: presetRescueEnabled,
						onChange: setPresetRescueEnabled,
						label: "启用 Agent 预设自救",
						hint: "会话记录的预设被停用或删除后，主会话与子代理都无法启动；开启后可改写到回退预设。",
					}),
					h(
						"div",
						{ style: S.panel },
						h(
							"div",
							{ style: S.panelHead },
							h("span", { style: S.panelTitle }, "预设失效"),
							presetStatus === null
								? h("span", { style: S.hint }, presetMessage || "读取中…")
								: h("span", { style: S.hint }, total === 0 ? "没有失效预设" : total + " 个会话需要处理"),
						),
						presetStatus === null
							? null
							: h(
									"div",
									{ style: S.stats },
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "已扫描"), h("p", { style: S.statValue }, String(presetStatus.scanned))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "健康"), h("p", { style: S.statValue }, String(presetStatus.healthy))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "失效"), h("p", { style: S.statValue }, String(presetStatus.dead))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "可修复"), h("p", { style: S.statValue }, String(presetStatus.repairable))),
								),
						presetStatus?.rosterMissing
							? h("p", { style: S.message }, "⚠ preset registry 未挂载，无法判定失效。")
							: null,
						rows.length > 0
							? h(
									"div",
									{ style: S.routeList },
									rows.map(([preset, count]) =>
										h("div", { key: preset, style: S.routeRow }, h("code", { style: S.routeText }, preset), h("span", { style: S.routeCount }, String(count))),
									),
								)
							: null,
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "回退预设")),
						h(
							"div",
							{ style: S.row },
							h("input", {
								type: "text",
								style: S.wide,
								value: presetTarget,
								placeholder: "预设 id，例如 standard 或 claude-code",
								onChange: (event) => setPresetTarget(event.target.value),
							}),
						),
						h("p", { style: S.hint }, "失效会话会被写入这个预设。留空则只报告、不修复。"),
						h(
							"div",
							{ style: { ...S.section, ...(disabled ?? {}) } },
							h(Toggle, {
								checked: presetRepairRoots,
								onChange: setPresetRepairRoots,
								label: "同时修复主会话",
								hint: "关闭后只处理子代理。",
							}),
							h(
								"div",
								{ style: S.row },
								h("button", { type: "button", style: S.small, onClick: () => loadPresetStatus() }, "重新扫描"),
								h("button", { type: "button", style: S.small, onClick: () => runPresetRepair(true), disabled: presetBusy || presetTarget === "" }, "演练修复"),
								h("button", { type: S.primary ? "button" : "button", style: S.primary, onClick: () => runPresetRepair(false), disabled: presetBusy || presetTarget === "" }, presetBusy ? "处理中…" : "立即修复"),
							),
						),
						presetMessage ? h("p", { style: S.message }, presetMessage) : null,
						h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					),
					statusLine(),
				);
			}

			function renderMonitor() {
				const routeRows = deadStatus === null ? [] : Object.entries(deadStatus.byRoute ?? {});
				const total = deadStatus === null ? 0 : deadStatus.dead;
				return h(
					"div",
					{ style: S.section },

					// ------------------------------------------------ 失效概览
					h(
						"div",
						{ style: S.panel },
						h(
							"div",
							{ style: S.panelHead },
							h("span", { style: S.panelTitle }, "模型失效"),
							deadStatus === null
								? h("span", { style: S.hint }, deadMessage || "读取中…")
								: h("span", { style: S.hint }, total === 0 ? "没有失效路由" : total + " 个会话需要处理"),
						),
						deadStatus === null
							? null
							: h(
									"div",
									{ style: S.stats },
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "已扫描"), h("p", { style: S.statValue }, String(deadStatus.scanned))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "失效"), h("p", { style: S.statValue }, String(deadStatus.dead))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "可修复"), h("p", { style: S.statValue }, String(deadStatus.repairable))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "延后"), h("p", { style: S.statValue }, String(deadStatus.deferred))),
								),
						routeRows.length > 0
							? h(
									"div",
									{ style: S.routeList },
									routeRows.map(([route, count]) =>
										h(
											"div",
											{ key: route, style: S.routeRow },
											h("code", { style: S.routeText }, route),
											h("span", { style: S.routeCount }, String(count)),
										),
									),
								)
							: null,
						h(
							"div",
							{ style: S.row },
							h("button", { type: "button", style: S.small, onClick: () => loadDeadStatus() }, "重新扫描"),
							h("button", { type: "button", style: S.small, onClick: () => runRepair(true), disabled: repairing }, "演练修复"),
							h("button", { type: "button", style: S.primary, onClick: () => runRepair(false), disabled: repairing }, repairing ? "修复中…" : "立即修复"),
						),
						deadMessage ? h("p", { style: S.message }, deadMessage) : null,
					),

					// ------------------------------------------------ 子代理清单
					h(
						"div",
						{ style: S.panel },
						h(
							"div",
							{ style: S.panelHead },
							h("span", { style: S.panelTitle }, "子代理清单"),
							h("span", { style: S.hint }, invLoading ? "读取中…" : invRows.length + " 条"),
							h("span", { style: { flex: 1 } }),
							h("button", { type: "button", style: S.small, onClick: () => loadInventory("") }, "刷新"),
						),
						invMessage ? h("p", { style: S.message }, invMessage) : null,
						h(
							"div",
							{ style: S.tableWrap },
							h(
								"table",
								{ style: S.table },
								h(
									"colgroup",
									null,
									h("col", { style: { width: "26%" } }),
									h("col", { style: { width: "26%" } }),
									h("col", { style: { width: "26%" } }),
									h("col", { style: { width: "12%" } }),
									h("col", { style: { width: "10%" } }),
								),
								h(
									"thead",
									null,
									h(
										"tr",
										null,
										h("th", { style: S.th }, "名称"),
										h("th", { style: S.th }, "会话"),
										h("th", { style: S.th }, "父会话"),
										h("th", { style: S.thRight }, "状态"),
										h("th", { style: S.thRight }, "深度"),
									),
								),
								h(
									"tbody",
									null,
									invRows.length === 0
										? h("tr", null, h("td", { style: { ...S.td, textAlign: "center", opacity: 0.6 }, colSpan: 5 }, "当前没有子代理。"))
										: invRows.map((row) =>
												h(
													"tr",
													{ key: row.sessionId, style: S.tr },
													h("td", { style: S.td, title: row.name ?? row.sessionId }, h("span", { style: S.name }, row.name ?? "(未命名)")),
													h("td", { style: S.td }, h("code", { style: S.code, title: row.sessionId }, shortId(row.sessionId))),
													h("td", { style: S.td }, row.parentSession ? h("code", { style: S.code, title: row.parentSession }, shortId(row.parentSession)) : h("span", { style: S.hint }, "—")),
													h("td", { style: S.tdRight }, h("span", { style: row.live ? S.badgeLive : S.badgeCold }, row.live ? "live" : "cold")),
													h("td", { style: S.tdRight }, String(row.depth ?? "")),
												),
											),
								),
							),
						),
					),

					h("p", { style: S.hint }, "监控为只读；释放 / 归档 / 删除请到「清理与容量」。"),
				);
			}

			function renderAdvanced() {
				return h(
					"div",
					{ style: S.section },
					h(Toggle, { checked: repairSelectionPolicy, onChange: setRepairSelectionPolicy, label: "同时修复 subagent/model-selection-policy 白名单" }),
					h("div", { style: S.row },
						h("span", { style: S.label }, "作用范围"),
						h("select", { style: S.input, value: scope, onChange: (event) => setScope(event.target.value) },
							h("option", { value: "subagents" }, "仅子代理"),
							h("option", { value: "all-sessions" }, "所有会话"),
						),
					),
					h("div", null,
						h(Toggle, { checked: repairRootSessions, onChange: setRepairRootSessions, label: "同时修主会话" }),
					),
					h(Toggle, { checked: pinInheritedChildren, onChange: setPinInheritedChildren, label: "修复无自身选择的子代理" }),
					h(NumberField, { label: "单次上限", value: maxRepairsPerRun, min: 1, max: 500, onChange: setMaxRepairsPerRun, suffix: "个" }),
					h(NumberField, { label: "探测超时", value: capabilityTimeoutMs, min: 500, max: 30000, onChange: setCapabilityTimeoutMs, suffix: "ms" }),
					h(NumberField, { label: "缓存", value: cacheTtlSeconds, min: 5, max: 3600, onChange: setCacheTtlSeconds, suffix: "秒" }),
					h(Toggle, { checked: auditLog, onChange: setAuditLog, label: "写审计日志" }),
					h("div", { style: S.row },
						h("span", { style: S.label }, "审计路径"),
						h("input", { type: "text", style: S.wide, value: auditPath, placeholder: "默认 ~/.dsh/logs/subagent-model-rescue/audit.jsonl", onChange: (event) => setAuditPath(event.target.value) }),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			if (status === "loading") return h("div", { style: S.card }, tabBar(), h("p", { style: S.label }, "正在读取配置…"));
			if (status === "missing") return h("div", { style: S.card }, tabBar(), h("p", { style: S.value }, "插件配置尚未注册到设置服务。请确认插件已启用，然后重试。"));
			if (status === "error") return h("div", { style: S.card }, tabBar(), h("p", { style: S.value }, "读取配置失败：" + message));

			const body =
				tab === "rescue"
					? renderRescue()
					: tab === "preset"
						? renderPreset()
					: tab === "reuse"
						? renderReuse()
						: tab === "cleanup"
							? renderCleanup()
							: tab === "monitor"
								? renderMonitor()
								: tab === "advanced"
									? renderAdvanced()
									: renderOverview();

			return h("div", { style: S.card }, tabBar(), body);
		}

		return {
			inject: ["slots", "remote", "remote.settings", "remote.session"],
			apply(ctx) {
				const remote = ctx.remote;
				function BoundSection(props) {
					return h(RescueSection, { ...props, remote });
				}
				ctx.slots.inject("settings.section", () =>
					ctx.slots.register(
						{ name: "settings.section", id: "subagent-model-rescue", order: 47, label: "子代理自救" },
						BoundSection,
					),
				);
			},
		};
	},
});