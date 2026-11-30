// Cleanup primitives: release a resident child, archive, or permanently delete.
//
// These are the operations the native tools do not expose:
//   close     -> ctx.subagents.drainChildren(parent, [id])  (frees the AgentHandle)
//   archive   -> ctx.workspaceRegistry.archiveSession(id,{stopActivity:true})
//   delete    -> remove the session directory reported by persistence.stat().location
//
// Nothing here touches a root session. Delete is refused unless the target is a
// subagent, not live, has no children, and the caller passed confirm:true.

import { dirname } from "node:path";
import { rm } from "node:fs/promises";

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	return (typeof error.name === "string" ? error.name + ": " : "") + (error.message ?? String(error));
}

export function createCleanup({ subagents, agents, sessions, persistence, workspaceRegistry, logger }) {
	const persistenceOf = () => (typeof persistence === "function" ? persistence() : persistence);
	const registryOf = () => (typeof workspaceRegistry === "function" ? workspaceRegistry() : workspaceRegistry);
	async function headerOf(id) {
		const live = sessions?.get?.(id);
		if (live !== undefined && live !== null) return { header: live.header, live: true };
		const snapshot = await persistenceOf()?.stat?.(id);
		return snapshot === undefined || snapshot === null ? { header: null, live: false } : { header: snapshot.header, live: false };
	}

	async function close(id) {
		const { header, live } = await headerOf(id);
		if (header === null) return { ok: false, mode: "missing" };
		if (!live) return { ok: true, mode: "not-resident" };
		const parent = agents?.get?.(header.parentSession);
		if (parent === undefined) return { ok: false, mode: "parent-offline" };
		if (typeof subagents?.drainChildren !== "function") return { ok: false, mode: "unsupported" };
		try {
			await subagents.drainChildren(parent, [id]);
			return { ok: true, mode: "closed" };
		} catch (error) {
			logger?.warn?.("[subagent-rescue] close failed for " + id + ": " + messageOf(error));
			return { ok: false, mode: "close-failed", error: messageOf(error) };
		}
	}

	async function archive(id) {
		const { header } = await headerOf(id);
		if (header === null) return { ok: false, mode: "missing" };
		try {
			await registryOf().archiveSession(id, { stopActivity: true });
			return { ok: true, mode: "archived" };
		} catch (error) {
			return { ok: false, mode: "archive-failed", error: messageOf(error) };
		}
	}

	async function unarchive(id) {
		try {
			await registryOf()?.unarchiveSession?.(id);
			return { ok: true, mode: "unarchived" };
		} catch (error) {
			return { ok: false, mode: "unarchive-failed", error: messageOf(error) };
		}
	}

	async function childrenOf(id) {
		const snapshots = await persistenceOf()?.list?.() ?? [];
		return snapshots.filter((snapshot) => snapshot?.header?.parentSession === id);
	}

	async function remove(id, { confirm = false } = {}) {
		if (confirm !== true) return { ok: false, mode: "needs-confirm" };
		const { header, live } = await headerOf(id);
		if (header === null) return { ok: false, mode: "missing" };
		if (typeof header.parentSession !== "string" || header.parentSession === "") {
			return { ok: false, mode: "not-subagent" };
		}
		if (live) return { ok: false, mode: "live" };
		const children = await childrenOf(id);
		if (children.length > 0) return { ok: false, mode: "has-children", count: children.length };
		const snapshot = await persistenceOf()?.stat?.(id);
		const path = snapshot?.location?.path;
		if (typeof path !== "string" || path === "") {
			return { ok: false, mode: "no-location" };
		}
		const directory = dirname(path);
		try {
			await rm(directory, { recursive: true, force: true });
		} catch (error) {
			return { ok: false, mode: "delete-failed", error: messageOf(error) };
		}
		try {
			await registryOf()?.unarchiveSession?.(id);
		} catch {
			// Removing the directory is the durable part; the archive set is best-effort.
		}
		return { ok: true, mode: "deleted", path: directory };
	}

	return { close, archive, unarchive, remove, headerOf };
}