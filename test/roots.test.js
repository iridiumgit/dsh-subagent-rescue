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
function routesFor(headers, { archived = [], projections = null } = {}) {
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
		projections,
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

// ---------------------------------------------------------------------------
// Session title resolution.
//
// Regression guard for "会话名称 column always shows (未命名)".
//
// `persistence.list()` returns `{ header, formatStatus, revision, sizeBytes,
// location }` — no `projections` — and the log header carries no `title`. The
// route used to read `snapshot?.projections?.values?.title ?? header.title`,
// which is always `undefined`, so every row rendered "(未命名)". The name has
// to come from the projection cache instead.

/** Projection-cache stand-in: `cachedSnapshot` / `cachedPredecessorTitle`. */
function projectionsHarness({ current = {}, predecessor = {} } = {}) {
	return {
		cachedSnapshot(header, keys) {
			const title = current[header.id];
			if (title === undefined) return undefined;
			return { asOfSeq: 1, values: { title } };
		},
		cachedPredecessorTitle(header) {
			const title = predecessor[header.id];
			if (title === undefined) return undefined;
			return { asOfSeq: 0, values: { title } };
		},
	};
}

test("title comes from the projection cache (cachedSnapshot)", async () => {
	const routes = routesFor(HEADERS, {
		projections: projectionsHarness({ current: { "root-a": "我的主会话" } }),
	});
	const body = await (await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS)).json();
	const row = body.value.roots.find((entry) => entry.sessionId === "root-a");
	assert.equal(row.title, "我的主会话");
	// Sessions the cache knows nothing about stay unnamed rather than crashing.
	assert.equal(body.value.roots.find((entry) => entry.sessionId === "root-b").title, null);
});

test("title falls back to cachedPredecessorTitle when cachedSnapshot misses", async () => {
	const routes = routesFor(HEADERS, {
		// `root-b` is a predecessor checkpoint: cachedSnapshot rejects it, only
		// the title-only predecessor hint can answer.
		projections: projectionsHarness({ predecessor: { "root-b": "前驱会话" } }),
	});
	const body = await (await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS)).json();
	const row = body.value.roots.find((entry) => entry.sessionId === "root-b");
	assert.equal(row.title, "前驱会话");
});

test("an unknown title stays null and the route still answers 200", async () => {
	const routes = routesFor(HEADERS, { projections: projectionsHarness() });
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.value.roots.every((row) => row.title === null), true);
});

test("a missing projection cache never breaks /roots", async () => {
	const routes = routesFor(HEADERS, { projections: null });
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.value.roots.length, 3);
	assert.equal(body.value.roots.every((row) => row.title === null), true);
});

test("a throwing projection cache degrades to an unnamed row, not a 500", async () => {
	const routes = routesFor(HEADERS, {
		projections: {
			cachedSnapshot() { throw new Error("cache exploded"); },
			cachedPredecessorTitle() { throw new Error("cache exploded"); },
		},
	});
	const response = await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.value.roots.every((row) => row.title === null), true);
});

test("header.title is used as the last resort", async () => {
	const headers = [{ id: "root-a", createdAt: 3, cwd: "/w/a", title: "旧式标题" }];
	const routes = routesFor(headers, { projections: projectionsHarness() });
	const body = await (await fetchRoute(routes, ROOTS, "http://127.0.0.1:3080" + ROOTS)).json();
	assert.equal(body.value.roots[0].title, "旧式标题");
});
