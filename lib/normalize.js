// Pure normalization for the plugin configuration.
//
// Kept free of DSH imports so it can be unit-tested outside a running Host.
// `config.js` owns the schemastery schema and re-exports this function.

/** Clamp numbers, drop empty chain rows, and turn the empty effort string into undefined. */
export function normalizeConfig(raw) {
	// A volatile Config reaches apply() as a getter wrapper; read the live value.
	const source = raw !== null && typeof raw === "object" && typeof raw.get === "function" ? raw.get() : raw;
	const config = source !== null && typeof source === "object" ? source : {};
	const number = (value, fallback, min, max) => {
		const parsed = Number(value);
		if (!Number.isFinite(parsed)) return fallback;
		return Math.max(min, Math.min(max, Math.floor(parsed)));
	};
	const chain = Array.isArray(config.fallbackChain) ? config.fallbackChain : [];
	const fallbackChain = [];
	const seen = new Set();
	for (const entry of chain) {
		if (entry === null || typeof entry !== "object") continue;
		const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
		const model = typeof entry.model === "string" ? entry.model.trim() : "";
		if (provider === "" || model === "") continue;
		const effort = typeof entry.reasoningEffort === "string" ? entry.reasoningEffort.trim() : "";
		const key = provider + "/" + model + "/" + effort;
		if (seen.has(key)) continue;
		seen.add(key);
		const route = { provider, model };
		if (effort !== "") route.reasoningEffort = effort;
		fallbackChain.push(route);
	}
	const scope = config.scope === "all-sessions" ? "all-sessions" : "subagents";
	const emptyChainPolicy = config.emptyChainPolicy === "diagnose-only" ? "diagnose-only" : "follow-root";
	return {
		enabled: config.enabled !== false,
		fallbackChain,
		emptyChainPolicy,
		autoSwitchOnFailure: config.autoSwitchOnFailure !== false,
		failureThreshold: number(config.failureThreshold, 5, 1, 50),
		failureWindowMinutes: number(config.failureWindowMinutes, 30, 1, 1440),
		autoRepairOnSessionOpen: config.autoRepairOnSessionOpen !== false,
		repairOnStartup: config.repairOnStartup !== false,
		startupDelaySeconds: number(config.startupDelaySeconds, 8, 0, 120),
		scope,
		repairRootSessions: config.repairRootSessions !== false,
		pinInheritedChildren: config.pinInheritedChildren !== false,
		forceSubagentRoute: config.forceSubagentRoute === true,
		repairSelectionPolicy: config.repairSelectionPolicy === true,
		maxRepairsPerRun: number(config.maxRepairsPerRun, 50, 1, 500),
		// Load guards. Missing from this whitelist means `undefined` at runtime,
		// which silently disabled the cap and the cache — the two things that keep
		// a sweep bounded.
		maxScanSessions: number(config.maxScanSessions, 400, 1, 5000),
		planCacheSeconds: number(config.planCacheSeconds, 30, 0, 3600),
		dryRun: config.dryRun === true,
		auditLog: config.auditLog !== false,
		auditPath: typeof config.auditPath === "string" ? config.auditPath.trim() : "",
		capabilityTimeoutMs: number(config.capabilityTimeoutMs, 3000, 500, 30000),
		cacheTtlSeconds: number(config.cacheTtlSeconds, 60, 5, 3600),
		presetRescueEnabled: config.presetRescueEnabled !== false,
		presetTarget: typeof config.presetTarget === "string" ? config.presetTarget.trim() : "",
		presetRepairRoots: config.presetRepairRoots !== false,
		presetFallback: typeof config.presetFallback === "string" ? config.presetFallback.trim() : "",
		rescueEnabled: config.rescueEnabled !== false,
		cleanupEnabled: config.cleanupEnabled !== false,
		capacityEnabled: config.capacityEnabled !== false,
		allowClose: config.allowClose !== false,
		allowArchive: config.allowArchive !== false,
		allowDelete: config.allowDelete === true,
		reuseEnabled: config.reuseEnabled !== false,
		reuseHint: config.reuseHint !== false,
		reusePolicy: config.reusePolicy === "deny" ? "deny" : "hint",
		reuseMaxListed: number(config.reuseMaxListed, 6, 1, 20),
		reuseCacheSeconds: number(config.reuseCacheSeconds, 60, 5, 600),
	};
}