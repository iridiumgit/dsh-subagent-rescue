// HTTP routes for the settings UI.
//
// The client cannot call Agent tools, and `remote.session.list()` omits
// `parentSessionId` on live summaries — so the UI reads inventory and performs
// cleanup through these two same-origin routes instead.
//
//   GET  /api/subagent-rescue/inventory?rootId=<optional>
//   POST /api/subagent-rescue/action   { action, sessionId, confirm }

/**
 * Read one query parameter without `new URL()`.
 *
 * `request.url` on this transport can be a relative path (`/api/...`), and
 * Safari/WKWebView throws "The string did not match the expected pattern."
 * for `new URL('/relative')`. Parse the string directly instead.
 */
export function queryParam(url, name) {
	if (typeof url !== "string") return undefined;
	const at = url.indexOf("?");
	if (at === -1) return undefined;
	const query = url.slice(at + 1).split("#")[0];
	for (const pair of query.split("&")) {
		if (pair === "") continue;
		const eq = pair.indexOf("=");
		const key = eq === -1 ? pair : pair.slice(0, eq);
		if (decodeURIComponent(key) !== name) continue;
		const raw = eq === -1 ? "" : pair.slice(eq + 1);
		try {
			return decodeURIComponent(raw.replace(/\+/g, " "));
		} catch {
			return raw;
		}
	}
	return undefined;
}

import { buildTree } from "./scan.js";

function json(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});
}

function stackOf(error) {
	if (error === null || error === undefined) return "unknown error";
	const head = messageOf(error);
	const stack = typeof error.stack === "string" ? error.stack.split("\n").slice(0, 6).join(" | ") : "";
	return stack === "" ? head : head + " @ " + stack;
}

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

export function createRescueRoutes({ connection, inventory, cleanup, capacity, scanner, fastStatus, presetRescue, repairer, persistence, projections, workspaceRegistry, getConfig, logger }) {
	const resolve = () => {
		try {
			return connection ?? null;
		} catch {
			return null;
		}
	};

	// `sessionProjectionCache` is optional and may be handed in either as the
	// service itself or as a thunk (the Host resolves it lazily). Resolve once
	// per call so a late-mounted service is still picked up.
	const projectionsOf = () => {
		try {
			const value = typeof projections === "function" ? projections() : projections;
			return value ?? null;
		} catch {
			return null;
		}
	};

	/**
	 * Resolve a session's display name.
	 *
	 * `persistence.list()` returns `{ header, formatStatus, revision,
	 * sizeBytes, location }` — it carries NO `projections`, and the log header
	 * carries no `title` either. Reading the title off the listed snapshot
	 * therefore always yielded `null` and every row rendered "(未命名)".
	 *
	 * The name lives in the title projection, reachable through the projection
	 * cache: `cachedSnapshot` covers the current lifecycle, while
	 * `cachedPredecessorTitle` covers rows the cache still holds as a
	 * predecessor checkpoint (which `cachedSnapshot` rejects). Both are
	 * synchronous, so this stays synchronous and the caller's loop needs no
	 * `await`.
	 *
	 * Never throws: a naming failure must not turn /roots into a 500.
	 */
	const resolveTitle = (header) => {
		if (header === null || header === undefined) return null;
		const clean = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
		try {
			const cache = projectionsOf();
			if (cache !== null) {
				const current = cache.cachedSnapshot?.(header, ["title"]);
				const fromCurrent = clean(current?.values?.title);
				if (fromCurrent !== null) return fromCurrent;
				// `cachedPredecessorTitle` only matches predecessor versions.
				const predecessor = cache.cachedPredecessorTitle?.(header);
				const fromPredecessor = clean(predecessor?.values?.title);
				if (fromPredecessor !== null) return fromPredecessor;
			}
			return clean(header.title);
		} catch {
			return clean(header.title);
		}
	};

	const service = resolve();
	if (service === null) {
		logger?.warn?.(
			"[subagent-rescue] connection service is missing — HTTP routes NOT registered. " +
				"The plugin must declare `connection` in its `inject` list.",
		);
		return { dispose: () => {} };
	}
	if (service.fetch === undefined || typeof service.fetch.register !== "function") {
		logger?.warn?.(
			"[subagent-rescue] connection.fetch.register is unavailable — HTTP routes NOT registered. " +
				"Settings actions will fail with a non-JSON response.",
		);
		return { dispose: () => {} };
	}

	function gate(action, cfg) {
		if (cfg.enabled === false) return "plugin disabled";
		if (cfg.cleanupEnabled === false) return "cleanup disabled";
		if (action === "close" && cfg.allowClose === false) return "close disabled";
		if ((action === "archive" || action === "unarchive") && cfg.allowArchive === false) return "archive disabled";
		if (action === "delete" && cfg.allowDelete !== true) return "delete disabled";
		return null;
	}

	const routes = [
		{
			path: "/api/subagent-rescue/inventory",
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const rootId = queryParam(request.url, "rootId");
					const includeModel = queryParam(request.url, "models") === "1";
					// `models=1` adds a route column. It is projection-first and bounded
					// to the page being returned: it used to call `readEvents` for every
					// stored session BEFORE slicing, which is the same unbounded
					// decompression pattern that killed /status.
					const value = await inventory.list({
						rootId: typeof rootId === "string" && rootId !== "" ? rootId : undefined,
						includeCold: true,
						includeModel,
						limit: 500,
					});
					return json({ ok: true, value });
				} catch (error) {
					logger?.warn?.("[subagent-rescue] inventory route failed: " + messageOf(error));
					return json({ ok: false, error: messageOf(error) }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/status",
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async () => {
				try {
					let value = null;
					let degradedError = null;
					// Fast path: read the modelSelection projection (no log
					// decompression).
					if (fastStatus !== null && fastStatus !== undefined) {
						try {
							value = await fastStatus.status();
						} catch (error) {
							degradedError = messageOf(error);
						}
					} else {
						degradedError = "fast status service is not mounted";
					}
					if (value === null) {
						// NEVER fall back to `scanner.plan({})` here.
						//
						// That fallback is what took the Host down. A single throw out
						// of `fastStatus.status()` made this route decompress every
						// stored session log — 785 sessions on the incident profile —
						// the monitoring badge polls it on a timer, so the fallback kept
						// firing while the previous sweep was still running. Result: 1-2
						// cores of zstd work, RSS climbing to 2.6 GB, the process killed
						// by the OS every 2-5 minutes and restarted into the same loop.
						//
						// A degraded badge is a cosmetic problem; a process that cannot
						// answer any route at all is not. The panel keeps its last known
						// numbers and receives `degraded: true`, so "unknown" is never
						// rendered as "all clear".
						logger?.warn?.("[subagent-rescue] status degraded (no full-sweep fallback): " + degradedError);
						value = {
							degraded: true,
							error: degradedError,
							scanned: 0,
							dead: 0,
							repairable: 0,
							deferred: 0,
							byRoute: {},
							historical: 0,
							historicalByRoute: {},
							fast: false,
						};
					}
					return json({
						ok: true,
						value: { ...value, capacity: capacity.read() },
					});
				} catch (error) {
					const detail = stackOf(error);
					logger?.warn?.("[subagent-rescue] status route failed: " + detail);
					return json({ ok: false, error: messageOf(error), detail }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/repair",
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				let body = {};
				try {
					body = (await request.json()) ?? {};
				} catch {
					body = {};
				}
				const cfg = getConfig();
				if (cfg.enabled === false || cfg.rescueEnabled === false) {
					return json({ ok: false, mode: "disabled", error: "model rescue is disabled" }, 403);
				}
				const dryRun = body?.dryRun === true || cfg.dryRun === true;
				const rootId = typeof body?.rootId === "string" && body.rootId !== "" ? body.rootId : "";
				const target = body?.target !== null && typeof body?.target === "object" ? body.target : null;
				try {
					// rootId + target: force that exact route on every descendant of one
					// root (the "retarget this conversation's subagents" action).
					if (rootId !== "" && target !== null && typeof target.provider === "string" && typeof target.model === "string") {
						const scoped = await scanner.plan({ rootId });
						const ids = scoped.rows.map((row) => row.sessionId).filter((id) => id !== rootId);
						let written = 0;
						let noop = 0;
						let failed = 0;
						for (const sessionId of ids) {
							const outcome = await repairer.repairRoute(sessionId, target, { dryRun });
							if (outcome.ok !== true) failed += 1;
							else if (outcome.mode === "noop") noop += 1;
							else written += 1;
						}
						return json({ ok: true, value: { forced: true, scope: "root-descendants", rootId, scanned: ids.length, written, noop, failed, dryRun } });
					}
					// An empty rootId means "sweep everything". That is the only place a
					// full sweep may still start from HTTP, and it is bounded three ways:
					// the scanner's single-flight guard (overlapping requests share one
					// sweep), its plan cache (planCacheSeconds), and maxScanSessions
					// (never more than N sessions per run). Before those guards a full
					// sweep decompressed every stored log, per request.
					const plan = await scanner.plan({ rootId: rootId !== "" ? rootId : undefined });
					const applied = await scanner.apply(plan, { dryRun });
					return json({
						ok: true,
						value: {
							written: applied.written,
							noop: applied.noop,
							dryRun: applied.dryRun,
							failed: applied.failed,
							skipped: applied.skipped,
						},
					});
				} catch (error) {
					const detail = stackOf(error);
					logger?.warn?.("[subagent-rescue] repair route failed: " + detail);
					return json({ ok: false, error: messageOf(error), detail }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/preset-status",
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async () => {
				try {
					if (presetRescue === undefined || presetRescue === null) {
						return json({ ok: false, error: "preset rescue is not mounted" }, 503);
					}
					const cfg = getConfig();
					const snapshots = await (typeof persistence === "function" ? persistence() : persistence)?.list?.();
					const tree = buildTree(snapshots ?? []);
					const plan = await presetRescue.plan({ tree, includeRoots: cfg.presetRepairRoots !== false });
					const byPreset = {};
					for (const row of plan.rows) {
						if (row.status !== "dead") continue;
						const key = String(row.preset ?? "(none)");
						byPreset[key] = (byPreset[key] ?? 0) + 1;
					}
					// The client needs the roster to offer a fallback picker; without it
					// the "改为预设" dropdown can only show "未设置".
					let roster = [];
					try {
						const live = await presetRescue.roster();
						roster = live === null ? [] : [...live.usable];
					} catch {
						roster = [];
					}
					return json({
						ok: true,
						value: {
							...plan.stats,
							byPreset,
							roster,
							rosterMissing: plan.rosterMissing,
							target: cfg.presetTarget || cfg.presetFallback || "",
							rootsIncluded: cfg.presetRepairRoots !== false,
						},
					});
				} catch (error) {
					const detail = stackOf(error);
					logger?.warn?.("[subagent-rescue] preset-status failed: " + detail);
					return json({ ok: false, error: messageOf(error), detail }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/preset-repair",
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				let body = {};
				try {
					body = (await request.json()) ?? {};
				} catch {
					body = {};
				}
				const cfg = getConfig();
				if (cfg.enabled === false || cfg.presetRescueEnabled === false) {
					return json({ ok: false, mode: "disabled", error: "preset rescue is disabled" }, 403);
				}
				const target = typeof body?.target === "string" && body.target !== "" ? body.target : cfg.presetTarget || cfg.presetFallback || "";
				if (target === "") {
					return json({ ok: false, mode: "no-target", error: "set a fallback preset first" }, 400);
				}
				try {
					const snapshots = await (typeof persistence === "function" ? persistence() : persistence)?.list?.();
					const tree = buildTree(snapshots ?? []);
					const scopedRootId = typeof body?.rootId === "string" && body.rootId !== "" ? body.rootId : undefined;
					const plan = await presetRescue.plan({
						tree,
						rootId: scopedRootId,
						includeRoots: cfg.presetRepairRoots !== false,
						target,
					});
					const applied = await presetRescue.apply(plan, { dryRun: body?.dryRun === true || cfg.dryRun === true });
					return json({ ok: true, value: { written: applied.written, noop: applied.noop, failed: applied.failed, skipped: applied.skipped, dryRun: applied.dryRun } });
				} catch (error) {
					const detail = stackOf(error);
					logger?.warn?.("[subagent-rescue] preset-repair failed: " + detail);
					return json({ ok: false, error: messageOf(error), detail }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/roots",
			methods: ["GET", "HEAD"],
			requestBody: "buffered",
			fetch: async (request) => {
				try {
					const includeArchived = queryParam(request.url, "archived") === "1";
					// `?id=` answers one exact session without waiting for the whole
					// list to load: the panel lets the operator type a root id and get
					// it selected immediately instead of refreshing and waiting.
					// `queryParam` yields `undefined` when the URL carries no query
					// string at all, so normalise before comparing. Comparing the raw
					// value against "" made every session fail `header.id !== onlyId`
					// and the panel rendered "没有主会话 0 个" on a plain refresh.
					const requestedId = queryParam(request.url, "id");
					const onlyId = typeof requestedId === "string" ? requestedId.trim() : "";
					const snapshots = await (typeof persistence === "function" ? persistence() : persistence)?.list?.();
					const tree = buildTree(snapshots ?? []);
					let archived = new Set();
					try {
						const registry = typeof workspaceRegistry === "function" ? workspaceRegistry() : workspaceRegistry;
						const ids = registry?.archivedSessionIds;
						if (Array.isArray(ids)) archived = new Set(ids);
					} catch {
						// Without the registry we simply cannot mark archived roots.
					}
					const roots = [];
					for (const snapshot of tree.byId.values()) {
						const header = snapshot.header;
						if (header === null || header === undefined) continue;
						if (typeof header.parentSession === "string" && header.parentSession !== "") continue;
						if (onlyId !== "" && header.id !== onlyId) continue;
						// An explicitly requested session bypasses the archive filter: the
						// operator named it, so answering "not found" would be wrong.
						if (onlyId === "" && !includeArchived && archived.has(header.id)) continue;
						// Resolve the name only for rows that survived every filter: the
						// cache probe is cheap but a plain refresh walks 700-1300
						// sessions, and the panel only shows the survivors.
						roots.push({
							sessionId: header.id,
							title: resolveTitle(header),
							archived: archived.has(header.id),
							children: (tree.childrenByParent.get(header.id) ?? []).length,
							cwd: header.cwd ?? null,
							createdAt: header.createdAt ?? null,
						});
					}
					roots.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
					return json({ ok: true, value: { roots, total: roots.length, archivedCount: archived.size } });
				} catch (error) {
					const detail = stackOf(error);
					logger?.warn?.("[subagent-rescue] roots route failed: " + detail);
					return json({ ok: false, error: messageOf(error), detail }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/delete-descendants",
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				let body = {};
				try {
					body = (await request.json()) ?? {};
				} catch {
					body = {};
				}
				const cfg = getConfig();
				if (cfg.enabled === false || cfg.cleanupEnabled === false || cfg.allowDelete !== true) {
					return json({ ok: false, mode: "disabled", error: "cleanup.delete is disabled by settings" }, 403);
				}
				if (body?.confirm !== true) return json({ ok: false, mode: "needs-confirm", error: "pass confirm:true" }, 400);
				const rootId = typeof body?.rootId === "string" ? body.rootId : "";
				if (rootId === "") return json({ ok: false, mode: "invalid", error: "missing rootId" }, 400);
				try {
					const snapshots = await (typeof persistence === "function" ? persistence() : persistence)?.list?.();
					const tree = buildTree(snapshots ?? []);
					if (!tree.byId.has(rootId)) return json({ ok: false, mode: "missing-root", error: "root session not found" }, 404);
					// Descendants only: the root session itself is never deleted here.
					const ids = [];
					const walk = (parent) => {
						for (const snapshot of tree.byId.values()) {
							if (snapshot.header?.parentSession !== parent) continue;
							ids.push(snapshot.header.id);
							walk(snapshot.header.id);
						}
					};
					walk(rootId);
					const deleted = [];
					const refused = [];
					for (const id of ids) {
						const result = await cleanup.remove(id, { confirm: true });
						if (result.ok === true && result.mode === "deleted") deleted.push(id);
						else refused.push({ sessionId: id, mode: result.mode, error: result.error ?? null });
					}
					return json({
						ok: true,
						value: { rootId, total: ids.length, deleted: deleted.length, refused: refused.length, refusedDetail: refused.slice(0, 20) },
					});
				} catch (error) {
					const detail = stackOf(error);
					logger?.warn?.("[subagent-rescue] delete-descendants failed: " + detail);
					return json({ ok: false, error: messageOf(error), detail }, 500);
				}
			},
		},
		{
			path: "/api/subagent-rescue/action",
			methods: ["POST"],
			requestBody: "buffered",
			fetch: async (request) => {
				let body;
				try {
					body = await request.json();
				} catch {
					return json({ ok: false, error: "invalid JSON body" }, 400);
				}
				const action = body?.action;
				const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
				if (action !== "close" && action !== "archive" && action !== "unarchive" && action !== "delete") {
					return json({ ok: false, error: "unknown action" }, 400);
				}
				if (sessionId === "") return json({ ok: false, error: "missing sessionId" }, 400);
				const cfg = getConfig();
				const denied = gate(action, cfg);
				if (denied !== null) return json({ ok: false, mode: "disabled", error: denied }, 403);
				try {
					const result =
						action === "close"
							? await cleanup.close(sessionId)
							: action === "archive"
								? await cleanup.archive(sessionId)
								: action === "unarchive"
									? await cleanup.unarchive(sessionId)
									: await cleanup.remove(sessionId, { confirm: body?.confirm === true });
					return json({ ok: result.ok !== false, value: result });
				} catch (error) {
					logger?.warn?.("[subagent-rescue] action " + action + " failed: " + messageOf(error));
					return json({ ok: false, error: messageOf(error) }, 500);
				}
			},
		},
	];

	const disposers = routes.map((route) => service.fetch.register(route));
	logger?.info?.(
		"[subagent-rescue] HTTP routes registered: " + routes.map((route) => route.path).join(", "),
	);
	return {
		dispose: () => {
			for (const dispose of disposers) {
				try {
					dispose();
				} catch {
					// Route teardown is best-effort.
				}
			}
		},
	};
}