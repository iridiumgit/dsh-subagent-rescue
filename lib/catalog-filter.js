// Hide catalog entries whose child Session no longer exists.
//
// `subagent/catalog` events live in the PARENT session log and are append-only
// — deleting a child's directory does not remove the parent's discovery fact,
// and deleting log lines would break event seq/surface references. The
// supported route (same as dsh-subagent-manager) is to wrap the projection's
// wire view and filter client-visible values.
//
// "Deleted" means: the parent's catalog names the child, but session
// persistence has no artifact for it.

export function filterCatalogRows(value, deleted) {
	if (!Array.isArray(value)) return value;
	if (!(deleted instanceof Set) || deleted.size === 0) return value;
	let changed = false;
	const next = value.filter((entry) => {
		if (entry !== null && typeof entry === "object" && typeof entry.id === "string" && deleted.has(entry.id)) {
			changed = true;
			return false;
		}
		return true;
	});
	return changed ? next : value;
}

export function createCatalogFilter({ ctx, persistence, logger }) {
	let deleted = new Set();
	let ready = false;
	let inflight = null;

	const persistenceOf = () => {
		try {
			return typeof persistence === "function" ? persistence() : persistence;
		} catch {
			return undefined;
		}
	};
	const service = (name) => {
		try {
			return ctx.get(name);
		} catch {
			return undefined;
		}
	};

	async function scan() {
		const next = new Set();
		let roots = [];
		try {
			roots = (ctx.sessions?.list?.() ?? []).filter((session) => {
				const header = session?.header;
				if (header === null || header === undefined) return false;
				if (header.origin === "subagent") return false;
				return typeof header.parentSession !== "string" || header.parentSession === "";
			});
		} catch {
			return next;
		}
		for (const root of roots) {
			let entries;
			try {
				entries = await ctx.subagents.listDescendants(root.id);
			} catch {
				continue;
			}
			for (const entry of Array.isArray(entries) ? entries : []) {
				if (entry?.kind === "diagnostic" || typeof entry?.id !== "string" || next.has(entry.id)) continue;
				try {
					const snapshot = await persistenceOf()?.stat?.(entry.id);
					if (snapshot === undefined || snapshot === null) next.add(entry.id);
				} catch {
					// An unreadable stat is not proof of deletion; keep the entry.
				}
			}
		}
		return next;
	}

	async function refresh() {
		if (inflight !== null) return inflight;
		inflight = (async () => {
			try {
				deleted = await scan();
				ready = true;
				if (deleted.size > 0) {
					logger?.info?.("[subagent-rescue] catalog filter: " + deleted.size + " catalog entries point at missing sessions");
				}
			} catch (error) {
				logger?.warn?.("[subagent-rescue] catalog scan failed: " + (error?.message ?? error));
			} finally {
				inflight = null;
			}
		})();
		return inflight;
	}

	function install() {
		const registry = service("sessionProjections");
		const registration = registry?.registrations?.get?.("subagentCatalog");
		const wire = registration?.def?.wire;
		if (wire === undefined || typeof wire.view !== "function") return () => {};
		if (wire.view.__subagentRescueCatalogFilter === true) return () => {};
		const original = wire.view;
		const wrapped = (state) => {
			const value = original(state);
			return ready ? filterCatalogRows(value, deleted) : value;
		};
		wrapped.__subagentRescueCatalogFilter = true;
		try {
			wire.view = wrapped;
		} catch (error) {
			logger?.warn?.("[subagent-rescue] catalog filter install failed: " + (error?.message ?? error));
			return () => {};
		}
		return () => {
			if (wire.view === wrapped) {
				try {
					wire.view = original;
				} catch {
					// The registry may already be gone during teardown.
				}
			}
		};
	}

	return { refresh, install, deleted: () => deleted, ready: () => ready };
}