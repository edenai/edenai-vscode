import * as vscode from "vscode";
import type {
	CredentialPresence,
	CredentialReader,
	CredentialWriter,
	GatewayScope,
	Log,
	ModelSelectionReader,
	ModelSelectionWriter,
	Notifier,
	Region,
	RegionPreference,
} from "../core/contracts";
import type { ResolvedRegion } from "../core/region";
import { resolveRegion, scopeFor } from "../core/region";
import { resolveSelection } from "../core/selection";

const SECRET_KEY = "edenai.apiKey";
const CONFIG_SECTION = "edenai";
const CONFIG_REGION = "region";
const CONFIG_MODELS = "models";

/**
 * Everything the user has configured, behind one object.
 *
 * This is the only module allowed to touch SecretStorage and the settings, so no other
 * module needs to know where any of it lives. It never performs a network call.
 */
export class ExtensionState
	implements
		CredentialReader,
		CredentialPresence,
		CredentialWriter,
		RegionPreference,
		ModelSelectionReader,
		ModelSelectionWriter,
		vscode.Disposable
{
	private readonly changed = new vscode.EventEmitter<void>();
	private readonly selectionChanged = new vscode.EventEmitter<void>();
	private readonly subscriptions: vscode.Disposable[] = [];

	/**
	 * Fires when the key or the region changes: what the host would answer is no longer
	 * what it answered, so anything remembered has to go.
	 */
	readonly onDidChange = this.changed.event;

	/**
	 * Fires when the choice of models changes. Kept apart from the one above because
	 * the host would answer exactly the same thing; only our view of it moved.
	 */
	readonly onDidChangeSelection = this.selectionChanged.event;

	private warnedAboutRegion = false;
	private warnedAboutSelection = false;

	constructor(
		private readonly secrets: vscode.SecretStorage,
		private readonly log: Log,
		private readonly notifier: Notifier,
	) {
		this.subscriptions.push(
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(`${CONFIG_SECTION}.${CONFIG_REGION}`)) {
					this.changed.fire();
				}
				if (event.affectsConfiguration(`${CONFIG_SECTION}.${CONFIG_MODELS}`)) {
					this.selectionChanged.fire();
				}
			}),
			this.secrets.onDidChange((event) => {
				if (event.key === SECRET_KEY) {
					this.changed.fire();
				}
			}),
		);
	}

	read(): Promise<string | undefined> {
		return Promise.resolve(this.secrets.get(SECRET_KEY));
	}

	async hasCredential(): Promise<boolean> {
		const key = await this.read();
		return key !== undefined && key.length > 0;
	}

	async storeCredential(key: string): Promise<void> {
		await this.secrets.store(SECRET_KEY, key);
	}

	async clearCredential(): Promise<void> {
		await this.secrets.delete(SECRET_KEY);
	}

	/** What the setting says, including whether it could be read. */
	currentRegion(): ResolvedRegion {
		const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).get(CONFIG_REGION);
		const resolved = resolveRegion(raw);
		if (resolved.malformed && !this.warnedAboutRegion) {
			// Said once per session, and said out loud: someone who typed "EU" by hand
			// believes they are in Europe and must not find out from a bill.
			this.warnedAboutRegion = true;
			this.log.warn(
				`The edenai.region setting holds ${JSON.stringify(raw)}, which is not a region. ` +
					`Using ${resolved.region}. Valid values are "global" and "eu".`,
			);
			// Said through a port, not through the editor: deciding that the user must be
			// told is this module's business, drawing the message is not.
			this.notifier.warn(
				`Eden AI: the region setting is not readable, so the ${resolved.region} host is in use. ` +
					`Set it to "global" or "eu".`,
			);
		}
		if (!resolved.malformed) {
			this.warnedAboutRegion = false;
		}
		return resolved;
	}

	get region(): Region {
		return this.currentRegion().region;
	}

	async setRegion(region: Region): Promise<void> {
		await vscode.workspace
			.getConfiguration(CONFIG_SECTION)
			.update(CONFIG_REGION, region, vscode.ConfigurationTarget.Global);
	}

	/**
	 * The models the user chose, read from the setting each time. A hand-edited entry
	 * that is not a model id is dropped rather than allowed to spoil the rest, and that
	 * is said in the log only: nothing is at stake, where an unreadable region decides
	 * which continent a request runs on.
	 */
	selectedIds(): readonly string[] {
		const raw = vscode.workspace.getConfiguration(CONFIG_SECTION).get(CONFIG_MODELS);
		const resolved = resolveSelection(raw);
		if (resolved.malformed && !this.warnedAboutSelection) {
			this.warnedAboutSelection = true;
			this.log.warn(
				`The ${CONFIG_SECTION}.${CONFIG_MODELS} setting holds something that is not a list of ` +
					`model ids. Using the ${resolved.ids.length} that could be read.`,
			);
		}
		if (!resolved.malformed) {
			this.warnedAboutSelection = false;
		}
		return resolved.ids;
	}

	async setSelectedIds(ids: readonly string[]): Promise<void> {
		await vscode.workspace
			.getConfiguration(CONFIG_SECTION)
			.update(CONFIG_MODELS, [...ids], vscode.ConfigurationTarget.Global);
	}

	/** The scope a request made right now would use. Read once per request, never cached. */
	scope(): GatewayScope {
		return scopeFor(this.region);
	}

	dispose(): void {
		for (const subscription of this.subscriptions) {
			subscription.dispose();
		}
		this.changed.dispose();
		this.selectionChanged.dispose();
	}
}
