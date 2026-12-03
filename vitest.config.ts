import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		globals: true,
		// Integration tests spawn real git processes; the 5s/10s defaults flake on a loaded machine.
		testTimeout: 60_000,
		hookTimeout: 60_000,
		environment: "node",
		include: ["tests/**/*.test.ts"],
		setupFiles: ["tests/setup/hermetic-env.ts"],
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
		},
	},
});
