import { beforeEach, describe, expect, it } from "vitest";
import { GatewayFailure } from "../core/failure";
import { CachingCatalog } from "../catalog/cache";
import type { CatalogSource, GatewayScope, ModelDescriptor } from "../core/contracts";

const GLOBAL: GatewayScope = { region: "global", baseUrl: "https://api.edenai.run" };
const EUROPE: GatewayScope = { region: "eu", baseUrl: "https://api.eu.edenai.run" };

function model(id: string): ModelDescriptor {
	return {
		id,
		name: id,
		family: "test",
		version: "1",
		maxInputTokens: 1000,
		maxOutputTokens: 1000,
		toolCalling: true,
		imageInput: false,
		servedInEurope: "yes",
	};
}

/** A source that answers when the test says so, one call at a time. */
class ControlledSource implements CatalogSource {
	readonly calls: { scope: GatewayScope; signal: AbortSignal }[] = [];
	private readonly waiting: {
		resolve: (value: readonly ModelDescriptor[]) => void;
		reject: (reason: unknown) => void;
	}[] = [];
	answerImmediately: readonly ModelDescriptor[] | undefined = [model("a-model")];

	list(scope: GatewayScope, signal: AbortSignal): Promise<readonly ModelDescriptor[]> {
		this.calls.push({ scope, signal });
		const immediate = this.answerImmediately;
		if (immediate !== undefined) {
			return Promise.resolve(immediate);
		}
		return new Promise((resolve, reject) => {
			this.waiting.push({ resolve, reject });
		});
	}

	/** Answers one call by its position, so two calls can finish in either order. */
	release(models: readonly ModelDescriptor[], call = 0): void {
		const pending = this.waiting[call];
		if (pending === undefined) {
			throw new Error(`no call ${call} is waiting`);
		}
		pending.resolve(models);
	}

	fail(reason: unknown, call = 0): void {
		const pending = this.waiting[call];
		if (pending === undefined) {
			throw new Error(`no call ${call} is waiting`);
		}
		pending.reject(reason);
	}
}

describe("caching the catalogue", () => {
	let source: ControlledSource;
	let now: number;
	let cache: CachingCatalog;

	beforeEach(() => {
		source = new ControlledSource();
		now = 1_000;
		cache = new CachingCatalog({ source, clock: () => now, ttlMs: 60_000 });
	});

	const live = () => new AbortController().signal;

	it("asks the host once and serves the rest from memory", async () => {
		const first = await cache.list(GLOBAL, live());
		now += 59_000;
		const second = await cache.list(GLOBAL, live());
		expect(source.calls).toHaveLength(1);
		expect(second).toEqual(first);
	});

	it("asks again once the answer has gone stale", async () => {
		await cache.list(GLOBAL, live());
		now += 60_001;
		await cache.list(GLOBAL, live());
		expect(source.calls).toHaveLength(2);
	});

	it("never serves one region's models for the other", async () => {
		// The European host serves a smaller catalogue. Handing its list to the global
		// scope, or the other way round, is how a region leak starts.
		source.answerImmediately = [model("global-only")];
		await cache.list(GLOBAL, live());
		source.answerImmediately = [model("eu-only")];
		const european = await cache.list(EUROPE, live());
		expect(european.map((entry) => entry.id)).toEqual(["eu-only"]);
		expect(source.calls.map((call) => call.scope.region)).toEqual(["global", "eu"]);
		expect((await cache.list(GLOBAL, live())).map((entry) => entry.id)).toEqual(["global-only"]);
	});

	it("forgets everything when told the answer can no longer be trusted", async () => {
		// A new key, or a region setting that changed under us.
		await cache.list(GLOBAL, live());
		cache.invalidate();
		await cache.list(GLOBAL, live());
		expect(source.calls).toHaveLength(2);
	});

	it("turns two refreshes at the same moment into one request", async () => {
		source.answerImmediately = undefined;
		const both = Promise.all([cache.list(GLOBAL, live()), cache.list(GLOBAL, live())]);
		source.release([model("shared")]);
		const [first, second] = await both;
		expect(source.calls).toHaveLength(1);
		expect(first).toEqual(second);
	});

	it("does not remember a failure", async () => {
		source.answerImmediately = undefined;
		const failing = cache.list(GLOBAL, live());
		source.fail(new GatewayFailure("unreachable", "no answer"));
		await expect(failing).rejects.toThrow(GatewayFailure);

		source.answerImmediately = [model("later")];
		expect((await cache.list(GLOBAL, live())).map((entry) => entry.id)).toEqual(["later"]);
		expect(source.calls).toHaveLength(2);
	});

	it("keeps serving the caller who is still waiting when another gives up", async () => {
		source.answerImmediately = undefined;
		const leaving = new AbortController();
		const staying = new AbortController();
		const abandoned = cache.list(GLOBAL, leaving.signal);
		const wanted = cache.list(GLOBAL, staying.signal);
		abandoned.catch(() => undefined);

		leaving.abort();
		expect(source.calls[0]?.signal.aborted).toBe(false);

		source.release([model("still-wanted")]);
		expect((await wanted).map((entry) => entry.id)).toEqual(["still-wanted"]);
	});

	it("stops the request once nobody is waiting for it", async () => {
		// One shared request, so it may only be abandoned when every caller has gone.
		source.answerImmediately = undefined;
		const first = new AbortController();
		const second = new AbortController();
		const a = cache.list(GLOBAL, first.signal);
		const b = cache.list(GLOBAL, second.signal);
		a.catch(() => undefined);
		b.catch(() => undefined);

		first.abort();
		second.abort();
		expect(source.calls[0]?.signal.aborted).toBe(true);
		await expect(a).rejects.toThrow();
	});

	it("does not store an answer that was already on its way when the key changed", async () => {
		// The request left with the old key. Whatever it brings back describes a state
		// the user has already replaced, so it answers its caller and goes no further.
		source.answerImmediately = undefined;
		const asked = cache.list(GLOBAL, live());
		cache.invalidate();
		source.release([model("from-the-old-key")]);
		await asked;

		source.answerImmediately = [model("from-the-new-key")];
		expect((await cache.list(GLOBAL, live())).map((entry) => entry.id)).toEqual([
			"from-the-new-key",
		]);
	});

	it("never lets an abandoned request overwrite a newer answer", async () => {
		// The first request was given up on, and aborting it is a request, not a
		// guarantee: a source that ignores the signal still resolves. By then a second
		// request has been made and answered, and it is the one that describes today.
		source.answerImmediately = undefined;
		const gaveUp = new AbortController();
		const abandoned = cache.list(GLOBAL, gaveUp.signal);
		abandoned.catch(() => undefined);
		gaveUp.abort();

		const wanted = cache.list(GLOBAL, live());
		source.release([model("newer")], 1);
		await wanted;

		source.release([model("older")], 0);
		await Promise.resolve();

		expect((await cache.list(GLOBAL, live())).map((entry) => entry.id)).toEqual(["newer"]);
		expect(source.calls).toHaveLength(2);
	});

	it("gives a caller who arrives already cancelled nothing, and starts no request", async () => {
		const cancelled = new AbortController();
		cancelled.abort();
		await expect(cache.list(GLOBAL, cancelled.signal)).rejects.toThrow();
		expect(source.calls).toHaveLength(0);
	});
});
