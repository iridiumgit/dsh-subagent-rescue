// Reuse advisor: make the model SEE the subagents it could continue.
//
// The native tools only expose `list_agents`; nothing in the prompt tells the
// model that a finished-but-continuable child is still available. That is why
// sessions keep spawning fresh children and pile them up. This module keeps a
// small cached inventory of continuable descendants and contributes one
// runtime-context line to every step, plus an optional hard gate on the
// delegation tools.
//
// It never writes sessions, never resumes an agent, and never fabricates a
// child: `subagents.listDescendants` is a catalog read.

const SOURCE = "runtime-context";

function isRootSession(session) {
	if (session === null || session === undefined) return false;
	const header = session.header;
	if (header === null || header === undefined) return false;
	if (header.origin === "subagent") return false;
	return typeof header.parentSession !== "string" || header.parentSession === "";
}

function labelOf(entry) {
	if (typeof entry?.path === "string" && entry.path !== "") return entry.path;
	if (typeof entry?.label === "string" && entry.label !== "") return entry.label;
	if (typeof entry?.name === "string" && entry.name !== "") return entry.name;
	return typeof entry?.id === "string" ? entry.id : "(unnamed)";
}

function usable(entry) {
	return entry !== null && typeof entry === "object" && entry.kind !== "diagnostic" && typeof entry.id === "string";
}

export function renderReuseText(entries, { maxListed = 6, policy = "hint" } = {}) {
	const rows = (Array.isArray(entries) ? entries : []).filter(usable);
	if (rows.length === 0) return "";
	const listed = rows.slice(0, maxListed).map((entry) => {
		const depth = typeof entry.depth === "number" ? " depth " + entry.depth : "";
		const children = entry.hasChildren === true ? " +children" : "";
		return "- " + labelOf(entry) + depth + children;
	});
	const more = rows.length > listed.length ? "\n… " + (rows.length - listed.length) + " more" : "";
	const tail =
		policy === "deny"
			? "A new subagent call is REFUSED while this list is non-empty unless the caller passes force_new:true. Continue an existing child with send_message instead."
			: "REUSE RULES — these are rules, not suggestions:\n" +
				"· A follow-up round of the SAME task, the same role, or the same module MUST continue an existing child with send_message. Spawning a fresh child named \"xxx-retest\", \"xxx-final\", \"xxx2\" or \"xxx-again\" is the exact anti-pattern that piled up redundant live children in past sessions.\n" +
				"· Unsure which name fits? Call list_agents first, then send_message.\n" +
				"· Create a new subagent only for a genuinely new context: a different domain, or work that shares no state with any child listed above.\n" +
				"· A child that already finished is still continuable — finishing a task is not a reason to spawn a replacement.";
	return (
		"<system-reminder>\nReusable subagents in this tree (" + rows.length + "):\n" +
		listed.join("\n") +
		more +
		"\n" +
		tail +
		"\n</system-reminder>"
	);
}

/** Build one runtime-context user message; the loop treats it as a snapshot. */
export function buildReuseMessage(text) {
	return {
		role: "user",
		id: "reuse-" + Date.now().toString(36),
		content: [{ type: "text", text }],
		source: { kind: SOURCE, form: "snapshot", sections: [] },
	};
}

export function createReuseAdvisor({ subagents, sessions, config, logger }) {
	const cfg = () => (typeof config === "function" ? config() : config);
	let cachedText = "";
	let cachedCount = 0;
	let cachedAt = 0;
	let refreshing = null;

	function enabled() {
		return cfg().reuseEnabled !== false && cfg().reuseHint !== false;
	}

	async function collect() {
		if (subagents === null || subagents === undefined || typeof subagents.listDescendants !== "function") return [];
		const live =
			sessions !== null && sessions !== undefined && typeof sessions.list === "function" ? sessions.list() : [];
		const roots = live.filter(isRootSession);
		const rows = [];
		const seen = new Set();
		for (const root of roots) {
			try {
				const list = await subagents.listDescendants(root.id);
				for (const entry of Array.isArray(list) ? list : []) {
					if (!usable(entry) || seen.has(entry.id)) continue;
					seen.add(entry.id);
					rows.push(entry);
				}
			} catch (error) {
				logger?.warn?.("[subagent-rescue] listDescendants failed for " + String(root.id) + ": " + (error?.message ?? error));
			}
		}
		return rows;
	}

	async function refresh() {
		if (refreshing !== null) return refreshing;
		refreshing = (async () => {
			try {
				const rows = await collect();
				cachedText = renderReuseText(rows, { maxListed: cfg().reuseMaxListed ?? 6, policy: cfg().reusePolicy ?? "hint" });
				cachedCount = rows.length;
				cachedAt = Date.now();
			} catch (error) {
				logger?.warn?.("[subagent-rescue] reuse refresh failed: " + (error?.message ?? error));
			} finally {
				refreshing = null;
			}
		})();
		return refreshing;
	}

	function text() {
		if (!enabled()) return "";
		if (cachedText === "") return "";
		// A stale inventory is worse than none: hide it after the TTL.
		const ttlMs = Math.max(5, cfg().reuseCacheSeconds ?? 60) * 1000;
		if (Date.now() - cachedAt > ttlMs) return "";
		return cachedText;
	}

	/** Optional hard gate: deny a new delegation while a reusable child exists. */
	async function gate(toolName, agent, args) {
		if (!enabled()) return undefined;
		if (cfg().reusePolicy !== "deny") return undefined;
		if (toolName !== "subagent" && toolName !== "subagent_fork") return undefined;
		if (args?.force_new === true) return undefined;
		await refresh();
		if (cachedCount === 0) return undefined;
		return {
			kind: "deny",
			reason:
				"[subagent-rescue] " +
				cachedCount +
				" reusable subagents are available in this tree. Continue one with send_message (use list_agents for names), or pass force_new:true if this task genuinely needs a new child.",
		};
	}

	return { refresh, text, gate, count: () => cachedCount, at: () => cachedAt };
}