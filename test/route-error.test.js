import assert from "node:assert/strict";
import test from "node:test";
import { classifyRouteError, fatalReasonLabel } from "../lib/route-error.js";

// The capability probe cannot see an exhausted balance: it resolves metadata
// and sends no request, so it reports `ok` while every real call returns 402.
// These cases pin the classifier that replaces the probe for that class of
// failure, and — just as important — pin what must stay non-fatal.

// The exact body the user hit, reproduced from the failing run.
const QUOTA_BODY = {
	code: "insufficient_balance",
	details: { coding_plan_exhausted: true, reset_at: "2026-12-01T20:01:35Z" },
	message:
		"[code=insufficient_balance] Coding Plan quota is exhausted and wallet balance is insufficient. Please top up your wallet to continue now. Coding Plan quota resets at 2026-12-01T20:01:35Z; this does not replenish your wallet.",
	type: "insufficient_balance",
};

/** A failure record shaped exactly like `LlmError.failure`. */
function failureRecord({ message, code, status }) {
	return { message, code, ...(status === undefined ? {} : { status }) };
}

/** A live LlmError stand-in: top-level facts plus the frozen failure record. */
function llmError({ message, code, status }) {
	const error = new Error(message);
	error.name = "LlmError";
	error.code = code;
	if (status !== undefined) error.status = status;
	error.failure = failureRecord({ message, code, status });
	return error;
}

test("the real 402 quota report is fatal", () => {
	const error = llmError({ message: String(402) + ": " + JSON.stringify(QUOTA_BODY), code: "insufficient_balance", status: 402 });
	const verdict = classifyRouteError(error);
	assert.equal(verdict.fatal, true, "an exhausted coding plan must be switched away from, not retried");
	assert.equal(verdict.reason, "quota-exhausted");
	assert.match(verdict.detail, /insufficient_balance/, "the provider's own wording must survive into the detail");
});

test("a bare insufficient_balance code with no HTTP status is still fatal", () => {
	for (const verdict of [
		classifyRouteError(failureRecord({ message: "insufficient_balance", code: "insufficient_balance" })),
		classifyRouteError(new Error("insufficient_balance")),
		classifyRouteError(llmError({ message: "insufficient_balance", code: "insufficient_balance" })),
	]) {
		assert.equal(verdict.fatal, true, "quota wording alone must be enough; the status field is often dropped in transit");
		assert.equal(verdict.reason, "quota-exhausted");
	}
});

test("provider quota phrasing variants are fatal", () => {
	const phrases = [
		"quota exceeded",
		"usage limit exceeded",
		"You exceeded your current quota",
		"out of credits",
		"balance exhausted",
		"credits depleted",
		"insufficient_quota",
		"insufficient balance",
	];
	for (const phrase of phrases) {
		const verdict = classifyRouteError(new Error(phrase));
		assert.equal(verdict.fatal, true, phrase + " must be classified as quota-exhausted");
		assert.equal(verdict.reason, "quota-exhausted", phrase);
	}
});

test("the canonical quota codes are fatal without any wording", () => {
	for (const code of ["QUOTA", "ACCOUNT_QUOTA"]) {
		assert.equal(classifyRouteError(llmError({ message: "request rejected", code })).fatal, true, code);
		assert.equal(classifyRouteError(failureRecord({ message: "request rejected", code })).fatal, true, code);
	}
});

test("an unusable credential is fatal", () => {
	const verdict = classifyRouteError(llmError({ message: "credential rejected", code: "INVALID_CREDENTIAL" }));
	assert.equal(verdict.fatal, true, "a malformed key fails identically on every attempt");
	assert.equal(verdict.reason, "invalid-credential");
	assert.equal(fatalReasonLabel(verdict.reason), "凭证失效");
});

test("a 402 status alone is fatal", () => {
	const verdict = classifyRouteError(llmError({ message: "payment required", code: "UNKNOWN", status: 402 }));
	assert.equal(verdict.fatal, true);
	assert.equal(verdict.reason, "quota-exhausted");
});

// --- negative controls: switching the model is the wrong response here.

test("a rate limit stays non-fatal", () => {
	for (const verdict of [
		classifyRouteError(llmError({ message: "rate limit exceeded", code: "RATE_LIMIT" })),
		classifyRouteError(llmError({ message: "too many requests", code: "UNKNOWN", status: 429 })),
	]) {
		assert.equal(verdict.fatal, false, "a rate limit clears on its own; switching models would churn routes");
		assert.equal(verdict.reason, "rate-limited");
	}
});

test("timeouts, transport, server and abort failures stay non-fatal", () => {
	for (const code of ["TIMEOUT", "TRANSPORT", "SERVER", "ABORTED"]) {
		const verdict = classifyRouteError(llmError({ message: "request failed", code }));
		assert.equal(verdict.fatal, false, code + " is transient");
	}
	assert.equal(classifyRouteError(llmError({ message: "bad gateway", code: "UNKNOWN", status: 502 })).fatal, false);
	assert.equal(classifyRouteError(llmError({ message: "gateway timeout", code: "UNKNOWN", status: 504 })).fatal, false);
});

test("context-window overflow stays non-fatal", () => {
	const verdict = classifyRouteError(llmError({ message: "context window exceeded", code: "CONTEXT_WINDOW_EXCEEDED" }));
	assert.equal(verdict.fatal, false, "another model does not make the prompt smaller; compaction does");
	assert.equal(verdict.reason, "context-window-exceeded");
});

test("an ordinary error is not fatal", () => {
	assert.equal(classifyRouteError(new Error("boom")).fatal, false);
	assert.equal(classifyRouteError(new Error("boom")).reason, "unknown");
});

// --- robustness: the listener runs inside agent error handling and must not throw.

test("a 402 hidden in the cause chain is still found", () => {
	const inner = llmError({ message: "402: quota", code: "insufficient_balance", status: 402 });
	const outer = new Error("fetch failed", { cause: inner });
	const verdict = classifyRouteError(outer);
	assert.equal(verdict.fatal, true, "the wrapper's own message says nothing about the quota");
	assert.match(verdict.detail, /insufficient_balance/);
});

test("a deeply nested cause does not recurse forever", () => {
	const deep = llmError({ message: "insufficient_balance", code: "insufficient_balance" });
	let wrapper = deep;
	for (let i = 0; i < 40; i++) wrapper = new Error("wrap " + i, { cause: wrapper });
	// Deeper than the walk limit, so this legitimately reads as unknown; what
	// matters is that it returns instead of blowing the stack.
	const verdict = classifyRouteError(wrapper);
	assert.equal(typeof verdict.fatal, "boolean");

	const loop = new Error("self");
	loop.cause = loop;
	assert.equal(classifyRouteError(loop).fatal, false, "a circular cause must not hang");
});

test("an AggregateError member carrying the quota is found", () => {
	const quota = llmError({ message: "insufficient_balance", code: "insufficient_balance" });
	const aggregate = new AggregateError([new Error("side failure"), quota], "stream failed");
	assert.equal(classifyRouteError(aggregate).fatal, true);
});

test("empty and non-error inputs return a verdict instead of throwing", () => {
	for (const input of [null, undefined, "", 0, 42, {}, [], () => {}, Symbol("x")]) {
		const verdict = classifyRouteError(input);
		assert.equal(typeof verdict, "object");
		assert.equal(verdict.fatal, false);
		assert.equal(typeof verdict.reason, "string");
		assert.equal(typeof verdict.detail, "string");
	}
});

test("a throwing getter does not escape", () => {
	const hostile = {};
	Object.defineProperty(hostile, "message", {
		get() {
			throw new Error("nope");
		},
	});
	const verdict = classifyRouteError(hostile);
	assert.equal(verdict.fatal, false);
});

test("labels used in the prompt-side advice are human readable", () => {
	assert.equal(fatalReasonLabel("quota-exhausted"), "额度耗尽");
	assert.equal(fatalReasonLabel("invalid-credential"), "凭证失效");
});