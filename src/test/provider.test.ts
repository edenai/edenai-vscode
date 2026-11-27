import { describe, expect, it, vi } from "vitest";
import { GatewayFailure } from "../core/failure";
import {
	LanguageModelDataPart,
	LanguageModelTextPart,
	LanguageModelToolCallPart,
	TestCancellationSource,
} from "./doubles/vscode";
import type {
	CatalogSource,
	CompletionEvent,
	CompletionRequest,
	CompletionSource,
	GatewayScope,
	Log,
	ModelDescriptor,
} from "../core/contracts";
import { EdenAiChatProvider } from "../host/provider";

const model: ModelDescriptor = {
	id: "claude-sonnet-5.5",
	name: "Claude Sonnet 5.5",
	family: "claude",
	version: "1790917997",
	maxInputTokens: 1_000_000,
	maxOutputTokens: 128_000,
	toolCalling: true,
	imageInput: true,
	servedInEurope: "yes",
};

function build(options: {
	hasKey: boolean;
	catalog?: CatalogSource;
	credentialRead?: () => Promise<boolean>;
	/** What the user has chosen to see. The default keeps the one model above visible. */
	selected?: readonly string[];
	completions?: CompletionSource;
}) {
	const neverAsked: CatalogSource = {
		list: () => Promise.reject(new Error("the catalogue should not have been asked")),
	};
	const neverStreamed: CompletionSource = {
		// eslint-disable-next-line require-yield
		async *stream() {
			throw new Error("no completion should have been asked for");
		},
	};
	// A real estimator rather than a constant, so a test cannot pass by returning zero.
	const tokens = { count: vi.fn((text: string, _modelId: string) => text.length) };
	let region: "global" | "eu" = "global";
	let malformed = false;
	let selected = options.selected ?? [model.id];
	const lines: string[] = [];
	const log: Log = {
		info: (message) => void lines.push(message),
		warn: (message) => void lines.push(message),
		error: () => {},
	};
	const provider = new EdenAiChatProvider({
		credentials: {
			hasCredential: options.credentialRead ?? (() => Promise.resolve(options.hasKey)),
		},
		scope: () => ({
			region,
			baseUrl: region === "eu" ? "https://api.eu.edenai.run" : "https://api.edenai.run",
		}),
		region: {
			currentRegion: () => ({ region, malformed }),
			setRegion: async () => undefined,
		},
		tokens,
		log,
		catalog: options.catalog ?? neverAsked,
		completions: options.completions ?? neverStreamed,
		// Read through a function, never a snapshot: the test below changes it between
		// two calls, exactly as the user does between two refreshes.
		selection: { selectedIds: () => selected },
	});
	return {
		provider,
		tokens,
		logged: () => lines.join("\n"),
		moveToEurope: () => {
			region = "eu";
		},
		/** What a hand-edited "EU" or "europe" leaves behind. */
		breakTheRegion: () => {
			malformed = true;
		},
		choose: (ids: readonly string[]) => {
			selected = ids;
		},
	};
}

const anyToken = () => new TestCancellationSource().token as never;

describe("chat provider", () => {
	it("reports no models and asks nothing when there is no key", async () => {
		const list = vi.fn();
		const { provider } = build({ hasKey: false, catalog: { list } });
		await expect(
			provider.provideLanguageModelChatInformation({ silent: false }, anyToken()),
		).resolves.toEqual([]);
		// The important half: a missing key must not reach the network either.
		expect(list).not.toHaveBeenCalled();
	});

	it("turns catalogue entries into the shape the editor expects", async () => {
		const { provider } = build({
			hasKey: true,
			catalog: { list: async () => [model] },
		});
		const [information] = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			anyToken(),
		);
		expect(information).toMatchObject({
			id: "claude-sonnet-5.5",
			name: "Claude Sonnet 5.5",
			family: "claude",
			maxInputTokens: 1_000_000,
			maxOutputTokens: 128_000,
		});
	});

	it("does not start catalogue work for a token that is already cancelled", async () => {
		const list = vi.fn().mockResolvedValue([model]);
		const { provider } = build({ hasKey: true, catalog: { list } });
		const source = new TestCancellationSource();
		source.cancel();
		await expect(
			provider.provideLanguageModelChatInformation({ silent: true }, source.token as never),
		).resolves.toEqual([]);
		expect(list).not.toHaveBeenCalled();
	});

	it("aborts the catalogue call when the token is cancelled during it", async () => {
		// The listener is disposed once the call settles, so the abort has to be
		// observed while the call is still in flight. That is also the only moment it
		// would save anything.
		let observed: AbortSignal | undefined;
		let release: (() => void) | undefined;
		const list = vi.fn(async (_scope: unknown, signal: AbortSignal) => {
			observed = signal;
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return [model];
		});
		const { provider } = build({ hasKey: true, catalog: { list } as never });
		const source = new TestCancellationSource();
		const pending = provider.provideLanguageModelChatInformation(
			{ silent: true },
			source.token as never,
		);
		await vi.waitFor(() => expect(observed).toBeDefined());
		expect(observed?.aborted).toBe(false);
		source.cancel();
		expect(observed?.aborted).toBe(true);
		release?.();
		await pending;
	});

	it("lists against the region in force at the moment of the call", async () => {
		// The failure this catches: a provider that resolves the host once at
		// construction keeps listing global models after the user switches to Europe.
		const list = vi.fn().mockResolvedValue([model]);
		const { provider, moveToEurope } = build({ hasKey: true, catalog: { list } });
		await provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		moveToEurope();
		await provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		expect(list.mock.calls[0]?.[0]).toMatchObject({ region: "global" });
		expect(list.mock.calls[1]?.[0]).toMatchObject({
			region: "eu",
			baseUrl: "https://api.eu.edenai.run",
		});
	});

	it("publishes nothing when the catalogue answers after the refresh was cancelled", async () => {
		let release: (() => void) | undefined;
		const list = vi.fn(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return [model];
		});
		const { provider } = build({ hasKey: true, catalog: { list } as never });
		const source = new TestCancellationSource();
		const pending = provider.provideLanguageModelChatInformation(
			{ silent: true },
			source.token as never,
		);
		await vi.waitFor(() => expect(list).toHaveBeenCalled());
		source.cancel();
		release?.();
		await expect(pending).resolves.toEqual([]);
	});

	it("publishes nothing once a newer refresh has been asked for", async () => {
		// The user switched to Europe while the global list was on its way. The editor
		// was told to ask again, but it is under no obligation to cancel the call it
		// already made, and that call is about to answer with the other region's models.
		let release: (() => void) | undefined;
		const list = vi.fn(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return [model];
		});
		const { provider } = build({ hasKey: true, catalog: { list } as never });
		const pending = provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		await vi.waitFor(() => expect(list).toHaveBeenCalled());
		provider.refresh();
		release?.();
		await expect(pending).resolves.toEqual([]);
	});

	it("publishes nothing when the refresh happened while the key was being read", async () => {
		// Reading the key is an await too. A refresh that lands there would otherwise be
		// adopted by the call it was meant to replace, which then publishes as if it
		// had been asked after the change.
		let release: ((has: boolean) => void) | undefined;
		const list = vi.fn().mockResolvedValue([model]);
		const { provider } = build({
			hasKey: true,
			catalog: { list },
			credentialRead: () =>
				new Promise<boolean>((resolve) => {
					release = resolve;
				}),
		});
		const pending = provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		await vi.waitFor(() => expect(release).toBeDefined());
		provider.refresh();
		release?.(true);
		await expect(pending).resolves.toEqual([]);
		expect(list).not.toHaveBeenCalled();
	});

	it("reports a cancellation the same way wherever it happened", async () => {
		// Cancelled before the call, cancelled during it, or refused by a source that
		// turns the cancellation into an error: one answer, an empty list. The editor
		// has one way of reading this method and it should not depend on timing.
		const cancelled = new Error("The user aborted a request.");
		cancelled.name = "AbortError";
		let refuse: ((reason: unknown) => void) | undefined;
		const list = vi.fn(
			() =>
				new Promise<never>((_resolve, reject) => {
					refuse = reject;
				}),
		);
		const { provider } = build({ hasKey: true, catalog: { list } as never });
		const source = new TestCancellationSource();
		const pending = provider.provideLanguageModelChatInformation(
			{ silent: true },
			source.token as never,
		);
		// Cancelled while the call is in flight, which is the only moment the source
		// gets to turn it into an error. Cancelling earlier would return the empty list
		// before the catalogue is ever asked, and this test would prove nothing.
		await vi.waitFor(() => expect(list).toHaveBeenCalled());
		source.cancel();
		refuse?.(cancelled);
		await expect(pending).resolves.toEqual([]);
	});

	it("still reports a real failure as a failure", async () => {
		// The other half of the rule above: only a cancellation is swallowed. A host
		// that rejected the key must not look like a catalogue with nothing in it.
		const list = vi.fn(() =>
			Promise.reject(new GatewayFailure("unauthorized", "the key was rejected")),
		);
		const { provider } = build({ hasKey: true, catalog: { list } as never });
		await expect(
			provider.provideLanguageModelChatInformation({ silent: true }, anyToken()),
		).rejects.toThrow(GatewayFailure);
	});

	it("advertises only what this build can actually do", async () => {
		// Tool calling is wired, so it is offered where the model has it. Images are
		// not: the editor would let one be attached and every turn holding it would
		// end in a refusal we could have avoided by not claiming it.
		const { provider } = build({ hasKey: true, catalog: { list: async () => [model] } });
		const [information] = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			anyToken(),
		);
		expect(model.toolCalling && model.imageInput).toBe(true);
		expect(information?.capabilities).toEqual({ toolCalling: true, imageInput: false });
	});
});

describe("chat provider, answering", () => {
	const user = (text: string) => ({ role: 1, content: [new LanguageModelTextPart(text)] });

	/** A source that reports what it was asked and hands back the given events. */
	function completionsOf(events: readonly CompletionEvent[]) {
		const asked: { request: CompletionRequest; scope: GatewayScope; signal: AbortSignal }[] = [];
		const source: CompletionSource = {
			async *stream(request, scopeOf, signal) {
				// Read the way the real gateway reads it: once, at the moment the
				// request would leave. A test that kept the function would not
				// notice a provider that resolved it too early.
				asked.push({ request, scope: scopeOf(), signal });
				for (const event of events) {
					yield event;
				}
			},
		};
		return { source, asked };
	}

	const answer = [
		{ kind: "text", text: "Red" },
		{ kind: "text", text: " and blue" },
		{ kind: "finish", reason: "stop" },
	] as const;

	it("streams the answer into the editor, in order", async () => {
		const { source } = completionsOf(answer);
		const { provider } = build({ hasKey: true, completions: source });
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: model.id } as never,
			[user("Two colours?")] as never,
			{ toolMode: 1 } as never,
			{ report },
			anyToken(),
		);
		const parts = report.mock.calls.map(([part]) => part as LanguageModelTextPart);
		expect(parts.every((part) => part instanceof LanguageModelTextPart)).toBe(true);
		expect(parts.map((part) => part.value)).toEqual(["Red", " and blue"]);
	});

	it("asks for the model the editor named, on the host in force", async () => {
		const { source, asked } = completionsOf(answer);
		const { provider, moveToEurope } = build({ hasKey: true, completions: source });
		moveToEurope();
		await provider.provideLanguageModelChatResponse(
			{ id: "mistral-small-latest" } as never,
			[user("Hello")] as never,
			{ toolMode: 1, modelOptions: { temperature: 0.2 } } as never,
			{ report: vi.fn() },
			anyToken(),
		);
		expect(asked[0]?.request.modelId).toBe("mistral-small-latest");
		expect(asked[0]?.request.messages).toEqual([{ role: "user", parts: ["Hello"] }]);
		expect(asked[0]?.request.options).toEqual({ temperature: 0.2 });
		expect(asked[0]?.scope.region).toBe("eu");
	});

	it("passes the editor's tools on, and the mode it asked for", async () => {
		const { source, asked } = completionsOf(answer);
		const { provider } = build({ hasKey: true, completions: source });
		await provider.provideLanguageModelChatResponse(
			{ id: model.id } as never,
			[user("Read a.ts")] as never,
			{
				toolMode: 2,
				tools: [
					{ name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
				],
			} as never,
			{ report: vi.fn() },
			anyToken(),
		);
		expect(asked[0]?.request.tools).toEqual([
			{ name: "read_file", description: "Read a file", inputSchema: { type: "object" } },
		]);
		expect(asked[0]?.request.toolChoice).toBe("required");
	});

	it("leaves the mode alone when the editor lets the model choose", async () => {
		const { source, asked } = completionsOf(answer);
		const { provider } = build({ hasKey: true, completions: source });
		await provider.provideLanguageModelChatResponse(
			{ id: model.id } as never,
			[user("Hello")] as never,
			{ toolMode: 1, tools: [{ name: "ping", description: "No arguments" }] } as never,
			{ report: vi.fn() },
			anyToken(),
		);
		expect(asked[0]?.request.toolChoice).toBe("auto");
	});

	it("reports a tool call to the editor, with the identifier the model gave it", async () => {
		// The identifier is what the editor sends the result back with. Losing it
		// breaks the next turn, not this one, which is the worst way to lose it.
		const source: CompletionSource = {
			async *stream() {
				yield { kind: "text", text: "Let me look." };
				yield { kind: "tool-fragment", index: 0, id: "call_a", name: "read_file" };
				yield { kind: "tool-fragment", index: 0, argumentsFragment: '{"path":"a.ts"}' };
				yield { kind: "finish", reason: "tool-calls" };
			},
		};
		const { provider } = build({ hasKey: true, completions: source });
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: model.id } as never,
			[user("Read a.ts")] as never,
			{ toolMode: 1, tools: [{ name: "read_file", description: "Read a file" }] } as never,
			{ report },
			anyToken(),
		);
		const parts = report.mock.calls.map(([part]) => part as unknown);
		expect(parts[0]).toBeInstanceOf(LanguageModelTextPart);
		const call = parts[1] as LanguageModelToolCallPart;
		expect(call).toBeInstanceOf(LanguageModelToolCallPart);
		expect(call.callId).toBe("call_a");
		expect(call.name).toBe("read_file");
		expect(call.input).toEqual({ path: "a.ts" });
	});

	it("asks for nothing when the request was cancelled before it started", async () => {
		const { source, asked } = completionsOf(answer);
		const { provider } = build({ hasKey: true, completions: source });
		const cancellation = new TestCancellationSource();
		cancellation.cancel();
		const report = vi.fn();
		await provider.provideLanguageModelChatResponse(
			{ id: model.id } as never,
			[user("Hello")] as never,
			{ toolMode: 1 } as never,
			{ report },
			cancellation.token as never,
		);
		expect(report).not.toHaveBeenCalled();
		expect(asked).toHaveLength(0);
	});

	it("does nothing at all for a cancelled request it could not have sent", async () => {
		// Already stopped, and the conversation holds something this build refuses.
		// Raising that refusal would be an error for a request nobody is waiting for.
		const { source, asked } = completionsOf(answer);
		const { provider } = build({ hasKey: true, completions: source });
		const cancellation = new TestCancellationSource();
		cancellation.cancel();
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: model.id } as never,
				[
					{
						role: 1,
						content: [LanguageModelDataPart.image(new Uint8Array([1]), "image/png")],
					},
				] as never,
				{ toolMode: 1 } as never,
				{ report: vi.fn() },
				cancellation.token as never,
			),
		).resolves.toBeUndefined();
		expect(asked).toHaveLength(0);
	});

	it("stops reporting and tells the host to stop when the editor cancels", async () => {
		let observed: AbortSignal | undefined;
		const source: CompletionSource = {
			async *stream(_request, _scope, signal) {
				observed = signal;
				yield { kind: "text", text: "Red" };
				yield { kind: "text", text: " and blue" };
			},
		};
		const cancellation = new TestCancellationSource();
		const { provider } = build({ hasKey: true, completions: source });
		const report = vi.fn(() => cancellation.cancel());
		await provider.provideLanguageModelChatResponse(
			{ id: model.id } as never,
			[user("Hello")] as never,
			{ toolMode: 1 } as never,
			{ report },
			cancellation.token as never,
		);
		expect(report).toHaveBeenCalledTimes(1);
		expect(observed?.aborted).toBe(true);
	});

	it("ends quietly when the host reports the cancellation as an error", async () => {
		// Some sources notice the abort before we do and reject. The user pressed stop;
		// they must not be told that something went wrong.
		const cancellation = new TestCancellationSource();
		const cancelled = new Error("The user aborted a request.");
		cancelled.name = "AbortError";
		const source: CompletionSource = {
			async *stream() {
				cancellation.cancel();
				throw cancelled;
			},
		};
		const { provider } = build({ hasKey: true, completions: source });
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: model.id } as never,
				[user("Hello")] as never,
				{ toolMode: 1 } as never,
				{ report: vi.fn() },
				cancellation.token as never,
			),
		).resolves.toBeUndefined();
	});

	it("still reports a real failure as a failure", async () => {
		const source: CompletionSource = {
			// eslint-disable-next-line require-yield
			async *stream() {
				throw new GatewayFailure("unauthorized", "the key was rejected");
			},
		};
		const { provider } = build({ hasKey: true, completions: source });
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: model.id } as never,
				[user("Hello")] as never,
				{ toolMode: 1 } as never,
				{ report: vi.fn() },
				anyToken(),
			),
		).rejects.toThrow(GatewayFailure);
	});

	it("refuses a conversation it cannot send, before asking for anything", async () => {
		// An image this build cannot carry. Answering the text alone would be a
		// confident answer about a picture nobody looked at.
		const { source, asked } = completionsOf(answer);
		const { provider } = build({ hasKey: true, completions: source });
		const report = vi.fn();
		await expect(
			provider.provideLanguageModelChatResponse(
				{ id: model.id } as never,
				[
					{
						role: 1,
						content: [
							new LanguageModelTextPart("What is this?"),
							LanguageModelDataPart.image(new Uint8Array([1]), "image/png"),
						],
					},
				] as never,
				{ toolMode: 1 } as never,
				{ report },
				anyToken(),
			),
		).rejects.toThrow(GatewayFailure);
		expect(asked).toHaveLength(0);
		expect(report).not.toHaveBeenCalled();
	});

	it("counts tool names and arguments, not only the visible prose", async () => {
		const { provider, tokens } = build({ hasKey: true });
		const message = {
			role: 1,
			content: [
				new LanguageModelTextPart("read the file"),
				new LanguageModelToolCallPart("call-1", "read_file", { path: "src/app.ts" }),
			],
		};
		await provider.provideTokenCount({ id: model.id } as never, message as never, anyToken());
		const [text, modelId] = tokens.count.mock.calls[0] as [string, string];
		expect(text).toContain("read the file");
		expect(text).toContain("read_file");
		expect(text).toContain("src/app.ts");
		expect(modelId).toBe("claude-sonnet-5.5");
		// And the count the editor receives is the estimator's, not a constant.
		const counted = await provider.provideTokenCount(
			{ id: model.id } as never,
			"hello",
			anyToken(),
		);
		expect(counted).toBe(5);
	});

	it("shows only the models the user chose", async () => {
		// The whole point of the selection: the global host lists 555 routed names and
		// a picker that long is not a picker.
		const others = [model, { ...model, id: "gpt-5", name: "GPT 5" }, { ...model, id: "mistral-large" }];
		const { provider } = build({
			hasKey: true,
			catalog: { list: async () => others },
			selected: ["mistral-large", model.id],
		});
		const information = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			anyToken(),
		);
		expect(information.map((entry) => entry.id)).toEqual([model.id, "mistral-large"]);
	});

	it("shows nothing, and asks the host nothing, while nothing has been chosen", async () => {
		// An empty picker is the honest answer: falling back to the whole catalogue
		// would undo the choice the moment the user made it. And the answer is already
		// known, so a host that is down or a key that was rejected must not turn a
		// deliberate empty choice into a provider failure.
		const list = vi.fn().mockResolvedValue([model]);
		const { provider, logged } = build({ hasKey: true, catalog: { list }, selected: [] });
		await expect(
			provider.provideLanguageModelChatInformation({ silent: true }, anyToken()),
		).resolves.toEqual([]);
		expect(list).not.toHaveBeenCalled();
		// Silence would leave the user staring at an empty group with no way to guess
		// why, so the reason goes to the log even though no dialog is opened.
		expect(logged()).toContain("No model is selected");
	});

	it("tells an empty choice and an absent model apart", async () => {
		// Both end in an empty picker, for opposite reasons. Reporting the second as
		// the first sends the user to a command that will not help them.
		const { provider, logged } = build({
			hasKey: true,
			catalog: { list: async () => [model] },
			selected: ["gpt-5", "gpt-6"],
		});
		await expect(
			provider.provideLanguageModelChatInformation({ silent: true }, anyToken()),
		).resolves.toEqual([]);
		expect(logged()).toContain("None of the 2 selected models");
		expect(logged()).toContain("api.edenai.run");
		expect(logged()).not.toContain("No model is selected");
	});

	it("reads the selection at the moment of the call", async () => {
		// The failure this catches: a provider that reads the setting once at
		// construction keeps showing yesterday's choice after the user changes it.
		const others = [model, { ...model, id: "gpt-5" }];
		const { provider, choose } = build({
			hasKey: true,
			catalog: { list: async () => others },
			selected: [model.id],
		});
		await provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		choose(["gpt-5"]);
		const information = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			anyToken(),
		);
		expect(information.map((entry) => entry.id)).toEqual(["gpt-5"]);
	});

	it("drops a failure that a newer refresh has already replaced", async () => {
		// The mirror of the rule above it, and it was missing. A listing that fails
		// slowly on the global host can land after the user has switched to Europe
		// and the European list has already arrived. Reported, it is an error about
		// a host nobody is on, raised over a list that is already correct.
		let refuse: ((error: unknown) => void) | undefined;
		let asked: (() => void) | undefined;
		// Resolved by the catalogue itself, so the refresh below lands after the
		// request is in flight. Refreshing earlier would be caught by the check that
		// already exists, and the test would pass without reaching the one it is for.
		const inFlight = new Promise<void>((resolve) => {
			asked = resolve;
		});
		const { provider, moveToEurope, logged } = build({
			hasKey: true,
			catalog: {
				list: () =>
					new Promise((_resolve, reject) => {
						refuse = reject;
						asked?.();
					}),
			},
		});
		const listing = provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		await inFlight;
		moveToEurope();
		provider.refresh();
		refuse?.(new GatewayFailure("unreachable", "api.edenai.run did not answer."));
		await expect(listing).resolves.toEqual([]);
		expect(logged()).toContain("newer refresh");
	});

	it("drops a secure-storage failure that a newer refresh replaced too", async () => {
		// The same rule, one await earlier. Reading whether a key exists is a call
		// into secure storage and it can fail slowly, long after the list it was
		// for stopped being the list anyone is waiting for.
		let refuse: ((error: unknown) => void) | undefined;
		let asked: (() => void) | undefined;
		const inFlight = new Promise<void>((resolve) => {
			asked = resolve;
		});
		const { provider, logged } = build({
			hasKey: true,
			credentialRead: () =>
				new Promise((_resolve, reject) => {
					refuse = reject;
					asked?.();
				}),
		});
		const listing = provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		await inFlight;
		provider.refresh();
		refuse?.(new Error("secure storage unavailable"));
		await expect(listing).resolves.toEqual([]);
		expect(logged()).toContain("newer refresh");
	});

	describe("a region setting that names no host", () => {
		it("lists nothing, and asks nothing of either host", async () => {
			// The failure this exists to prevent: someone who typed "EU" by hand is
			// shown the global catalogue, picks from it, and is served from a
			// continent they believed they had left.
			const list = vi.fn();
			const { provider, logged, breakTheRegion } = build({
				hasKey: true,
				catalog: { list },
			});
			breakTheRegion();
			await expect(
				provider.provideLanguageModelChatInformation({ silent: true }, anyToken()),
			).resolves.toEqual([]);
			expect(list).not.toHaveBeenCalled();
			expect(logged()).toContain("edenai.region");
		});

		it("refuses to send anything, in words the user can act on", async () => {
			const stream = vi.fn();
			const { provider, breakTheRegion } = build({
				hasKey: true,
				completions: { stream } as unknown as CompletionSource,
			});
			breakTheRegion();
			const failure = (await provider
				.provideLanguageModelChatResponse(
					{ id: model.id } as never,
					[{ role: 1, content: [new LanguageModelTextPart("Bonjour ?")], name: undefined }] as never,
					{ toolMode: 1 } as never,
					{ report: () => undefined },
					anyToken(),
				)
				.catch((error: unknown) => error)) as GatewayFailure;
			expect(failure).toBeInstanceOf(GatewayFailure);
			expect(failure.kind).toBe("region-unreadable");
			expect(failure.message).toContain("edenai.region");
			// Refused before the conversation was even translated, and before a key
			// could be read: nothing about this request reaches anyone.
			expect(stream).not.toHaveBeenCalled();
		});
	});

	it("says which chosen models this host does not list, and which host that is", async () => {
		// The European host serves a subset. Switching to it shortens the picker, and
		// the user has to be able to find out why without guessing. The host is named
		// because the same line is written on both, and "here" is the one word that
		// does not say which one produced it.
		const { provider, logged, moveToEurope } = build({
			hasKey: true,
			catalog: { list: async () => [model] },
			selected: [model.id, "gpt-5"],
		});
		const information = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			anyToken(),
		);
		expect(information.map((entry) => entry.id)).toEqual([model.id]);
		expect(logged()).toContain("gpt-5");
		expect(logged()).toContain("api.edenai.run");

		moveToEurope();
		await provider.provideLanguageModelChatInformation({ silent: true }, anyToken());
		expect(logged()).toContain("api.eu.edenai.run");
	});
});
