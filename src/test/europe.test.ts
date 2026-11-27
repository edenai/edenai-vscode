import { describe, expect, it, vi } from "vitest";
import manifest from "../../package.json";
import { CachingCatalog } from "../catalog/cache";
import type { GatewayScope, Log, Region } from "../core/contracts";
import { GatewayFailure } from "../core/failure";
import { DEFAULT_REGION, REGION_ADVICE, scopeFor } from "../core/region";
import { connectRefresh } from "../core/wiring";
import { HttpCatalog } from "../gateway/catalog";
import { HttpChat } from "../gateway/chat";
import type { HttpFetch, HttpInit, HttpResponse } from "../gateway/transport";
import { EdenAiChatProvider } from "../host/provider";
import euPayload from "./fixtures/models-eu.json";
import globalPayload from "./fixtures/models-global.json";
import { LanguageModelTextPart, TestCancellationSource } from "./doubles/vscode";

/**
 * Europe, end to end, through the real modules.
 *
 * Every other test file holds one layer still and exercises one. This one holds none:
 * the decoder, the cache, the HTTP, the wiring and the editor-facing provider are the
 * real ones, and only the socket and the editor are doubles. It exists because the
 * promise this feature makes is not made by any single layer: that the list reloads
 * filtered when the host changes, and that nothing leaves the region it was sent to.
 *
 * About the two fixtures. They are the recorded answers of the two hosts, but they are
 * excerpts chosen separately, so the European file holds two ids the global excerpt
 * omits. In reality the European catalogue is a strict subset of the global one, 245
 * of 555, measured in both directions. Nothing here may read one file as the
 * complement of the other: the ids used below are the ones both excerpts agree on.
 */

const KEY = "sk-eden-not-a-real-key";
const anyToken = () => new TestCancellationSource().token as never;

/** Present in the global excerpt, and the European host serves it. */
const SHARED = "claude-sonnet-5.5";
/** Present in the global excerpt, `regions: [us]`, and Europe refuses it. */
const GLOBAL_ONLY = "command-a-translate-08-2025";

/** One real turn, so the translation the provider runs is the real one too. */
const ASKED = [{ role: 1, content: [new LanguageModelTextPart("Bonjour ?")], name: undefined }];

const ANSWER =
	'data: {"choices":[{"delta":{"content":"Bonjour"}}]}\n\n' +
	'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
	"data: [DONE]\n\n";

/** Everything the hosts were asked, in order, whatever answered. */
interface Sent {
	readonly url: string;
	readonly init: HttpInit;
}

function wire(options: { chat?: (sent: Sent) => HttpResponse } = {}) {
	const sent: Sent[] = [];
	const fetch: HttpFetch = async (url, init) => {
		sent.push({ url, init });
		// Nothing is answered by accident. A URL this harness does not recognise is a
		// request leaving for somewhere nobody meant it to go, which is the failure
		// the whole file is about: it must not be handed a working answer.
		const known = ["https://api.edenai.run", "https://api.eu.edenai.run"];
		const host = known.find((candidate) => url.startsWith(`${candidate}/`));
		if (host === undefined) {
			throw new Error(`a request left for ${url}, which is neither host`);
		}
		const path = url.slice(host.length);
		if (path === "/v3/chat/completions") {
			if (options.chat === undefined) {
				throw new Error(`no chat answer was prepared for ${url}`);
			}
			return options.chat({ url, init });
		}
		if (path !== "/v3/models?view=models") {
			throw new Error(`a request left for ${path}, which this extension does not ask for`);
		}
		// Each host answers with its own listing and nobody else's.
		return json(JSON.stringify(host.startsWith("https://api.eu.") ? euPayload : globalPayload));
	};
	return {
		sent,
		fetch,
		urls: () => sent.map((one) => one.url),
		listings: () => sent.filter((one) => one.url.includes("/v3/models")).length,
		posts: () => sent.filter((one) => one.init.method === "POST"),
	};
}

function json(body: string, status = 200, type = "application/json"): HttpResponse {
	let cancelled = false;
	let delivered = false;
	const encoder = new TextEncoder();
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
		text: () => Promise.resolve(body),
		body: {
			getReader: () => ({
				async read() {
					if (cancelled || delivered) {
						return { done: true };
					}
					delivered = true;
					return { done: false, value: encoder.encode(body) };
				},
				async cancel() {
					cancelled = true;
				},
			}),
			cancel: async () => {
				cancelled = true;
			},
		},
	};
}

function streamOf(body: string): HttpResponse {
	return json(body, 200, "text/event-stream; charset=utf-8");
}

/** The extension as the composition root builds it, with the socket and editor replaced. */
function build(options: {
	chosen: readonly string[];
	chat?: (sent: Sent) => HttpResponse;
	/** Held open to put a region change inside the read the gateway awaits. */
	holdTheKey?: boolean;
}) {
	const seen = wire(options.chat === undefined ? {} : { chat: options.chat });
	const lines: string[] = [];
	const log: Log = {
		info: (message) => void lines.push(message),
		warn: (message) => void lines.push(message),
		error: (message) => void lines.push(message),
	};
	let region: Region = DEFAULT_REGION;
	let malformed = false;
	let key = KEY;
	const listeners: (() => void)[] = [];
	let release: (() => void) | undefined;
	const credentials = {
		read: async () => {
			if (options.holdTheKey === true) {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			}
			return key;
		},
	};

	const catalog = new CachingCatalog({
		source: new HttpCatalog({ credentials, fetch: seen.fetch, log }),
		clock: () => Date.now(),
		log,
	});
	const provider = new EdenAiChatProvider({
		credentials: { hasCredential: async () => key.length > 0 },
		completions: new HttpChat({ credentials, fetch: seen.fetch, log }),
		scope: () => scopeFor(region),
		region: { currentRegion: () => ({ region, malformed }), setRegion: async () => undefined },
		tokens: { count: (text) => text.length },
		log,
		catalog,
		selection: { selectedIds: () => options.chosen },
	});
	// The real wiring, in the order the composition root uses.
	connectRefresh(
		(listener) => {
			listeners.push(listener);
			return { dispose: () => undefined };
		},
		catalog,
		provider,
	);

	const announce = () => {
		for (const listener of listeners) {
			listener();
		}
	};
	return {
		seen,
		provider,
		catalog,
		scope: (): GatewayScope => scopeFor(region),
		logged: () => lines.join("\n"),
		list: () => provider.provideLanguageModelChatInformation({ silent: true }, anyToken()),
		say: (modelId: string, messages: unknown[] = ASKED) => {
			const pieces: string[] = [];
			const done = provider.provideLanguageModelChatResponse(
				{ id: modelId } as never,
				messages as never,
				{ toolMode: 1 } as never,
				{
					report: (part: unknown) => {
						if (part instanceof LanguageModelTextPart) {
							pieces.push(part.value);
						}
					},
				} as never,
				anyToken(),
			);
			return { done, said: () => pieces.join("") };
		},
		/** What the user does: move the setting, then let the event reach everything. */
		moveTo: (next: Region) => {
			region = next;
			announce();
		},
		breakTheSetting: () => {
			malformed = true;
			// What the resolver actually does with a value it cannot read: it falls
			// back to the default. A harness that left the region where it was would
			// hide the only thing that makes this dangerous, which is that the
			// fallback is the other host.
			region = DEFAULT_REGION;
			announce();
		},
		replaceKey: (next: string) => {
			key = next;
			announce();
		},
		/** Lets the held credential read finish, once the test has moved the region. */
		releaseTheKey: () => release?.(),
	};
}

const CHOSEN = [SHARED, GLOBAL_ONLY];

describe("Europe, end to end", () => {
	it("reloads the list filtered when the host changes", async () => {
		const app = build({ chosen: CHOSEN });

		const global = await app.list();
		expect(global.map((entry) => entry.id)).toEqual([SHARED, GLOBAL_ONLY]);

		app.moveTo("eu");
		const european = await app.list();
		// The choice itself never moved. What Europe does not serve is absent, and
		// nothing appeared in its place.
		expect(european.map((entry) => entry.id)).toEqual([SHARED]);
	});

	it("asks each host for its own listing and never the other one", async () => {
		const app = build({ chosen: CHOSEN });
		await app.list();
		app.moveTo("eu");
		await app.list();

		expect(app.seen.urls()).toEqual([
			"https://api.edenai.run/v3/models?view=models",
			"https://api.eu.edenai.run/v3/models?view=models",
		]);
	});

	it("reloads on a switch back rather than reusing what it held", async () => {
		// The cache is what makes a reopened picker free. It must not survive a
		// switch: holding a listing across one is how a region change becomes a
		// setting that appears to do nothing for five minutes.
		const app = build({ chosen: CHOSEN });
		await app.list();
		await app.list();
		// Twice asked, once fetched: that is the cache doing its job.
		expect(app.seen.listings()).toBe(1);

		app.moveTo("eu");
		await app.list();
		expect(app.seen.listings()).toBe(2);

		app.moveTo("global");
		const back = await app.list();
		expect(app.seen.listings()).toBe(3);
		expect(back.map((entry) => entry.id)).toEqual([SHARED, GLOBAL_ONLY]);
	});

	it("keeps each host's answer under its own name, with nothing invalidated", async () => {
		// The cache asked directly, both scopes, no event in between. A single shared
		// entry would serve the first host's answer for the second, and it would look
		// exactly like a feature that works.
		const app = build({ chosen: CHOSEN });
		const signal = new AbortController().signal;
		const global = await app.catalog.list(scopeFor("global"), signal);
		const european = await app.catalog.list(scopeFor("eu"), signal);
		expect(global.map((model) => model.id)).toContain(GLOBAL_ONLY);
		expect(european.map((model) => model.id)).not.toContain(GLOBAL_ONLY);
		expect(app.seen.listings()).toBe(2);

		// Asked for again, with nothing invalidated. A single slot that the European
		// answer evicted would pass everything above and fetch again here.
		const again = await app.catalog.list(scopeFor("global"), signal);
		expect(again.map((model) => model.id)).toEqual(global.map((model) => model.id));
		expect(app.seen.listings()).toBe(2);
	});

	it("tells the editor to ask again, rather than waiting for the window to pass", async () => {
		const app = build({ chosen: CHOSEN });
		const moved = vi.fn();
		app.provider.onDidChangeLanguageModelChatInformation(moved);
		await app.list();
		app.moveTo("eu");
		expect(moved).toHaveBeenCalled();
	});

	it("drops what a replaced key fetched, and asks again with the new one", async () => {
		// The other half of the same event, and not the same rule. Each host has its
		// own entry, so a region switch reaches an empty slot on its own. A new key
		// reaches the slot the old one filled, and only invalidation empties it:
		// without that, a key the user just replaced keeps deciding what they see.
		const app = build({ chosen: CHOSEN });
		await app.list();
		app.replaceKey("sk-eden-the-new-one");
		await app.list();
		expect(app.seen.listings()).toBe(2);
		expect(app.seen.sent[1]?.init.headers["Authorization"]).toBe("Bearer sk-eden-the-new-one");
	});

	it("says which models the host in force does not serve, naming that host", async () => {
		const app = build({ chosen: CHOSEN });
		app.moveTo("eu");
		await app.list();
		// The only explanation a user gets for a picker shorter than their choice.
		// Both on the same line: searching the whole log twice would pass on a
		// diagnostic that lost the host, because the transport writes one too.
		const line = app
			.logged()
			.split("\n")
			.find((written) => written.includes(GLOBAL_ONLY));
		expect(line).toBeDefined();
		expect(line).toContain("api.eu.edenai.run");
	});

	it("refuses a redirect on every request it makes, listing or prompt", async () => {
		// A redirect is a header we never see, and following one would let a request
		// sent to Europe be answered somewhere else.
		const app = build({ chosen: CHOSEN, chat: () => streamOf(ANSWER) });
		app.moveTo("eu");
		await app.list();
		await app.say(SHARED).done;
		expect(app.seen.sent.length).toBe(2);
		expect(app.seen.sent.map((one) => one.init.redirect)).toEqual(["error", "error"]);
		expect(app.seen.posts()).toHaveLength(1);
	});

	describe("a model the European host will not serve", () => {
		/** Recorded from the European host on 27 November 2026, verbatim. */
		const SENTENCE = `Provider(s)/model(s) ${GLOBAL_ONLY} are not available on the EU endpoint.`;
		const REFUSED = JSON.stringify({
			error: {
				message: SENTENCE,
				type: "request_forbidden",
				param: null,
				code: "region_not_allowed",
			},
		});

		it("reaches the user in the host's own words, and stops there", async () => {
			const app = build({ chosen: CHOSEN, chat: () => json(REFUSED, 451) });
			app.moveTo("eu");

			const failure = (await app
				.say(GLOBAL_ONLY)
				.done.catch((error: unknown) => error)) as GatewayFailure;

			expect(failure).toBeInstanceOf(GatewayFailure);
			expect(failure.kind).toBe("region-not-allowed");
			// The sentence entire, not merely the id somewhere in it.
			expect(failure.message).toContain(SENTENCE);
			expect(failure.message).toContain(REGION_ADVICE);

			// One request, to the host the user chose. No second attempt anywhere.
			expect(app.seen.urls()).toEqual(["https://api.eu.edenai.run/v3/chat/completions"]);
		});

		it("is answered by the European host when the model is one it serves", async () => {
			const app = build({ chosen: CHOSEN, chat: () => streamOf(ANSWER) });
			app.moveTo("eu");
			const turn = app.say(SHARED);
			await turn.done;
			expect(turn.said()).toBe("Bonjour");
			expect(app.seen.urls()).toEqual(["https://api.eu.edenai.run/v3/chat/completions"]);
		});
	});

	describe("the region moving under a request", () => {
		it("sends to the host in force when the request leaves, not before", async () => {
			// The window this closes: between asking for a stream and dispatching it
			// there is an await on secure storage. A region changed inside that await
			// used to send the prompt to the host the user had just left.
			const app = build({
				chosen: CHOSEN,
				chat: () => streamOf(ANSWER),
				holdTheKey: true,
			});
			const turn = app.say(SHARED);
			// Nothing has left yet: the gateway is still inside the key read.
			expect(app.seen.sent).toHaveLength(0);
			app.moveTo("eu");
			app.releaseTheKey();
			await turn.done;
			expect(app.seen.urls()).toEqual(["https://api.eu.edenai.run/v3/chat/completions"]);
		});

		it("carries the open conversation to the new host when it is continued", async () => {
			// Stated rather than prevented. The editor hands us the history on every
			// turn and gives us no way to tell a continued conversation from a new
			// one, so a chat begun in Europe and continued after the switch sends what
			// was said in Europe to the global host. Nobody should discover that from
			// a packet capture, which is why the switch says so out loud.
			const SECRET = "un secret europeen";
			const app = build({ chosen: CHOSEN, chat: () => streamOf(ANSWER) });
			app.moveTo("eu");
			const opening = [
				{ role: 1, content: [new LanguageModelTextPart(SECRET)], name: undefined },
			];
			await app.say(SHARED, opening).done;

			app.moveTo("global");
			await app.say(SHARED, [
				...opening,
				{ role: 2, content: [new LanguageModelTextPart("Bonjour")], name: undefined },
				{ role: 1, content: [new LanguageModelTextPart("Et la suite ?")], name: undefined },
			]).done;

			const posts = app.seen.posts();
			expect(posts).toHaveLength(2);
			// The same words, sent to Europe and then to the global host. Asserting
			// only the second would pass against a first turn that never said it.
			const bodies = posts.map((post) =>
				post.init.method === "POST" ? (JSON.parse(post.init.body) as unknown) : undefined,
			);
			expect(posts[0]?.url).toBe("https://api.eu.edenai.run/v3/chat/completions");
			expect(JSON.stringify(bodies[0])).toContain(SECRET);
			expect(posts[1]?.url).toBe("https://api.edenai.run/v3/chat/completions");
			expect(JSON.stringify(bodies[1])).toContain(SECRET);
		});

		it("is written where the setting itself is read", () => {
			// One of the two places it is said. The other is the message shown at the
			// moment of the switch, which belongs to the flow that shows it and is
			// asserted there: this one cannot see it and must not claim to.
			const described =
				manifest.contributes.configuration.properties["edenai.region"].markdownDescription;
			expect(described).toContain("already open");
		});
	});

	describe("a setting that names no host", () => {
		it("refuses a request whose setting broke after it was allowed", async () => {
			// The hole the late read opened. The request is checked when it starts and
			// the host is read when it leaves, and between the two is the key read. A
			// setting broken inside that window resolves to the default, which is the
			// global host, and the prompt would have gone there from a user sitting in
			// Europe. The host is read and judged in the same breath.
			const app = build({
				chosen: CHOSEN,
				chat: () => streamOf(ANSWER),
				holdTheKey: true,
			});
			app.moveTo("eu");
			const turn = app.say(SHARED);
			app.breakTheSetting();
			app.releaseTheKey();
			const failure = (await turn.done.catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.kind).toBe("region-unreadable");
			expect(app.seen.sent).toEqual([]);
		});

		it("lists nothing and sends nothing, rather than falling back to one", async () => {
			// The one failure this feature must never have: a hand-edited "EU" resolves
			// to the global host, and a user who believes they are in Europe is served
			// from somewhere else without a request of theirs ever being refused.
			const app = build({ chosen: CHOSEN, chat: () => streamOf(ANSWER) });
			app.breakTheSetting();
			expect(await app.list()).toEqual([]);

			const failure = (await app.say(SHARED).done.catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.kind).toBe("region-unreadable");
			expect(app.seen.sent).toEqual([]);
		});
	});

	it("points at a command the manifest actually contributes", () => {
		// The advice names a command by the title the palette shows, which is the
		// category and the title joined. A rename on one side and not the other would
		// send a stuck user looking for something that is not there.
		const command = manifest.contributes.commands.find(
			(entry) => entry.command === "edenai.manage",
		);
		expect(command).toBeDefined();
		expect(REGION_ADVICE).toContain(`${command?.category}: ${command?.title}`);
	});

	it("pins the two hostnames and the two the manifest offers", () => {
		// Not a proof that every caller goes through `scopeFor`: the harness refusing
		// everything else is what establishes that, request by request. This pins the
		// two addresses themselves, which nothing else would notice a typo in.
		expect(scopeFor("eu").baseUrl).toBe("https://api.eu.edenai.run");
		expect(scopeFor("global").baseUrl).toBe("https://api.edenai.run");
		expect(manifest.contributes.configuration.properties["edenai.region"].enum).toEqual([
			"global",
			"eu",
		]);
	});
});
