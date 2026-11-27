import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
	resolve: {
		alias: {
			// The host adapters import the editor API. Tests run against a hand-written
			// double so that everything but the editor itself is covered without one.
			vscode: resolve(__dirname, "src/test/doubles/vscode.ts"),
		},
	},
	test: {
		include: ["src/test/**/*.test.ts"],
	},
});
