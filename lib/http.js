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

export function createRescueRoutes({ connection, inventory, cleanup, capacity, scanner, fastStatus, presetRescue, repairer, persistence, getConfig, logger }) {
	const resolve = () => {
		try {
			return connection ?? null;
		} catch {
			return null;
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
					// Fast path: read the modelSelection projection (no log
					// decompression). Fall back to the full scanner on any failure.
					if (fastStatus !== null && fastStatus !== undefined) {
						try {
							value = await fastStatus.status();
						} catch (error) {
							logger?.warn?.("[subagent-rescue] fast status failed, falling back: " + messageOf(error));
							value = null;
						}
					}
					if (value === null) {
						const plan = await scanner.plan({});
						const dead = plan.rows.filter((row) => row.status === "dead");
						const byRoute = {};
						for (const row of dead) {
							const key = String(row.route ?? "(unknown)");
							byRoute[key] = (byRoute[key] ?? 0) + 1;
						}
						value = {
							scanned: plan.rows.length,
							dead: dead.length,
							repairable: plan.candidates.length,
							deferred: plan.deferred.length,
							byRoute,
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
				try {
					const plan = await scanner.plan({});
					const applied = await scanner.apply(plan, { dryRun: body?.dryRun === true || cfg.dryRun === true });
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
					return json({
						ok: true,
						value: {
							...plan.stats,
							byPreset,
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
					const plan = await presetRescue.plan({ tree, includeRoots: cfg.presetRepairRoots !== false, target });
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