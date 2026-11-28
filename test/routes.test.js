import assert from "node:assert/strict";
import test from "node:test";
import {
	effectiveRoute,
	formatRoute,
	hasOwnSelection,
	lastSelectionPolicy,
	pickRoute,
	policyNamesDeadRoute,
	routeKey,
	sameRoute,
} from "../lib/routes.js";

const selection = (provider, model, reasoningEffort) => ({
	type: "model/selection",
	seq: 0,
	time: 0,
	data: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
});

const header = (provider, model, extra = {}) => ({
	type: "request/header",
	seq: 0,
	time: 0,
	data: {
		header: {
			config: { provider, model, ...(extra.reasoningEffort === undefined ? {} : { reasoningEffort: extra.reasoningEffort }) },
			...(extra.adapterDefaults === undefined ? {} : { adapterDefaults: extra.adapterDefaults }),
		},
		reason: "initial",
	},
});

test("pickRoute drops empty fields and omits an absent effort", () => {
	assert.deepEqual(pickRoute({ provider: "p", model: "m" }), { provider: "p", model: "m" });
	assert.deepEqual(pickRoute({ provider: "p", model: "m", reasoningEffort: "" }), { provider: "p", model: "m" });
	assert.deepEqual(pickRoute({ provider: "p", model: "m", reasoningEffort: "high" }), {
		provider: "p",
		model: "m",
		reasoningEffort: "high",
	});
	assert.equal(pickRoute(null), null);
	assert.equal(pickRoute({ provider: "", model: "m" }), null);
	assert.equal(pickRoute({ provider: "p" }), null);
});

test("sameRoute treats an empty effort as absent", () => {
	assert.equal(sameRoute({ provider: "p", model: "m" }, { provider: "p", model: "m", reasoningEffort: "" }), true);
	assert.equal(sameRoute({ provider: "p", model: "m", reasoningEffort: "high" }, { provider: "p", model: "m" }), false);
	assert.equal(sameRoute(null, null), true);
	assert.equal(sameRoute(null, { provider: "p", model: "m" }), false);
});

test("routeKey and formatRoute are stable", () => {
	assert.equal(routeKey({ provider: "p", model: "m" }), "p/m");
	assert.equal(routeKey(null), "");
	assert.equal(formatRoute({ provider: "p", model: "m" }), "p/m");
	assert.equal(formatRoute({ provider: "p", model: "m", reasoningEffort: "high" }), "p/m effort=high");
	assert.equal(formatRoute(null), "(none)");
});

test("effectiveRoute: no events means no recorded route", () => {
	assert.equal(effectiveRoute([]), null);
	assert.equal(effectiveRoute(null), null);
});

test("effectiveRoute: selection alone is pending", () => {
	assert.deepEqual(effectiveRoute([selection("a", "x")]), { provider: "a", model: "x" });
});

test("effectiveRoute: header alone is lastUsed", () => {
	assert.deepEqual(effectiveRoute([header("b", "y")]), { provider: "b", model: "y" });
});

test("effectiveRoute: a matching header retires pending and lastUsed wins", () => {
	const route = effectiveRoute([selection("a", "x"), header("a", "x")]);
	assert.deepEqual(route, { provider: "a", model: "x" });
});

test("effectiveRoute: a non-matching header leaves pending in front", () => {
	const route = effectiveRoute([selection("a", "x"), header("b", "y")]);
	assert.deepEqual(route, { provider: "a", model: "x" });
});

test("effectiveRoute: a later selection overrides an older lastUsed", () => {
	const route = effectiveRoute([header("b", "y"), selection("a", "x")]);
	assert.deepEqual(route, { provider: "a", model: "x" });
});

test("effectiveRoute: adapter-defaulted effort is omitted from lastUsed", () => {
	const route = effectiveRoute([header("b", "y", { reasoningEffort: "high", adapterDefaults: { reasoningEffort: true } })]);
	assert.deepEqual(route, { provider: "b", model: "y" });
});

test("effectiveRoute: a real header effort is kept", () => {
	const route = effectiveRoute([header("b", "y", { reasoningEffort: "high", adapterDefaults: { reasoningEffort: false } })]);
	assert.deepEqual(route, { provider: "b", model: "y", reasoningEffort: "high" });
});

test("effectiveRoute: effort-only difference keeps pending", () => {
	const route = effectiveRoute([selection("a", "x", "high"), header("a", "x")]);
	assert.deepEqual(route, { provider: "a", model: "x", reasoningEffort: "high" });
});

test("hasOwnSelection distinguishes inherited sessions", () => {
	assert.equal(hasOwnSelection([]), false);
	assert.equal(hasOwnSelection([{ type: "user/message", data: {} }]), false);
	assert.equal(hasOwnSelection([selection("a", "x")]), true);
	assert.equal(hasOwnSelection([header("a", "x")]), true);
});

test("lastSelectionPolicy keeps the last allow-list and validates rows", () => {
	const first = {
		type: "subagent/model-selection-policy",
		seq: 0,
		time: 0,
		data: { allowedModels: [{ provider: "a", model: "x" }] },
	};
	const second = {
		type: "subagent/model-selection-policy",
		seq: 1,
		time: 0,
		data: { allowedModels: [{ provider: "b", model: "y" }, { provider: "", model: "z" }] },
	};
	assert.deepEqual(lastSelectionPolicy([first, second]), [{ provider: "b", model: "y" }]);
	assert.equal(lastSelectionPolicy([]), null);
});

test("policyNamesDeadRoute asks the supplied predicate", () => {
	const policy = [{ provider: "a", model: "x" }, { provider: "b", model: "y" }];
	assert.equal(policyNamesDeadRoute(policy, (route) => route.provider === "a"), true);
	assert.equal(policyNamesDeadRoute(policy, () => false), false);
	assert.equal(policyNamesDeadRoute(null, () => true), false);
});