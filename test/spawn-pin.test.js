import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../lib/index.js";

// The bug these tests pin: a spawned subagent inherited the main session's
// model and kept it — both its `request/header` records named the parent's
// route — because the `agent/created` listener skipped every subagent
// (`if (isSubagentHeader(header)) return;`) and the only pinning path was the
// post-hoc sweep. The host publishes `agent/created` through
// `await ctx.serial(...)`, so a switch awaited inside the listener lands before
// the child's first request; these tests await the listener the same way the
// host does.

const CHAIN_HEAD = { provider: "scwoool", model: "deepseek-v4.1-flash" };
const CHAIN = [CHAIN_HEAD];
const OPUS = { provider: "llmhub", model: "claude-opus-5-5" };

const SUBAGENT_HEADER = { version: 4, id: "child", createdAt: 0, parentSession: "root", origin: "subagent" };
const ROOT_HEADER = { version: 4, id: "root", createdAt: 0 };

function header(provider, model) {
	return { type: "request/header", seq: 0, time: 0, data: { header: { config: { provider, model } } } };
}

/** One live session plus the events appended to it. */
function makeSession(id, sessionHeader, events, extra = {}) {
	const live = { id, header: sessionHeader, events, appended: [], ...extra };
	live.snapshotEvents = () => live.events;
	if (extra.appendThrows === true) {
		live.append = () => {
			throw new Error("append failed: disk full");
		};
	} else {
		live.append = (type, data) => {
			const event = { type, seq: live.events.length, time: 0, data };
			live.events.push(event);
			live.appended.push(event);
			return event;
		};
	}
	return live;
}

/** A cold-session backend: `read` returns the seed log, `write` records appends. */
function makePersistence({ snapshots = [], events = {} } = {}) {
	const written = new Map();
	const logOf = (id) => written.get(id) ?? events[id] ?? [];
	return {
		written,
		async list() {
			return snapshots;
		},
		async stat() {
			return {};
		},
		async open(id, mode) {
			if (mode === "read") {
				return {
					async read() {
						return { meta: { id, createdAt: 0 }, events: logOf(id) };
					},
					async close() {},
				};
			}
			return {
				async read() {
					return { events: logOf(id) };
				},
				async append(next) {
					written.set(id, [...logOf(id), ...next]);
				},
				async flush() {},
				async close() {},
			};
		},
	};
}

/** A Cordis-ish context carrying only what this plugin touches. */
function harness({ session, config = {}, persistence } = {}) {
	const listeners = new Map();
	const disposers = [];
	const probed = [];
	const logs = { info: [], warn: [] };
	const providers = config.providers ?? [];
	const invalid = config.invalid ?? [];
	const llm = {
		listProviders: () => providers.map((id) => ({ id })),
		async resolveCallConfig(selection) {
			const key = selection.provider + "/" + selection.model;
			probed.push(key);
			if (invalid.includes(key)) {
				const error = new Error("model is not available");
				error.code = "UNKNOWN_MODEL";
				throw error;
			}
			return { provider: selection.provider, model: selection.model };
		},
	};
	const sessions = {
		get: (id) => (id === session?.id ? session : undefined),
		list: () => (session === undefined ? [] : [session]),
		refreshProjections: async () => {},
	};
	const backend = persistence ?? {
		async list() {
			return [];
		},
		async open() {
			throw new Error("this test has no cold sessions");
		},
	};
	const logger = {
		info: (line) => logs.info.push(line),
		warn: (line) => logs.warn.push(line),
		error: () => {},
		debug: () => {},
	};
	const services = { llm, sessions, sessionPersistence: backend, tools: { register: () => () => {} } };
	const ctx = {
		logger,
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
		autoSwitchOnFailure: false,
		failureThreshold: 5,
		fallbackChain: CHAIN,
		...config,
	});
	return {
		created: listeners.get("agent/created") ?? [],
		probed,
		logs,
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

/** Drive every `agent/created` listener the way `announce()` does: awaited, serially. */
async function announce(h, agent, source = "startup") {
	for (const listener of h.created) await listener({ agent, source });
}

async function waitFor(predicate, label) {
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail("timed out waiting for " + label);
}

function childWith(route) {
	return makeSession("child", SUBAGENT_HEADER, [header(route.provider, route.model)]);
}

test("a child created on the parent's model is pinned before its first request", async () => {
	const session = childWith(OPUS);
	const h = harness({ session, config: { forceSubagentRoute: true, providers: ["scwoool"] } });
	try {
		// `announce()` awaits this: after the call returns, the write must be on
		// the log — that is the whole point of not queueing it.
		await announce(h, { id: "child", session });

		assert.equal(session.appended.length, 1, "creation must pin exactly one selection");
		assert.equal(session.appended[0].type, "model/selection");
		assert.deepEqual(session.appended[0].data, CHAIN_HEAD, "the child must move to the chain head, not keep the parent's model");
		assert.ok(
			h.logs.info.some((line) => line.includes("spawn-pinned") && line.includes("llmhub/claude-opus-5-5") && line.includes("scwoool/deepseek-v4.1-flash")),
			"the switch must be visible in the log",
		);
	} finally {
		h.dispose();
	}
});

test("a child already on the chain costs one log read and no probe", async () => {
	const session = childWith(CHAIN_HEAD);
	const h = harness({ session, config: { forceSubagentRoute: true, providers: ["scwoool"] } });
	try {
		await announce(h, { id: "child", session });

		assert.deepEqual(session.appended, [], "in-chain is the zero-cost path: nothing to write");
		assert.deepEqual(h.probed, [], "in-chain must not probe the provider directory");
	} finally {
		h.dispose();
	}
});

test("without forceSubagentRoute a child keeps the route it inherited", async () => {
	const session = childWith(OPUS);
	const h = harness({ session, config: { providers: ["scwoool"] } });
	try {
		await announce(h, { id: "child", session });

		assert.deepEqual(session.appended, [], "opt-in only: the default must not touch the child");
		assert.deepEqual(h.probed, [], "and it must not pay for a probe either");
		assert.equal(h.logs.info.some((line) => line.includes("spawn-pinned")), false, "no pin may be reported");
	} finally {
		h.dispose();
	}
});

test("dryRun reports the intended switch and writes nothing", async () => {
	const session = childWith(OPUS);
	const h = harness({ session, config: { forceSubagentRoute: true, dryRun: true, providers: ["scwoool"] } });
	try {
		await announce(h, { id: "child", session });

		assert.deepEqual(session.appended, [], "dryRun must never write");
		assert.ok(
			h.logs.info.some((line) => line.includes("spawn-pin dry-run")),
			"dryRun must still say what it would have done, otherwise it is indistinguishable from the bug",
		);
	} finally {
		h.dispose();
	}
});

test("no usable fallback route is a warning, not a failure", async () => {
	const session = childWith(OPUS);
	const chain = [
		{ provider: "beta", model: "flash" },
		{ provider: "gamma", model: "slow" },
	];
	const h = harness({
		session,
		config: {
			forceSubagentRoute: true,
			fallbackChain: chain,
			providers: ["beta", "gamma"],
			invalid: ["beta/flash", "gamma/slow"],
		},
	});
	try {
		await assert.doesNotReject(() => announce(h, { id: "child", session }), "creation must not be rejected when there is no target");
		assert.deepEqual(session.appended, [], "no target means no write, not a guess");
		assert.ok(h.logs.warn.some((line) => line.includes("no usable fallback route")), "the operator must see why nothing happened");
	} finally {
		h.dispose();
	}
});

test("a throwing write cannot break the child's creation", async () => {
	const session = makeSession("child", SUBAGENT_HEADER, [header(OPUS.provider, OPUS.model)], { appendThrows: true });
	const h = harness({ session, config: { forceSubagentRoute: true, providers: ["scwoool"] } });
	try {
		// A rejected creation listener fails the whole spawn: worse than the wrong
		// model. The pin must swallow its own failures.
		await assert.doesNotReject(() => announce(h, { id: "child", session }), "a failed pin must not reject agent/created");
		assert.deepEqual(session.appended, []);
		assert.ok(h.logs.warn.some((line) => line.includes("spawn-pin failed")), "but it must not fail silently");
	} finally {
		h.dispose();
	}
});

test("a main session is never pinned, and its open-repair sweep still runs", async () => {
	const root = makeSession("root", ROOT_HEADER, [header(OPUS.provider, OPUS.model)]);
	const childSnapshot = { header: { ...SUBAGENT_HEADER } };
	const persistence = makePersistence({
		snapshots: [{ header: ROOT_HEADER }, childSnapshot],
		events: { root: [header(OPUS.provider, OPUS.model)], child: [header(OPUS.provider, OPUS.model)] },
	});
	const h = harness({
		session: root,
		persistence,
		config: { autoRepairOnSessionOpen: true, forceSubagentRoute: true, providers: ["llmhub", "scwoool"] },
	});
	try {
		await announce(h, { id: "root", session: root });
		await waitFor(() => persistence.written.has("child"), "the stored child to be repaired by the open sweep");

		assert.deepEqual(root.appended, [], "the forced-subagent pin must never touch the main session the user chose a model for");
		const written = persistence.written.get("child");
		const selections = written.filter((event) => event.type === "model/selection");
		assert.equal(selections.length, 1, "the existing post-hoc sweep must still repair stored descendants");
		assert.deepEqual(selections[0].data, CHAIN_HEAD);
	} finally {
		h.dispose();
	}
});

test("re-announcing the same id pins it only once", async () => {
	const session = childWith(OPUS);
	const h = harness({ session, config: { forceSubagentRoute: true, providers: ["scwoool"] } });
	try {
		await announce(h, { id: "child", session });
		assert.equal(session.appended.length, 1);

		// `announce` runs again for resume/clear/compact on the same id. Simulate a
		// re-seeded log (the route is the inherited one again): only the dedupe
		// window can keep the second announce from writing a duplicate.
		session.events = [header(OPUS.provider, OPUS.model)];
		await announce(h, { id: "child", session });

		assert.equal(session.appended.length, 1, "the same id must be handled once per window");
	} finally {
		h.dispose();
	}
});