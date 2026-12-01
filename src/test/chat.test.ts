import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
	CompletionEvent,
	CredentialReader,
	GatewayScope,
	ToolCall,
} from "../core/contracts";
import { GatewayFailure, isCancellation } from "../core/failure";
import { type HttpFetch, type HttpResponse, userAgentFor } from "../gateway/transport";
import { HttpChat } from "../gateway/chat";
import { runCompletion } from "../chat/run";
import { toChatMessages } from "../host/messages";
import {
	LanguageModelTextPart,
	LanguageModelToolCallPart,
	LanguageModelToolResultPart,
} from "./doubles/vscode";

const KEY = "sk-eden-live-not-a-real-key";
const GLOBAL: GatewayScope = { region: "global", baseUrl: "https://api.edenai.run" };
const EUROPE: GatewayScope = { region: "eu", baseUrl: "https://api.eu.edenai.run" };

const REQUEST = {
	modelId: "mistral-small-latest",
	messages: [{ role: "user" as const, parts: ["Name two colours."] }],
};

/** A body that hands over the pieces it was given, one read at a time. */
function streamed(
	pieces: readonly string[],
	options: { status?: number; type?: string | null } = {},
): HttpResponse & { cancelled(): boolean; reads(): number } {
	const status = options.status ?? 200;
	const type = options.type === undefined ? "text/event-stream; charset=utf-8" : options.type;
	let index = 0;
	let cancelled = false;
	const encoder = new TextEncoder();
	const reader = {
		async read(): Promise<{ done: boolean; value?: Uint8Array }> {
			if (cancelled || index >= pieces.length) {
				return { done: true };
			}
			const piece = pieces[index] as string;
			index += 1;
			return { done: false, value: encoder.encode(piece) };
		},
		async cancel(): Promise<void> {
			cancelled = true;
		},
	};
	return {
		ok: status >= 200 && status < 300,
		status,
		headers: { get: (name) => (name.toLowerCase() === "content-type" ? type : null) },
		text: () => Promise.resolve(pieces.join("")),
		body: {
			getReader: () => reader,
			cancel: async () => {
				cancelled = true;
			},
		},
		cancelled: () => cancelled,
		reads: () => index,
	};
}

/** The same, for pieces that are already bytes. */
function streamedBytes(pieces: readonly Uint8Array[]): HttpResponse {
	let index = 0;
	const reader = {
		async read(): Promise<{ done: boolean; value?: Uint8Array }> {
			if (index >= pieces.length) {
				return { done: true };
			}
			const piece = pieces[index] as Uint8Array;
			index += 1;
			return { done: false, value: piece };
		},
		async cancel(): Promise<void> {
			index = pieces.length;
		},
	};
	return {
		ok: true,
		status: 200,
		headers: { get: () => "text/event-stream" },
		text: () => Promise.resolve(""),
		body: { getReader: () => reader, cancel: async () => undefined },
	};
}

function event(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

const textChunk = (text: string) =>
	event({ choices: [{ index: 0, finish_reason: null, delta: { content: text } }] });
const endChunk = (reason = "stop") =>
	event({ choices: [{ index: 0, finish_reason: reason, delta: { content: null } }] });
const DONE = "data: [DONE]\n\n";

/** What was actually posted, and a failure if nothing was. */
function sentBody(init: Parameters<HttpFetch>[1] | undefined): Record<string, unknown> {
	if (init === undefined || init.method !== "POST") {
		throw new Error("no request was posted");
	}
	return JSON.parse(init.body) as Record<string, unknown>;
}

function reader(key: string | undefined): CredentialReader {
	return { read: () => Promise.resolve(key) };
}

async function collect(events: AsyncIterable<CompletionEvent>): Promise<CompletionEvent[]> {
	const seen: CompletionEvent[] = [];
	for await (const next of events) {
		seen.push(next);
	}
	return seen;
}

describe("a streamed completion over HTTP", () => {
	let calls: Parameters<HttpFetch>[1][];
	let urls: string[];
	let transport: HttpFetch;
	let reply: HttpResponse | (() => never);

	beforeEach(() => {
		calls = [];
		urls = [];
		reply = streamed([textChunk("Red"), textChunk(" and blue"), endChunk(), DONE]);
		transport = (url, init) => {
			calls.push(init);
			urls.push(url);
			return typeof reply === "function" ? reply() : Promise.resolve(reply);
		};
	});

	function chat(credentials: CredentialReader = reader(KEY)): HttpChat {
		return new HttpChat({ credentials, fetch: transport });
	}

	it("asks the host of the scope it was handed", async () => {
		await collect(chat().stream(REQUEST, () => EUROPE, new AbortController().signal));
		expect(urls).toEqual(["https://api.eu.edenai.run/v3/chat/completions"]);
	});

	it("posts the key, asks for a stream, and refuses to be redirected", async () => {
		await collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
		const init = calls[0];
		expect(init?.method).toBe("POST");
		expect(init?.headers["Authorization"]).toBe(`Bearer ${KEY}`);
		expect(init?.headers["Accept"]).toBe("text/event-stream");
		expect(init?.redirect).toBe("error");
	});

	it("names the extension and the editor in its user agent", async () => {
		const named = new HttpChat({
			credentials: reader(KEY),
			fetch: transport,
			userAgent: userAgentFor("0.1.0", "1.136.1"),
		});
		await collect(named.stream(REQUEST, () => GLOBAL, new AbortController().signal));
		expect(calls[0]?.headers["User-Agent"]).toBe("EdenAI-VSCode/0.1.0 VSCode/1.136.1");
	});

	it("sends the conversation as the host expects it", async () => {
		const request = {
			modelId: "gpt-5-mini",
			messages: [
				{ role: "user" as const, parts: ["Hello"] },
				{ role: "assistant" as const, parts: ["Hi"], calls: [] },
				{ role: "user" as const, parts: ["Two colours?"] },
			],
		};
		await collect(chat().stream(request, () => GLOBAL, new AbortController().signal));
		expect(sentBody(calls[0])).toEqual({
			model: "gpt-5-mini",
			stream: true,
			messages: [
				{ role: "user", content: "Hello" },
				{ role: "assistant", content: "Hi" },
				{ role: "user", content: "Two colours?" },
			],
		});
	});

	it("passes the caller's options on", async () => {
		await collect(
			chat().stream(
				{ ...REQUEST, options: { temperature: 0.2, max_tokens: 64 } },
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		const body = sentBody(calls[0]);
		expect(body["temperature"]).toBe(0.2);
		expect(body["max_tokens"]).toBe(64);
	});

	it("does not let those options decide what the request is", async () => {
		// A caller who can rename the model or turn the stream off is a caller who can
		// bill a different model than the one the editor is showing.
		await collect(
			chat().stream(
				{ ...REQUEST, options: { model: "something-else", stream: false, messages: [] } },
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		const body = sentBody(calls[0]);
		expect(body["model"]).toBe(REQUEST.modelId);
		expect(body["stream"]).toBe(true);
		expect(body["messages"]).toHaveLength(1);
	});

	it("reports the answer in order", async () => {
		const events = await collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
		expect(events).toEqual([
			{ kind: "text", text: "Red" },
			{ kind: "text", text: " and blue" },
			{ kind: "finish", reason: "stop" },
		]);
	});

	it("reads the same answer however the network cut it", async () => {
		// Cut on bytes, not on characters, so the splits land inside the two-byte "é"
		// and the four-byte globe as well as between fields.
		const whole = new TextEncoder().encode(
			[textChunk("Café"), textChunk(" 🌍"), textChunk(" blue"), endChunk(), DONE].join(""),
		);
		for (let cut = 1; cut < whole.length; cut += 1) {
			reply = streamedBytes([whole.slice(0, cut), whole.slice(cut)]);
			const events = await collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
			expect(
				events
					.filter((event) => event.kind === "text")
					.map((event) => event.text)
					.join(""),
			).toBe("Café 🌍 blue");
		}
	});

	it("stops reading once the stream says it is over", async () => {
		// Anything after the sentinel is not part of the answer, and the connection is
		// released rather than held open waiting for a server that has finished.
		const body = streamed([textChunk("Red"), DONE, textChunk(" ignored")]);
		reply = body;
		const events = await collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
		expect(events).toEqual([{ kind: "text", text: "Red" }]);
		expect(body.cancelled()).toBe(true);
		// And it really did stop at the sentinel rather than reading on and dropping
		// what came after.
		expect(body.reads()).toBe(2);
	});

	it("tells a finished answer from a cut connection", async () => {
		// The same bytes, minus the sentinel. Reporting this as a complete answer is
		// how half a reply passes for a whole one.
		reply = streamed([textChunk("Red"), textChunk(" and bl")]);
		const events: CompletionEvent[] = [];
		const run = async () => {
			for await (const next of chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)) {
				events.push(next);
			}
		};
		await expect(run()).rejects.toThrow(expect.objectContaining({ kind: "unreachable" }));
		// What did arrive was still reported: the caller shows it and then the failure.
		expect(events).toHaveLength(2);
	});

	it("releases the connection when the caller walks away", async () => {
		const body = streamed([textChunk("Red"), textChunk(" and blue"), endChunk(), DONE]);
		reply = body;
		for await (const next of chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)) {
			if (next.kind === "text") {
				break; // the editor cancelled after the first word
			}
		}
		expect(body.cancelled()).toBe(true);
		expect(body.reads()).toBeLessThan(4);
	});

	it("says what the host said when it refuses the request", async () => {
		// "Model(s) not found or inactive: x" is the whole answer to a user whose
		// chosen model was retired. Replacing it with a status would waste it.
		reply = streamed(
			[
				JSON.stringify({
					error: { message: "Model(s) not found or inactive: ghost", code: "invalid_parameter" },
				}),
			],
			{ status: 400, type: "application/json" },
		);
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow("Model(s) not found or inactive: ghost");
	});

	it("reports a rejected key as a rejected key, without quoting the refusal", async () => {
		// A refusal of the credentials is the one body we do not repeat: it is about
		// the key, and the kind already says everything the caller acts on.
		const refusal = streamed([JSON.stringify({ error: { message: KEY } })], {
			status: 401,
			type: "application/json",
		});
		reply = refusal;
		const failure = (await collect(
			chat().stream(REQUEST, () => GLOBAL, new AbortController().signal),
		).catch((error: unknown) => error)) as GatewayFailure;
		expect(failure.kind).toBe("unauthorized");
		expect(failure.message).not.toContain(KEY);
		// Not even read: the status is everything we act on here.
		expect(refusal.reads()).toBe(0);
	});

	it("never repeats a European refusal on the global host", async () => {
		reply = streamed(["{}"], { status: 451, type: "application/json" });
		await expect(
			collect(chat().stream(REQUEST, () => EUROPE, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "region-not-allowed" }));
		expect(calls).toHaveLength(1);
		expect(urls[0]?.startsWith(EUROPE.baseUrl)).toBe(true);
	});

	describe("a request Europe will not serve", () => {
		/** Recorded from the European host on 27 November 2026, verbatim. */
		const REFUSED = JSON.stringify({
			error: {
				message: "Provider(s)/model(s) apertus-v1.5-70b are not available on the EU endpoint.",
				type: "request_forbidden",
				param: null,
				code: "region_not_allowed",
			},
		});

		it("keeps the sentence that names what was refused", async () => {
			// The host names the model. That sentence is the whole answer to a user
			// whose model is not cleared for the region, and the generic one is not:
			// a conversation holds one model, but a refusal that names it is what
			// tells them which one to replace.
			reply = streamed([REFUSED], { status: 451, type: "application/json" });
			const failure = (await collect(
				chat().stream(REQUEST, () => EUROPE, new AbortController().signal),
			).catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.kind).toBe("region-not-allowed");
			expect(failure.message).toContain("apertus-v1.5-70b");
			expect(failure.message).toContain("api.eu.edenai.run");
		});

		it("says what to do about it, whether or not the host explained itself", async () => {
			// The way out is a setting, and someone reading an error in a chat panel
			// has no reason to know which one. Said in both cases, because a host that
			// refuses without a word leaves the user exactly as stuck.
			for (const body of [REFUSED, "{}", "<html>no</html>"]) {
				reply = streamed([body], { status: 451, type: "application/json" });
				const failure = (await collect(
					chat().stream(REQUEST, () => EUROPE, new AbortController().signal),
				).catch((error: unknown) => error)) as GatewayFailure;
				expect(failure.kind).toBe("region-not-allowed");
				expect(failure.message).toContain("Manage Key and Region");
			}
		});

		it("does not invent a region for a model that exists nowhere", async () => {
			// Measured: an id the host does not know is 400 on both hosts, and only a
			// model the region refuses is 451. The host tells the two apart, so
			// nothing here has to guess which one happened.
			reply = streamed(
				[
					JSON.stringify({
						error: { message: "Model(s) not found or inactive: ghost", code: "invalid_parameter" },
					}),
				],
				{ status: 400, type: "application/json" },
			);
			const failure = (await collect(
				chat().stream(REQUEST, () => EUROPE, new AbortController().signal),
			).catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.kind).toBe("unexpected");
			expect(failure.message).toContain("Model(s) not found or inactive: ghost");
			expect(failure.message).not.toContain("Manage Key and Region");
		});

		it("keeps the European advice for Europe", async () => {
			// A 451 is a region refusing, and only the European host has a region to
			// refuse for. Telling someone already on the global host to switch region
			// or pick a European model is advice that would make things worse.
			reply = streamed([REFUSED], { status: 451, type: "application/json" });
			const failure = (await collect(
				chat().stream(REQUEST, () => GLOBAL, new AbortController().signal),
			).catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.kind).toBe("region-not-allowed");
			expect(failure.message).not.toContain("Manage Key and Region");
		});

		it("advises even when the host refused without a word", async () => {
			// A body that is missing, unreadable or blank takes a different path from
			// a body that explains itself, and the user is equally stuck on all of
			// them. The way out has to be on every one.
			const bodiless: HttpResponse = {
				ok: false,
				status: 451,
				headers: { get: () => "application/json" },
				text: () => Promise.resolve(""),
				body: null,
			};
			for (const answer of [bodiless, streamed(["{}"], { status: 451, type: "application/json" })]) {
				reply = answer;
				const failure = (await collect(
					chat().stream(REQUEST, () => EUROPE, new AbortController().signal),
				).catch((error: unknown) => error)) as GatewayFailure;
				expect(failure.kind).toBe("region-not-allowed");
				expect(failure.message).toContain("Manage Key and Region");
			}
		});

		it("does not put the user in Europe to explain a refusal from elsewhere", async () => {
			// 451 means refused for legal reasons, and only one of the two hosts has a
			// region it refuses for. Told that the global host would not serve them
			// "in the European region", a user learns something that is not true.
			reply = streamed(["{}"], { status: 451, type: "application/json" });
			const failure = (await collect(
				chat().stream(REQUEST, () => GLOBAL, new AbortController().signal),
			).catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.message).not.toContain("European");
			expect(failure.message).toContain("api.edenai.run");
		});

		it("still refuses rather than retrying anywhere else", async () => {
			// The whole promise of the region. A fallback to the host that would have
			// served it is the one repair this extension must never make.
			reply = streamed([REFUSED], { status: 451, type: "application/json" });
			await collect(chat().stream(REQUEST, () => EUROPE, new AbortController().signal)).catch(
				() => undefined,
			);
			expect(urls).toHaveLength(1);
			expect(urls.every((url) => url.startsWith(EUROPE.baseUrl))).toBe(true);
		});
	});

	it("does not quote a refusal that said nothing", async () => {
		// `{"error":""}` and a field of spaces are not details. Repeated, they leave
		// the user reading the hostname and a colon, which is worse than the status
		// they would otherwise have been given.
		for (const body of ['{"error":""}', '{"error":{"message":"   "}}', '{"detail":" "}']) {
			reply = streamed([body], { status: 500, type: "application/json" });
			const failure = (await collect(
				chat().stream(REQUEST, () => GLOBAL, new AbortController().signal),
			).catch((error: unknown) => error)) as GatewayFailure;
			expect(failure.message).toContain("500");
		}
	});

	it("does not quote a sentence out of a body it never saw the end of", async () => {
		// The limit stops the read mid-body, and what was kept can happen to parse.
		// A complete-looking object followed by a megabyte we refused to read is not
		// a refusal we have read: quoting it would put a sentence on screen that the
		// rest of the body may well contradict.
		reply = streamed(['{"error":"a prefix that parses"}', "x".repeat(70_000)], {
			status: 500,
			type: "application/json",
		});
		const failure = (await collect(
			chat().stream(REQUEST, () => GLOBAL, new AbortController().signal),
		).catch((error: unknown) => error)) as GatewayFailure;
		expect(failure.message).not.toContain("a prefix that parses");
		expect(failure.message).toContain("500");
	});

	it("keeps the status beside a detail the host's own trouble produced", async () => {
		// A 4xx detail is the whole answer and the number adds nothing. A 5xx is the
		// host having a problem, and the number is what anyone reporting it needs.
		reply = streamed([JSON.stringify({ error: { message: "upstream timed out" } })], {
			status: 503,
			type: "application/json",
		});
		const failure = (await collect(
			chat().stream(REQUEST, () => GLOBAL, new AbortController().signal),
		).catch((error: unknown) => error)) as GatewayFailure;
		expect(failure.message).toContain("503");
		expect(failure.message).toContain("upstream timed out");
	});

	it("sends a system turn as a system turn", async () => {
		// The fallback used to be "anything that is not an assistant or a tool is a
		// user turn", which quietly relabelled an instruction as something the user
		// said. Measured on the gateway: every route takes role "system", as a plain
		// string and as parts, and takes it in the middle of a conversation too.
		await collect(
			chat().stream(
				{
					modelId: "m",
					messages: [
						{ role: "system", parts: ["You are terse."] },
						{ role: "user", parts: ["Hi"] },
						{ role: "system", parts: ["Still terse.", "Really."] },
					],
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		expect(sentBody(calls[0])["messages"]).toEqual([
			{ role: "system", content: "You are terse." },
			{ role: "user", content: "Hi" },
			{
				role: "system",
				content: [
					{ type: "text", text: "Still terse." },
					{ type: "text", text: "Really." },
				],
			},
		]);
	});

	it("asks for nothing at all when no key is stored", async () => {
		await expect(
			collect(chat(reader(undefined)).stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "no-credential" }));
		expect(calls).toHaveLength(0);
	});

	it("lets a cancellation travel as a cancellation", async () => {
		// The transport rejects because of the signal it was handed, and the stop is
		// not given until the request has really started: a stop that never reaches
		// the transport would prove nothing about what the transport does with it.
		let entered: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		transport = (url, init) => {
			calls.push(init);
			urls.push(url);
			return new Promise((_resolve, reject) => {
				init.signal.addEventListener("abort", () => reject(init.signal.reason as Error));
				entered?.();
			});
		};
		const controller = new AbortController();
		const pending = collect(chat().stream(REQUEST, () => GLOBAL, controller.signal));
		await started;
		expect(calls[0]?.signal).toBe(controller.signal);
		controller.abort();
		const error = await pending.catch((caught: unknown) => caught);
		expect(error).not.toBeInstanceOf(GatewayFailure);
		expect((error as Error).name).toBe("AbortError");
	});

	it("lets a cancellation during the reading of a refusal travel as one", async () => {
		// The headers said 400 and we are reading the detail when the user presses
		// stop. Reporting that as the refusal would turn their own stop into an error
		// about their request.
		const controller = new AbortController();
		let reading: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			reading = resolve;
		});
		reply = {
			ok: false,
			status: 400,
			headers: { get: () => "application/json" },
			text: () => Promise.reject(new Error("text() should not be used")),
			body: {
				getReader: () => ({
					read: () =>
						new Promise<{ done: boolean }>((_resolve, reject) => {
							controller.signal.addEventListener("abort", () =>
								reject(controller.signal.reason as Error),
							);
							// Only now is the detail really being read.
							reading?.();
						}),
					cancel: async () => undefined,
				}),
				cancel: async () => undefined,
			},
		};
		const pending = collect(chat().stream(REQUEST, () => GLOBAL, controller.signal));
		await started;
		controller.abort();
		const error = await pending.catch((caught: unknown) => caught);
		expect((error as Error).name).toBe("AbortError");
	});

	it("reports a connection that dies mid-answer as a connection failure", async () => {
		// Not a cancellation and not a refusal: the socket went away after the headers.
		// Letting the transport's own error through would reach the editor raw.
		let reads = 0;
		reply = {
			ok: true,
			status: 200,
			headers: { get: () => "text/event-stream" },
			text: () => Promise.resolve(""),
			body: {
				getReader: () => ({
					read: async () => {
						reads += 1;
						if (reads === 1) {
							return { done: false, value: new TextEncoder().encode(textChunk("Red")) };
						}
						throw new TypeError("terminated");
					},
					cancel: async () => undefined,
				}),
				cancel: async () => undefined,
			},
		};
		const events: CompletionEvent[] = [];
		const run = async () => {
			for await (const next of chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)) {
				events.push(next);
			}
		};
		await expect(run()).rejects.toThrow(expect.objectContaining({ kind: "unreachable" }));
		expect(events).toEqual([{ kind: "text", text: "Red" }]);
	});

	it("takes a finished answer whose sentinel never arrived", async () => {
		// The model said why it stopped, which is the answer being over. A host that
		// closes without the sentinel after that has not truncated anything.
		reply = streamed([textChunk("Red"), endChunk()]);
		const events = await collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
		expect(events).toEqual([
			{ kind: "text", text: "Red" },
			{ kind: "finish", reason: "stop" },
		]);
	});

	it("treats a finished answer followed by half an event as a cut", async () => {
		// The model said it was done, and then the connection died in the middle of
		// something. That something could have been an error, and we will never know
		// which: what we do know is that the answer is not all of what was sent.
		reply = streamed([textChunk("Red"), endChunk(), 'data: {"error":']);
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "unreachable" }));
	});

	it("stops waiting after the answer when the host keeps the line open", async () => {
		// The answer is complete and on screen. A host that then says nothing and does
		// not hang up would leave the turn running for ever, with the user watching a
		// spinner under a finished answer.
		vi.useFakeTimers();
		try {
			let reads = 0;
			reply = {
				ok: true,
				status: 200,
				headers: { get: () => "text/event-stream" },
				text: () => Promise.resolve(""),
				body: {
					getReader: () => ({
						read: async () => {
							reads += 1;
							if (reads === 1) {
								return {
									done: false,
									value: new TextEncoder().encode(textChunk("Red") + endChunk()),
								};
							}
							return new Promise<{ done: boolean }>(() => undefined);
						},
						cancel: async () => undefined,
					}),
					cancel: async () => undefined,
				},
			};
			const pending = collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(pending).resolves.toEqual([
				{ kind: "text", text: "Red" },
				{ kind: "finish", reason: "stop" },
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses an answer too large to read rather than reading part of it", async () => {
		// A prefix that happens to parse is not the answer. Treating it as one would
		// show the first half of a reply as though it were all of it.
		const filler = " ".repeat(600 * 1024);
		reply = streamed(
			[`{"choices":[{"index":0,"finish_reason":"stop","message":{"content":"Red"}}]}${filler}${filler}`],
			{ type: "application/json" },
		);
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "unexpected" }));
	});

	it("reports a dead socket on a body that is not a stream as a connection failure", async () => {
		reply = {
			ok: true,
			status: 200,
			headers: { get: () => "application/json" },
			text: () => Promise.reject(new Error("text() should not be used")),
			body: {
				getReader: () => ({
					read: async () => {
						throw new TypeError("terminated");
					},
					cancel: async () => undefined,
				}),
				cancel: async () => undefined,
			},
		};
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "unreachable" }));
	});

	it("does not ask for an answer in a form it cannot show", async () => {
		await collect(
			chat().stream(
				{ ...REQUEST, options: { modalities: ["audio"], audio: { voice: "alloy" } } },
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		const body = sentBody(calls[0]);
		expect(body["modalities"]).toBeUndefined();
		expect(body["audio"]).toBeUndefined();
	});

	it("treats a stop during the key read as a stop, even with no key stored", async () => {
		// The order matters: a user who pressed stop is not a user who has to be told
		// their key is missing.
		const controller = new AbortController();
		const credentials = {
			read: async () => {
				controller.abort();
				return undefined;
			},
		};
		const error = await collect(
			new HttpChat({ credentials, fetch: transport }).stream(REQUEST, () => GLOBAL, controller.signal),
		).catch((caught: unknown) => caught);
		expect((error as Error).name).toBe("AbortError");
		expect(calls).toHaveLength(0);
	});

	it("keeps the pieces of a message apart on the wire", async () => {
		// One piece travels as a plain string, which every provider behind the gateway
		// takes. Several travel as parts, because joining them here would invent a
		// separator the editor never wrote.
		await collect(
			chat().stream(
				{
					modelId: "m",
					messages: [{ role: "user", parts: ["Here is the file:", "const x = 1;"] }],
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		expect(sentBody(calls[0])["messages"]).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "Here is the file:" },
					{ type: "text", text: "const x = 1;" },
				],
			},
		]);
	});

	it("sends the tools the editor offered", async () => {
		await collect(
			chat().stream(
				{
					...REQUEST,
					tools: [
						{
							name: "read_file",
							description: "Read a file",
							inputSchema: { type: "object", properties: { path: { type: "string" } } },
						},
						{ name: "ping", description: "No arguments" },
					],
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		expect(sentBody(calls[0])["tools"]).toEqual([
			{
				type: "function",
				function: {
					name: "read_file",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			},
			{
				// A tool that takes nothing still needs somewhere for nothing to go.
				type: "function",
				function: { name: "ping", description: "No arguments", parameters: { type: "object", properties: {} } },
			},
		]);
		expect(sentBody(calls[0])["tool_choice"]).toBeUndefined();
	});

	it("says so when the editor requires a tool to be called", async () => {
		await collect(
			chat().stream(
				{
					...REQUEST,
					tools: [{ name: "ping", description: "No arguments" }],
					toolChoice: "required",
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		expect(sentBody(calls[0])["tool_choice"]).toBe("required");
	});

	it("asks for no tools when the editor offered none", async () => {
		await collect(chat().stream({ ...REQUEST, tools: [] }, () => GLOBAL, new AbortController().signal));
		expect(sentBody(calls[0])["tools"]).toBeUndefined();
	});

	it("sends a call and its answer the way the host reads them", async () => {
		// Verified against the live gateway on the Mistral and Anthropic routes: the
		// call rides on the assistant turn, the answer is a turn of its own, and the
		// identifier is what ties them together.
		await collect(
			chat().stream(
				{
					modelId: "m",
					messages: [
						{ role: "user", parts: ["Weather in Paris?"] },
						{
							role: "assistant",
							parts: [],
							calls: [{ id: "call_a", name: "get_weather", input: { city: "Paris" } }],
						},
						{ role: "tool", callId: "call_a", text: "18 degrees, clear" },
					],
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		expect(sentBody(calls[0])["messages"]).toEqual([
			{ role: "user", content: "Weather in Paris?" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "call_a",
						type: "function",
						function: { name: "get_weather", arguments: '{"city":"Paris"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_a", content: "18 degrees, clear" },
		]);
	});

	it("keeps what the assistant said alongside what it called", async () => {
		await collect(
			chat().stream(
				{
					modelId: "m",
					messages: [
						{
							role: "assistant",
							parts: ["Let me look."],
							calls: [{ id: "call_a", name: "ping", input: {} }],
						},
					],
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		const sent = sentBody(calls[0])["messages"] as Record<string, unknown>[];
		expect(sent[0]?.["content"]).toBe("Let me look.");
		expect(sent[0]?.["tool_calls"]).toHaveLength(1);
	});

	it("does not ask for answers the editor could never show", async () => {
		// `n` is billed per answer and only the first one can reach the editor.
		await collect(
			chat().stream({ ...REQUEST, options: { n: 4 } }, () => GLOBAL, new AbortController().signal),
		);
		expect(sentBody(calls[0])["n"]).toBeUndefined();
	});

	it("does not ask for tools this build cannot carry back", async () => {
		// A caller can reach the options bag from an extension. Asking for tools would
		// get an answer made of tool calls we have no way to report, which reaches the
		// user as an empty reply. Milestone 4 takes these off the list.
		await collect(
			chat().stream(
				{
					...REQUEST,
					options: {
						tools: [{ type: "function" }],
						tool_choice: "auto",
						functions: [{ name: "old" }],
						function_call: "auto",
					},
				},
				() => GLOBAL,
				new AbortController().signal,
			),
		);
		const body = sentBody(calls[0]);
		expect(body["tools"]).toBeUndefined();
		expect(body["tool_choice"]).toBeUndefined();
		expect(body["functions"]).toBeUndefined();
		expect(body["function_call"]).toBeUndefined();
	});

	it("stops reading a body that is not a stream and does not end", async () => {
		// A mislabelled live stream, or a proxy that never stops talking. Reading it to
		// the end is a read that never returns.
		let reads = 0;
		let cancelled = false;
		const piece = new TextEncoder().encode("x".repeat(64 * 1024));
		const text = vi.fn(() => Promise.reject(new Error("text() should not be used")));
		reply = {
			ok: true,
			status: 200,
			headers: { get: () => "text/plain" },
			text,
			body: {
				getReader: () => ({
					read: async () => {
						reads += 1;
						if (reads > 200) {
							// The test must fail rather than run for ever if the cap
							// ever stops working.
							throw new Error("the body was read without any limit");
						}
						return { done: false, value: piece };
					},
					cancel: async () => {
						cancelled = true;
					},
				}),
				cancel: async () => undefined,
			},
		};
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "unexpected" }));
		expect(reads).toBeGreaterThan(0);
		expect(reads).toBeLessThan(30);
		expect(cancelled).toBe(true);
		expect(text).not.toHaveBeenCalled();
	});

	it("recognises the platform's own cancellation as one", () => {
		// Not a type we control: the platform raises a DOMException named AbortError.
		// If that ever stops matching, a user who pressed stop is shown a failure, and
		// nothing else in the suite would notice.
		const controller = new AbortController();
		controller.abort();
		expect(isCancellation(controller.signal.reason)).toBe(true);
		expect(isCancellation(new GatewayFailure("unexpected", "not a cancellation"))).toBe(false);
	});

	it("refuses an answer with no body to read", async () => {
		reply = { ok: true, status: 200, headers: { get: () => "text/event-stream" }, text: () => Promise.resolve(""), body: null };
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "unexpected" }));
	});

	it("takes a whole answer from a host that did not stream it", async () => {
		// Not the agreed shape, but a complete answer is an answer. Refusing it would
		// be a failure invented out of a content type.
		reply = streamed(
			[
				JSON.stringify({
					choices: [{ index: 0, finish_reason: "stop", message: { content: "Red and blue" } }],
				}),
			],
			{ type: "application/json" },
		);
		const events = await collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal));
		expect(events).toEqual([
			{ kind: "text", text: "Red and blue" },
			{ kind: "finish", reason: "stop" },
		]);
	});

	it("refuses something that is neither a stream nor an answer", async () => {
		reply = streamed(["<html>a proxy wrote this</html>"], { type: "text/html" });
		await expect(
			collect(chat().stream(REQUEST, () => GLOBAL, new AbortController().signal)),
		).rejects.toThrow(expect.objectContaining({ kind: "unexpected" }));
	});
});

describe("the gateway and the chat loop together", () => {
	const silentLog = { info: () => {}, warn: () => {}, error: () => {} };

	function run(pieces: readonly string[]) {
		const body = streamed(pieces);
		const chat = new HttpChat({
			credentials: reader(KEY),
			fetch: () => Promise.resolve(body),
		});
		const shown: string[] = [];
		const called: ToolCall[] = [];
		return {
			body,
			shown,
			called,
			done: runCompletion({
				events: chat.stream(REQUEST, () => GLOBAL, new AbortController().signal),
				sink: {
					text: (piece) => void shown.push(piece),
					toolCall: (call) => void called.push(call),
				},
				log: silentLog,
			}),
		};
	}

	it("carries what the editor wrote all the way to the wire", async () => {
		// The one path that crosses both sides: the editor's parts, translated, then
		// serialised. Trimming, joining or dropping whitespace anywhere along it would
		// change the code the user is asking about.
		const body = streamed([textChunk("ok"), endChunk(), DONE]);
		const sent: Parameters<HttpFetch>[1][] = [];
		const chat = new HttpChat({
			credentials: reader(KEY),
			fetch: (_url, init) => {
				sent.push(init);
				return Promise.resolve(body);
			},
		});
		const messages = toChatMessages([
			{
				role: 1,
				content: [new LanguageModelTextPart("  return x\n"), new LanguageModelTextPart("   ")],
				name: undefined,
			},
		] as never);
		await collect(chat.stream({ modelId: "m", messages }, () => GLOBAL, new AbortController().signal));
		expect(sentBody(sent[0])["messages"]).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "  return x\n" },
					{ type: "text", text: "   " },
				],
			},
		]);
	});

	it("carries a whole tool turn from the editor to the wire", async () => {
		// The path an agent session takes on its second turn: what the model called,
		// and what the editor ran, on their way back to the host.
		const body = streamed([textChunk("ok"), endChunk(), DONE]);
		const sent: Parameters<HttpFetch>[1][] = [];
		const chat = new HttpChat({
			credentials: reader(KEY),
			fetch: (_url, init) => {
				sent.push(init);
				return Promise.resolve(body);
			},
		});
		const messages = toChatMessages([
			{ role: 1, content: [new LanguageModelTextPart("Read a.ts")], name: undefined },
			{
				role: 2,
				content: [new LanguageModelToolCallPart("call_a", "read_file", { path: "a.ts" })],
				name: undefined,
			},
			{
				role: 1,
				content: [new LanguageModelToolResultPart("call_a", [new LanguageModelTextPart("const x = 1;")])],
				name: undefined,
			},
		] as never);
		await collect(chat.stream({ modelId: "m", messages }, () => GLOBAL, new AbortController().signal));
		expect(sentBody(sent[0])["messages"]).toEqual([
			{ role: "user", content: "Read a.ts" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "call_a",
						type: "function",
						function: { name: "read_file", arguments: '{"path":"a.ts"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_a", content: "const x = 1;" },
		]);
	});

	it("shows a finished answer", async () => {
		const { shown, done } = run([textChunk("Red"), textChunk(" and blue"), endChunk(), DONE]);
		await done;
		expect(shown.join("")).toBe("Red and blue");
	});

	it("shows what arrived and then fails when the host hung up mid-answer", async () => {
		// The one case the two layers have to agree on: the loop stops at the end of
		// the answer, and the gateway is what knows whether there was one.
		const { shown, done } = run([textChunk("Red"), textChunk(" and bl")]);
		await expect(done).rejects.toThrow(expect.objectContaining({ kind: "unreachable" }));
		expect(shown.join("")).toBe("Red and bl");
	});

	it("takes a finished answer whose sentinel never arrived", async () => {
		const { shown, done } = run([textChunk("Red"), endChunk()]);
		await done;
		expect(shown.join("")).toBe("Red");
	});

	it("reads past the usage chunk that follows the end", async () => {
		// It arrives after the finish reason and before the sentinel, sometimes with
		// no choices at all. A loop that stopped at the finish would never reach the
		// sentinel, and would never see what else came with it.
		const usage = event({
			choices: [],
			usage: { completion_tokens: 3, prompt_tokens: 9, total_tokens: 12 },
		});
		const { shown, done, body } = run([textChunk("Red"), endChunk(), usage, DONE]);
		await done;
		expect(shown.join("")).toBe("Red");
		expect(body.reads()).toBe(4);
	});

	it("carries a tool call from the wire to a call the editor can run", async () => {
		// The shape the live hosts send: an opening fragment with the id and the name,
		// then the arguments a few characters at a time.
		const fragments = [
			event({
				choices: [
					{
						index: 0,
						delta: {
							tool_calls: [
								{ id: "call_a", index: 0, type: "function", function: { name: "read_file", arguments: "" } },
							],
						},
					},
				],
			}),
			event({
				choices: [
					{
						index: 0,
						delta: { tool_calls: [{ index: 0, function: { arguments: '{"path"' } }] },
					},
				],
			}),
			event({
				choices: [
					{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"a.ts"}' } }] } },
				],
			}),
			endChunk("tool_calls"),
			DONE,
		];
		const { called, done } = run(fragments);
		await done;
		expect(called).toEqual([{ id: "call_a", name: "read_file", input: { path: "a.ts" } }]);
	});

	it("raises a failure the host sent after the last word", async () => {
		// The reason the stream is read out rather than abandoned at the finish.
		const failure = event({ error: { message: "the provider gave up after the answer" } });
		const { shown, done } = run([textChunk("Red"), endChunk(), failure, DONE]);
		await expect(done).rejects.toThrow("the provider gave up after the answer");
		expect(shown.join("")).toBe("Red");
	});
});
