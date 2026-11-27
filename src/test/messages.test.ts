import { describe, expect, it } from "vitest";
import { GatewayFailure } from "../core/failure";
import { toChatMessages } from "../host/messages";
import {
	LanguageModelDataPart,
	LanguageModelTextPart,
	LanguageModelToolCallPart,
	LanguageModelToolResultPart,
} from "./doubles/vscode";

const user = (...content: unknown[]) => ({ role: 1, content, name: undefined });
const assistant = (...content: unknown[]) => ({ role: 2, content, name: undefined });
const system = (...content: unknown[]) => ({ role: 3, content, name: undefined });

const translate = (messages: unknown[]) =>
	toChatMessages(messages as never[]);

describe("turning the editor's messages into ours", () => {
	it("keeps the roles and the order", () => {
		expect(
			translate([
				user(new LanguageModelTextPart("Hello")),
				assistant(new LanguageModelTextPart("Hi")),
				user(new LanguageModelTextPart("Two colours?")),
			]),
		).toEqual([
			{ role: "user", parts: ["Hello"] },
			{ role: "assistant", parts: ["Hi"], calls: [] },
			{ role: "user", parts: ["Two colours?"] },
		]);
	});

	it("carries a system turn as one, wherever the editor put it", () => {
		// Found by running the extension rather than by reading the typings, which
		// stop at Assistant: the editor opens an ordinary chat turn with a role of 3
		// and this build refused the whole conversation. A system instruction is not
		// a user message and must not be relabelled as one, because the two are
		// weighted differently by every model behind the gateway.
		expect(
			translate([
				system(new LanguageModelTextPart("You are terse.")),
				user(new LanguageModelTextPart("Hello")),
			]),
		).toEqual([
			{ role: "system", parts: ["You are terse."] },
			{ role: "user", parts: ["Hello"] },
		]);
	});

	it("leaves a system turn where it was, even in the middle", () => {
		// Measured on the gateway: every route accepts one there. Moving it to the
		// front would be us rewriting the conversation the editor composed.
		expect(
			translate([
				user(new LanguageModelTextPart("Hi")),
				assistant(new LanguageModelTextPart("Hello")),
				system(new LanguageModelTextPart("Be terse now.")),
				user(new LanguageModelTextPart("And now?")),
			]).map((message) => message.role),
		).toEqual(["user", "assistant", "system", "user"]);
	});

	it("still refuses a role it has never seen", () => {
		// The check that caught the one above is worth keeping: guessing which known
		// role an unknown one resembles is how an instruction ends up spoken aloud.
		expect(() => translate([{ role: 4, content: [new LanguageModelTextPart("?")] }])).toThrow(
			/role 4/,
		);
	});

	it("keeps the pieces of a message apart", () => {
		// They arrive separate and mean separate things. Joining them here would
		// invent a separator the editor never wrote: a newline between a file name and
		// its contents, or nothing at all between two sentences. The wire format
		// carries the boundary, so it is carried.
		expect(
			translate([
				user(new LanguageModelTextPart("Here is the file:"), new LanguageModelTextPart("const x = 1;")),
			]),
		).toEqual([{ role: "user", parts: ["Here is the file:", "const x = 1;"] }]);
	});

	it("keeps the text exactly as it was given", () => {
		// The user is often asking about the whitespace: indentation, a trailing
		// newline, a blank line in a diff. Tidying it changes the question.
		const code = "    return x\n\n";
		expect(translate([user(new LanguageModelTextPart(code))])).toEqual([
			{ role: "user", parts: [code] },
		]);
	});

	it("drops a message that says nothing", () => {
		expect(
			translate([
				user(new LanguageModelTextPart("")),
				user(new LanguageModelTextPart("Real question")),
			]),
		).toEqual([{ role: "user", parts: ["Real question"] }]);
	});

	it("refuses to send a conversation with nothing in it", () => {
		// Sending an empty message list would be billed and answered with nonsense.
		expect(() => translate([])).toThrow(GatewayFailure);
		expect(() => translate([user(new LanguageModelTextPart(""))])).toThrow(GatewayFailure);
	});

	it("refuses an image rather than quietly leaving it out", () => {
		// This build cannot send one. Dropping it would answer a question about a
		// picture the model never saw, which is worse than saying no.
		expect(() =>
			translate([
				user(new LanguageModelTextPart("What is this?"), LanguageModelDataPart.image(new Uint8Array([1]), "image/png")),
			]),
		).toThrow(/image/i);
	});

	it("carries a tool call back as the assistant's", () => {
		expect(
			translate([
				assistant(
					new LanguageModelTextPart("Let me look."),
					new LanguageModelToolCallPart("call-1", "read_file", { path: "a.ts" }),
				),
			]),
		).toEqual([
			{
				role: "assistant",
				parts: ["Let me look."],
				calls: [{ id: "call-1", name: "read_file", input: { path: "a.ts" } }],
			},
		]);
	});

	it("carries a tool result as its own turn, tied to the call", () => {
		// The identifier is what ties the two together. A result that loses it is a
		// result the model cannot attach to anything.
		expect(
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "read_file", { path: "a.ts" })),
				user(new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("const x = 1;")])),
			]),
		).toEqual([
			{
				role: "assistant",
				parts: [],
				calls: [{ id: "call-1", name: "read_file", input: { path: "a.ts" } }],
			},
			{ role: "tool", callId: "call-1", text: "const x = 1;" },
		]);
	});

	it("answers the call before saying anything else in the same turn", () => {
		// The wire wants the results of a turn to follow the calls with nothing in
		// between, so the text of that turn comes after them even when the editor put
		// it first. Anything else is a history the host refuses.
		expect(
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "read_file", { path: "a.ts" })),
				user(
					new LanguageModelTextPart("now explain it"),
					new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("done")]),
				),
			]),
		).toEqual([
			{
				role: "assistant",
				parts: [],
				calls: [{ id: "call-1", name: "read_file", input: { path: "a.ts" } }],
			},
			{ role: "tool", callId: "call-1", text: "done" },
			{ role: "user", parts: ["now explain it"] },
		]);
	});

	it("keeps a tool's answer exactly as the tool wrote it", () => {
		// The pieces are a transport detail. A line break between them would land
		// inside whatever the tool was writing, which for JSON means breaking it.
		expect(
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "read_file", {})),
				user(
					new LanguageModelToolResultPart("call-1", [
						new LanguageModelTextPart('{"city": "Pa'),
						new LanguageModelTextPart('ris"}'),
					]),
				),
			])[1],
		).toEqual({ role: "tool", callId: "call-1", text: '{"city": "Paris"}' });
	});

	it("puts a call the editor left on a user turn where the wire expects it", () => {
		// A call is the assistant's, wherever it was recorded. Dropping it would leave
		// the result that follows with nothing to attach to.
		expect(
			translate([
				user(new LanguageModelToolCallPart("call-1", "ping", {})),
				user(new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("pong")])),
			]),
		).toEqual([
			{ role: "assistant", parts: [], calls: [{ id: "call-1", name: "ping", input: {} }] },
			{ role: "tool", callId: "call-1", text: "pong" },
		]);
	});

	it("refuses an answer to a call the conversation does not hold", () => {
		// The host refuses it too, with a message about an identifier the user has
		// never seen. This one at least names the problem.
		expect(() =>
			translate([user(new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("pong")]))]),
		).toThrow(/does not hold: call-1/);
	});

	it("keeps a new instruction between the answer and the call it prompted", () => {
		// The turn holds the answer to one call, a sentence, and the call that
		// sentence asked for. Moving the call above the sentence would have the model
		// asked to act before it was told what to do.
		expect(
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "get_weather", { city: "Paris" })),
				user(
					new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("18 degrees")]),
					new LanguageModelTextPart("Now check Tokyo"),
					new LanguageModelToolCallPart("call-2", "get_time", { city: "Tokyo" }),
				),
			]).map((message) => message.role),
		).toEqual(["assistant", "tool", "user", "assistant"]);
	});

	it("refuses a turn that moves on while a call is still unanswered", () => {
		// The host refuses it as well: every call of a turn has to be answered before
		// anything else is said. Here at least the call is named.
		expect(() =>
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "ping", {})),
				user(new LanguageModelTextPart("never mind")),
			]),
		).toThrow(/call-1/);
	});

	it("refuses a turn that answers one of two calls and then talks", () => {
		expect(() =>
			translate([
				assistant(
					new LanguageModelToolCallPart("call-1", "ping", {}),
					new LanguageModelToolCallPart("call-2", "ping", {}),
				),
				user(
					new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("pong")]),
					new LanguageModelTextPart("that is enough"),
				),
			]),
		).toThrow(GatewayFailure);
	});

	it("refuses one turn that makes the same call twice", () => {
		expect(() =>
			translate([
				assistant(
					new LanguageModelToolCallPart("call-1", "ping", {}),
					new LanguageModelToolCallPart("call-1", "ping", {}),
				),
			]),
		).toThrow(/call-1/);
	});

	it("lets a turn end on a call nobody has answered yet", () => {
		// The ordinary shape of an agent turn: the model called, and the editor is
		// about to run it. Nothing follows, so nothing is out of order.
		expect(
			translate([
				user(new LanguageModelTextPart("Read a.ts")),
				assistant(new LanguageModelToolCallPart("call-1", "read_file", { path: "a.ts" })),
			]),
		).toHaveLength(2);
	});

	it("refuses two answers to one call", () => {
		expect(() =>
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "ping", {})),
				user(
					new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("pong")]),
					new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("pong again")]),
				),
			]),
		).toThrow(/call-1 twice/);
	});

	it("keeps two calls made at once in the turn that made them", () => {
		expect(
			translate([
				assistant(
					new LanguageModelToolCallPart("call-1", "get_weather", { city: "Paris" }),
					new LanguageModelToolCallPart("call-2", "get_time", { city: "Tokyo" }),
				),
				user(
					new LanguageModelToolResultPart("call-1", [new LanguageModelTextPart("18 degrees")]),
					new LanguageModelToolResultPart("call-2", [new LanguageModelTextPart("14:05")]),
				),
			]),
		).toEqual([
			{
				role: "assistant",
				parts: [],
				calls: [
					{ id: "call-1", name: "get_weather", input: { city: "Paris" } },
					{ id: "call-2", name: "get_time", input: { city: "Tokyo" } },
				],
			},
			{ role: "tool", callId: "call-1", text: "18 degrees" },
			{ role: "tool", callId: "call-2", text: "14:05" },
		]);
	});

	it("refuses a tool result holding something it cannot send", () => {
		// A tool that answered with a picture. Sending the turn without it would be an
		// answer about something the model never saw.
		expect(() =>
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "screenshot", {})),
				user(
					new LanguageModelToolResultPart("call-1", [
						LanguageModelDataPart.image(new Uint8Array([1]), "image/png"),
					]),
				),
			]),
		).toThrow(/image/i);
	});

	it("takes a tool result with nothing in it as a result with nothing in it", () => {
		// A tool that ran and returned nothing still ran, and the model has to be told
		// that rather than left waiting for an answer that never comes.
		expect(
			translate([
				assistant(new LanguageModelToolCallPart("call-1", "ping", {})),
				user(new LanguageModelToolResultPart("call-1", [])),
			])[1],
		).toEqual({ role: "tool", callId: "call-1", text: "" });
	});

	it("refuses a call whose arguments are not a set of named values", () => {
		expect(() =>
			translate([assistant(new LanguageModelToolCallPart("call-1", "read_file", "a.ts" as never))]),
		).toThrow(GatewayFailure);
	});

	it("refuses a part it has never heard of", () => {
		// A part type added to the editor after this build was written is not an empty
		// message: it is something the model was meant to see.
		expect(() => translate([user({ something: "new" })])).toThrow(GatewayFailure);
	});

	it("refuses a role it has never heard of", () => {
		expect(() => translate([{ role: 7, content: [new LanguageModelTextPart("Hi")] }])).toThrow(
			GatewayFailure,
		);
	});
});
