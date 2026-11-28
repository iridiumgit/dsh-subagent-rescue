// Provider/model capability probing.
//
// Three outcomes, deliberately not two:
//   ok      — the provider is mounted and the exact route resolves;
//   invalid — the provider is gone, or the adapter rejects the exact route;
//   unknown — probing could not answer (timeout, llm service absent, adapter
//             threw something that is not a capability rejection).
//
// Only `invalid` may trigger a rewrite. Treating `unknown` as dead is how a
// transient outage would rewrite every subagent in the profile.

const STATUS = { OK: "ok", INVALID: "invalid", UNKNOWN: "unknown" };

export function createAvailability({ llm, timeoutMs = 3000, cacheTtlMs = 60_000, now = Date.now }) {
	const cache = new Map();

	function cached(key) {
		const entry = cache.get(key);
		if (entry === undefined) return undefined;
		if (now() - entry.at > cacheTtlMs) {
			cache.delete(key);
			return undefined;
		}
		return entry.result;
	}

	function remember(key, result) {
		// `unknown` is never cached: the next probe must be allowed to answer.
		if (result.status === STATUS.UNKNOWN) return result;
		cache.set(key, { at: now(), result });
		return result;
	}

	function invalidate() {
		cache.clear();
	}

	async function probe(route, options = {}) {
		if (route === null || route === undefined || typeof route.provider !== "string" || typeof route.model !== "string") {
			return { status: STATUS.INVALID, reason: "invalid-route", detail: "provider/model missing" };
		}
		if (route.provider === "" || route.model === "") {
			return { status: STATUS.INVALID, reason: "invalid-route", detail: "provider/model empty" };
		}
		const key = route.provider + "/" + route.model + "#" + (route.reasoningEffort ?? "");
		const hit = cached(key);
		if (hit !== undefined) return hit;

		if (llm === null || llm === undefined) {
			return remember(key, { status: STATUS.UNKNOWN, reason: "llm-unavailable", detail: "llm service is not mounted" });
		}

		let providers;
		try {
			providers = llm.listProviders();
		} catch (error) {
			return remember(key, { status: STATUS.UNKNOWN, reason: "llm-unavailable", detail: messageOf(error) });
		}
		if (!Array.isArray(providers)) {
			return remember(key, { status: STATUS.UNKNOWN, reason: "llm-unavailable", detail: "listProviders() returned no array" });
		}
		if (!providers.some((provider) => provider?.id === route.provider)) {
			return remember(key, {
				status: STATUS.INVALID,
				reason: "provider-missing",
				detail: "provider '" + route.provider + "' is not registered",
			});
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			await llm.resolveCallConfig(
				{
					provider: route.provider,
					model: route.model,
					...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
				},
				controller.signal,
			);
			return remember(key, { status: STATUS.OK, reason: "ok", detail: "" });
		} catch (error) {
			if (controller.signal.aborted || isAbort(error)) {
				return remember(key, { status: STATUS.UNKNOWN, reason: "timeout", detail: "probe exceeded " + timeoutMs + "ms" });
			}
			return remember(key, { status: STATUS.INVALID, reason: "model-rejected", detail: messageOf(error) });
		} finally {
			clearTimeout(timer);
		}
	}

	return { probe, invalidate, statusOf: () => STATUS, size: () => cache.size };
}

function isAbort(error) {
	return error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function messageOf(error) {
	if (error === null || error === undefined) return "unknown error";
	if (typeof error === "string") return error;
	const code = typeof error.code === "string" ? error.code + ": " : "";
	const message = typeof error.message === "string" ? error.message : String(error);
	return code + message;
}

export { STATUS };