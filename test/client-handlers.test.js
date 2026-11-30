import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

// Regression guard for the class of bug where a button's onClick names a
// function that no longer exists. React does not validate that at render time;
// the ReferenceError only fires on click, so the button looks "dead" and the
// whole panel appears unresponsive (this is exactly how the ↑ / ↓ / 移除
// buttons broke when the v3 rewrite renamed them to moveChain/removeChain).
const SOURCE = readFileSync(new URL("../client.js", import.meta.url), "utf8");

function collectDefinedIdentifiers(source) {
	const defined = new Set();
	for (const match of source.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) defined.add(match[1]);
	for (const match of source.matchAll(/const\s+\[[^,\]]+,\s*([A-Za-z_$][\w$]*)\s*\]\s*=\s*useState/g)) defined.add(match[1]);
	for (const match of source.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g)) defined.add(match[1]);
	for (const match of source.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function|\()/g)) defined.add(match[1]);
	return defined;
}

function collectHandlerReferences(source) {
	const refs = new Set();
	for (const match of source.matchAll(/on(?:Click|Change|KeyDown|Submit)\s*:\s*(?:\(\s*\)\s*=>\s*)?([A-Za-z_$][\w$]*)\s*\(/g)) {
		refs.add(match[1]);
	}
	return refs;
}

test("every onClick/onChange handler names a function that exists", () => {
	const defined = collectDefinedIdentifiers(SOURCE);
	const missing = [...collectHandlerReferences(SOURCE)].filter((name) => !defined.has(name));
	assert.deepEqual(missing, [], "handlers referencing undefined functions: " + missing.join(", "));
});

test("every component passed to h() is defined", () => {
	const defined = collectDefinedIdentifiers(SOURCE);
	const used = new Set();
	for (const match of SOURCE.matchAll(/\bh\(([A-Z][A-Za-z0-9_$]*)\s*,/g)) used.add(match[1]);
	const missing = [...used].filter((name) => !defined.has(name));
	assert.deepEqual(missing, [], "h() referencing undefined components: " + missing.join(", "));
});

test("the model fallback chain buttons use the move/removeAt handlers", () => {
	// The three buttons inside the chain list must call the functions that
	// actually exist; asserting the exact names keeps a future rename honest.
	assert.match(SOURCE, /onClick: \(\) => move\(index, -1\)/, "↑ button must call move()");
	assert.match(SOURCE, /onClick: \(\) => move\(index, 1\)/, "↓ button must call move()");
	assert.match(SOURCE, /onClick: \(\) => removeAt\(index\)/, "移除 button must call removeAt()");
	assert.doesNotMatch(SOURCE, /moveChain|removeChain/, "stale handler names must not come back");
});