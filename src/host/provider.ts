import * as vscode from "vscode";
import { runCompletion } from "../chat/run";
import { GatewayFailure, isCancellation } from "../core/failure";
import type {
	CatalogSource,
	CompletionSource,
	CredentialPresence,
	GatewayScope,
	Log,
	ModelDescriptor,
	ModelSelectionReader,
	RegionPreference,
	TokenEstimator,
} from "../core/contracts";
import { applySelection } from "../core/selection";
import { REGION_UNREADABLE, hostOf } from "../core/region";
import { toChatMessages } from "./messages";

export interface ProviderDependencies {
	/** Presence only. The key itself travels from the credential reader to the gateway. */
	readonly credentials: CredentialPresence;
	readonly scope: () => GatewayScope;
	/**
	 * Read for one thing: whether the setting names a host at all. The scope above
	 * answers what to ask; this answers whether to ask anybody.
	 */
	readonly region: RegionPreference;
	readonly tokens: TokenEstimator;
	readonly log: Log;
	readonly catalog: CatalogSource;
	readonly selection: ModelSelectionReader;
	readonly completions: CompletionSource;
}

/**
 * What this build can do, whatever the catalogue says the model can do. Advertising a
 * capability we do not implement is worse than not having it: an image would be
 * accepted by the editor and then refused here, in a turn the user has already written.
 *
 * Images follow once they are tested end to end.
 */
const BUILD_SUPPORTS = { toolCalling: true, imageInput: false };

/**
 * The editor-facing adapter: it implements the three callbacks VS Code calls and
 * translates at the boundary. It owns no business logic and knows nothing about HTTP,
 * about where the key is stored, or about the shape of our API.
 */
export class EdenAiChatProvider implements vscode.LanguageModelChatProvider {
	private readonly changed = new vscode.EventEmitter<void>();
	/**
	 * Moves every time what the list should contain changes. A call that started
	 * before the move answers for a state the user has already left, so it answers
	 * nobody.
	 */
	private revision = 0;

	readonly onDidChangeLanguageModelChatInformation = this.changed.event;

	constructor(private readonly deps: ProviderDependencies) {}

	/** Says the list no longer holds. The editor decides when to ask again. */
	refresh(): void {
		// Moved before the event, so a call the editor makes on hearing it is already
		// on the new revision.
		this.revision += 1;
		this.changed.fire();
	}

	async provideLanguageModelChatInformation(
		_options: { readonly silent: boolean },
		token: vscode.CancellationToken,
	): Promise<vscode.LanguageModelChatInformation[]> {
		// Taken before anything is awaited: reading the key is an await too, and a
		// refresh that lands there replaces this call just as surely as a later one.
		const revision = this.revision;

		// Before the key, before the host: a setting that names no host is not a
		// reason to fall back to one. An empty list is the same answer a missing key
		// gets, and the state has already said out loud what to repair.
		if (this.deps.region.currentRegion().malformed) {
			this.deps.log.warn(`${REGION_UNREADABLE} Nothing is listed until it does.`);
			return [];
		}

		let hasKey: boolean;
		try {
			hasKey = await this.deps.credentials.hasCredential();
		} catch (error) {
			// Secure storage can fail, and it can fail slowly. The same rule as the
			// listing below: a failure from a call nobody is waiting for any more is
			// not an error to raise over the list that replaced it.
			if (revision !== this.revision) {
				this.deps.log.info("Dropping a failure that a newer refresh replaced.");
				return [];
			}
			throw error;
		}
		if (!hasKey) {
			// No key is a normal state, not a failure: the editor shows the group empty
			// and the management command is how the user fixes it. Never open a dialog
			// here, with or without `silent`, because this runs on every refresh.
			this.deps.log.info("No API key stored, reporting an empty model list.");
			return [];
		}

		if (revision !== this.revision) {
			this.deps.log.info("Dropping a model list that a newer refresh replaced.");
			return [];
		}

		// Read before the host is asked anything: an empty choice is an answer we
		// already have, and asking anyway would turn a host that is down, or a key
		// that was rejected, into a failure for a user who asked for nothing.
		const chosen = this.deps.selection.selectedIds();
		if (chosen.length === 0) {
			this.deps.log.info(
				'No model is selected, so the list is empty. Run "Eden AI: Choose Models" to pick some.',
			);
			return [];
		}

		const controller = new AbortController();
		const cancellation = token.onCancellationRequested(() => controller.abort());
		try {
			// The credential read above is asynchronous, so the token may already have
			// been cancelled by the time the listener is attached. Check once the
			// listener exists, so no refresh starts work nobody is waiting for.
			if (token.isCancellationRequested) {
				controller.abort();
				return [];
			}
			// Read once and carried, so that everything said about this list names the
			// host that produced it rather than the one in force by the time it is said.
			const scope = this.deps.scope();
			const models = await this.deps.catalog.list(scope, controller.signal);
			if (token.isCancellationRequested) {
				// A source that ignores the signal can still resolve. Publishing that
				// list would put stale models in the picker after the editor moved on.
				return [];
			}
			if (revision !== this.revision) {
				// The key or the region moved while this was in flight. The editor has
				// been told to ask again; these are the models of a moment ago.
				this.deps.log.info("Dropping a model list that a newer refresh replaced.");
				return [];
			}
			// Against the choice as it was when this call started. A choice that moved
			// since has already moved the revision, so the check above has already
			// returned; using the later value would answer a question nobody asked.
			const outcome = applySelection(models, chosen);
			if (outcome.visible.length === 0) {
				// Not the same thing as nothing chosen, and sending the user to the
				// same command would not help them: what they chose is not served here.
				this.deps.log.info(
					`None of the ${chosen.length} selected model${chosen.length === 1 ? "" : "s"} ` +
						`is listed by ${hostOf(scope)}: ${describe(outcome.missing)}.`,
				);
			} else if (outcome.missing.length > 0) {
				// Ordinary: a model chosen on the global host and absent from the
				// European one. It is the only explanation the user gets for a picker
				// shorter than their choice.
				this.deps.log.info(
					`Chosen but not listed by ${hostOf(scope)}: ${describe(outcome.missing)}.`,
				);
			}
			return outcome.visible.map(toChatInformation);
		} catch (error) {
			// One answer for a cancellation, wherever it was noticed: an empty list.
			// A source may notice it before we do and turn it into an error, and the
			// editor should not read that as a provider that failed. Anything else is
			// a real failure and has to reach the user.
			if (token.isCancellationRequested && isCancellation(error)) {
				return [];
			}
			if (revision !== this.revision) {
				// The mirror of the check on the way out, and it matters for the same
				// reason. A listing that failed slowly on the host the user has left
				// would otherwise be raised as an error over a list that has already
				// arrived and is already right.
				this.deps.log.info("Dropping a failure that a newer refresh replaced.");
				return [];
			}
			throw error;
		} finally {
			cancellation.dispose();
		}
	}

	async provideLanguageModelChatResponse(
		model: vscode.LanguageModelChatInformation,
		messages: readonly vscode.LanguageModelChatRequestMessage[],
		options: vscode.ProvideLanguageModelChatResponseOptions,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		token: vscode.CancellationToken,
	): Promise<void> {
		if (token.isCancellationRequested) {
			// Checked before the translation, not only before the request: a refusal
			// raised here would be an error for a request nobody is waiting for.
			return;
		}

		// Refused rather than defaulted. This is the one place where falling back to
		// the global host would send a conversation somewhere the user believes they
		// have left, and a message they can act on costs them a typo.
		if (this.deps.region.currentRegion().malformed) {
			throw new GatewayFailure("region-unreadable", REGION_UNREADABLE);
		}

		// Translated before anything is asked of anyone: a conversation this build
		// cannot carry has to be refused before it is billed.
		const request = {
			modelId: model.id,
			messages: toChatMessages(messages),
			options: options.modelOptions,
			tools: options.tools?.map((tool) => ({
				name: tool.name,
				description: tool.description,
				inputSchema: tool.inputSchema,
			})),
			toolChoice:
				options.toolMode === vscode.LanguageModelChatToolMode.Required
					? ("required" as const)
					: ("auto" as const),
		};

		const controller = new AbortController();
		const cancellation = token.onCancellationRequested(() => controller.abort());
		try {
			// The token can already be cancelled when we get here, and the listener
			// above would then never fire. Checked after it is attached, so there is no
			// moment where a cancellation is neither caught nor checked.
			if (token.isCancellationRequested) {
				controller.abort();
				return;
			}
			await runCompletion({
				// The scope travels as a function: which host answers is decided at
				// the moment the request leaves, not here. The gateway names it in
				// the log once it has read it.
				events: this.deps.completions.stream(
					request,
					() => this.hostAtDispatch(),
					controller.signal,
				),
				sink: {
					text: (piece) => progress.report(new vscode.LanguageModelTextPart(piece)),
					toolCall: (call) =>
						progress.report(
							new vscode.LanguageModelToolCallPart(call.id, call.name, call.input),
						),
				},
				// Read rather than remembered: the editor can cancel between two pieces.
				cancelled: () => token.isCancellationRequested,
				log: this.deps.log,
			});
		} catch (error) {
			// The same rule as the model list: a cancellation is the editor moving on,
			// and only a genuine one is swallowed.
			if (token.isCancellationRequested && isCancellation(error)) {
				return;
			}
			throw error;
		} finally {
			cancellation.dispose();
		}
	}

	/**
	 * The host this request leaves for, judged at the moment it leaves.
	 *
	 * Reading the host and deciding whether it may be used have to happen together.
	 * Apart, they leave a window: the check passes, secure storage is awaited, the
	 * setting breaks inside that await, and a request allowed under Europe resolves to
	 * the default and goes to the global host. The check before the translation stays,
	 * because failing early is what a user wants when nothing has happened yet.
	 */
	private hostAtDispatch(): GatewayScope {
		if (this.deps.region.currentRegion().malformed) {
			throw new GatewayFailure("region-unreadable", REGION_UNREADABLE);
		}
		return this.deps.scope();
	}

	async provideTokenCount(
		model: vscode.LanguageModelChatInformation,
		text: string | vscode.LanguageModelChatRequestMessage,
		_token: vscode.CancellationToken,
	): Promise<number> {
		return this.deps.tokens.count(typeof text === "string" ? text : flatten(text), model.id);
	}
}

function toChatInformation(model: ModelDescriptor): vscode.LanguageModelChatInformation {
	return {
		id: model.id,
		name: model.name,
		family: model.family,
		version: model.version,
		maxInputTokens: model.maxInputTokens,
		maxOutputTokens: model.maxOutputTokens,
		capabilities: {
			toolCalling: model.toolCalling && BUILD_SUPPORTS.toolCalling,
			imageInput: model.imageInput && BUILD_SUPPORTS.imageInput,
		},
	};
}

/** Enough ids to recognise the problem, not a wall of them. */
function describe(ids: readonly string[]): string {
	const shown = ids.slice(0, 5).join(", ");
	return ids.length > 5 ? `${shown} and ${ids.length - 5} more` : shown;
}

/** Token counting must see tool names and arguments, not only the visible prose. */
function flatten(message: vscode.LanguageModelChatRequestMessage): string {
	const pieces: string[] = [];
	for (const part of message.content) {
		if (part instanceof vscode.LanguageModelTextPart) {
			pieces.push(part.value);
		} else if (part instanceof vscode.LanguageModelToolCallPart) {
			pieces.push(part.name, JSON.stringify(part.input));
		} else if (part instanceof vscode.LanguageModelToolResultPart) {
			pieces.push(part.callId, JSON.stringify(part.content));
		}
	}
	return pieces.join("\n");
}
