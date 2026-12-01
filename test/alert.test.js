import assert from "node:assert/strict";
import test from "node:test";
import { createRescueAlert, WINDOW_MS } from "../lib/alert.js";

const CFG = { enabled: true };
const DEAD = { provider: "workbuddy", model: "deepseek-v4.1-flash" };
const GOOD = { provider: "scwoool", model: "deepseek-v4.1-flash" };

function makeClock(start = 1_000_000) {
	const clock = { now: start };
	const advance = (ms) => {
		clock.now += ms;
	};
	return { clock, advance, now: () => clock.now };
}

test("renders nothing when no route ever failed", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	assert.equal(alert.text(), "");
	assert.equal(alert.size(), 0);
});

test("names the dead route and gives the repair call", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	alert.note({ sessionId: "s1", route: DEAD, parentSession: "root-1", detail: "provider has no configured model" });
	const text = alert.text();
	assert.match(text, /workbuddy\/deepseek-v4\.1-flash/, "must name the dead route");
	assert.match(text, /subagent_model_repair/, "must name the repair tool");
	assert.match(text, /dryRun/, "must mention the safe preview");
	assert.match(text, /agent-team-presets/, "must warn that preset routes need a config fix");
	assert.match(text, /尚未修复/, "an unrepaired route must not read as fixed");
});

test("reports a successful switch distinctly from a failure", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	alert.note({ sessionId: "s1", route: DEAD, parentSession: null, repaired: true, target: GOOD });
	const text = alert.text();
	assert.match(text, /已自动切到 scwoool\/deepseek-v4\.1-flash/);
	assert.doesNotMatch(text, /尚未修复/);
});

test("groups several children on one dead route into a single line", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	for (const id of ["a", "b", "c"]) alert.note({ sessionId: id, route: DEAD });
	const text = alert.text();
	assert.match(text, /`workbuddy\/deepseek-v4\.1-flash`（3 个子代理）/, "same route must be counted, not repeated");
	assert.equal(text.split("workbuddy/deepseek-v4.1-flash").length - 1 >= 1, true);
});

test("caps how many distinct routes it lists", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	for (let i = 0; i < 7; i++) alert.note({ sessionId: "s" + i, route: { provider: "p" + i, model: "m" } });
	const text = alert.text();
	assert.match(text, /另有 \d+ 条失效路由未列出/, "overflow must be summarised, not printed in full");
});

test("forgets stale failures instead of warning forever", () => {
	const { now, advance } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	alert.note({ sessionId: "s1", route: DEAD });
	assert.notEqual(alert.text(), "");
	advance(WINDOW_MS + 1_000);
	assert.equal(alert.text(), "", "a stale warning is worse than none");
	assert.equal(alert.size(), 0);
});

test("stays silent when the plugin is disabled", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => ({ enabled: false }), now });
	alert.note({ sessionId: "s1", route: DEAD });
	assert.equal(alert.text(), "");
});

test("clear() drops everything", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	alert.note({ sessionId: "s1", route: DEAD });
	assert.equal(alert.size(), 1);
	alert.clear();
	assert.equal(alert.text(), "");
});

test("names the main session as such when a fatal failure hits it", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	alert.note({ sessionId: "root", route: DEAD, repaired: true, target: GOOD, root: true, detail: "额度耗尽（quota-exhausted）：insufficient_balance" });
	const text = alert.text();
	assert.match(text, /`workbuddy\/deepseek-v4\.1-flash`（主会话）/, "the reader is the main session; calling it a subagent is wrong");
	assert.match(text, /已自动切到 scwoool\/deepseek-v4\.1-flash/);
	assert.match(text, /额度耗尽/, "the reason must be visible, not just the route");
});

test("the last report for a session wins", () => {
	const { now } = makeClock();
	const alert = createRescueAlert({ getConfig: () => CFG, now });
	alert.note({ sessionId: "s1", route: DEAD, repaired: false });
	alert.note({ sessionId: "s1", route: DEAD, repaired: true, target: GOOD });
	const text = alert.text();
	assert.match(text, /（1 个子代理）/, "one session must count once");
	assert.match(text, /已自动切到/);
});