import type { ModelDescriptor } from "./contracts";

/**
 * Which models the user wants to see, and what that means once the host has answered.
 *
 * The host lists 555 routed names on the global side and 237 on the European one. A
 * picker that long is not a picker, and a list of names chosen in this repository would
 * be exactly the thing this extension exists to remove, so the choice is the user's and
 * it is stored. Pure on purpose: no editor, no setting, no network.
 */

export interface ResolvedSelection {
	readonly ids: readonly string[];
	/** True when part of what was stored is not a model id, so it could not be used. */
	readonly malformed: boolean;
}

/**
 * Nothing stored and an empty list both mean an empty picker, and they mean it for
 * different reasons: one is a user who has not chosen yet, the other a user who chose
 * nothing. Neither is repaired here, because silently showing a model nobody asked for
 * is the one behaviour an explicit selection exists to prevent.
 */
export function resolveSelection(value: unknown): ResolvedSelection {
	if (value === undefined || value === null) {
		return { ids: [], malformed: false };
	}
	if (!Array.isArray(value)) {
		return { ids: [], malformed: true };
	}

	const ids: string[] = [];
	const seen = new Set<string>();
	let malformed = false;
	for (const entry of value) {
		if (typeof entry !== "string") {
			malformed = true;
			continue;
		}
		const id = entry.trim();
		if (id.length === 0) {
			malformed = true;
			continue;
		}
		// A repeated id is not worth reporting: it changes nothing once applied.
		if (!seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	}
	return { ids, malformed };
}

export interface SelectionOutcome {
	readonly visible: readonly ModelDescriptor[];
	/**
	 * Chosen ids this host did not list: retired upstream, renamed, or not cleared for
	 * the region. Kept so the caller can say why the picker is shorter than the choice.
	 */
	readonly missing: readonly string[];
}

/**
 * The selection is crossed with the listing of the moment rather than trusted: a stored
 * id is a wish, and only the host says what is actually reachable right now.
 */
export function applySelection(
	models: readonly ModelDescriptor[],
	ids: readonly string[],
): SelectionOutcome {
	if (ids.length === 0) {
		return { visible: [], missing: [] };
	}
	const wanted = new Set(ids);
	// Catalogue order, not selection order: the order the host lists in is stable,
	// where the order the boxes happened to be ticked in is an accident.
	const visible = models.filter((model) => wanted.has(model.id));
	const listed = new Set(models.map((model) => model.id));
	const missing = ids.filter((id) => !listed.has(id));
	return { visible, missing };
}
