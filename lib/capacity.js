// Read and write the official subagent capacity: `subagent.maxActiveSubagents`.
//
// The value bounds live + materializing children per subagent tree (root does
// not consume a slot). Raising it admits more children in existing trees;
// lowering it leaves residents running and refuses further admissions.

function findNamespace(forms, id) {
	const list = Array.isArray(forms) ? forms : Array.isArray(forms?.namespaces) ? forms.namespaces : [];
	return list.find((row) => row?.ns === id);
}

export function createCapacity({ settings, logger }) {
	const settingsOf = () => (typeof settings === "function" ? settings() : settings);
	function available() {
		const value = settingsOf();
		return value !== null && value !== undefined && typeof value.describe === "function";
	}

	function read() {
		if (!available()) return { available: false, value: null, revision: null, writable: false };
		let row;
		try {
			row = findNamespace(settingsOf().describe(), "subagent");
		} catch (error) {
			logger?.warn?.("[subagent-rescue] settings.describe failed: " + (error?.message ?? error));
			return { available: false, value: null, revision: null, writable: false };
		}
		if (row === undefined) return { available: false, value: null, revision: null, writable: false };
		const raw = row.value?.maxActiveSubagents;
		return {
			available: true,
			value: Number.isInteger(raw) ? raw : 8,
			revision: row.revision ?? null,
			writable: row.writable !== false,
		};
	}

	async function write(next) {
		if (!Number.isInteger(next) || next < 1 || next > 256) {
			return { ok: false, mode: "invalid", error: "maxActiveSubagents must be an integer from 1 to 256" };
		}
		const current = read();
		if (!current.available) return { ok: false, mode: "unavailable", error: "the subagent settings namespace is not mounted" };
		if (!current.writable) return { ok: false, mode: "read-only", error: "the subagent settings namespace is read-only" };
		try {
			await settingsOf().update("subagent", { maxActiveSubagents: next }, current.revision ?? undefined);
			return { ok: true, mode: "written", ...read() };
		} catch (error) {
			return { ok: false, mode: "failed", error: error?.message ?? String(error) };
		}
	}

	return { read, write };
}