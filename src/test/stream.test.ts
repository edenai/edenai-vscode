import { describe, expect, it } from "vitest";
import { GatewayFailure } from "../core/failure";
import { decodeCompleteAnswer, decodeStreamEvent } from "../gateway/stream";

/** The shapes below are trimmed from real answers of both hosts, recorded today. */
const chunk = (choice: unknown, extra: Record<string, unknown> = {}): string =>
	JSON.stringify({
		id: "chatcmpl-1",
		created: 1795712727,
		model: "mistral/mistral-small-latest",
		object: "chat.completion.chunk",
		choices: choice === undefined ? [] : [choice],
		...extra,
	});

describe("decoding one streamed chunk", () => {
	it("reads a piece of text", () => {
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: { content: "Red", role: null, tool_calls: null },
		});
		expect(decodeStreamEvent(payload)).toEqual([{ kind: "text", text: "Red" }]);
	});

	it("says nothing for the opening chunk that carries no choices", () => {
		// The global host really does start a stream with an empty choices array.
		expect(decodeStreamEvent(chunk(undefined))).toEqual([]);
	});

	it("says nothing for the empty opening delta", () => {
		// `content: ""` with the assistant role is how a stream announces itself.
		// Reporting it would push an empty part into the editor for no reason.
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: { content: "", role: "assistant" },
		});
		expect(decodeStreamEvent(payload)).toEqual([]);
	});

	it("reads the end of the answer", () => {
		const payload = chunk({ finish_reason: "stop", index: 0, delta: { content: null } });
		expect(decodeStreamEvent(payload)).toEqual([{ kind: "finish", reason: "stop" }]);
	});

	it("reads text and the end out of the same chunk, in that order", () => {
		// Some providers put the last word and the reason in one chunk. Reporting the
		// end first would drop that word.
		const payload = chunk({ finish_reason: "stop", index: 0, delta: { content: "!" } });
		expect(decodeStreamEvent(payload)).toEqual([
			{ kind: "text", text: "!" },
			{ kind: "finish", reason: "stop" },
		]);
	});

	it("knows the reasons it has to act on", () => {
		const reason = (value: string) =>
			decodeStreamEvent(chunk({ finish_reason: value, index: 0, delta: {} }));
		expect(reason("length")).toEqual([{ kind: "finish", reason: "length" }]);
		expect(reason("content_filter")).toEqual([{ kind: "finish", reason: "filtered" }]);
		expect(reason("tool_calls")).toEqual([{ kind: "finish", reason: "tool-calls" }]);
		// Anything else still ends the answer. It does not have to be understood to be
		// an ending, and guessing at it would be worse than naming it as unknown.
		expect(reason("eos")).toEqual([{ kind: "finish", reason: "other" }]);
	});

	it("reads a tool call that arrives whole", () => {
		// Mistral sends the whole call in one chunk, id, name and arguments together.
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: {
				tool_calls: [
					{
						id: "XQMESoC1o",
						type: "function",
						index: 0,
						function: { name: "get_weather", arguments: '{"city": "Paris"}' },
					},
				],
			},
		});
		expect(decodeStreamEvent(payload)).toEqual([
			{
				kind: "tool-fragment",
				index: 0,
				id: "XQMESoC1o",
				name: "get_weather",
				argumentsFragment: '{"city": "Paris"}',
			},
		]);
	});

	it("reads a tool call that arrives in pieces", () => {
		// OpenAI and Anthropic open with the id and the name and no arguments, then
		// send the arguments a few characters at a time with no id at all. Nothing but
		// the index says which call they belong to.
		const opening = chunk({
			finish_reason: null,
			index: 0,
			delta: {
				tool_calls: [
					{
						id: "call_eiU8",
						type: "function",
						index: 0,
						function: { name: "get_weather", arguments: "" },
					},
				],
			},
		});
		const piece = chunk({
			finish_reason: null,
			index: 0,
			delta: {
				tool_calls: [{ id: null, type: "function", index: 0, function: { name: null, arguments: '{"' } }],
			},
		});
		expect(decodeStreamEvent(opening)).toEqual([
			{ kind: "tool-fragment", index: 0, id: "call_eiU8", name: "get_weather" },
		]);
		expect(decodeStreamEvent(piece)).toEqual([
			{ kind: "tool-fragment", index: 0, argumentsFragment: '{"' },
		]);
	});

	it("keeps two calls made at once apart", () => {
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: {
				tool_calls: [
					{ id: "a", index: 0, function: { name: "get_weather", arguments: "{}" } },
					{ id: "b", index: 1, function: { name: "get_time", arguments: "{}" } },
				],
			},
		});
		expect(decodeStreamEvent(payload)).toEqual([
			{ kind: "tool-fragment", index: 0, id: "a", name: "get_weather", argumentsFragment: "{}" },
			{ kind: "tool-fragment", index: 1, id: "b", name: "get_time", argumentsFragment: "{}" },
		]);
	});

	it("remembers where a call sat when it carries no index", () => {
		// The index is what ties the pieces of one call together. Without it, where it
		// sat in the list is all there is, and it is carried as exactly that: a
		// position, which is not an identity and is not treated as one.
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: {
				tool_calls: [
					{ id: "a", function: { name: "first", arguments: "{}" } },
					{ id: "b", function: { name: "second", arguments: "{}" } },
				],
			},
		});
		expect(
			decodeStreamEvent(payload).map((event) => (event as { position: number }).position),
		).toEqual([0, 1]);
	});

	it("numbers a call by where it was, not by where it was after the dropping", () => {
		// An unreadable entry in the list must not shift the ones after it onto other
		// calls' numbers.
		const payload = JSON.stringify({
			choices: [
				{
					index: 0,
					delta: { tool_calls: [null, { id: "b", function: { name: "second", arguments: "{}" } }] },
				},
			],
		});
		expect(decodeStreamEvent(payload)).toEqual([
			{ kind: "tool-fragment", position: 1, id: "b", name: "second", argumentsFragment: "{}" },
		]);
	});

	it("refuses a fragment that says nothing about which call it belongs to", () => {
		// Arguments with no index, no id and no name. Guessing would attach them to
		// whichever call happened to be first.
		const payload = chunk({
			index: 0,
			delta: { tool_calls: [{ function: { arguments: '{"city":' } }] },
		});
		expect(() => decodeStreamEvent(payload)).toThrow(GatewayFailure);
	});

	it("refuses an index that is not a number of a call", () => {
		const payload = chunk({
			index: 0,
			delta: { tool_calls: [{ id: "a", index: -1, function: { name: "f", arguments: "{}" } }] },
		});
		expect(() => decodeStreamEvent(payload)).toThrow(GatewayFailure);
	});

	it("refuses a continuation that is only placed by where it sat", () => {
		// Two calls opened without indices, then a piece of arguments that names
		// neither. Its position says the first call; its contents may belong to the
		// second, and nothing here can tell.
		const payload = chunk({
			index: 0,
			delta: { tool_calls: [{ function: { name: "lookup", arguments: '{"city":"Tokyo"}' } }] },
		});
		expect(() => decodeStreamEvent(payload)).toThrow(GatewayFailure);
	});

	it("refuses arguments that are not written as text", () => {
		// A field of the wrong type is not a field that is absent: taking it as absent
		// would run the call as one that takes no arguments.
		const payload = chunk({
			index: 0,
			delta: { tool_calls: [{ id: "a", index: 0, function: { name: "f", arguments: 42 } }] },
		});
		expect(() => decodeStreamEvent(payload)).toThrow(GatewayFailure);
	});

	it("treats an empty identifier as no identifier", () => {
		const payload = chunk({
			index: 0,
			delta: { tool_calls: [{ id: "", function: { name: "", arguments: '{"a":1}' } }] },
		});
		expect(() => decodeStreamEvent(payload)).toThrow(GatewayFailure);
	});

	it("says nothing for a tool call with nothing in it", () => {
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: { tool_calls: [{ id: null, index: 0, function: { name: null, arguments: null } }] },
		});
		expect(decodeStreamEvent(payload)).toEqual([]);
	});

	it("keeps an empty arguments fragment out of the way", () => {
		// The opening fragment of an OpenAI call carries `arguments: ""`. Passing it on
		// would add nothing and would make an empty buffer look like a written one.
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: { tool_calls: [{ id: "a", index: 0, function: { name: "f", arguments: "" } }] },
		});
		expect(decodeStreamEvent(payload)).toEqual([
			{ kind: "tool-fragment", index: 0, id: "a", name: "f" },
		]);
	});

	it("reads text and a tool call out of the same chunk, text first", () => {
		const payload = chunk({
			finish_reason: null,
			index: 0,
			delta: {
				content: "Let me check. ",
				tool_calls: [{ id: "a", index: 0, function: { name: "f", arguments: "{}" } }],
			},
		});
		expect(decodeStreamEvent(payload)).toEqual([
			{ kind: "text", text: "Let me check. " },
			{ kind: "tool-fragment", index: 0, id: "a", name: "f", argumentsFragment: "{}" },
		]);
	});

	it("reads the sentinel that closes the stream", () => {
		expect(decodeStreamEvent("[DONE]")).toEqual([{ kind: "done" }]);
		// The sentinel is written exactly like that, but whitespace around it is the
		// transport's, not the sender's.
		expect(decodeStreamEvent(" [DONE] ")).toEqual([{ kind: "done" }]);
	});

	it("says nothing for the usage chunk that follows the end", () => {
		// It arrives after the finish reason and carries no answer. We do not use it
		// yet, and it must not be mistaken for a second ending.
		const payload = chunk(
			{ finish_reason: null, index: 0, delta: { content: null, role: null } },
			{ usage: { completion_tokens: 30, prompt_tokens: 9, total_tokens: 39 } },
		);
		expect(decodeStreamEvent(payload)).toEqual([]);
	});

	it("ignores a choice that is not the first one", () => {
		// We ask for one answer. A second would be billed and shown as if it were part
		// of the first.
		const payload = JSON.stringify({
			choices: [
				{ index: 1, finish_reason: null, delta: { content: "other" } },
				{ index: 0, finish_reason: null, delta: { content: "ours" } },
			],
		});
		expect(decodeStreamEvent(payload)).toEqual([{ kind: "text", text: "ours" }]);
	});

	it("ignores content that is not text", () => {
		const payload = chunk({ index: 0, delta: { content: 42 } });
		expect(decodeStreamEvent(payload)).toEqual([]);
	});

	it("ignores a chunk with no delta at all", () => {
		expect(decodeStreamEvent(chunk({ index: 0 }))).toEqual([]);
	});

	it("refuses a payload that is not JSON", () => {
		// An HTML error page served with the right content type reaches us here.
		expect(() => decodeStreamEvent("<html>502</html>")).toThrow(GatewayFailure);
	});

	it("reports an error the host wrote into the stream", () => {
		// A refusal after the headers have been sent cannot come back as a status, so
		// it arrives as an event. Treating it as an unreadable chunk would hide it.
		const payload = JSON.stringify({
			error: { message: "The provider refused the request.", type: "invalid_request_error" },
		});
		expect(() => decodeStreamEvent(payload)).toThrow("The provider refused the request.");
	});

	it("refuses a payload that is not an object", () => {
		expect(() => decodeStreamEvent("42")).toThrow(GatewayFailure);
	});
});

describe("decoding an answer that came in one piece", () => {
	it("reads a turn that only called tools", () => {
		// Not the agreed shape, but a complete answer is an answer, and a turn made
		// of calls is the ordinary shape of one in agent mode.
		const body = JSON.stringify({
			choices: [
				{
					index: 0,
					finish_reason: "tool_calls",
					message: {
						content: null,
						tool_calls: [
							{ id: "call_a", type: "function", function: { name: "ping", arguments: "{}" } },
						],
					},
				},
			],
		});
		expect(decodeCompleteAnswer(body, "api.edenai.run")).toEqual([
			{ kind: "tool-fragment", position: 0, id: "call_a", name: "ping", argumentsFragment: "{}" },
			{ kind: "finish", reason: "tool-calls" },
		]);
	});

	it("reads a turn that said something and called a tool", () => {
		const body = JSON.stringify({
			choices: [
				{
					index: 0,
					finish_reason: "tool_calls",
					message: {
						content: "Let me look.",
						tool_calls: [
							{ id: "call_a", type: "function", function: { name: "ping", arguments: "{}" } },
						],
					},
				},
			],
		});
		expect(decodeCompleteAnswer(body, "api.edenai.run")).toEqual([
			{ kind: "text", text: "Let me look." },
			{ kind: "tool-fragment", position: 0, id: "call_a", name: "ping", argumentsFragment: "{}" },
			{ kind: "finish", reason: "tool-calls" },
		]);
	});

	it("reads a turn that only spoke", () => {
		const body = JSON.stringify({
			choices: [{ index: 0, finish_reason: "stop", message: { content: "Red and blue" } }],
		});
		expect(decodeCompleteAnswer(body, "api.edenai.run")).toEqual([
			{ kind: "text", text: "Red and blue" },
			{ kind: "finish", reason: "stop" },
		]);
	});

	it("refuses something that is not an answer at all", () => {
		const body = JSON.stringify({ choices: [{ index: 0, message: { content: null } }] });
		expect(() => decodeCompleteAnswer(body, "api.edenai.run")).toThrow(GatewayFailure);
	});

	it("keeps a turn that said nothing but said why", () => {
		// Nothing to show and a reason for it. Refusing it as unreadable would take
		// the reason away from the layer whose whole job is to explain it.
		const body = JSON.stringify({
			choices: [{ index: 0, finish_reason: "content_filter", message: { content: null } }],
		});
		expect(decodeCompleteAnswer(body, "api.edenai.run")).toEqual([
			{ kind: "finish", reason: "filtered" },
		]);
	});

	it("refuses a whole answer holding a call it cannot read", () => {
		const body = JSON.stringify({
			choices: [
				{
					index: 0,
					finish_reason: "tool_calls",
					message: { content: null, tool_calls: [null, { id: "a", function: { name: "f", arguments: "{}" } }] },
				},
			],
		});
		expect(() => decodeCompleteAnswer(body, "api.edenai.run")).toThrow(GatewayFailure);
	});
});
