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
		// Column widths shared by the detached header table and the scrolling body
		// table, so both render identical column geometry.
		const rootColumns = (h) =>
			h("colgroup", null,
				h("col", { style: { width: 36 } }),
				h("col", { style: { width: "34%" } }),
				h("col", { style: { width: "34%" } }),
				h("col", { style: { width: "18%" } }),
				h("col", { style: { width: "14%" } }),
			);

		const TABS = [
			["global", "全局设置"],
			["config", "自救配置"],
			["reuse", "复用督促"],
			["fix", "修复清理"],
			["monitor", "失效监控"],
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
			scrollBox: { maxHeight: 340, overflowY: "auto", overflowX: "hidden" },
			thSticky: { position: "sticky", top: 0, zIndex: 1, background: "rgba(30,30,40,0.96)", textAlign: "left", padding: "8px 10px", borderBottom: "1px solid rgba(127,127,127,0.3)", opacity: 0.9, fontWeight: 500 },
			danger: { padding: "7px 14px", borderRadius: 9, border: "1px solid rgba(248,113,113,0.55)", background: "rgba(248,113,113,0.14)", color: "inherit", cursor: "pointer", fontSize: 13 },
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
			// Manual entry: the fallback chain must stay configurable even when the
			// host model catalog is empty or unavailable.
			const [manualRoute, setManualRoute] = useState("");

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
			const [forceSubagentRoute, setForceSubagentRoute] = useState(false);
			const [maxRepairsPerRun, setMaxRepairsPerRun] = useState(50);
			const [capabilityTimeoutMs, setCapabilityTimeoutMs] = useState(3000);
			const [cacheTtlSeconds, setCacheTtlSeconds] = useState(60);
			const [auditLog, setAuditLog] = useState(true);
			const [auditPath, setAuditPath] = useState("");

			const [groups, setGroups] = useState([]);
			// Diagnostics for the model catalog: an empty `groups` used to fail silently,
			// leaving only "没有已配置的模型" with no reason. Keep the real cause visible.
			const [catalogError, setCatalogError] = useState("");
			const [catalogFailures, setCatalogFailures] = useState([]);
			const [invRows, setInvRows] = useState([]);
			const [invRoot, setInvRoot] = useState("");
			const [invLoading, setInvLoading] = useState(false);
			const [invMessage, setInvMessage] = useState("");
			const [selected, setSelected] = useState({});
			const [roots, setRoots] = useState([]);
			const [rootsMessage, setRootsMessage] = useState("");
			const [rootsLoading, setRootsLoading] = useState(false);
			const [selectedRoots, setSelectedRoots] = useState({});
			const [showArchived, setShowArchived] = useState(false);
			const [rootSearch, setRootSearch] = useState("");
			const [fixModel, setFixModel] = useState("");
			const [fixPreset, setFixPreset] = useState("");
			const [fixMessage, setFixMessage] = useState("");
			const [fixing, setFixing] = useState(false);
			const [reuseCount, setReuseCount] = useState(null);
			const [rosterIds, setRosterIds] = useState([]);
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
						setPresetRescueEnabled(v.presetRescueEnabled !== false);
						setPresetTarget(v.presetTarget ?? "");
						setPresetRepairRoots(v.presetRepairRoots !== false);
						setCleanupEnabled(v.cleanupEnabled !== false);
						setAllowClose(v.allowClose !== false);
						setAllowArchive(v.allowArchive !== false);
						setAllowDelete(v.allowDelete === true);
						setCapacityEnabled(v.capacityEnabled !== false);
						setRepairSelectionPolicy(v.repairSelectionPolicy === true);
						setScope(v.scope === "all-sessions" ? "all-sessions" : "subagents");
						setRepairRootSessions(v.repairRootSessions === true);
						setPinInheritedChildren(v.pinInheritedChildren !== false);
						setForceSubagentRoute(v.forceSubagentRoute === true);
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
						// Model catalog: read it independently of settings.describe (so a
						// describe failure cannot take it down) and retry when it comes back
						// empty. Providers may still be registering while the page mounts;
						// a single early read used to leave the picker empty for good.
						const readCatalog = async (attempt) => {
							if (cancelled) return;
							try {
								const catalog = unwrap(await remote.session.modelCatalog());
								const list = Array.isArray(catalog?.groups) ? catalog.groups : [];
								const fails = Array.isArray(catalog?.failures) ? catalog.failures : [];
								if (cancelled) return;
								setGroups(list);
								setCatalogFailures(fails);
								setCatalogError("");
								if (list.length === 0 && fails.length === 0 && attempt < 5) {
									setTimeout(() => void readCatalog(attempt + 1), 500 * (attempt + 1));
								}
							} catch (error) {
								if (cancelled) return;
								setGroups([]);
								setCatalogFailures([]);
								setCatalogError(describeError(error));
								if (attempt < 3) setTimeout(() => void readCatalog(attempt + 1), 700 * (attempt + 1));
							}
						};
						void readCatalog(0);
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

			/** Look up one exact root id and select it immediately.
			 *  Typing an id must not require refreshing the whole list first. */
			async function pickRootById(rawId) {
				const id = String(rawId ?? "").trim();
				if (id === "") return;
				const known = roots.find((row) => row.sessionId === id);
				if (known !== undefined) {
					setSelectedRoots((cur) => ({ ...cur, [id]: true }));
					setRootsMessage("已选中 " + shortId(id));
					return;
				}
				setRootsLoading(true);
				setRootsMessage("查找 " + shortId(id) + " …");
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/roots?id=" + encodeURIComponent(id)));
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "roots failed");
					const found = Array.isArray(data.value?.roots) ? data.value.roots : [];
					if (found.length === 0) {
						setRootsMessage("没有这个主会话：" + id);
						return;
					}
					const hit = found[0];
					setRoots((cur) => (cur.some((row) => row.sessionId === hit.sessionId) ? cur : [hit, ...cur]));
					setSelectedRoots((cur) => ({ ...cur, [hit.sessionId]: true }));
					setRootsMessage("已选中 " + shortId(hit.sessionId) + (hit.title ? " · " + hit.title : "") + "（子代理 " + hit.children + " 个）");
				} catch (error) {
					setRootsMessage("查找失败：" + describeError(error));
				} finally {
					setRootsLoading(false);
				}
			}

			async function loadRoots() {
				setRootsLoading(true);
				setRootsMessage("");
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/roots" + (showArchived ? "?archived=1" : "")));
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "roots failed");
					setRoots(Array.isArray(data.value?.roots) ? data.value.roots : []);
					setSelectedRoots({});
				} catch (error) {
					setRootsMessage("读取失败：" + describeError(error));
				} finally {
					setRootsLoading(false);
				}
			}

			async function loadPresetStatus() {
				setPresetMessage("");
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/preset-status"));
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "preset status failed");
					setPresetStatus(data.value);
					if (Array.isArray(data.value?.roster)) setRosterIds(data.value.roster);
				} catch (error) {
					setPresetMessage("读取失败：" + describeError(error));
				}
			}

			async function runPresetRepair(dryRun) {
				if (presetTarget === "") {
					setPresetMessage("先在「自救配置」里设置失效后改写为哪个预设。");
					return;
				}
				setRepairing(true);
				setPresetMessage(dryRun ? "演练中…" : "修复中…");
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/preset-repair"), {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ target: presetTarget, dryRun }),
					});
					const data = await readJson(response);
					if (data?.ok !== true) throw new Error(data?.error ?? "preset repair failed");
					const v = data.value;
					setPresetMessage((dryRun ? "演练完成：" : "修复完成：") + "写入 " + v.written + " · 已是目标 " + v.noop + " · 失败 " + v.failed + " · 延后 " + v.skipped);
					await loadPresetStatus();
				} catch (error) {
					setPresetMessage("修复失败：" + describeError(error));
				} finally {
					setRepairing(false);
				}
			}

			async function loadReuseCount() {
				try {
					const response = await fetch(apiUrl("/api/subagent-rescue/reuse-preview"));
					const data = await readJson(response);
					if (data?.ok === true) setReuseCount(data.value?.count ?? null);
				} catch {
					setReuseCount(null);
				}
			}

			/** Apply the chosen model and/or preset to every subagent of the selected roots. */
			async function runFix(dryRun) {
				const rootIds = Object.keys(selectedRoots).filter((id) => selectedRoots[id]);
				if (rootIds.length === 0) {
					setFixMessage("先勾选主会话。");
					return;
				}
				if (fixModel === "" && fixPreset === "") {
					setFixMessage("模型和预设都没选，没有可执行的改动。");
					return;
				}
				setFixing(true);
				setFixMessage(dryRun ? "演练中…" : "修复中…");
				const lines = [];
				try {
					for (const rootId of rootIds) {
						if (fixModel !== "") {
							const [provider, model] = JSON.parse(fixModel);
							const response = await fetch(apiUrl("/api/subagent-rescue/repair"), {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ rootId, target: { provider, model }, dryRun }),
							});
							const data = await readJson(response);
							if (data?.ok !== true) throw new Error(data?.error ?? "repair failed");
							lines.push(shortId(rootId) + " 模型：" + (dryRun ? "待写 " : "写入 ") + data.value.written + " · 已是目标 " + data.value.noop + " · 失败 " + data.value.failed);
						}
						if (fixPreset !== "") {
							const response = await fetch(apiUrl("/api/subagent-rescue/preset-repair"), {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ rootId, target: fixPreset, dryRun }),
							});
							const data = await readJson(response);
							if (data?.ok !== true) throw new Error(data?.error ?? "preset repair failed");
							lines.push(shortId(rootId) + " 预设：" + (dryRun ? "待写 " : "写入 ") + data.value.written + " · 已是目标 " + data.value.noop + " · 失败 " + data.value.failed);
						}
					}
					setFixMessage((dryRun ? "演练完成：" : "修复完成：") + "\n" + lines.join("\n"));
				} catch (error) {
					setFixMessage("执行失败：" + describeError(error) + (lines.length ? "\n" + lines.join("\n") : ""));
				} finally {
					setFixing(false);
				}
			}

			/** Delete every descendant of the selected roots, keeping the roots themselves. */
			async function deleteDescendants() {
				const rootIds = Object.keys(selectedRoots).filter((id) => selectedRoots[id]);
				if (rootIds.length === 0) {
					setFixMessage("先勾选主会话。");
					return;
				}
				if (!window.confirm("将删除 " + rootIds.length + " 个主会话下的全部子代理（主会话本身保留）。不可恢复，确定？")) return;
				setFixing(true);
				setFixMessage("删除中…");
				const lines = [];
				try {
					for (const rootId of rootIds) {
						const response = await fetch(apiUrl("/api/subagent-rescue/delete-descendants"), {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ rootId, confirm: true }),
						});
						const data = await readJson(response);
						if (data?.ok !== true) throw new Error(data?.error ?? "delete failed");
						lines.push(shortId(rootId) + "：删除 " + data.value.deleted + " · 拒绝 " + data.value.refused + "（共 " + data.value.total + "）");
					}
					setFixMessage("删除完成：\n" + lines.join("\n"));
					await loadRoots();
				} catch (error) {
					setFixMessage("删除失败：" + describeError(error) + (lines.length ? "\n" + lines.join("\n") : ""));
				} finally {
					setFixing(false);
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
						(dryRun ? "演练完成：" : "修复完成：") + "写入 " + v.written + " · 已是目标 " + v.noop + " · 失败 " + v.failed + " · 延后 " + v.skipped,
					);
					await loadDeadStatus();
				} catch (error) {
					setDeadMessage("修复失败：" + describeError(error));
				} finally {
					setRepairing(false);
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

			function addManual() {
				const raw = manualRoute.trim();
				if (raw === "") return;
				// Accept "provider/model", "provider / model" and whitespace variants.
				const parts = raw.split(/[\/]/).map((part) => part.trim()).filter((part) => part !== "");
				if (parts.length !== 2) {
					setMessage("请按 provider/model 格式填写，例如 scwoool/deepseek-v4.1-flash");
					return;
				}
				const provider = parts[0];
				const model = parts[1];
				if (chain.some((route) => route.provider === provider && route.model === model)) {
					setMessage("已在列表中");
					return;
				}
				setChain((current) => [...current, { provider, model }]);
				setManualRoute("");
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
								presetRescueEnabled,
								presetTarget,
								presetRepairRoots,
								cleanupEnabled,
								allowClose,
								allowArchive,
								allowDelete,
								capacityEnabled,
								repairSelectionPolicy,
								scope,
								repairRootSessions,
								pinInheritedChildren,
								forceSubagentRoute,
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

			// ---------------------------------------------------------- 1 全局设置
			function renderGlobal() {
				return h(
					"div",
					{ style: S.section },
					h("div", { style: S.stats },
						h("div", { style: S.stat }, h("p", { style: S.statLabel }, "子代理"), h("p", { style: S.statValue }, String(subagents.length)), h("p", { style: S.hint }, "live " + liveCount + " / cold " + (subagents.length - liveCount))),
						h("div", { style: S.stat }, h("p", { style: S.statLabel }, "并发上限"), h("p", { style: S.statValue }, String(capacity)), h("p", { style: S.hint }, capacityEnabled ? "可调整" : "只读")),
						h("div", { style: S.stat }, h("p", { style: S.statLabel }, "模型自救"), h("p", { style: S.statValue }, rescueEnabled ? "开" : "关"), h("p", { style: S.hint }, dryRun ? "演练模式" : "正常")),
						h("div", { style: S.stat }, h("p", { style: S.statLabel }, "预设自救"), h("p", { style: S.statValue }, presetRescueEnabled ? "开" : "关"), h("p", { style: S.hint }, presetTarget ? "→ " + presetTarget : "未设回退")),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "功能开关")),
						h(Toggle, { checked: enabled, onChange: setEnabled, label: "插件总开关", hint: "关闭后所有自动行为停止，仅保留只读。" }),
						h(Toggle, { checked: rescueEnabled, onChange: setRescueEnabled, label: "启用模型自救", hint: "失效路由可扫描、可修复。" }),
						h(Toggle, { checked: presetRescueEnabled, onChange: setPresetRescueEnabled, label: "启用预设自救", hint: "失效预设可扫描、可修复。" }),
						h(Toggle, { checked: reuseEnabled, onChange: setReuseEnabled, label: "启用复用督促", hint: "每轮提示模型优先继续旧子代理。" }),
						h(Toggle, { checked: forceSubagentRoute, onChange: setForceSubagentRoute, label: "强制子代理用清单模型", hint: "开启后，子代理一律落到「自救配置」清单里的模型，不继承主会话正在用的模型。适合主会话用贵模型、子代理用便宜模型。" }),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			// ---------------------------------------------------------- 2 自救配置
			function renderConfig() {
				const options = [];
				for (const group of groups) {
					const models = Array.isArray(group.models) ? group.models : [];
					if (models.length === 0) continue;
					options.push(
						h("optgroup", { key: group.id, label: group.name + "（" + group.id + "）" },
							models.map((model) => h("option", { key: group.id + "::" + model.id, value: JSON.stringify([group.id, model.id]) }, (model.name ? model.name + " — " : "") + group.id + "/" + model.id)),
						),
					);
				}
				const presetOptions = (typeof rosterIds !== "undefined" && Array.isArray(rosterIds) ? rosterIds : []).map((id) => h("option", { key: id, value: id }, id));
				return h(
					"div",
					{ style: S.section },
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "模型自救")),
						h("p", { style: S.hint }, "失效后按顺序尝试下面列表，第一个可用者胜。空列表 = 跟随主会话当前模型。"),
						h(
							"div",
							{ style: S.list },
							chain.length === 0
								? h("p", { style: S.hint }, "还没有添加任何模型（= 跟随主会话）。")
								: chain.map((route, index) =>
										h(
											"div",
											{ key: route.provider + "::" + route.model, style: S.item },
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
							h("select", { style: S.wide, value: pick, onChange: (event) => setPick(event.target.value) }, h("option", { value: "" }, groups.length === 0 ? "没有已配置的模型" : "选择要添加的模型…"), options),
							h("button", { type: "button", style: S.button, onClick: addPicked, disabled: pick === "" }, "添加"),
						),
						h("div", { style: S.row },
							h("input", {
								type: "text",
								style: S.wide,
								value: manualRoute,
								placeholder: "或手动填写 provider/model",
								onChange: (event) => setManualRoute(event.target.value),
								onKeyDown: (event) => { if (event.key === "Enter") addManual(); },
							}),
							h("button", { type: "button", style: S.button, onClick: addManual, disabled: manualRoute.trim() === "" }, "手动添加"),
						),
						// Model catalog diagnostics: never leave an empty dropdown unexplained.
						groups.length === 0
							? h("p", { style: S.message },
								catalogError !== ""
									? "模型目录读取失败：" + catalogError
									: catalogFailures.length > 0
										? "所有 provider 的模型目录都查询失败：" + catalogFailures.map((row) => (row.name ?? row.id) + " → " + (row.message ?? "未知错误")).join("；")
										: "宿主的模型目录为空：没有任何 provider 报告可用模型。")
							: null,
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "模型自救参数")),
						h(Toggle, { checked: autoRepairOnSessionOpen, onChange: setAutoRepairOnSessionOpen, label: "打开主会话时修复其后代" }),
						h(Toggle, { checked: repairOnStartup, onChange: setRepairOnStartup, label: "启动时全量修复" }),
						h(NumberField, { label: "启动延迟", value: startupDelaySeconds, min: 0, max: 120, onChange: setStartupDelaySeconds, suffix: "秒" }),
						h(Toggle, { checked: autoSwitchOnFailure, onChange: setAutoSwitchOnFailure, label: "请求连续失败后自动切换" }),
						h(NumberField, { label: "失败阈值", value: failureThreshold, min: 1, max: 50, onChange: setFailureThreshold, suffix: "次" }),
						h(NumberField, { label: "统计窗口", value: failureWindowMinutes, min: 1, max: 1440, onChange: setFailureWindowMinutes, suffix: "分钟" }),
						h(Toggle, { checked: dryRun, onChange: setDryRun, label: "演练模式", hint: "只记录准备写什么，不改写任何会话。" }),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "预设自救")),
						h("div", { style: S.row },
							h("span", { style: S.label }, "失效后改写为"),
							h("select", { style: S.input, value: presetTarget, onChange: (event) => setPresetTarget(event.target.value) },
								h("option", { value: "" }, "未设置（不修复）"),
								presetOptions,
							),
						),
						h(Toggle, { checked: presetRepairRoots, onChange: setPresetRepairRoots, label: "同时修复主会话" }),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "范围与审计")),
						h(Toggle, { checked: repairRootSessions, onChange: setRepairRootSessions, label: "同时修主会话" }),
						h(Toggle, { checked: pinInheritedChildren, onChange: setPinInheritedChildren, label: "修复无自身选择的子代理" }),
						h(NumberField, { label: "单次上限", value: maxRepairsPerRun, min: 1, max: 500, onChange: setMaxRepairsPerRun, suffix: "个" }),
						h(NumberField, { label: "探测超时", value: capabilityTimeoutMs, min: 500, max: 30000, onChange: setCapabilityTimeoutMs, suffix: "ms" }),
						h(NumberField, { label: "缓存", value: cacheTtlSeconds, min: 5, max: 3600, onChange: setCacheTtlSeconds, suffix: "秒" }),
						h(Toggle, { checked: auditLog, onChange: setAuditLog, label: "写审计日志" }),
						h("div", { style: S.row },
							h("span", { style: S.label }, "审计路径"),
							h("input", { type: "text", style: S.wide, value: auditPath, placeholder: "默认 ~/.dsh/logs/subagent-model-rescue/audit.jsonl", onChange: (event) => setAuditPath(event.target.value) }),
						),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			// ---------------------------------------------------------- 3 复用督促
			function renderReuse() {
				const disabled = !reuseEnabled ? S.disabled : undefined;
				return h(
					"div",
					{ style: S.section },
					h(
						"div",
						{ style: S.panel },
						h(Toggle, { checked: reuseEnabled, onChange: setReuseEnabled, label: "启用复用督促" }),
						h("p", { style: S.hint }, "子代理创建后不会自动回收。开启后，每轮对话会把「还能继续用的子代理」告诉模型，提示它优先接着用，而不是再新建一个。"),
					),
					h(
						"div",
						{ style: { ...S.panel, ...(disabled ?? {}) } },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "策略")),
						h("div", { style: S.row },
							h("select", { style: S.input, value: reusePolicy, onChange: (event) => setReusePolicy(event.target.value) },
								h("option", { value: "hint" }, "只提示"),
								h("option", { value: "deny" }, "拒绝新建"),
							),
							h("span", { style: S.hint }, reusePolicy === "deny" ? "清单非空时禁止新建子代理（可用 force_new 显式放行）。" : "模型看到清单，自主决定。"),
						),
						h(NumberField, { label: "每轮最多列出", value: reuseMaxListed, min: 1, max: 20, onChange: setReuseMaxListed, suffix: "个" }),
						h(NumberField, { label: "清单刷新间隔", value: reuseCacheSeconds, min: 5, max: 600, onChange: setReuseCacheSeconds, suffix: "秒" }),
					),
					h("div", { style: S.row },
						h("span", { style: S.label }, "当前可复用："),
						h("span", { style: S.value }, reuseCount === null ? "—" : String(reuseCount) + " 个"),
						h("span", { style: { flex: 1 } }),
						h("button", { type: "button", style: S.small, onClick: () => loadReuseCount() }, "刷新"),
					),
					h("button", { type: "button", style: S.button, onClick: save, disabled: saving }, saving ? "保存中…" : "保存"),
					statusLine(),
				);
			}

			// ---------------------------------------------------------- 4 修复清理
			function renderFix() {
				const query = rootSearch.trim().toLowerCase();
				const visibleRoots = query === "" ? roots : roots.filter((row) => String(row.sessionId).toLowerCase().includes(query));
				const selectedIds = Object.keys(selectedRoots).filter((id) => selectedRoots[id]);
				const allSelected = visibleRoots.length > 0 && visibleRoots.every((row) => selectedRoots[row.sessionId] === true);
				const toggleRoot = (id, on) => setSelectedRoots((cur) => ({ ...cur, [id]: on }));
				const toggleAll = (on) => {
					const next = { ...selectedRoots };
					for (const row of visibleRoots) next[row.sessionId] = on;
					setSelectedRoots(next);
				};
				const modelOptions = [];
				for (const group of groups) {
					const models = Array.isArray(group.models) ? group.models : [];
					if (models.length === 0) continue;
					modelOptions.push(
						h("optgroup", { key: group.id, label: group.name + "（" + group.id + "）" },
							models.map((model) => h("option", { key: group.id + "::" + model.id, value: JSON.stringify([group.id, model.id]) }, (model.name ? model.name + " — " : "") + group.id + "/" + model.id)),
						),
					);
				}
				const presetOptions = (typeof rosterIds !== "undefined" && Array.isArray(rosterIds) ? rosterIds : []).map((id) => h("option", { key: id, value: id }, id));
				const canApply = selectedIds.length > 0 && (fixModel !== "" || fixPreset !== "");
				return h(
					"div",
					{ style: S.section },
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead },
							h("span", { style: S.panelTitle }, "主会话（未归档）"),
							h("span", { style: S.hint }, rootsLoading ? "读取中…" : roots.length + " 个"),
							h("span", { style: { flex: 1 } }),
							h("button", { type: "button", style: S.small, onClick: () => loadRoots() }, "刷新"),
						),
						rootsMessage ? h("p", { style: S.message }, rootsMessage) : null,
						// Search box: filtering client-side over the already-loaded list.
						h("div", { style: S.row },
							h("input", {
								type: "search",
								style: S.wide,
								value: rootSearch,
								placeholder: "输入完整主会话 ID 直接选中，或输入片段过滤",
								onChange: (event) => setRootSearch(event.target.value),
								onKeyDown: (event) => { if (event.key === "Enter") pickRootById(rootSearch); },
							}),
							h("button", { type: "button", style: S.small, onClick: () => pickRootById(rootSearch), disabled: rootSearch.trim() === "" }, "按 ID 选中"),
							rootSearch === "" ? null : h("button", { type: "button", style: S.small, onClick: () => setRootSearch("") }, "清除"),
							h("span", { style: S.hint }, "匹配 " + visibleRoots.length + " / " + roots.length),
						),
						// The header lives OUTSIDE the scroll box: a sticky header over a
						// translucent page background let the first row show through.
						h(
							"table",
							{ style: { ...S.table, marginBottom: 0 } },
							rootColumns(h),
							h("thead", null, h("tr", null,
								h("th", { style: S.th }, ""),
								h("th", { style: S.th }, "会话名称"),
								h("th", { style: S.th }, "会话"),
								h("th", { style: S.thRight }, "子代理"),
								h("th", { style: S.thRight }, "归档"),
							)),
						),
						h(
							"div",
							{ style: S.scrollBox },
							h(
								"table",
								{ style: S.table },
								rootColumns(h),
								h("tbody", null,
									visibleRoots.length === 0
										? h("tr", null, h("td", { style: { ...S.td, textAlign: "center", opacity: 0.6 }, colSpan: 5 }, roots.length === 0 ? "没有主会话。" : "没有匹配的会话。"))
										: visibleRoots.map((row) =>
												h("tr", { key: row.sessionId, style: S.tr },
													h("td", { style: S.td }, h("input", { type: "checkbox", checked: selectedRoots[row.sessionId] === true, onChange: (event) => toggleRoot(row.sessionId, event.target.checked) })),
																										h("td", { style: S.td, title: row.title ?? "" }, h("span", { style: S.name }, row.title ?? "(未命名)")),
h("td", { style: S.td }, h("code", { style: S.code, title: row.sessionId }, shortId(row.sessionId))),
													h("td", { style: S.tdRight }, String(row.children)),
													h("td", { style: S.tdRight }, row.archived ? "已归档" : "—"),
												),
											),
								),
							),
						),
						h("div", { style: S.row },
							h("label", { style: S.row },
								h("input", { type: "checkbox", checked: allSelected, onChange: (event) => toggleAll(event.target.checked) }),
								h("span", { style: S.hint }, "全选"),
							),
							h("label", { style: S.row },
								h("input", { type: "checkbox", checked: showArchived, onChange: (event) => { setShowArchived(event.target.checked); setTimeout(() => loadRoots(), 0); } }),
								h("span", { style: S.hint }, "显示已归档主会话"),
							),
							h("span", { style: { flex: 1 } }),
							h("span", { style: S.hint }, "已选 " + selectedIds.length),
						),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "对选中的主会话及其所有子代理")),
						h("div", { style: S.row },
							h("span", { style: S.label }, "改为模型"),
							h("select", { style: S.wide, value: fixModel, onChange: (event) => setFixModel(event.target.value) },
								h("option", { value: "" }, "不修改"),
								modelOptions,
							),
						),
						h("div", { style: S.row },
							h("span", { style: S.label }, "改为预设"),
							h("select", { style: S.input, value: fixPreset, onChange: (event) => setFixPreset(event.target.value) },
								h("option", { value: "" }, "不修改"),
								presetOptions,
							),
						),
						h("div", { style: S.row },
							h("button", { type: "button", style: S.primary, onClick: () => runFix(false), disabled: fixing || !canApply }, fixing ? "处理中…" : "应用修复"),
							h("button", { type: "button", style: S.small, onClick: () => runFix(true), disabled: fixing || !canApply }, "演练"),
						),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead }, h("span", { style: S.panelTitle }, "危险区")),
						h("p", { style: S.hint }, "删除选中主会话下的全部子代理，主会话本身保留。不可恢复。"),
						h("button", { type: "button", style: S.danger, onClick: () => deleteDescendants(), disabled: fixing || selectedIds.length === 0 }, "删除子代理"),
					),
					fixMessage ? h("p", { style: S.message }, fixMessage) : null,
					statusLine(),
				);
			}

			// ---------------------------------------------------------- 5 失效监控
			function renderMonitor() {
				const routeRows = deadStatus === null ? [] : Object.entries(deadStatus.byRoute ?? {});
				const total = deadStatus === null ? 0 : deadStatus.dead;
				// A repaired session keeps naming its old provider in history — the
				// past cannot be rewritten. Those are listed apart so the "失效" count
				// can actually fall after a repair instead of looking frozen.
				const historyRows = deadStatus === null ? [] : Object.entries(deadStatus.historicalByRoute ?? {});
				const historyTotal = deadStatus === null ? 0 : (deadStatus.historical ?? 0);
				return h(
					"div",
					{ style: S.section },
					h("div", { style: S.row },
						h("button", { type: "button", style: S.primary, onClick: () => runRepair(false), disabled: repairing }, repairing ? "修复中…" : "一键修复模型"),
						h("button", { type: "button", style: S.primary, onClick: () => runPresetRepair(false), disabled: repairing }, repairing ? "修复中…" : "一键修复预设"),
						h("span", { style: { flex: 1 } }),
						h("button", { type: "button", style: S.small, onClick: () => loadDeadStatus() }, "重新扫描"),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead },
							h("span", { style: S.panelTitle }, "模型"),
							h("span", { style: S.hint }, deadStatus === null ? (deadMessage || "读取中…") : total === 0 ? "没有会失败的模型路由" : total + " 个失效（下次启动会失败）"),
						),
						deadStatus === null
							? null
							: h("div", { style: S.stats },
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "已扫描"), h("p", { style: S.statValue }, String(deadStatus.scanned))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "失效"), h("p", { style: S.statValue }, String(deadStatus.dead))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "可修复"), h("p", { style: S.statValue }, String(deadStatus.repairable))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "延后"), h("p", { style: S.statValue }, String(deadStatus.deferred))),
									historyTotal > 0 ? h("div", { style: S.stat }, h("p", { style: S.statLabel }, "历史失效"), h("p", { style: S.statValue }, String(historyTotal))) : null,
								),
						historyTotal > 0
							? h("p", { style: S.hint }, "「历史失效」是这些会话历史上用过的死厂商：它们下次启动已经会走健康模型，不需要再修，也无法改写过去。")
							: null,
						routeRows.length > 0
							? h("div", { style: S.routeList }, routeRows.map(([route, count]) => h("div", { key: route, style: S.routeRow }, h("code", { style: S.routeText }, route), h("span", { style: S.routeCount }, String(count)))))
							: null,
						historyRows.length > 0
							? h("div", { style: S.routeList, opacity: 0.6 },
									h("p", { style: S.statLabel }, "历史失效（已修好，无需再修）"),
									historyRows.map(([route, count]) => h("div", { key: "h-" + route, style: S.routeRow }, h("code", { style: S.routeText }, route), h("span", { style: S.routeCount }, String(count)))),
								)
							: null,
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead },
							h("span", { style: S.panelTitle }, "预设"),
							h("span", { style: S.hint }, presetStatus === null ? (presetMessage || "读取中…") : presetStatus.dead === 0 ? "没有失效预设" : presetStatus.dead + " 个失效"),
						),
						presetStatus === null
							? null
							: h("div", { style: S.stats },
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "已扫描"), h("p", { style: S.statValue }, String(presetStatus.scanned))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "失效"), h("p", { style: S.statValue }, String(presetStatus.dead))),
									h("div", { style: S.stat }, h("p", { style: S.statLabel }, "可修复"), h("p", { style: S.statValue }, String(presetStatus.repairable))),
								),
					),
					h(
						"div",
						{ style: S.panel },
						h("div", { style: S.panelHead },
							h("span", { style: S.panelTitle }, "明细"),
							h("span", { style: S.hint }, invLoading ? "读取中…" : invRows.length + " 条"),
							h("span", { style: { flex: 1 } }),
							h("button", { type: "button", style: S.small, onClick: () => loadInventory("") }, "刷新"),
						),
						invMessage ? h("p", { style: S.message }, invMessage) : null,
						h(
							"div",
							{ style: S.scrollBox },
							h(
								"table",
								{ style: S.table },
								h("colgroup", null,
									h("col", { style: { width: "34%" } }),
									h("col", { style: { width: "34%" } }),
									h("col", { style: { width: "18%" } }),
									h("col", { style: { width: "14%" } }),
								),
								h("thead", null, h("tr", null,
									h("th", { style: S.thSticky }, "名称"),
									h("th", { style: S.thSticky }, "会话"),
									h("th", { style: S.thRight }, "状态"),
									h("th", { style: S.thRight }, "深度"),
								)),
								h("tbody", null,
									invRows.length === 0
										? h("tr", null, h("td", { style: { ...S.td, textAlign: "center", opacity: 0.6 }, colSpan: 4 }, "当前没有子代理。"))
										: invRows.map((row) =>
												h("tr", { key: row.sessionId, style: S.tr },
													h("td", { style: S.td, title: row.name ?? row.sessionId }, h("span", { style: S.name }, row.name ?? "(未命名)")),
													h("td", { style: S.td }, h("code", { style: S.code, title: row.sessionId }, shortId(row.sessionId))),
													h("td", { style: S.tdRight }, h("span", { style: row.live ? S.badgeLive : S.badgeCold }, row.live ? "live" : "cold")),
													h("td", { style: S.tdRight }, String(row.depth ?? "")),
												),
											),
								),
							),
						),
					),
					h("p", { style: S.hint }, "监控为只读；释放 / 归档 / 删除请到「修复清理」。"),
					statusLine(),
				);
			}

			if (status === "loading") return h("div", { style: S.card }, tabBar(), h("p", { style: S.label }, "正在读取配置…"));
			if (status === "missing") return h("div", { style: S.card }, tabBar(), h("p", { style: S.value }, "插件配置尚未注册到设置服务。请确认插件已启用，然后重试。"));
			if (status === "error") return h("div", { style: S.card }, tabBar(), h("p", { style: S.value }, "读取配置失败：" + message));

			const body =
				tab === "config"
					? renderConfig()
					: tab === "reuse"
						? renderReuse()
						: tab === "fix"
							? renderFix()
							: tab === "monitor"
								? renderMonitor()
								: renderGlobal();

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