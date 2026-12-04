/**
 * Load-tolerant linear-time assertion. Costs are CPU milliseconds (process.cpuUsage), so time the
 * process spends descheduled on a busy machine is not counted. Instead of an absolute bound (flaky under a
 * loaded machine), it measures growth: the run at 4n must cost well under the ~16x a quadratic
 * implementation would, comparing the minimum of a few repetitions at each size. A run still
 * cheaper than `floorMs` at `maxN` is compared against `floorMs`, so the ratio check always applies.
 * `expectLinearAsync` is the same check for async work.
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

function cpuMs(t0: NodeJS.CpuUsage): number {
	const d = process.cpuUsage(t0);
	return (d.user + d.system) / 1000;
}

/** A forced collection (--expose-gc in vitest.perf.config.ts) keeps earlier garbage off this run. */
function collect(): void {
	(globalThis as { gc?: () => void }).gc?.();
}

function best(run: (n: number) => unknown, n: number, reps: number): number {
	let min = Number.POSITIVE_INFINITY;
	for (let i = 0; i < reps; i++) {
		collect();
		const t0 = process.cpuUsage();
		sink = run(n);
		min = Math.min(min, cpuMs(t0));
	}
	return min;
}

async function bestAsync(
	run: (n: number) => Promise<unknown>,
	n: number,
	reps: number,
): Promise<number> {
	let min = Number.POSITIVE_INFINITY;
	for (let i = 0; i < reps; i++) {
		collect();
		const t0 = process.cpuUsage();
		sink = await run(n);
		min = Math.min(min, cpuMs(t0));
	}
	return min;
}

/**
 * The measurement plan shared by the sync and async drivers: yields each size to time (the driver
 * sends back the minimum CPU ms) and throws when growth or the ceiling is exceeded. A failing ratio
 * is re-measured (up to `rounds` times, keeping the minima) so a transient load spike cannot fail
 * the test, while genuinely quadratic code fails every round.
 */
function* plan(opts: LinearTimeOptions): Generator<number, void, number> {
	const { floorMs = 2, maxRatio = 10, ceilingMs = 10_000, rounds = 4 } = opts;
	const n0 = opts.n ?? 10_000;
	const maxN = opts.maxN ?? n0 * 2;
	let n = n0;
	let small = yield n;
	while (small < floorMs && n * 2 <= maxN) {
		n *= 2;
		small = yield n;
	}
	let big = yield n * 4;
	const ratio = (): number => big / Math.max(small, floorMs);
	for (let r = 1; r < rounds && ratio() > maxRatio; r++) {
		small = Math.min(small, yield n);
		big = Math.min(big, yield n * 4);
	}
	if (big > ceilingMs) {
		throw new Error(`ceiling exceeded: t(${n * 4}) = ${big.toFixed(1)} ms > ${ceilingMs} ms`);
	}
	if (ratio() > maxRatio) {
		throw new Error(
			`superlinear growth: t(${n}) = ${small.toFixed(1)} ms, t(${n * 4}) = ${big.toFixed(1)} ms, ratio ${ratio().toFixed(1)} > ${maxRatio} (floor ${floorMs} ms)`,
		);
	}
}

/** Asserts `run(4n) / run(n)` stays under `maxRatio`. */
export function expectLinear(run: (n: number) => unknown, opts: LinearTimeOptions = {}): void {
	const reps = opts.reps ?? 7;
	sink = run(opts.n ?? 10_000); // warm-up
	const steps = plan(opts);
	for (let step = steps.next(); !step.done; ) step = steps.next(best(run, step.value, reps));
	void sink;
}

/** `expectLinear` for async work. */
export async function expectLinearAsync(
	run: (n: number) => Promise<unknown>,
	opts: LinearTimeOptions = {},
): Promise<void> {
	const reps = opts.reps ?? 7;
	sink = await run(opts.n ?? 10_000); // warm-up
	const steps = plan(opts);
	for (let step = steps.next(); !step.done; )
		step = steps.next(await bestAsync(run, step.value, reps));
	void sink;
}
