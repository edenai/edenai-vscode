import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigurationTarget, TestSecretStorage, __test } from "./doubles/vscode";
import type { Log, Notifier } from "../core/contracts";
import { ExtensionState } from "../host/state";

const built: ExtensionState[] = [];

function build() {
	const secrets = new TestSecretStorage();
	const notifier: Notifier = { warn: vi.fn() };
	const warnings: string[] = [];
	const log: Log = { info: () => {}, warn: (line) => void warnings.push(line), error: () => {} };
	const state = new ExtensionState(secrets as never, log, notifier);
	built.push(state);
	return { secrets, notifier, state, warnings };
}

beforeEach(() => {
	__test.reset();
	vi.clearAllMocks();
});

afterEach(() => {
	// Every state registers listeners on shared emitters; leaving them attached would
	// let one test's object react to the next test's changes.
	while (built.length > 0) {
		built.pop()?.dispose();
	}
});

describe("extension state", () => {
	it("starts with no key and the global host", () => {
		const { state } = build();
		expect(state.region).toBe("global");
		expect(state.scope().baseUrl).toBe("https://api.edenai.run");
	});

	it("stores the key it was given, not merely something", async () => {
		const { state, secrets } = build();
		await state.storeCredential("sk-eden-test");
		expect(secrets.peek("edenai.apiKey")).toBe("sk-eden-test");
		expect(await state.read()).toBe("sk-eden-test");
	});

	it("writes the region as an application setting, never a workspace one", async () => {
		const { state } = build();
		await state.setRegion("eu");
		const write = __test.writes().find((entry) => entry.key === "edenai.region");
		// Workspace scope would let a project silently send requests out of Europe.
		expect(write?.target).toBe(ConfigurationTarget.Global);
	});

	it("stops listening once disposed", async () => {
		const { state } = build();
		const seen = vi.fn();
		state.onDidChange(seen);
		state.dispose();
		await state.storeCredential("a-key");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(seen).not.toHaveBeenCalled();
	});

	it("reports a key once one is stored, and forgets it on clear", async () => {
		const { state } = build();
		expect(await state.hasCredential()).toBe(false);
		await state.storeCredential("a-key");
		expect(await state.hasCredential()).toBe(true);
		await state.clearCredential();
		expect(await state.hasCredential()).toBe(false);
	});

	it("fires a change when the key is stored, so the model list refreshes", async () => {
		const { state } = build();
		const seen = vi.fn();
		state.onDidChange(seen);
		await state.storeCredential("a-key");
		// The real storage does not promise the event has arrived when the write
		// resolves, so the test waits for it rather than assuming the order.
		await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
	});

	it("serves the European host when the setting asks for it", () => {
		const { state } = build();
		__test.setConfiguration("edenai.region", "eu");
		expect(state.scope()).toEqual({ region: "eu", baseUrl: "https://api.eu.edenai.run" });
	});

	it("warns once, not on every read, when the setting is unreadable", () => {
		const { state, notifier } = build();
		__test.setConfiguration("edenai.region", "EU");
		expect(state.region).toBe("global");
		expect(state.region).toBe("global");
		expect(state.region).toBe("global");
		expect(notifier.warn).toHaveBeenCalledTimes(1);
	});

	it("stays quiet when the setting is simply absent", () => {
		const { state, notifier } = build();
		expect(state.region).toBe("global");
		expect(notifier.warn).not.toHaveBeenCalled();
	});

	it("starts with nothing chosen", () => {
		expect(build().state.selectedIds()).toEqual([]);
	});

	it("reads the chosen models from the setting", () => {
		const { state } = build();
		__test.setConfiguration("edenai.models", ["alpha", "beta"]);
		expect(state.selectedIds()).toEqual(["alpha", "beta"]);
	});

	it("writes the choice as an application setting, never a workspace one", async () => {
		const { state } = build();
		await state.setSelectedIds(["alpha"]);
		const write = __test.writes().find((entry) => entry.key === "edenai.models");
		expect(write?.target).toBe(ConfigurationTarget.Global);
		expect(state.selectedIds()).toEqual(["alpha"]);
	});

	it("keeps the usable ids out of a hand-edited setting, and says so once", () => {
		const { state, warnings } = build();
		__test.setConfiguration("edenai.models", ["alpha", 7]);
		expect(state.selectedIds()).toEqual(["alpha"]);
		expect(state.selectedIds()).toEqual(["alpha"]);
		// Said in the log and only there: a dropped id costs nothing and interrupting
		// the user for it would be noise. An unreadable region is the other case.
		expect(warnings).toHaveLength(1);
	});

	it("reports a change of choice without saying the host answer is stale", async () => {
		// Two different events on purpose. The models the host serves did not change,
		// only which of them we show, so what was fetched stays good.
		const { state } = build();
		const configured = vi.fn();
		const chosen = vi.fn();
		state.onDidChange(configured);
		state.onDidChangeSelection(chosen);
		await state.setSelectedIds(["alpha"]);
		await vi.waitFor(() => expect(chosen).toHaveBeenCalledTimes(1));
		expect(configured).not.toHaveBeenCalled();
	});

	it("reports a change of region as a change of what the host would answer", async () => {
		const { state } = build();
		const configured = vi.fn();
		const chosen = vi.fn();
		state.onDidChange(configured);
		state.onDidChangeSelection(chosen);
		await state.setRegion("eu");
		await vi.waitFor(() => expect(configured).toHaveBeenCalledTimes(1));
		expect(chosen).not.toHaveBeenCalled();
	});
});
