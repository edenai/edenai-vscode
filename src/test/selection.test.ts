import { describe, expect, it } from "vitest";
import type { ModelDescriptor } from "../core/contracts";
import { applySelection, resolveSelection } from "../core/selection";

function model(id: string): ModelDescriptor {
	return {
		id,
		name: id,
		family: "test",
		version: "1",
		maxInputTokens: 100,
		maxOutputTokens: 100,
		toolCalling: false,
		imageInput: false,
		servedInEurope: "yes",
	};
}

describe("reading the stored selection", () => {
	it("treats an absent setting as nothing chosen yet", () => {
		expect(resolveSelection(undefined)).toEqual({ ids: [], malformed: false });
		expect(resolveSelection(null)).toEqual({ ids: [], malformed: false });
	});

	it("treats an empty list as a deliberate choice, not a mistake", () => {
		// Unchecking everything is a state the user can be in on purpose, and it must
		// not look like a broken setting that something else will try to repair.
		expect(resolveSelection([])).toEqual({ ids: [], malformed: false });
	});

	it("keeps the written order", () => {
		expect(resolveSelection(["b", "a", "c"]).ids).toEqual(["b", "a", "c"]);
	});

	it("trims what was typed by hand", () => {
		expect(resolveSelection([" gpt-4o \n"]).ids).toEqual(["gpt-4o"]);
	});

	it("keeps the first of two identical ids", () => {
		const resolved = resolveSelection(["a", "b", "a"]);
		expect(resolved.ids).toEqual(["a", "b"]);
		// A duplicate is harmless, so it is not worth telling anyone about.
		expect(resolved.malformed).toBe(false);
	});

	it("keeps the usable ids out of a list that also holds rubbish", () => {
		// Losing eleven good choices over one bad line would be a worse answer than
		// dropping the bad line and saying so.
		const resolved = resolveSelection(["a", 7, "", "b", null]);
		expect(resolved.ids).toEqual(["a", "b"]);
		expect(resolved.malformed).toBe(true);
	});

	it("reports a setting that is not a list at all", () => {
		expect(resolveSelection("gpt-4o")).toEqual({ ids: [], malformed: true });
		expect(resolveSelection({ models: ["a"] })).toEqual({ ids: [], malformed: true });
	});
});

describe("applying the selection to a catalogue", () => {
	const catalogue = [model("a"), model("b"), model("c")];

	it("shows nothing when nothing is chosen", () => {
		// The empty picker is the honest answer here: showing everything instead would
		// quietly undo a choice the user made.
		expect(applySelection(catalogue, [])).toEqual({ visible: [], missing: [] });
	});

	it("keeps only what was chosen", () => {
		expect(applySelection(catalogue, ["c", "a"]).visible.map((m) => m.id)).toEqual(["a", "c"]);
	});

	it("keeps the catalogue order rather than the order of the choices", () => {
		// The picker is read top to bottom; the order the host lists in is stable,
		// where the order the boxes were ticked in is an accident.
		expect(applySelection(catalogue, ["c", "b", "a"]).visible.map((m) => m.id)).toEqual([
			"a",
			"b",
			"c",
		]);
	});

	it("names the choices this host does not list", () => {
		// A model chosen on the global host and missing from the European one is the
		// case that matters: it is not an error, but it explains a shorter picker.
		const outcome = applySelection(catalogue, ["a", "gone", "also-gone"]);
		expect(outcome.visible.map((m) => m.id)).toEqual(["a"]);
		expect(outcome.missing).toEqual(["gone", "also-gone"]);
	});

	it("does not invent a model the catalogue never listed", () => {
		expect(applySelection([], ["a"]).visible).toEqual([]);
	});
});
