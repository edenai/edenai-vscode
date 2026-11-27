import type { CompletionEvent, FinishReason } from "../core/contracts";
import { GatewayFailure } from "../core/failure";

/**
 * One event payload from the stream, turned into the vocabulary the chat loop speaks.
 *
 * Pure, and deliberately unforgiving in one direction only: anything it does not
 * understand is ignored, and anything that says the request failed is raised. A chunk we
 * cannot read is not an empty answer.
 */

/** The sentinel that closes an OpenAI-style stream. */
const DONE = "[DONE]";

export type StreamSignal = CompletionEvent | { readonly kind: "done" };

export function decodeStreamEvent(payload: string): readonly StreamSignal[] {
	if (payload.trim() === DONE) {
		return [{ kind: "done" }];
	}

	const chunk = parse(payload);
	const error = chunk["error"];
	if (isRecord(error) || typeof error === "string") {
		// A refusal decided after the headers were sent cannot come back as a status.
		// It arrives here, and it is the only thing in the stream that stops it.
		throw new GatewayFailure("unexpected", messageOf(error));
	}

	const choice = firstChoice(chunk);
	if (choice === undefined) {
		return [];
	}

	const events: StreamSignal[] = [];
	const delta = choice["delta"];
	if (isRecord(delta)) {
		const content = delta["content"];
		// An empty string is how a stream announces itself; it is not a piece of answer.
		if (typeof content === "string" && content.length > 0) {
			events.push({ kind: "text", text: content });
		}
	}
	const calls = isRecord(delta) ? delta["tool_calls"] : undefined;
	if (Array.isArray(calls)) {
		// After the text of the same chunk, which is the order they were written in.
		// Numbered where they sit in the list, before anything unreadable is dropped:
		// dropping first would shift the rest onto other calls' numbers.
		events.push(
			...calls
				.map((entry, position) => (isRecord(entry) ? toolFragment(entry, position) : undefined))
				.filter(isUseful),
		);
	}

	const reason = choice["finish_reason"];
	if (typeof reason === "string" && reason.length > 0) {
		// After the text, never before: some providers put the last word and the reason
		// in the same chunk, and reading the end first would drop that word.
		events.push({ kind: "finish", reason: normaliseReason(reason) });
	}
	return events;
}

/**
 * One entry of a `tool_calls` delta. Everything in it is optional except the index,
 * which is what ties the pieces of one call together: the arguments arrive with no id
 * and no name, and only the index says which call they are part of.
 */
function toolFragment(entry: Record<string, unknown>, position: number): CompletionEvent {
	const index = entry["index"];
	const fn = entry["function"];
	const id = text(entry["id"]);
	const name = isRecord(fn) ? text(fn["name"]) : undefined;
	const written = isRecord(fn) ? fn["arguments"] : undefined;

	if (index !== undefined && index !== null) {
		if (!Number.isSafeInteger(index) || (index as number) < 0) {
			throw new GatewayFailure(
				"unexpected",
				"A tool call arrived under something that is not a number.",
			);
		}
	}
	if (written !== undefined && written !== null && typeof written !== "string") {
		// A field of the wrong type is not a field that is absent. Reading it as
		// absent would run the call as one that takes no arguments.
		throw new GatewayFailure(
			"unexpected",
			"A tool call arrived with arguments that are not written as text.",
		);
	}
	const hasIndex = typeof index === "number";
	if (!hasIndex && id === undefined) {
		// Where it sat in the list is not an identity. A piece of arguments that
		// names neither its number nor its call could belong to any of them, and
		// attaching it to the one that happened to be first is how one call ends up
		// running with another's arguments.
		throw new GatewayFailure(
			"unexpected",
			"A piece of a tool call arrived with nothing to say which call it belongs to.",
		);
	}

	return {
		kind: "tool-fragment",
		// The number the stream gave, or, for an opening fragment that named itself,
		// where it sat in the list. The two are told apart one layer up.
		...(hasIndex ? { index: index as number } : { position }),
		...(id === undefined ? {} : { id }),
		...(name === undefined ? {} : { name }),
		// An empty string is how the opening fragment says "no arguments yet". Passing
		// it on would make a buffer nobody wrote into look like one somebody did.
		...(typeof written === "string" && written.length > 0 ? { argumentsFragment: written } : {}),
	};
}

/** A string that is really there. An empty one says as little as none at all. */
function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A fragment with nothing but an index says nothing at all. */
function isUseful(event: CompletionEvent | undefined): event is CompletionEvent {
	if (event === undefined) {
		return false;
	}
	return (
		event.kind !== "tool-fragment" ||
		event.id !== undefined ||
		event.name !== undefined ||
		event.argumentsFragment !== undefined
	);
}

/**
 * A host that answered in one piece instead of streaming. Not the agreed shape, but a
 * complete answer is an answer, and refusing it would be a failure invented out of a
 * content type.
 */
export function decodeCompleteAnswer(body: string, host: string): readonly CompletionEvent[] {
	const choice = firstChoice(parse(body));
	const message = choice === undefined ? undefined : choice["message"];
	const content = isRecord(message) ? message["content"] : undefined;
	const calls = isRecord(message) ? message["tool_calls"] : undefined;
	const events: CompletionEvent[] = [];
	if (typeof content === "string" && content.length > 0) {
		events.push({ kind: "text", text: content });
	}
	if (Array.isArray(calls)) {
		// The same pieces a stream would have sent, only all at once, and assembled by
		// the same code. An entry we cannot read is not skipped: the others would then
		// run as a smaller batch that looks complete.
		for (const [position, entry] of calls.entries()) {
			if (!isRecord(entry)) {
				throw new GatewayFailure(
					"unexpected",
					`${host} answered with a tool call this build cannot read.`,
				);
			}
			const fragment = toolFragment(entry, position);
			if (isUseful(fragment)) {
				events.push(fragment);
			}
		}
	}
	const reason = choice?.["finish_reason"];
	const named = typeof reason === "string" && reason.length > 0;
	if (events.length === 0 && !named) {
		throw new GatewayFailure("unexpected", `${host} answered with something that is not an answer.`);
	}
	// A turn with nothing in it and a reason for that is still an answer: the reason
	// is what the layer above turns into something the user can act on.
	events.push({ kind: "finish", reason: named ? normaliseReason(reason) : "other" });
	return events;
}

/**
 * We ask for one answer. A second choice would be billed and shown as though it were
 * part of the first, so only index 0 is read.
 */
function firstChoice(chunk: Record<string, unknown>): Record<string, unknown> | undefined {
	const choices = chunk["choices"];
	if (!Array.isArray(choices)) {
		return undefined;
	}
	return choices.filter(isRecord).find((choice) => {
		const index = choice["index"];
		return index === undefined || index === 0;
	});
}

function normaliseReason(reason: string): FinishReason {
	switch (reason) {
		case "stop":
			return "stop";
		case "length":
		case "max_tokens":
			return "length";
		case "content_filter":
			return "filtered";
		case "tool_calls":
		case "function_call":
			return "tool-calls";
		default:
			// Still an ending. It does not have to be understood to be one, and naming
			// it as unknown is better than guessing which of the others it resembles.
			return "other";
	}
}

function parse(payload: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(payload) as unknown;
	} catch (cause) {
		throw new GatewayFailure("unexpected", "The answer stream carried something that is not JSON.", {
			cause,
		});
	}
	if (!isRecord(value)) {
		throw new GatewayFailure("unexpected", "The answer stream carried something unreadable.");
	}
	return value;
}

function messageOf(error: unknown): string {
	if (typeof error === "string") {
		return error;
	}
	if (isRecord(error) && typeof error["message"] === "string") {
		return error["message"];
	}
	return "The host stopped the answer without saying why.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
