/**
 * Load-tolerant linear-time assertion. Costs are CPU milliseconds (process.cpuUsage), so time the
 * process spends descheduled on a busy machine is not counted. Instead of an absolute bound (flaky under a
 * loaded machine), it measures growth: the run at 4n must cost well under the ~16x a quadratic
 * implementation would, comparing the minimum of a few repetitions at each size.
 */
export interface LinearTimeOptions {
	/** Starting size; doubled until the run takes at least `floorMs`. Default 10_000. */
	n?: number;
	/** Smallest timing worth dividing by. Default 2 ms. */
	floorMs?: number;
	/** Largest allowed t(4n) / t(n). Linear is ~4, quadratic ~16. Default 10. */
	maxRatio?: number;
	/** Backstop: absolute ceiling for the 4n run. Default 10_000 ms. */
	ceilingMs?: number;
	/** Repetitions per size (minimum is used). Default 7. */
	reps?: number;
	/** Largest n the floor search may reach (larger sizes hit GC effects). Default 2 * n. */
	maxN?: number;
	/** Measurement rounds before a ratio failure is final. Default 4. */
	rounds?: number;
}

let sink: unknown;

function best(run: (n: number) => unknown, n: number, reps: number): number {
	let min = Number.POSITIVE_INFINITY;
	for (let i = 0; i < reps; i++) {
		// A forced collection (--expose-gc in vitest.perf.config.ts) keeps earlier garbage from
		// being billed to this run.
		(globalThis as { gc?: () => void }).gc?.();
		const t0 = process.cpuUsage();
		sink = run(n);
		const d = process.cpuUsage(t0);
		min = Math.min(min, (d.user + d.system) / 1000);
	}
	return min;
}

/**
 * Asserts `run(4n) / run(n)` stays under `maxRatio`. Timings are minima over repeated runs; a
 * failing ratio is re-measured (up to `rounds` times, keeping the minima) so a transient load
 * spike cannot fail the test, while genuinely quadratic code fails every round.
 */
export function expectLinear(run: (n: number) => unknown, opts: LinearTimeOptions = {}): void {
	const { floorMs = 2, maxRatio = 10, ceilingMs = 10_000, reps = 7, rounds = 4 } = opts;
	const n0 = opts.n ?? 10_000;
	const maxN = opts.maxN ?? n0 * 2;
	let n = n0;
	sink = run(n); // warm-up
	let small = best(run, n, reps);
	while (small < floorMs && n * 2 <= maxN) {
		n *= 2;
		small = best(run, n, reps);
	}
	let big = best(run, n * 4, reps);
	for (let r = 1; r < rounds && small >= floorMs && big / small > maxRatio; r++) {
		small = Math.min(small, best(run, n, reps));
		big = Math.min(big, best(run, n * 4, reps));
	}
	if (big > ceilingMs) {
		throw new Error(`ceiling exceeded: t(${n * 4}) = ${big.toFixed(1)} ms > ${ceilingMs} ms`);
	}
	if (small >= floorMs && big / small > maxRatio) {
		throw new Error(
			`superlinear growth: t(${n}) = ${small.toFixed(1)} ms, t(${n * 4}) = ${big.toFixed(1)} ms, ratio ${(big / small).toFixed(1)} > ${maxRatio}`,
		);
	}
	void sink;
}
