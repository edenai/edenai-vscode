/**
 * A hand-written double of the slice of the VS Code API this extension touches.
 *
 * Vitest aliases `vscode` to this file, so the host adapters can be exercised as plain
 * objects: no editor, no extension development host, no network. Only what is actually
 * used is here, and a missing member is meant to fail loudly rather than be guessed.
 */

export class EventEmitter<T> {
	private readonly listeners = new Set<(value: T) => void>();
	readonly event = (listener: (value: T) => void): Disposable => {
		this.listeners.add(listener);
		return { dispose: () => this.listeners.delete(listener) };
	};
	fire(value: T): void {
		for (const listener of [...this.listeners]) {
			listener(value);
		}
	}
	dispose(): void {
		this.listeners.clear();
	}
}

export interface Disposable {
	dispose(): unknown;
}

export enum ConfigurationTarget {
	Global = 1,
	Workspace = 2,
	WorkspaceFolder = 3,
}

export class LanguageModelTextPart {
	constructor(readonly value: string) {}
}
export class LanguageModelToolCallPart {
	constructor(
		readonly callId: string,
		readonly name: string,
		readonly input: object,
	) {}
}
export class LanguageModelToolResultPart {
	constructor(
		readonly callId: string,
		readonly content: unknown[],
	) {}
}
export class LanguageModelDataPart {
	constructor(
		readonly data: Uint8Array,
		readonly mimeType: string,
	) {}
	static image(data: Uint8Array, mime: string): LanguageModelDataPart {
		return new LanguageModelDataPart(data, mime);
	}
	static text(value: string, mime = "text/plain"): LanguageModelDataPart {
		return new LanguageModelDataPart(new TextEncoder().encode(value), mime);
	}
}

export enum LanguageModelChatMessageRole {
	User = 1,
	Assistant = 2,
	// Declared by the editor at run time and absent from the typings shipped with
	// 1.131. Read out of the running extension host on 27 November 2026, after a chat
	// turn arrived carrying it and this build refused the conversation.
	System = 3,
}

export enum LanguageModelChatToolMode {
	Auto = 1,
	Required = 2,
}

/**
 * A cancellation token with the lifecycle the real one has: firing once, and calling a
 * listener registered after cancellation straight away rather than never.
 */
export class TestCancellationSource {
	private readonly listeners = new Set<() => void>();
	private cancelled = false;
	readonly token: {
		readonly isCancellationRequested: boolean;
		onCancellationRequested: (listener: () => void) => Disposable;
	};

	constructor() {
		const source = this;
		this.token = {
			get isCancellationRequested(): boolean {
				return source.cancelled;
			},
			onCancellationRequested(listener: () => void): Disposable {
				if (source.cancelled) {
					// The real token calls a late listener instead of dropping it.
					listener();
					return { dispose: () => undefined };
				}
				source.listeners.add(listener);
				return { dispose: () => source.listeners.delete(listener) };
			},
		};
	}

	cancel(): void {
		if (this.cancelled) {
			return; // one shot, like the real one
		}
		this.cancelled = true;
		for (const listener of [...this.listeners]) {
			listener();
		}
		this.listeners.clear();
	}
}

/**
 * An in-memory SecretStorage. The change event is delivered on a later turn, because
 * the real one makes no promise that it has arrived when the write resolves.
 */
export class TestSecretStorage {
	private readonly values = new Map<string, string>();
	private readonly emitter = new EventEmitter<{ key: string }>();
	readonly onDidChange = this.emitter.event;
	async get(key: string): Promise<string | undefined> {
		return this.values.get(key);
	}
	async store(key: string, value: string): Promise<void> {
		this.values.set(key, value);
		queueMicrotask(() => this.emitter.fire({ key }));
	}
	async delete(key: string): Promise<void> {
		this.values.delete(key);
		queueMicrotask(() => this.emitter.fire({ key }));
	}
	/** Test helper: what is actually stored, to catch a write of the wrong value. */
	peek(key: string): string | undefined {
		return this.values.get(key);
	}
}

interface ConfigurationStore {
	[section: string]: unknown;
}

const configuration: ConfigurationStore = {};
const writes: { key: string; target: unknown }[] = [];
const configurationEmitter = new EventEmitter<{ affectsConfiguration(section: string): boolean }>();

export const workspace = {
	getConfiguration(section: string) {
		return {
			get<T>(key: string): T | undefined {
				return configuration[`${section}.${key}`] as T | undefined;
			},
			async update(key: string, value: unknown, target?: unknown): Promise<void> {
				// An application-scoped setting written to the workspace is a real bug,
				// so the target is recorded rather than ignored.
				writes.push({ key: `${section}.${key}`, target });
				configuration[`${section}.${key}`] = value;
				configurationEmitter.fire({
					affectsConfiguration: (candidate: string) => candidate === `${section}.${key}`,
				});
			},
		};
	},
	onDidChangeConfiguration: configurationEmitter.event,
};

/** Test helpers, not part of the real API. */
export const __test = {
	setConfiguration(key: string, value: unknown): void {
		configuration[key] = value;
	},
	writes(): readonly { key: string; target: unknown }[] {
		return writes;
	},
	reset(): void {
		for (const key of Object.keys(configuration)) {
			delete configuration[key];
		}
		writes.length = 0;
	},
};
