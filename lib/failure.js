// Rolling per-route failure counter.
//
// A key is `sessionId|provider/model`. A success (a new request/header) clears
// every key of that session. Failures older than the window are discarded, so
// one bad afternoon does not switch a route forever.

export function createFailureTracker({ threshold = 5, windowMs = 30 * 60 * 1000, now = Date.now } = {}) {
	const entries = new Map();

	function record(key) {
		const at = now();
		const entry = entries.get(key);
		if (entry === undefined || at - entry.lastAt > windowMs) {
			entries.set(key, { count: 1, firstAt: at, lastAt: at });
			return 1;
		}
		entry.count += 1;
		entry.lastAt = at;
		return entry.count;
	}

	function countOf(key) {
		const entry = entries.get(key);
		if (entry === undefined) return 0;
		if (now() - entry.lastAt > windowMs) {
			entries.delete(key);
			return 0;
		}
		return entry.count;
	}

	function clear(key) {
		entries.delete(key);
	}

	function clearSession(sessionId) {
		const prefix = sessionId + "|";
		for (const key of [...entries.keys()]) {
			if (key.startsWith(prefix)) entries.delete(key);
		}
	}

	function shouldSwitch(key) {
		return countOf(key) >= threshold;
	}

	return { record, countOf, clear, clearSession, shouldSwitch, threshold, size: () => entries.size };
}

export function failureKey(sessionId, route) {
	if (route === null || route === undefined) return sessionId + "|?/?";
	return sessionId + "|" + route.provider + "/" + route.model;
}