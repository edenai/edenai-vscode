import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayFailure } from "../core/failure";
import type { CredentialReader, GatewayScope } from "../core/contracts";
import type { HttpFetch, HttpResponse } from "../gateway/transport";
import { HttpCatalog } from "../gateway/catalog";
import globalPayload from "./fixtures/models-global.json";

const KEY = "sk-eden-live-not-a-real-key";
const GLOBAL: GatewayScope = { region: "global", baseUrl: "https://api.edenai.run" };
const EUROPE: GatewayScope = { region: "eu", baseUrl: "https://api.eu.edenai.run" };

function answer(
	status: number,
	body: string,
): HttpResponse & { text: ReturnType<typeof vi.fn>; body: { cancel: ReturnType<typeof vi.fn> } } {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: vi.fn(() => Promise.resolve(body)),
		body: {
			// The catalogue never reads in pieces; the port has one body type and this
			// half of it is here to satisfy it.
			getReader: () => ({ read: async () => ({ done: true }), cancel: async () => undefined }),
			cancel: vi.fn(() => Promise.resolve()),
		},
	};
}

function reader(key: string | undefined): CredentialReader {
	return { read: () => Promise.resolve(key) };
}

describe("the catalogue over HTTP", () => {
	let calls: Parameters<HttpFetch>[1][];
	let urls: string[];
	let transport: HttpFetch;
	let reply: ReturnType<typeof answer> | (() => never);

	beforeEach(() => {
		calls = [];
		urls = [];
		reply = answer(200, JSON.stringify(globalPayload));
		transport = (url, init) => {
			calls.push(init);
			urls.push(url);
			return typeof reply === "function" ? reply() : Promise.resolve(reply);
		};
	});

	// Takes the reader, not the key: a default parameter would quietly turn an
	// explicit `undefined` back into a stored key, and the no-key test could never fail.
	function catalog(credentials: CredentialReader = reader(KEY)): HttpCatalog {
		return new HttpCatalog({ credentials, fetch: transport });
	}

	it("asks the host of the scope it was handed", async () => {
		await catalog().list(GLOBAL, new AbortController().signal);
		await catalog().list(EUROPE, new AbortController().signal);
		expect(urls).toEqual([
			"https://api.edenai.run/v3/models?view=models",
			"https://api.eu.edenai.run/v3/models?view=models",
		]);
	});

	it("sends the key and asks for JSON", async () => {
		await catalog().list(GLOBAL, new AbortController().signal);
		expect(calls[0]?.headers["Authorization"]).toBe(`Bearer ${KEY}`);
		expect(calls[0]?.headers["Accept"]).toBe("application/json");
	});

	it("hands the caller's cancellation straight to the transport", async () => {
		const controller = new AbortController();
		await catalog().list(GLOBAL, controller.signal);
		expect(calls[0]?.signal).toBe(controller.signal);
	});

	it("returns the models the host listed", async () => {
		const models = await catalog().list(GLOBAL, new AbortController().signal);
		expect(models.map((model) => model.id)).toContain("claude-sonnet-5.5");
		expect(models).toHaveLength(globalPayload.data.length);
	});

	it("asks for nothing at all when no key is stored", async () => {
		await expect(catalog(reader(undefined)).list(GLOBAL, new AbortController().signal)).rejects.toThrow(
			expect.objectContaining({ kind: "no-credential" }),
		);
		expect(calls).toHaveLength(0);
	});

	it("never repeats a European refusal on the global host", async () => {
		// A 451 means the model is not cleared for European processing. Retrying it
		// elsewhere is the one thing this extension must never do.
		reply = answer(451, JSON.stringify({ detail: "region_not_allowed" }));
		await expect(catalog().list(EUROPE, new AbortController().signal)).rejects.toThrow(
			expect.objectContaining({ kind: "region-not-allowed" }),
		);
		expect(calls).toHaveLength(1);
		expect(urls[0]?.startsWith(EUROPE.baseUrl)).toBe(true);
	});

	it("refuses to be redirected off the host it was told to ask", async () => {
		// One request to one host is not the same promise as one host contacted: a
		// redirect is followed inside the transport, and in Europe that would be a
		// request leaving the region without anything in this file noticing.
		await catalog().list(EUROPE, new AbortController().signal);
		expect(calls[0]?.redirect).toBe("error");
	});

	it("drops the body of a refusal without waiting to read it", async () => {
		// The status already says everything we act on. Reading the body would hold a
		// failure we know about behind bytes we do not want, and a cancellation in the
		// middle of that read would come back looking like the refusal itself.
		const refusal = answer(451, JSON.stringify({ detail: "region_not_allowed" }));
		reply = refusal;
		await catalog()
			.list(EUROPE, new AbortController().signal)
			.catch(() => undefined);
		expect(refusal.body.cancel).toHaveBeenCalled();
		expect(refusal.text).not.toHaveBeenCalled();
	});

	it("reports a rejected key as a rejected key, without quoting it", async () => {
		reply = answer(401, JSON.stringify({ detail: "Invalid API key" }));
		const failure = (await catalog()
			.list(GLOBAL, new AbortController().signal)
			.catch((error: unknown) => error)) as GatewayFailure;
		expect(failure).toBeInstanceOf(GatewayFailure);
		expect(failure.kind).toBe("unauthorized");
		expect(JSON.stringify(failure.message)).not.toContain(KEY);
	});

	it("separates a host that will not answer from a host that answered badly", async () => {
		reply = () => {
			throw new TypeError("fetch failed");
		};
		await expect(catalog().list(GLOBAL, new AbortController().signal)).rejects.toThrow(
			expect.objectContaining({ kind: "unreachable" }),
		);

		reply = answer(200, "<html>a proxy wrote this</html>");
		await expect(catalog().list(GLOBAL, new AbortController().signal)).rejects.toThrow(
			expect.objectContaining({ kind: "unexpected" }),
		);
	});

	it("lets a cancellation travel as a cancellation, not as a provider failure", async () => {
		const controller = new AbortController();
		controller.abort();
		reply = () => {
			throw controller.signal.reason as never;
		};
		const error = await catalog()
			.list(GLOBAL, controller.signal)
			.catch((caught: unknown) => caught);
		expect(error).not.toBeInstanceOf(GatewayFailure);
		expect((error as Error).name).toBe("AbortError");
	});

	it("does not record a listing it turned out not to be able to read", async () => {
		const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		reply = answer(200, "<html>a proxy wrote this</html>");
		await new HttpCatalog({ credentials: reader(KEY), fetch: transport, log })
			.list(GLOBAL, new AbortController().signal)
			.catch(() => undefined);
		expect(log.info).not.toHaveBeenCalled();
	});

	it("says which host refused, so the message names the right one", async () => {
		reply = answer(500, "");
		const failure = (await catalog()
			.list(EUROPE, new AbortController().signal)
			.catch((error: unknown) => error)) as GatewayFailure;
		expect(failure.message).toContain("api.eu.edenai.run");
	});
});

describe("the transport port", () => {
	it("accepts the platform's own fetch", () => {
		// The composition root passes `fetch` itself. If this stops compiling, the port
		// has drifted away from the thing it exists to describe.
		// The real check is the assignment itself, and it is `npm run typecheck`, which
		// includes this file, that performs it. At runtime there is nothing left to
		// see: the annotation is erased, so this only states that fetch exists.
		const used: HttpFetch = globalThis.fetch;
		expect(typeof used).toBe("function");
	});
});
