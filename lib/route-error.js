// Route-failure classification.
//
// The capability probe in `availability.js` answers one question: "does this
// provider still advertise this exact model?" It calls `llm.resolveCallConfig`,
// which only resolves metadata — no request is sent, no balance is read. So an
// exhausted coding plan is invisible to the probe: it reports `ok` while every
// real call returns 402. The rescue plugin consequently never switched, and the
// user was left on a route that could not work until the quota reset.
//
// This module answers the complementary question from the failure itself:
// "would retrying this route ever succeed?" Two groups:
//   fatal    — quota/balance exhausted, account quota exhausted, or the stored
//              credential is unusable. Retrying burns requests and cannot work,
//              so the route must be switched immediately, without waiting for
//              `failureThreshold`.
//   transient — rate limits, timeouts, transport errors, 5xx, aborts, and
//              context-window overflow. A different model is not the fix (for
//              context overflow the fix is compaction), so these stay on the
//              conservative path: count failures, switch only past the
//              threshold, never reshuffle the main session on a hiccup.
//
// `@deepseek-ai/dsh-llm` cannot be imported from a plugin (ERR_MODULE_NOT_FOUND
// at runtime), so the provider-wording predicate is reimplemented here. The
// patterns are copied verbatim from the host's `isQuotaExceededError` so a
// message the host classifies as an exhausted quota reads the same way here.

/** One provider-ish string of text; everything gathered is matched against this set. */
const QUOTA_PATTERNS = [
	/\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i,
	/\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i,
	/\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i,
	/\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i,
	/\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i,
];

/** Canonical host codes for an exhausted account quota or balance. */
const QUOTA_CODES = ["QUOTA", "ACCOUNT_QUOTA"];
const INVALID_CREDENTIAL_CODE = "INVALID_CREDENTIAL";
const CONTEXT_WINDOW_EXCEEDED_CODE = "CONTEXT_WINDOW_EXCEEDED";

const QUOTA_REASON = "quota-exhausted";
const CREDENTIAL_REASON = "invalid-credential";

/** How deep the `cause`/`errors` chain is walked before we stop. */
const MAX_DEPTH = 5;

function isObject(value) {
	return value !== null && typeof value === "object";
}

function pushText(state, value) {
	// A live LlmError repeats its message inside `failure`; keeping the first
	// copy is enough for matching and keeps the reported detail readable.
	if (typeof value === "string" && value !== "" && !state.texts.has(value)) {
		state.texts.add(value);
		state.parts.push(value);
	}
}

/** Accept only a plausible HTTP status; anything else is ignored. */
function pushStatus(state, value) {
	if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) state.statuses.add(value);
}

function pushCode(state, value) {
	if (typeof value !== "string" || value === "") return;
	state.codes.add(value);
	// Some providers put the only recognisable wording in `code`
	// (`{code: "insufficient_balance", message: "Payment required"}`), so a code
	// is also matched as text rather than trusted by name alone.
	pushText(state, value);
}

/**
 * Walk one error (or failure record) and fold its identifying text into `state`.
 *
 * A live `LlmError` carries both top-level fields and a frozen `failure` record
 * with the same facts; a waterfall's `payload.failure` is that record alone,
 * sometimes wrapped in an `AggregateError`. All three shapes are read from the
 * same field names, so one walk covers them.
 */
function collect(state, value, depth) {
	if (depth > MAX_DEPTH) return;
	if (typeof value === "string") {
		pushText(state, value);
		return;
	}
	if (!isObject(value)) return;
	// A cause chain can loop (a wrapper pointing at itself); visit each object once.
	if (state.seen.has(value)) return;
	state.seen.add(value);

	pushCode(state, value.code);
	pushText(state, value.type);
	pushText(state, value.message);
	pushStatus(state, value.status);

	const failure = value.failure;
	if (isObject(failure)) {
		pushCode(state, failure.code);
		pushText(state, failure.type);
		pushText(state, failure.message);
		pushStatus(state, failure.status);
		collect(state, failure, depth + 1);
	}

	collect(state, value.cause, depth + 1);
	// AggregateError wraps the members that actually failed; `errorChain` in the
	// host renders them, so a wrapped 402 must be found the same way.
	if (Array.isArray(value.errors)) {
		for (const member of value.errors) collect(state, member, depth + 1);
	}
}

/**
 * Classify one route failure.
 *
 * Never throws: a listener that dies would take the rescue path with it, and a
 * malformed payload is exactly the moment we most need a verdict.
 *
 * @param error any thrown value, `LlmFailure` record, string, or null.
 * @returns {{ fatal: boolean, reason: string, detail: string }} `fatal` is true
 *   only for an exhausted quota/balance or an unusable credential.
 */
export function classifyRouteError(error) {
	const state = { parts: [], texts: new Set(), codes: new Set(), statuses: new Set(), seen: new Set() };
	try {
		collect(state, error, 0);
	} catch {
		// A hostile getter or proxy must not break the caller.
		return { fatal: false, reason: "unclassified", detail: state.parts.join(" | ") };
	}

	const detail = state.parts.join(" | ");
	const hasStatus = (status) => state.statuses.has(status);

	// --- fatal: the route cannot work again until the operator tops up or fixes
	// the credential, so switching immediately is the only useful action.
	for (const pattern of QUOTA_PATTERNS) {
		if (pattern.test(detail)) return { fatal: true, reason: QUOTA_REASON, detail };
	}
	for (const code of QUOTA_CODES) {
		if (state.codes.has(code)) return { fatal: true, reason: QUOTA_REASON, detail };
	}
	// 402 Payment Required is the billed-side signal for the same condition.
	if (hasStatus(402)) return { fatal: true, reason: QUOTA_REASON, detail };
	if (state.codes.has(INVALID_CREDENTIAL_CODE)) return { fatal: true, reason: CREDENTIAL_REASON, detail };

	// --- transient: explicitly not fatal. Each case names itself so the log
	// says why we stayed put.
	if (state.codes.has("RATE_LIMIT") || hasStatus(429)) return { fatal: false, reason: "rate-limited", detail };
	// Swapping models cannot fix an oversized prompt; compaction is the remedy.
	if (state.codes.has(CONTEXT_WINDOW_EXCEEDED_CODE)) {
		return { fatal: false, reason: "context-window-exceeded", detail };
	}
	if (state.codes.has("ABORTED")) return { fatal: false, reason: "aborted", detail };
	if (state.codes.has("TIMEOUT")) return { fatal: false, reason: "timeout", detail };
	if (state.codes.has("TRANSPORT")) return { fatal: false, reason: "transport", detail };
	if (state.codes.has("SERVER")) return { fatal: false, reason: "server", detail };
	for (const status of state.statuses) {
		if (status >= 500 && status <= 599) return { fatal: false, reason: "server", detail };
	}

	return { fatal: false, reason: "unknown", detail };
}

/** Human wording for the prompt-side advice line. */
export function fatalReasonLabel(reason) {
	return reason === CREDENTIAL_REASON ? "凭证失效" : "额度耗尽";
}

export { QUOTA_PATTERNS, MAX_DEPTH };