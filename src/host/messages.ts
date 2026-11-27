import * as vscode from "vscode";
import type { ChatMessage, ToolCall } from "../core/contracts";
import { GatewayFailure } from "../core/failure";

/**
 * The editor's messages, turned into ours.
 *
 * It refuses rather than drops. A part this build cannot send is something the model was
 * meant to see, and leaving it out produces a confident answer to a question that was
 * never asked: the picture nobody looked at, the tool result nobody read. Saying no is
 * recoverable, and a wrong answer that looks right is not.
 *
 * The editor puts a tool call in an assistant turn and its result in the user turn that
 * follows. The wire wants the call attached to the assistant message and the result in a
 * turn of its own. Both are walked in order, so the conversation keeps its shape.
 */
export function toChatMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
): readonly ChatMessage[] {
	const translated: ChatMessage[] = [];
	/** Calls made and not yet answered, so an answer can be matched to one. */
	const outstanding = new Set<string>();
	/** Calls already answered, so a second answer is named for what it is. */
	const answered = new Set<string>();

	for (const message of messages) {
		const role = roleOf(message.role);
		const parts: string[] = [];
		const calls: ToolCall[] = [];
		const results: { callId: string; text: string }[] = [];

		for (const part of message.content) {
			if (part instanceof vscode.LanguageModelTextPart) {
				// A piece holding nothing at all is not something to say.
				if (part.value.length > 0) {
					parts.push(part.value);
				}
				continue;
			}
			if (part instanceof vscode.LanguageModelToolCallPart) {
				// A call is the assistant's, wherever the editor recorded it.
				calls.push(toolCallOf(part));
				continue;
			}
			if (part instanceof vscode.LanguageModelToolResultPart) {
				results.push({ callId: part.callId, text: resultTextOf(part) });
				continue;
			}
			throw new GatewayFailure("not-implemented", refusalFor(part));
		}

		// The answers first, because the wire wants them to follow the calls with
		// nothing in between.
		for (const result of results) {
			if (!outstanding.delete(result.callId)) {
				// The host refuses both of these too, with a message about an
				// identifier the user has never seen. Saying it here names the problem.
				throw new GatewayFailure(
					"unexpected",
					answered.has(result.callId)
						? `This conversation answers the tool call ${result.callId} twice.`
						: `This conversation answers a tool call it does not hold: ${result.callId}.`,
				);
			}
			answered.add(result.callId);
			translated.push({ role: "tool", callId: result.callId, text: result.text });
		}

		if (parts.length === 0 && calls.length === 0) {
			continue;
		}
		const unanswered = [...outstanding][0];
		if (unanswered !== undefined) {
			// Every call of a turn has to be answered before anything else is said.
			// The host refuses this as well, and this says which call it is waiting on.
			throw new GatewayFailure(
				"unexpected",
				`This conversation goes on while the tool call ${unanswered} is unanswered.`,
			);
		}

		// What the assistant said and what it asked for travel together, and the wire
		// has one place for the text, so an assistant turn that interleaved them comes
		// out with the text first. A call the editor recorded on a user turn is still
		// the assistant's, and it is emitted after that turn's text: the sentence is
		// usually what asked for the call.
		if (role === "assistant" && calls.length > 0) {
			translated.push({ role, parts, calls });
		} else {
			if (parts.length > 0) {
				translated.push(role === "assistant" ? { role, parts, calls: [] } : { role, parts });
			}
			if (calls.length > 0) {
				translated.push({ role: "assistant", parts: [], calls });
			}
		}

		for (const call of calls) {
			if (outstanding.has(call.id) || answered.has(call.id)) {
				throw new GatewayFailure(
					"unexpected",
					`This conversation makes the tool call ${call.id} twice.`,
				);
			}
			outstanding.add(call.id);
		}
	}

	if (translated.length === 0) {
		throw new GatewayFailure(
			"unexpected",
			"There is nothing to send: the conversation came through empty.",
		);
	}
	return translated;
}

function roleOf(
	role: vscode.LanguageModelChatMessageRole,
): "user" | "assistant" | "system" {
	if (role === vscode.LanguageModelChatMessageRole.Assistant) {
		return "assistant";
	}
	if (role === vscode.LanguageModelChatMessageRole.User) {
		return "user";
	}
	if (role === vscode.LanguageModelChatMessageRole.System) {
		return "system";
	}
	// A role added to the editor after this build was written. Guessing which of the
	// two it resembles is how a system instruction ends up spoken by the assistant.
	throw new GatewayFailure(
		"unexpected",
		`This build does not know the message role ${String(role)}.`,
	);
}

function toolCallOf(part: vscode.LanguageModelToolCallPart): ToolCall {
	const input: unknown = part.input;
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		// The wire carries named arguments. Anything else would be sent as something
		// the model never asked for.
		throw new GatewayFailure(
			"unexpected",
			`The recorded call to ${part.name} does not hold a set of named values.`,
		);
	}
	return { id: part.callId, name: part.name, input };
}

/**
 * A tool's answer, as one piece of text. The wire gives a tool turn a single string, so
 * the pieces are run together exactly as they came: where they were cut is a transport
 * detail, and a separator put between them lands inside whatever the tool was writing.
 */
function resultTextOf(part: vscode.LanguageModelToolResultPart): string {
	const pieces: string[] = [];
	for (const content of part.content) {
		if (content instanceof vscode.LanguageModelTextPart) {
			pieces.push(content.value);
			continue;
		}
		throw new GatewayFailure("not-implemented", refusalFor(content));
	}
	return pieces.join("");
}

function refusalFor(part: unknown): string {
	if (part instanceof vscode.LanguageModelDataPart) {
		return part.mimeType.startsWith("image/")
			? "This build cannot send an image to Eden AI yet. Remove the image and try again."
			: `This build cannot send ${part.mimeType} content to Eden AI yet.`;
	}
	return "This conversation holds something this build cannot send to Eden AI.";
}
