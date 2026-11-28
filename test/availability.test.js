import assert from "node:assert/strict";
import test from "node:test";
import { createAvailability, STATUS } from "../lib/availability.js";

const quiet = { providers: [{ id: "alpha" }, { id: "beta" }] };

function fakeLlm(overrides = {}) {
	const calls = { listProviders: 0, resolveCallConfig: 0 };
	const llm = {
		listProviders() {
			calls.listProviders += 1;
			return overrides.providers ?? quiet.providers;
		},
		async resolveCallConfig(config, signal) {
			calls.resolveCallConfig += 1;
			if (overrides.resolve) return overrides.resolve(config, signal);
			return config;
		},
	};
	return { llm, calls };
}

test("provider missing is invalid without probing the adapter", async () => {
	const { llm, calls } = fakeLlm();
	const availability = createAvailability({ llm });
	const result = await availability.probe({ provider: "gamma", model: "m" });
	assert.equal(result.status, STATUS.INVALID);
	assert.equal(result.reason, "provider-missing");
	assert.equal(calls.resolveCallConfig, 0);
});

test("a resolving route is ok", async () => {
	const { llm } = fakeLlm();
	const availability = createAvailability({ llm });
	const result = await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(result.status, STATUS.OK);
});

test("an adapter rejection is invalid", async () => {
	const { llm } = fakeLlm({
		resolve: () => {
			const error = new Error("unknown model");
			error.code = "MODEL_NOT_FOUND";
			throw error;
		},
	});
	const availability = createAvailability({ llm });
	const result = await availability.probe({ provider: "alpha", model: "nope" });
	assert.equal(result.status, STATUS.INVALID);
	assert.equal(result.reason, "model-rejected");
	assert.match(result.detail, /MODEL_NOT_FOUND/);
});

test("a slow probe is unknown, never invalid", async () => {
	const { llm } = fakeLlm({
		resolve: (_config, signal) =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(resolve, 500);
				signal?.addEventListener("abort", () => {
					clearTimeout(timer);
					const error = new Error("aborted");
					error.name = "AbortError";
					reject(error);
				});
			}),
	});
	const availability = createAvailability({ llm, timeoutMs: 40 });
	const result = await availability.probe({ provider: "alpha", model: "slow" });
	assert.equal(result.status, STATUS.UNKNOWN);
	assert.equal(result.reason, "timeout");
});

test("no llm service is unknown", async () => {
	const availability = createAvailability({ llm: null });
	const result = await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(result.status, STATUS.UNKNOWN);
	assert.equal(result.reason, "llm-unavailable");
});

test("llm.listProviders throwing is unknown", async () => {
	const llm = {
		listProviders() {
			throw new Error("boom");
		},
		async resolveCallConfig() {},
	};
	const availability = createAvailability({ llm });
	const result = await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(result.status, STATUS.UNKNOWN);
});

test("ok results are cached and invalidate() forces a fresh probe", async () => {
	const { llm, calls } = fakeLlm();
	const availability = createAvailability({ llm, cacheTtlMs: 60_000 });
	await availability.probe({ provider: "alpha", model: "m" });
	await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(calls.resolveCallConfig, 1);
	availability.invalidate();
	await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(calls.resolveCallConfig, 2);
});

test("unknown results are not cached", async () => {
	let attempt = 0;
	const { llm, calls } = fakeLlm({
		resolve: () => {
			attempt += 1;
			if (attempt === 1) {
				const error = new Error("aborted");
				error.name = "AbortError";
				throw error;
			}
			return {};
		},
	});
	const availability = createAvailability({ llm, cacheTtlMs: 60_000 });
	const first = await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(first.status, STATUS.UNKNOWN);
	const second = await availability.probe({ provider: "alpha", model: "m" });
	assert.equal(second.status, STATUS.OK);
	assert.equal(calls.resolveCallConfig, 2);
});

test("an invalid route payload is invalid", async () => {
	const { llm } = fakeLlm();
	const availability = createAvailability({ llm });
	assert.equal((await availability.probe(null)).reason, "invalid-route");
	assert.equal((await availability.probe({ provider: "", model: "m" })).reason, "invalid-route");
});