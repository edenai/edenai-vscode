import * as vscode from "vscode";
import { CachingCatalog } from "./catalog/cache";
import type { Log } from "./core/contracts";
import { connectRefresh, connectSelectionRefresh } from "./core/wiring";
import { HttpCatalog } from "./gateway/catalog";
import { HttpChat } from "./gateway/chat";
import { userAgentFor } from "./gateway/transport";
import { EdenAiChatProvider } from "./host/provider";
import { chooseModels, manage } from "./host/manage";
import { EditorUi } from "./host/ui";
import { ExtensionState } from "./host/state";
import { HeuristicTokenEstimator } from "./tokens/estimate";

const VENDOR = "edenai";

/**
 * Composition root. It constructs every object, injects the ports and wires the events.
 * No business logic lives here, and no other module imports this file.
 */
export function activate(context: vscode.ExtensionContext): void {
	const log = createLog(context);
	// One object for everything that opens on screen, so `host/ui.ts` remains the only
	// place that calls the editor's dialogs. The state's parameter is still typed as the
	// one-method notifier port, so it can do nothing but warn: the narrowing is the
	// port's job, not the object's, and a warning written again here is the same call
	// implemented twice.
	const ui = new EditorUi();
	const state = new ExtensionState(context.secrets, log, ui);
	const userAgent = userAgentFor(String(context.extension.packageJSON.version), vscode.version);
	// The key travels from the state to the gateway and stops there. The cache in
	// front of it is what keeps a picker that reopens often from being a round trip.
	const catalog = new CachingCatalog({
		source: new HttpCatalog({ credentials: state, fetch: globalThis.fetch, userAgent, log }),
		clock: () => Date.now(),
		log,
	});
	const provider = new EdenAiChatProvider({
		credentials: state,
		// Its own client: a chat request is a POST that streams, where the catalogue is
		// a GET that is cached. They share the transport and nothing else.
		completions: new HttpChat({ credentials: state, fetch: globalThis.fetch, userAgent, log }),
		scope: () => state.scope(),
		region: state,
		tokens: new HeuristicTokenEstimator(),
		log,
		catalog,
		selection: state,
	});
	// The same catalogue the editor reads from: choosing models right after the editor
	// listed them costs nothing.
	const manageDeps = () => ({
		credentials: state,
		region: state,
		selection: state,
		catalog,
		scope: () => state.scope(),
		ui,
	});

	context.subscriptions.push(
		state,
		connectRefresh(state.onDidChange, catalog, provider),
		// A different choice does not change what the host would answer, so the editor
		// is told to ask again and the answer we hold is kept.
		connectSelectionRefresh(state.onDidChangeSelection, provider),
		vscode.lm.registerLanguageModelChatProvider(VENDOR, provider),
		vscode.commands.registerCommand("edenai.manage", () => manage(manageDeps())),
		// Named on its own, because an empty picker has to be repairable by someone who
		// does not know the menu it hides behind.
		vscode.commands.registerCommand("edenai.chooseModels", () => chooseModels(manageDeps())),
	);

	log.info("Eden AI provider registered.");
}

export function deactivate(): void {
	// Everything is disposed through context.subscriptions.
}

function createLog(context: vscode.ExtensionContext): Log {
	const channel = vscode.window.createOutputChannel("Eden AI", { log: true });
	context.subscriptions.push(channel);
	return {
		info: (message) => channel.info(message),
		warn: (message) => channel.warn(message),
		error: (message, cause) =>
			channel.error(cause instanceof Error ? cause : new Error(message), message),
	};
}
