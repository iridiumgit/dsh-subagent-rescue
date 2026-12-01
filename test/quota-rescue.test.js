import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/index.js";

// The failure the user hit: a 402 coding-plan exhaustion on a subagent. The
// capability probe cannot see it (it resolves metadata and sends no request, so
// it keeps answering `ok` while every real call fails), and one or two failures
// never reach the threshold of five. These tests pin the behaviour at the
// listener boundary: the switch must happen on the first fatal failure, and the
// conservative paths must stay conservative.

const QUOTA_FAILURE = {
	message:
		"[code=insufficient_balance] Coding Plan quota is exhausted and wallet balance is insufficient. Please top up your wallet to continue now. Coding Plan quota resets at 2026-12-01T20:01:35Z; this does not replenish your wallet.",
	code: "insufficient_balance",
	status: 402,
};

/** A live LlmError-shaped value, as `agent/error` receives it. */
function llmError(failure) {
	const error = new Error(failure.message);
	error.name = "LlmError";
	error.code = failure.code;
	if (failure.status !== undefined) error.status = failure.status;
	error.failure = { ...failure };
	return error;
}

function header(provider, model, extra = {}) {
	return { type: "request/header", seq: 0, time: 0, data: { header: { config: { provider, model } } } };
}

const SUBAGENT_HEADER = { version: 4, id: "child", createdAt: 0, parentSession: "root", origin: "subagent" };
const ROOT_HEADER = { version: 4, id: "root", createdAt: 0 };

/** One live session plus the events appended to it. */
function makeSession(id, sessionHeader, events, extra = {}) {
	const live = { id, header: sessionHeader, events, appended: [], ...extra };
	live.snapshotEvents = () => live.events;
	live.append = (type, data) => {
		const event = { type, seq: live.events.length, time: 0, data };
		live.events.push(event);
		live.appended.push(event);
		return event;
	};
	return live;
}

/**
 * A Cordis-ish context carrying only what the plugin touches, plus a control
 * surface for driving the two listeners it registers.
 */
function harness({ session, config = {} }) {
	const listeners = new Map();
	const disposers = [];
	const probed = [];
	const llm = {
		listProviders: () => [{ id: "alpha" }, { id: "beta" }],
		// Every route resolves: this is exactly why the probe cannot detect an
		// exhausted balance.
		async resolveCallConfig(selection) {
			probed.push(selection.provider + "/" + selection.model);
			return { provider: selection.provider, model: selection.model };
		},
	};
	const sessions = {
		get: (id) => (id === session.id ? session : undefined),
		list: () => [session],
		refreshProjections: async () => {},
	};
	const persistence = {
		async list() {
			return [{ header: session.header }];
		},
		async stat() {
			return {};
		},
		async open() {
			throw new Error("this test only exercises live sessions");
		},
	};
	const services = { llm, sessions, sessionPersistence: persistence, tools: { register: () => () => {} } };
	const ctx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		on(name, fn) {
			const list = listeners.get(name) ?? [];
			list.push(fn);
			listeners.set(name, list);
			return () => {};
		},
		effect(fn) {
			const dispose = fn();
			if (typeof dispose === "function") disposers.push(dispose);
			return () => {};
		},
		get: (name) => services[name],
		tools: services.tools,
		fiber: { entry: { options: { id: "dsh-subagent-model-rescue" } } },
	};
	apply(ctx, {
		auditLog: false,
		repairOnStartup: false,
		autoRepairOnSessionOpen: false,
		autoSwitchOnFailure: true,
		failureThreshold: 5,
		fallbackChain: [{ provider: "beta", model: "flash" }],
		...config,
	});
	const hooks = {
		requestError: listeners.get("agent/request-error") ?? [],
		error: listeners.get("agent/error") ?? [],
	};
	return {
		hooks,
		session,
		probed,
		dispose: () => {
			for (const dispose of disposers) {
				try {
					dispose();
				} catch {
					// Teardown is best effort.
				}
			}
		},
	};
}

async function waitFor(predicate, label) {
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail("timed out waiting for " + label);
}

test("agent/error: an exhausted quota switches on the first failure, without probing the dead route", async () => {
	const session = makeSession("child", SUBAGENT_HEADER, [header("alpha", "legend")]);
	const h = harness({ session });
	try {
		const event = { agent: { id: "child", session }, turn: 1, step: 0, error: llmError(QUOTA_FAILURE) };
		for (const listener of h.hooks.error) listener(event);
		await waitFor(() => session.appended.length > 0, "the route to be switched");

		assert.equal(session.appended.length, 1, "one failure must be enough; the threshold of five never applied to quota");
		assert.equal(session.appended[0].type, "model/selection");
		assert.deepEqual(session.appended[0].data, { provider: "beta", model: "flash" }, "must move to the fallback route");
		assert.equal(
			h.probed.includes("alpha/legend"),
			false,
			"the probe answers ok for an exhausted balance, so asking it would have skipped the rescue",
		);
	} finally {
		h.dispose();
	}
});

test("agent/error: a transient failure still needs the probe to say invalid", async () => {
	const session = makeSession("child", SUBAGENT_HEADER, [header("alpha", "legend")]);
	const h = harness({ session });
	try {
		for (const listener of h.hooks.error) listener({ agent: { id: "child", session }, turn: 1, step: 0, error: new Error("boom") });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.deepEqual(session.appended, [], "a healthy-but-flaky route must not be swapped");
	} finally {
		h.dispose();
	}
});

test("agent/request-error: a fatal failure bypasses the failure threshold", async () => {
	const session = makeSession("child", SUBAGENT_HEADER, [header("alpha", "legend")]);
	const h = harness({ session, config: { failureThreshold: 5 } });
	try {
		let nextCalls = 0;
		for (const listener of h.hooks.requestError) {
			await listener({ agent: { id: "child", session }, turn: 1, step: 0, provider: "alpha", failure: QUOTA_FAILURE }, () => {
				nextCalls += 1;
				return Promise.resolve(undefined);
			});
		}
		assert.equal(session.appended.length, 1, "the first quota failure must switch immediately");
		assert.deepEqual(session.appended[0].data, { provider: "beta", model: "flash" });
		assert.equal(nextCalls, 1, "the waterfall must still be continued: we repaired the route, we did not swallow the error");
	} finally {
		h.dispose();
	}
});

test("agent/request-error: a transient failure on a subagent still counts toward the threshold", async () => {
	const session = makeSession("child", SUBAGENT_HEADER, [header("alpha", "legend")]);
	const h = harness({ session, config: { failureThreshold: 2 } });
	try {
		const failure = { message: "rate limit exceeded", code: "RATE_LIMIT", status: 429 };
		const run = async () => {
			let nextCalls = 0;
			for (const listener of h.hooks.requestError) {
				await listener({ agent: { id: "child", session }, turn: 1, step: 0, provider: "alpha", failure }, () => {
					nextCalls += 1;
					return Promise.resolve(undefined);
				});
			}
			return nextCalls;
		};
		assert.equal(await run(), 1, "the first rate limit is only counted");
		assert.deepEqual(session.appended, [], "one rate limit is not yet a dead route");
		await run();
		assert.equal(session.appended.length, 1, "the configured threshold still governs transient failures");
	} finally {
		h.dispose();
	}
});

test("a main session is rescued only for a fatal failure", async () => {
	const rootQuota = makeSession("root", ROOT_HEADER, [header("alpha", "legend")]);
	const quotaHarness = harness({ session: rootQuota });
	try {
		for (const listener of quotaHarness.hooks.error) {
			listener({ agent: { id: "root", session: rootQuota }, turn: 1, step: 0, error: llmError(QUOTA_FAILURE) });
		}
		await waitFor(() => rootQuota.appended.length > 0, "the main session route to be switched");
		assert.deepEqual(rootQuota.appended[0].data, { provider: "beta", model: "flash" }, "an exhausted quota cannot heal; the main session has to move too");
	} finally {
		quotaHarness.dispose();
	}

	const rootFlaky = makeSession("root", ROOT_HEADER, [header("alpha", "legend")]);
	const flakyHarness = harness({ session: rootFlaky });
	try {
		let nextCalls = 0;
		for (const listener of flakyHarness.hooks.requestError) {
			await listener({ agent: { id: "root", session: rootFlaky }, turn: 1, step: 0, provider: "alpha", failure: { message: "boom", code: "UNKNOWN" } }, () => {
				nextCalls += 1;
				return Promise.resolve(undefined);
			});
		}
		for (const listener of flakyHarness.hooks.error) {
			listener({ agent: { id: "root", session: rootFlaky }, turn: 1, step: 0, error: new Error("boom") });
		}
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(nextCalls, 1, "the waterfall must be continued for a main session we do not handle");
		assert.deepEqual(rootFlaky.appended, [], "a transient failure must never swap the model the user chose");
	} finally {
		flakyHarness.dispose();
	}
});

test("one failure observed by both listeners is repaired once", async () => {
	const session = makeSession("child", SUBAGENT_HEADER, [header("alpha", "legend")]);
	const h = harness({ session });
	try {
		const agent = { id: "child", session };
		for (const listener of h.hooks.requestError) {
			await listener({ agent, turn: 1, step: 0, provider: "alpha", failure: QUOTA_FAILURE }, () => Promise.resolve(undefined));
		}
		for (const listener of h.hooks.error) listener({ agent, turn: 1, step: 0, error: llmError(QUOTA_FAILURE) });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(session.appended.length, 1, "request-error and error report the same failure; the cooldown must not duplicate the write");
	} finally {
		h.dispose();
	}
});