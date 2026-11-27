import { describe, expect, it, vi } from "vitest";
import { connectRefresh, connectSelectionRefresh } from "../core/wiring";
import { EventEmitter } from "./doubles/vscode";

describe("refresh wiring", () => {
	function parts() {
		const changed = new EventEmitter<void>();
		const order: string[] = [];
		const cache = { invalidate: vi.fn(() => void order.push("invalidate")) };
		const target = { refresh: vi.fn(() => void order.push("refresh")) };
		return { changed, cache, target, order };
	}

	it("tells the editor to re-query when what the user configured changes", () => {
		const { changed, cache, target } = parts();
		connectRefresh(changed.event, cache, target);
		changed.fire();
		changed.fire();
		expect(target.refresh).toHaveBeenCalledTimes(2);
	});

	it("drops the remembered list before the editor asks for it again", () => {
		// The other order would have the editor re-read the list we just decided was
		// wrong: a new key, or a region that moved, and the old models come straight back.
		const { changed, cache, target, order } = parts();
		connectRefresh(changed.event, cache, target);
		changed.fire();
		expect(order).toEqual(["invalidate", "refresh"]);
	});

	it("stops telling it once disconnected", () => {
		const { changed, cache, target } = parts();
		connectRefresh(changed.event, cache, target).dispose();
		changed.fire();
		expect(target.refresh).not.toHaveBeenCalled();
		expect(cache.invalidate).not.toHaveBeenCalled();
	});

	it("keeps what the host said when only the choice changed", () => {
		// Choosing a different model does not change what the host would answer. Going
		// back for the same 555 entries would be a round trip bought with nothing.
		const { changed, cache, target } = parts();
		// It is not even given the cache: the type is the guarantee, the test is the
		// reminder of why.
		connectSelectionRefresh(changed.event, target);
		changed.fire();
		expect(target.refresh).toHaveBeenCalledTimes(1);
		expect(cache.invalidate).not.toHaveBeenCalled();
	});

	it("stops refreshing on a choice once disconnected", () => {
		const { changed, target } = parts();
		connectSelectionRefresh(changed.event, target).dispose();
		changed.fire();
		expect(target.refresh).not.toHaveBeenCalled();
	});
});
