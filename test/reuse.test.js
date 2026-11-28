import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../lib/normalize.js";
import { buildReuseMessage, createReuseAdvisor, renderReuseText } from "../lib/reuse.js";

const entry = (id, path, depth = 1, hasChildren = false) => ({
	kind: "child",
	id,
	path,
	depth,
	hasChildren,
});

const root = (id) => ({ id, header: { id, isSeeded: false } });

test("renderReuseText is empty when there is nothing to reuse", () => {
	assert.equal(renderReuseText([]), "");
	assert.equal(renderReuseText([{ kind: "diagnostic", id: "x", reason: "corrupt" }]), "");
});

test("renderReuseText lists names, depth, count and the hint policy", () => {
	const text = renderReuseText([entry("a", "reviewer", 1), entry("b", "reviewer/checker", 2, true)]);
	assert.match(text, /Reusable subagents in this tree \(2\)/);
	assert.match(text, /- reviewer depth 1/);
	assert.match(text, /- reviewer\/checker depth 2 \+children/);
	assert.match(text, /send_message/);
	assert.doesNotMatch(text, /REFUSED/);
});

test("renderReuseText caps the list and reports the remainder", () => {
	const rows = Array.from({ length: 10 }, (_, index) => entry("id-" + index, "agent-" + index));
	const text = renderReuseText(rows, { maxListed: 3 });
	assert.match(text, /Reusable subagents in this tree \(10\)/);
	assert.match(text, /… 7 more/);
	assert.equal((text.match(/^- /gm) ?? []).length, 3);
});

test("renderReuseText states the hard gate in deny policy", () => {
	const text = renderReuseText([entry("a", "reviewer")], { policy: "deny" });
	assert.match(text, /REFUSED/);
	assert.match(text, /force_new:true/);
});

test("buildReuseMessage is a runtime-context snapshot user message", () => {
	const message = buildReuseMessage("<system-reminder>x</system-reminder>");
	assert.equal(message.role, "user");
	assert.equal(message.source.kind, "runtime-context");
	assert.equal(message.source.form, "snapshot");
	assert.equal(message.content[0].type, "text");
});

function harness({ entries = [], policy = "hint", hint = true } = {}) {
	const calls = { listDescendants: 0 };
	const subagents = {
		async listDescendants(id) {
			calls.listDescendants += 1;
			return entries;
		},
	};
	const sessions = { list: () => [root("session-root")] };
	const config = () => normalizeConfig({ reusePolicy: policy, reuseHint: hint, reuseCacheSeconds: 60 });
	const advisor = createReuseAdvisor({ subagents, sessions, config });
	return { advisor, calls };
}

test("refresh fills the inventory and text", async () => {
	const { advisor, calls } = harness({ entries: [entry("a", "reviewer")] });
	await advisor.refresh();
	assert.equal(advisor.count(), 1);
	assert.match(advisor.text(), /reviewer/);
	assert.equal(calls.listDescendants, 1);
});

test("hint policy never gates a delegation", async () => {
	const { advisor } = harness({ entries: [entry("a", "reviewer")], policy: "hint" });
	await advisor.refresh();
	assert.equal(await advisor.gate("subagent", { id: "root" }, {}), undefined);
});

test("deny policy refuses a new child while a reusable one exists", async () => {
	const { advisor } = harness({ entries: [entry("a", "reviewer")], policy: "deny" });
	await advisor.refresh();
	const denial = await advisor.gate("subagent", { id: "root" }, {});
	assert.equal(denial.kind, "deny");
	assert.match(denial.reason, /reusable subagents/);
});

test("deny policy allows force_new and unrelated tools", async () => {
	const { advisor } = harness({ entries: [entry("a", "reviewer")], policy: "deny" });
	await advisor.refresh();
	assert.equal(await advisor.gate("subagent", { id: "root" }, { force_new: true }), undefined);
	assert.equal(await advisor.gate("bash", { id: "root" }, {}), undefined);
});

test("deny policy allows delegation when nothing is reusable", async () => {
	const { advisor } = harness({ entries: [], policy: "deny" });
	await advisor.refresh();
	assert.equal(await advisor.gate("subagent", { id: "root" }, {}), undefined);
});

test("a disabled hint contributes no text", async () => {
	const { advisor } = harness({ entries: [entry("a", "reviewer")], hint: false });
	await advisor.refresh();
	assert.equal(advisor.text(), "");
});