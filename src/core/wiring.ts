/**
 * The one piece of composition logic worth testing on its own: a change in what the
 * user configured has to reach the editor, or the model list goes stale. Written
 * against function shapes rather than the editor API so it can be exercised directly.
 */

export interface Subscription {
	dispose(): unknown;
}

export type ChangeEvent = (listener: () => void) => Subscription;

export interface Refreshable {
	refresh(): void;
}

export interface Invalidatable {
	invalidate(): void;
}

/**
 * The order is the whole point: what was remembered is dropped first, then the editor
 * is told to ask again. Refreshing first would hand it back the list we just decided
 * no longer holds.
 */
export function connectRefresh(
	onDidChange: ChangeEvent,
	cache: Invalidatable,
	target: Refreshable,
): Subscription {
	return onDidChange(() => {
		cache.invalidate();
		target.refresh();
	});
}

/**
 * The other half, and the difference is the point: a different choice does not change
 * what the host would answer, so what was fetched stays good and only the editor is
 * told to ask again. It is not given the cache, so it cannot drop it by accident.
 */
export function connectSelectionRefresh(
	onDidChange: ChangeEvent,
	target: Refreshable,
): Subscription {
	return onDidChange(() => target.refresh());
}
