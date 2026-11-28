import assert from "node:assert/strict";
import test from "node:test";
import { createFailureTracker, failureKey } from "../lib/failure.js";

function clock(start = 0) {
	let value = start;
	return { now: () => value, advance: (ms) => (value += ms) };
}

test("counts failures per key", () => {
	const tracker = createFailureTracker({ threshold: 5 });
	assert.equal(tracker.record("s1|a/x"), 1);
	assert.equal(tracker.record("s1|a/x"), 2);
	assert.equal(tracker.countOf("s1|a/x"), 2);
	assert.equal(tracker.countOf("s1|a/y"), 0);
});

test("reaches the switch threshold exactly", () => {
	const tracker = createFailureTracker({ threshold: 5 });
	for (let i = 0; i < 4; i += 1) tracker.record("k");
	assert.equal(tracker.shouldSwitch("k"), false);
	tracker.record("k");
	assert.equal(tracker.shouldSwitch("k"), true);
});

test("failures older than the window reset", () => {
	const time = clock();
	const tracker = createFailureTracker({ threshold: 5, windowMs: 1000, now: time.now });
	tracker.record("k");
	tracker.record("k");
	time.advance(1001);
	assert.equal(tracker.countOf("k"), 0);
	assert.equal(tracker.record("k"), 1);
});

test("clear removes one key", () => {
	const tracker = createFailureTracker({});
	tracker.record("a|x");
	tracker.record("a|y");
	tracker.clear("a|x");
	assert.equal(tracker.countOf("a|x"), 0);
	assert.equal(tracker.countOf("a|y"), 1);
});

test("clearSession removes every key of one session", () => {
	const tracker = createFailureTracker({});
	tracker.record("s1|a/x");
	tracker.record("s1|b/y");
	tracker.record("s2|a/x");
	tracker.clearSession("s1");
	assert.equal(tracker.countOf("s1|a/x"), 0);
	assert.equal(tracker.countOf("s1|b/y"), 0);
	assert.equal(tracker.countOf("s2|a/x"), 1);
});

test("failureKey builds a stable identity", () => {
	assert.equal(failureKey("s1", { provider: "a", model: "x" }), "s1|a/x");
	assert.equal(failureKey("s1", null), "s1|?/?");
});