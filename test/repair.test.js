import assert from "node:assert/strict";
import test from "node:test";
import { createRepairer } from "../lib/repair.js";
import { effectiveRoute } from "../lib/routes.js";

const TARGET = { provider: "alpha", model: "flash", reasoningEffort: "high" };

function liveSession(events = []) {
	const session = {
		id: "s1",
		appended: [],
		snapshotEvents() {
			return events;
		},
		append(type, data) {
			const event = { type, seq: events.length, time: 1, data };
			events.push(event);
			session.appended.push(event);
			return event;
		},
	};
	return { session, events };
}

function persistenceFor({ events = [], openError = null, openErrorTimes = 0 } = {}) {
	const state = { appended: [], flushed: 0, closed: 0, openCalls: 0, events };
	const handle = {
		read: async () => ({ events: state.events }),
		append: async (batch) => {
			state.appended.push(...batch);
			state.events.push(...batch);
		},
		flush: async () => {
			state.flushed += 1;
		},
		close: async () => {
			state.closed += 1;
		},
	};
	return {
		state,
		persistence: {
			async open() {
				state.openCalls += 1;
				if (openError !== null && state.openCalls <= openErrorTimes) throw openError;
				return handle;
			},
		},
	};
}

test("live session: appends a selection and reports the assigned seq", async () => {
	const { session, events } = liveSession([]);
	const sessions = { get: (id) => (id === "s1" ? session : undefined) };
	const repairer = createRepairer({ sessions });
	const outcome = await repairer.repairRoute("s1", TARGET);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.mode, "live");
	assert.equal(outcome.seq, 0);
	assert.deepEqual(effectiveRoute(events), TARGET);
});

test("live session: already-current is a noop", async () => {
	const { session, events } = liveSession([
		{ type: "model/selection", seq: 0, time: 0, data: { provider: "alpha", model: "flash", reasoningEffort: "high" } },
	]);
	const repairer = createRepairer({ sessions: { get: () => session } });
	const outcome = await repairer.repairRoute("s1", TARGET);
	assert.equal(outcome.mode, "noop");
	assert.equal(events.length, 1);
});

test("live session: dry-run does not append", async () => {
	const { session, events } = liveSession([]);
	const repairer = createRepairer({ sessions: { get: () => session } });
	const outcome = await repairer.repairRoute("s1", TARGET, { dryRun: true });
	assert.equal(outcome.mode, "dry-run");
	assert.equal(outcome.channel, "live");
	assert.equal(events.length, 0);
});

test("cold session: appends seq = last + 1, flushes and closes", async () => {
	const first = { type: "user/message", seq: 0, time: 0, data: {} };
	const second = { type: "request/header", seq: 1, time: 0, data: { header: { config: { provider: "old", model: "gone" } } } };
	const { persistence, state } = persistenceFor({ events: [first, second] });
	const repairer = createRepairer({ persistence, sessions: { get: () => undefined } });
	const outcome = await repairer.repairRoute("s2", TARGET);
	assert.equal(outcome.ok, true);
	assert.equal(outcome.mode, "persisted");
	assert.equal(outcome.seq, 2);
	assert.equal(state.appended.length, 1);
	assert.equal(state.appended[0].type, "model/selection");
	assert.equal(state.appended[0].seq, 2);
	assert.deepEqual(state.appended[0].data, TARGET);
	assert.equal(state.flushed, 1);
	assert.equal(state.closed, 1);
});

test("cold session: an empty log starts at seq 0", async () => {
	const { persistence, state } = persistenceFor({ events: [] });
	const repairer = createRepairer({ persistence });
	const outcome = await repairer.repairRoute("s3", TARGET);
	assert.equal(outcome.seq, 0);
	assert.equal(state.appended[0].seq, 0);
});

test("cold session: already-current is a noop and writes nothing", async () => {
	const current = {
		type: "model/selection",
		seq: 0,
		time: 0,
		data: { provider: "alpha", model: "flash", reasoningEffort: "high" },
	};
	const { persistence, state } = persistenceFor({ events: [current] });
	const repairer = createRepairer({ persistence });
	const outcome = await repairer.repairRoute("s4", TARGET);
	assert.equal(outcome.mode, "noop");
	assert.equal(state.appended.length, 0);
	assert.equal(state.flushed, 0);
});

test("cold session: dry-run reports the event but writes nothing", async () => {
	const { persistence, state } = persistenceFor({ events: [] });
	const repairer = createRepairer({ persistence });
	const outcome = await repairer.repairRoute("s5", TARGET, { dryRun: true });
	assert.equal(outcome.mode, "dry-run");
	assert.equal(outcome.channel, "persisted");
	assert.equal(state.appended.length, 0);
	assert.equal(state.flushed, 0);
	assert.equal(state.closed, 1);
	assert.equal(outcome.event.data.provider, "alpha");
});

test("a taken write ownership retries once and then reports busy", async () => {
	const error = new Error("owned");
	error.name = "SessionAlreadyOwnedError";
	const { persistence, state } = persistenceFor({ openError: error, openErrorTimes: 99 });
	const repairer = createRepairer({ persistence, sleep: async () => {} });
	const outcome = await repairer.repairRoute("s6", TARGET);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.mode, "busy");
	assert.equal(state.openCalls, 2);
});

test("a taken write ownership falls back to the live channel when the session appears", async () => {
	const error = new Error("owned");
	error.name = "SessionAlreadyOwnedError";
	const { session } = liveSession([]);
	let calls = 0;
	const sessions = {
		get: () => {
			calls += 1;
			return calls >= 2 ? session : undefined;
		},
	};
	const repairer = createRepairer({ persistence: persistenceFor({ openError: error, openErrorTimes: 1 }).persistence, sessions });
	const outcome = await repairer.repairRoute("s7", TARGET);
	assert.equal(outcome.mode, "live");
});

test("a missing stored session is reported, not thrown", async () => {
	const error = new Error("not found");
	error.name = "SessionPersistenceNotFoundError";
	const { persistence } = persistenceFor({ openError: error, openErrorTimes: 1 });
	const repairer = createRepairer({ persistence });
	const outcome = await repairer.repairRoute("s8", TARGET);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.mode, "missing");
});

test("a cold session without persistence is reported as unavailable", async () => {
	const repairer = createRepairer({ persistence: null });
	const outcome = await repairer.repairRoute("s9", TARGET);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.mode, "unavailable");
});

test("an invalid target is rejected before touching anything", async () => {
	const repairer = createRepairer({});
	const outcome = await repairer.repairRoute("s10", { provider: "alpha" });
	assert.equal(outcome.ok, false);
	assert.equal(outcome.mode, "invalid");
});

test("an append failure is reported and the handle still closes", async () => {
	const state = { closed: 0 };
	const persistence = {
		async open() {
			return {
				read: async () => ({ events: [] }),
				append: async () => {
					throw new Error("disk full");
				},
				flush: async () => {},
				close: async () => {
					state.closed += 1;
				},
			};
		},
	};
	const repairer = createRepairer({ persistence });
	const outcome = await repairer.repairRoute("s11", TARGET);
	assert.equal(outcome.ok, false);
	assert.equal(outcome.mode, "failed");
	assert.match(outcome.error, /disk full/);
	assert.equal(state.closed, 1);
});
test("persisted read re-attaches the header from SessionInspection.meta", async () => {
	// `open(id,'read').read()` returns { meta, events }; the header is NOT the
	// first event. Dropping `meta` made every cold session look preset-less.
	const meta = { id: "s1", agentPreset: "flash-lean-ptc-v3", createdAt: 7, cwd: "/x" };
	const handle = {
		read: async () => ({ meta, inheritedEventCount: 0, events: [{ type: "user/message", seq: 0, time: 8, data: {} }] }),
		close: async () => {},
	};
	const persistence = { open: async () => handle };
	const repairer = createRepairer({ sessions: { get: () => undefined }, persistence });
	const { events } = await repairer.readEvents("s1");
	assert.equal(events[0].type, "session");
	assert.equal(events[0].data.agentPreset, "flash-lean-ptc-v3");
	assert.equal(events[1].type, "user/message");
});

test("persisted read keeps the body when meta is absent", async () => {
	const handle = { read: async () => ({ events: [{ type: "user/message", seq: 0, time: 1, data: {} }] }), close: async () => {} };
	const repairer = createRepairer({ sessions: { get: () => undefined }, persistence: { open: async () => handle } });
	const { events } = await repairer.readEvents("s1");
	assert.equal(events.length, 1);
	assert.equal(events[0].type, "user/message");
});
