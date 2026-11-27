import * as vscode from "vscode";
import type { ManageUi } from "../core/contracts";

const KEY_PAGE = "https://app.edenai.run/";

/**
 * The only module that opens anything on screen. Keeping it this thin is what lets the
 * management flow be tested without an editor.
 */
export class EditorUi implements ManageUi {
	async pick<T extends { readonly label: string }>(
		items: readonly T[],
		options: { readonly title: string; readonly placeHolder: string },
	): Promise<T | undefined> {
		return vscode.window.showQuickPick(items as readonly (T & vscode.QuickPickItem)[], {
			title: options.title,
			placeHolder: options.placeHolder,
		});
	}

	async pickMany<T extends { readonly label: string; readonly picked?: boolean }>(
		items: readonly T[],
		options: { readonly title: string; readonly placeHolder: string },
	): Promise<readonly T[] | undefined> {
		return vscode.window.showQuickPick(items as readonly (T & vscode.QuickPickItem)[], {
			title: options.title,
			placeHolder: options.placeHolder,
			canPickMany: true,
			// The id is on the label and the provider on the description, so typing
			// either one narrows the list.
			matchOnDescription: true,
			// Picking from several hundred entries takes a moment, and losing it to a
			// click in the editor behind would be the worst kind of data loss.
			ignoreFocusOut: true,
		});
	}

	async askForKey(): Promise<string | undefined> {
		return vscode.window.showInputBox({
			title: "Eden AI API Key",
			prompt: `Paste your key. You can create one at ${KEY_PAGE}`,
			placeHolder: "Leave empty to cancel",
			password: true,
			ignoreFocusOut: true,
		});
	}

	info(message: string): void {
		void vscode.window.showInformationMessage(message);
	}

	warn(message: string): void {
		void vscode.window.showWarningMessage(message);
	}
}
