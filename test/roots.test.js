import assert from "node:assert/strict";
import test from "node:test";
import { createRescueRoutes, queryParam } from "../lib/http.js";

// Regression guard for "点刷新显示 没有主会话 0 个".
//
// `queryParam` returns `undefined` (not "") when the URL has no query string.
// A plain `GET /roots` therefore used to fall into `onlyId !== ""` → every
// session failed `header.id !== onlyId` → the panel rendered an empty list on
// every refresh. Only an explicit `?id=` may narrow the result set.

/** Minimal stand-in for the persistence service: `list()` + `stat()`. */
function sessionHarness(headers) {
	return {
		async list() {
			return headers.map((header) => ({ header }));
		},
		async stat(id) {
			return { id, events: 0 };
		},
	};
}

/** Capture the routes `createRescueRoutes` registers on the connection service. */
function routesFor(headers, { archived = [] } = {}) {
	const registered = [];
	const connection = { fetch: { register: (route) => { registered.push(route); return () => {}; } } };
	createRescueRoutes({
		connection,
		inventory: null,
		cleanup: null,
		capacity: { read: () => ({ available: false }) },
		scanner: null,
		fastStatus: null,
		presetRescue: null,
		repairer: null,
		persistence: () => sessionHarness(headers),
		workspaceRegistry: () => ({ archivedSessionIds: archived }),
		getConfig: () => ({}),
		logger: null,
	});
	return registered;
}

function fetchRoute(routes, path, url) {
	const route = routes.find((entry) => entry.path === path);
	assert.ok(route, "route must exist: " + path);
	return route.fetch(new Request(url));
}

const ROOTS = "/api/subagent-rescue/roots";

const HEADERS = [
	{ id: "root-a", createdAt: 3, cwd: "/w/a" },
	{ id: "root-b", createdAt: 2, cwd: "/w/b" },
	{ id: "child-1", parentSession: "root-a", delegationDepth: 1 },
	{ id: "root-c", createdAt: 1 },
];

test("queryParam yields undefined without a query string", () => {
	assert.equal(queryParam("http://127.0.0.1:3080/api/subagent-rescue/roots", "id"), undefined);
	assert.equal(queryParam("http://x/roots?", "id"), undefined);
	assert.equal(queryParam("http://x/roots?id=", "id"), "");
	assert.equal(queryParam("http://x/roots?id=root-a", "id"), "root-a");
});

test("a plain refresh lists every root session (regression: used to return 0)", async () => {
	const routes = routesFor(HEADERS);
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS);
	const body = await response.json();
	assert.equal(body.ok, true);
	const ids = body.value.roots.map((row) => row.sessionId).sort();
	assert.deepEqual(ids, ["root-a", "root-b", "root-c"]);
	// Children are never roots.
	assert.equal(ids.includes("child-1"), false);
});

test("a trailing ? with no id still lists everything", async () => {
	const routes = routesFor(HEADERS);
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS + "?");
	const body = await response.json();
	assert.equal(body.value.roots.length, 3);
});

test("an unrelated query parameter does not narrow the list", async () => {
	const routes = routesFor(HEADERS);
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS + "?archived=0");
	const body = await response.json();
	assert.equal(body.value.roots.length, 3);
});

test("?id= selects exactly one root without waiting for the list", async () => {
	const routes = routesFor(HEADERS);
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS + "?id=root-b");
	const body = await response.json();
	assert.equal(body.value.roots.length, 1);
	assert.equal(body.value.roots[0].sessionId, "root-b");
});

test("?id= trims surrounding whitespace", async () => {
	const routes = routesFor(HEADERS);
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS + "?id=%20root-a%20");
	const body = await response.json();
	assert.equal(body.value.roots.length, 1);
	assert.equal(body.value.roots[0].sessionId, "root-a");
});

test("?id= answers an archived root the list hides", async () => {
	const routes = routesFor(HEADERS, { archived: ["root-c"] });

	const plain = await (await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS)).json();
	assert.equal(plain.value.roots.some((row) => row.sessionId === "root-c"), false);

	const named = await (await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS + "?id=root-c")).json();
	assert.equal(named.value.roots.length, 1);
	assert.equal(named.value.roots[0].sessionId, "root-c");
});

test("?id= for an unknown session returns an empty list, not everything", async () => {
	const routes = routesFor(HEADERS);
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS + "?id=nope");
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.value.roots.length, 0);
});
