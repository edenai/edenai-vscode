import { describe, expect, it, vi } from "vitest";
import { runCompletion } from "../chat/run";
import type { CompletionEvent, Log, ToolCall } from "../core/contracts";
import { GatewayFailure } from "../core/failure";

const silentLog: Log = { info: () => {}, warn: () => {}, error: () => {} };

/** A source that records how much of it was actually consumed and whether it was let go. */
function source(events: readonly CompletionEvent[], failure?: unknown) {
	const state = { taken: 0, released: false };
	async function* stream(): AsyncGenerator<CompletionEvent> {
		try {
			for (const event of events) {
				state.taken += 1;
				yield event;
			}
			if (failure !== undefined) {
				throw failure;
			}
		} finally {
			state.released = true;
		}
	}
	return { stream: stream(), state };
}

function sink() {
	const pieces: string[] = [];
	const calls: ToolCall[] = [];
	return {
		pieces,
		calls,
		text: (piece: string) => void pieces.push(piece),
		toolCall: (call: ToolCall) => void calls.push(call),
	};
}

/** The fragments a stream sends for one call, as the live hosts send them. */
const opening = (index: number, id: string, name: string): CompletionEvent => ({
	kind: "tool-fragment",
	index,
	id,
	name,
});
const argument = (index: number, argumentsFragment: string): CompletionEvent => ({
	kind: "tool-fragment",
	index,
	argumentsFragment,
});

describe("running one completion", () => {
	it("reports the answer in the order it arrived", async () => {
		const { stream } = source([
			{ kind: "text", text: "Red" },
			{ kind: "text", text: " and blue" },
			{ kind: "finish", reason: "stop" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.pieces).toEqual(["Red", " and blue"]);
	});

	it("reports nothing after the answer has ended, and still reads to the end", async () => {
		// The answer is over at the finish reason, so nothing after it is shown. The
		// stream is still read out: it is the gateway, at the end of it, that tells a
		// host which hung up from one that said it was done, and an error sent after
		// the last word would otherwise go unseen.
		const { stream, state } = source([
			{ kind: "text", text: "Red" },
			{ kind: "finish", reason: "stop" },
			{ kind: "text", text: " never shown" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.pieces).toEqual(["Red"]);
		expect(state.taken).toBe(3);
		expect(state.released).toBe(true);
	});

	it("lets a failure sent after the last word through", async () => {
		// The whole reason the stream is read to the end.
		const { stream } = source(
			[
				{ kind: "text", text: "Red" },
				{ kind: "finish", reason: "stop" },
			],
			new GatewayFailure("unexpected", "the host gave up after the answer"),
		);
		const out = sink();
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			"the host gave up after the answer",
		);
		expect(out.pieces).toEqual(["Red"]);
	});

	it("treats an answer stopped by a content filter as a failure", async () => {
		// Silence here would leave a half sentence on screen and no reason for it.
		const { stream } = source([
			{ kind: "text", text: "Here is how to" },
			{ kind: "finish", reason: "filtered" },
		]);
		const out = sink();
		await expect(
			runCompletion({ events: stream, sink: out, log: silentLog }),
		).rejects.toThrow(expect.objectContaining({ kind: "content-filtered" }));
		// What did arrive was still shown: the user sees it, and then why it stopped.
		expect(out.pieces).toEqual(["Here is how to"]);
	});

	it("accepts an answer that ran into the output limit, and says so", async () => {
		const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
		const { stream } = source([
			{ kind: "text", text: "Red and" },
			{ kind: "finish", reason: "length" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log });
		expect(out.pieces).toEqual(["Red and"]);
		// Not a failure: the answer is real, it is just not finished. The editor has no
		// way to show that, so the log is where it goes.
		expect(log.info.mock.calls.flat().join(" ")).toContain("limit");
	});

	it("accepts an answer the model simply did not fill", async () => {
		// A model can decline to say anything. That is a strange answer, not a broken
		// provider, and the editor shows the empty turn.
		const { stream } = source([{ kind: "finish", reason: "stop" }]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.pieces).toEqual([]);
	});

	it("explains an answer that spent its whole budget before saying anything", async () => {
		// Reproducible: a reasoning model with a small output budget spends it all on
		// reasoning and returns no text. A blank reply with no explanation looks like
		// a broken extension, so this one is said out loud.
		const { stream } = source([{ kind: "finish", reason: "length" }]);
		const out = sink();
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			expect.objectContaining({ kind: "output-limit" }),
		);
	});

	it("stops reporting and lets the source go when the editor cancels", async () => {
		let cancelled = false;
		const { stream, state } = source([
			{ kind: "text", text: "Red" },
			{ kind: "text", text: " and blue" },
			{ kind: "finish", reason: "stop" },
		]);
		const out = sink();
		await runCompletion({
			events: stream,
			sink: {
				text: (piece) => {
					out.text(piece);
					cancelled = true; // the user pressed stop while the first word arrived
				},
				toolCall: out.toolCall,
			},
			cancelled: () => cancelled,
			log: silentLog,
		});
		expect(out.pieces).toEqual(["Red"]);
		expect(state.released).toBe(true);
		// Asked again after reporting, so the stop lands before the next pull rather
		// than after an event nobody wanted.
		expect(state.taken).toBe(1);
	});

	it("reports nothing at all for a run cancelled before it started", async () => {
		const { stream, state } = source([{ kind: "text", text: "Red" }]);
		const out = sink();
		await runCompletion({
			events: stream,
			sink: out,
			cancelled: () => true,
			log: silentLog,
		});
		expect(out.pieces).toEqual([]);
		expect(state.taken).toBe(0);
	});

	it("ends quietly when the cancelled source raises the cancellation", async () => {
		// Aborting the request is what makes the source reject, and the rejection
		// arrives on the pull after the stop rather than during the report. The user
		// pressed stop, so they must not be shown an error for having done it.
		const cancelled = new Error("This operation was aborted.");
		cancelled.name = "AbortError";
		let stopped = false;
		const out = sink();
		async function* stream(): AsyncGenerator<CompletionEvent> {
			yield { kind: "text", text: "The" };
			// The stop lands while the next read is in flight, which is where it
			// lands in a real one.
			stopped = true;
			throw cancelled;
		}
		await expect(
			runCompletion({
				events: stream(),
				sink: out,
				cancelled: () => stopped,
				log: silentLog,
			}),
		).resolves.toBeUndefined();
		expect(out.pieces).toEqual(["The"]);
	});

	it("still reports a cancellation nobody asked for", async () => {
		// The same error without the stop: the connection went away on its own, and
		// that is a failure the caller has to see.
		const cancelled = new Error("This operation was aborted.");
		cancelled.name = "AbortError";
		const { stream } = source([{ kind: "text", text: "The" }], cancelled);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow("This operation was aborted.");
	});

	it("does not count an empty piece as an answer", async () => {
		// The decoder filters those out, but this does not take that on trust: an
		// empty piece reported as text would also mean a blank answer passes for one.
		const { stream } = source([
			{ kind: "text", text: "" },
			{ kind: "finish", reason: "length" },
		]);
		const out = sink();
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			expect.objectContaining({ kind: "output-limit" }),
		);
		expect(out.pieces).toEqual([]);
	});

	it("lets a failure through as itself", async () => {
		const { stream } = source(
			[{ kind: "text", text: "Red" }],
			new GatewayFailure("unauthorized", "the key was rejected"),
		);
		const out = sink();
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			expect.objectContaining({ kind: "unauthorized" }),
		);
		expect(out.pieces).toEqual(["Red"]);
	});
});

describe("assembling tool calls", () => {
	it("reports a call once it is whole", async () => {
		const { stream } = source([
			opening(0, "call_a", "get_weather"),
			argument(0, '{"city": "Paris"}'),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls).toEqual([
			{ id: "call_a", name: "get_weather", input: { city: "Paris" } },
		]);
	});

	it("puts arguments written a few characters at a time back together", async () => {
		// How OpenAI and Anthropic send them: an opening fragment with the id and the
		// name, then the arguments in pieces that carry neither.
		const { stream } = source([
			opening(0, "call_a", "get_weather"),
			argument(0, '{"'),
			argument(0, "city"),
			argument(0, '":"'),
			argument(0, "Paris"),
			argument(0, '"}'),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls[0]?.input).toEqual({ city: "Paris" });
	});

	it("keeps two calls made at once apart, whatever order their pieces arrive in", async () => {
		// Interleaved on purpose, and opened out of order: the index is the only thing
		// that says which call a fragment belongs to, and "the call being written" is
		// not a thing. The order they are reported in is the order they are numbered.
		const { stream } = source([
			opening(1, "call_b", "get_time"),
			opening(0, "call_a", "get_weather"),
			argument(0, '{"city":'),
			argument(1, '{"city":'),
			argument(1, ' "Tokyo"}'),
			argument(0, ' "Paris"}'),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls).toEqual([
			{ id: "call_a", name: "get_weather", input: { city: "Paris" } },
			{ id: "call_b", name: "get_time", input: { city: "Tokyo" } },
		]);
	});

	it("reports the text before the calls, whenever they arrived", async () => {
		// The call is whole before the last word is written. It is still reported
		// after it: a call reported early is a call that cannot be taken back if what
		// follows turns out to be a failure.
		const { stream } = source([
			opening(0, "call_a", "get_weather"),
			argument(0, "{}"),
			{ kind: "text", text: "Let me check." },
			{ kind: "finish", reason: "tool-calls" },
		]);
		const order: string[] = [];
		await runCompletion({
			events: stream,
			sink: {
				text: () => void order.push("text"),
				toolCall: () => void order.push("call"),
			},
			log: silentLog,
		});
		expect(order).toEqual(["text", "call"]);
	});

	it("takes a call with no arguments as a call with no arguments", async () => {
		const { stream } = source([
			opening(0, "call_a", "ping"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls).toEqual([{ id: "call_a", name: "ping", input: {} }]);
	});

	it("refuses arguments that are not valid JSON instead of repairing them", async () => {
		// Half a JSON object is not a request. Closing the brace ourselves would run
		// a tool with arguments the model never wrote.
		const { stream } = source([
			opening(0, "call_a", "write_file"),
			argument(0, '{"path": "a.ts", "contents": "const'),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			/write_file/,
		);
		expect(out.calls).toEqual([]);
	});

	it("refuses arguments that are not named arguments at all", async () => {
		const { stream } = source([
			opening(0, "call_a", "get_weather"),
			argument(0, '"Paris"'),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(GatewayFailure);
	});

	it("refuses a call that never said which tool it was", async () => {
		const { stream } = source([
			{ kind: "tool-fragment", index: 0, id: "call_a" },
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(GatewayFailure);
	});

	it("refuses a call that never said which call it was", async () => {
		// Without the id the editor cannot answer it, and a tool result with no call
		// to attach to breaks the next turn.
		const { stream } = source([
			{ kind: "tool-fragment", index: 0, name: "get_weather" },
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(GatewayFailure);
	});

	it("stops a call whose arguments run past what it will hold", async () => {
		// A model stuck in a loop writes until something stops it. Holding it all in
		// memory first, then parsing it, is how a stuck model takes the editor with it.
		// The arguments are valid JSON throughout, so only the limit can fail this,
		// and they are one character past the limit for a single call rather than
		// past the limit for the turn. The good call is numbered first, so a reporter
		// that handed calls over as it validated them would already have run it.
		const wrapper = '{"contents": ""}'.length;
		const huge = `{"contents": "${"x".repeat(64 * 1024 + 1 - wrapper)}"}`;
		const out = sink();
		const { stream } = source([
			opening(0, "call_a", "ping"),
			argument(0, "{}"),
			opening(1, "call_b", "write_file"),
			argument(1, huge),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			/call to write_file wrote more arguments/,
		);
		// Not one of them: a turn that half ran is worse than a turn that did not.
		expect(out.calls).toEqual([]);
	});

	it("takes arguments that come right up to the limit", async () => {
		const out = sink();
		const wrapper = '{"contents": ""}'.length;
		const written = `{"contents": "${"x".repeat(64 * 1024 - wrapper)}"}`;
		expect(written).toHaveLength(64 * 1024);
		const { stream } = source([
			opening(0, "call_a", "write_file"),
			argument(0, written),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls).toHaveLength(1);
	});

	it("refuses a turn that writes more arguments in total than it will hold", async () => {
		// Each call on its own fits. The editor still has to hold all of them.
		const each = `{"contents": "${"x".repeat(40 * 1024)}"}`;
		const { stream } = source([
			opening(0, "a", "write_file"),
			argument(0, each),
			opening(1, "b", "write_file"),
			argument(1, each),
			opening(2, "c", "write_file"),
			argument(2, each),
			opening(3, "d", "write_file"),
			argument(3, each),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await expect(runCompletion({ events: stream, sink: out, log: silentLog })).rejects.toThrow(
			/turn wrote more arguments/,
		);
		expect(out.calls).toEqual([]);
	});

	it("refuses a second call that lands on the number of the first", async () => {
		// A host that reuses a number would otherwise hand the first call the second
		// one's arguments, under the first one's name, and the second would vanish.
		// Either half of the metadata changing is enough to say so.
		const byId = source([
			opening(0, "call_a", "ping"),
			opening(0, "call_b", "ping"),
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(
			runCompletion({ events: byId.stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(/told from the other/);

		const byName = source([
			opening(0, "call_a", "ping"),
			opening(0, "call_a", "lookup"),
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(
			runCompletion({ events: byName.stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(/told from the other/);
	});

	it("takes a host that repeats itself at its word", async () => {
		// Echoing the same id and name on every fragment is not two calls, and the
		// arguments are kept once rather than twice.
		const { stream } = source([
			opening(0, "call_a", "get_weather"),
			{ kind: "tool-fragment", index: 0, id: "call_a", name: "get_weather", argumentsFragment: '{"city":' },
			{ kind: "tool-fragment", index: 0, id: "call_a", name: "get_weather", argumentsFragment: '"Paris"}' },
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls).toEqual([
			{ id: "call_a", name: "get_weather", input: { city: "Paris" } },
		]);
	});

	it("follows a call to wherever it was opened when the piece names it", async () => {
		// A fragment that names its call is placed by that name, not by where it
		// happened to sit in the list.
		const { stream } = source([
			{ kind: "tool-fragment", position: 0, id: "call_a", name: "first" },
			{ kind: "tool-fragment", position: 1, id: "call_b", name: "second" },
			{ kind: "tool-fragment", id: "call_b", argumentsFragment: '{"who":"second"}' },
			{ kind: "tool-fragment", id: "call_a", argumentsFragment: '{"who":"first"}' },
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({ events: stream, sink: out, log: silentLog });
		expect(out.calls).toEqual([
			{ id: "call_a", name: "first", input: { who: "first" } },
			{ id: "call_b", name: "second", input: { who: "second" } },
		]);
	});

	it("refuses two calls that claim the same identifier", async () => {
		// The identifier is how a result is attached to its call. Two calls wearing
		// one identifier cannot both be answered.
		const { stream } = source([
			opening(0, "call_a", "ping"),
			argument(0, "{}"),
			opening(1, "call_a", "ping"),
			argument(1, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(GatewayFailure);
	});

	it("warns about, and drops, a call that arrives after the turn ended", async () => {
		// The answer is over at the finish reason, for calls as much as for text.
		// Taking a late one would run a tool the model did not ask for in this turn.
		const { stream } = source([
			opening(0, "call_a", "ping"),
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
			opening(1, "call_b", "lookup"),
			argument(1, '{"city":"Paris"}'),
		]);
		const out = sink();
		const warnings: string[] = [];
		await runCompletion({
			events: stream,
			sink: out,
			log: { info: () => {}, warn: (line) => void warnings.push(line), error: () => {} },
		});
		expect(out.calls).toEqual([{ id: "call_a", name: "ping", input: {} }]);
		expect(warnings.join(" ")).toContain("after the turn had ended");
	});

	it("says the output limit cut a call that never got to its arguments", async () => {
		// The opener carries no arguments on the OpenAI route, so an empty buffer at
		// the end of a turn cut short is a call we never saw the arguments of. Running
		// it as a call with no arguments would run something nobody asked for.
		const { stream } = source([
			{ kind: "text", text: "Writing it." },
			opening(0, "call_a", "write_file"),
			{ kind: "finish", reason: "length" },
		]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(/arguments of write_file/);
	});

	it("says when the output limit cut a call in half", async () => {
		// The same unreadable arguments, with a reason the user can act on. The text
		// is there so that the empty-answer rule cannot be what makes this pass.
		const { stream } = source([
			{ kind: "text", text: "Writing it now." },
			opening(0, "call_a", "write_file"),
			argument(0, '{"path": "a.ts", "contents": "const'),
			{ kind: "finish", reason: "length" },
		]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(/while writing the call to write_file/);
	});

	it("refuses a turn that ended in tool calls and holds none", async () => {
		// The editor would show an empty turn and the agent loop would stall with
		// nothing to run.
		const { stream } = source([{ kind: "finish", reason: "tool-calls" }]);
		await expect(
			runCompletion({ events: stream, sink: sink(), log: silentLog }),
		).rejects.toThrow(GatewayFailure);
	});

	it("throws away a call the editor stopped before the end of the turn", async () => {
		// The fragments were collected and the call is whole. A stopped request must
		// not start tool work the user no longer wants.
		let stopped = false;
		async function* stream(): AsyncGenerator<CompletionEvent> {
			yield opening(0, "call_a", "get_weather");
			yield argument(0, '{"city":"Paris"}');
			stopped = true; // the stop lands while the rest of the turn is in flight
			yield { kind: "finish", reason: "tool-calls" };
		}
		const out = sink();
		await runCompletion({
			events: stream(),
			sink: out,
			cancelled: () => stopped,
			log: silentLog,
		});
		expect(out.calls).toEqual([]);
	});

	it("throws away a call the editor stopped as the stream was ending", async () => {
		// The source has nothing left to raise: it simply ends. The check cannot be
		// left to the loop body, because the loop body does not run again.
		let stopped = false;
		async function* stream(): AsyncGenerator<CompletionEvent> {
			yield opening(0, "call_a", "get_weather");
			yield argument(0, '{"city":"Paris"}');
			yield { kind: "finish", reason: "tool-calls" };
			stopped = true;
		}
		const out = sink();
		await runCompletion({
			events: stream(),
			sink: out,
			cancelled: () => stopped,
			log: silentLog,
		});
		expect(out.calls).toEqual([]);
	});

	it("reports no call at all when the editor cancelled at the first word", async () => {
		let stopped = false;
		const { stream } = source([
			{ kind: "text", text: "Let me check." },
			opening(0, "call_a", "get_weather"),
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		const out = sink();
		await runCompletion({
			events: stream,
			sink: {
				text: (piece) => {
					out.text(piece);
					stopped = true;
				},
				toolCall: out.toolCall,
			},
			cancelled: () => stopped,
			log: silentLog,
		});
		expect(out.calls).toEqual([]);
	});

	it("does not call a tool-only turn an empty one", async () => {
		const lines: string[] = [];
		const log = { info: (line: string) => void lines.push(line), warn: () => {}, error: () => {} };
		const { stream } = source([
			opening(0, "call_a", "ping"),
			argument(0, "{}"),
			{ kind: "finish", reason: "tool-calls" },
		]);
		await runCompletion({ events: stream, sink: sink(), log });
		expect(lines.join(" ")).not.toContain("without sending anything");

		// And the line is really there for a turn that said nothing at all, so this
		// cannot pass by the log having been taken out.
		lines.length = 0;
		const silent = source([{ kind: "finish", reason: "stop" }]);
		await runCompletion({ events: silent.stream, sink: sink(), log });
		expect(lines.join(" ")).toContain("without sending anything");
	});
});
