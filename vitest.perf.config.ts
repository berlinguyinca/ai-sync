import { defineConfig } from "vitest/config";

// Serial performance suite: scaling/wall-time assertions are meaningless under the parallel
// workers of the main suite, so they run alone in one fork. No coverage.
export default defineConfig({
	test: {
		globals: true,
		testTimeout: 120_000,
		hookTimeout: 60_000,
		environment: "node",
		include: ["tests/perf/**/*.perf.test.ts"],
		setupFiles: ["tests/setup/hermetic-env.ts"],
		pool: "forks",
		fileParallelism: false,
		maxWorkers: 1,
		isolate: true,
		execArgv: ["--expose-gc"],
	},
});
