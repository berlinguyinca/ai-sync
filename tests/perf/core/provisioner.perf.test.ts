import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";
import { extractToolReferences } from "../../../src/core/provisioner.js";

describe("issue #452: extractToolReferences runs in linear time", () => {
	const shapes: Array<[string, (n: number) => string]> = [
		["newline run", (n) => "\n".repeat(n)],
		["newline-space run", (n) => "\n ".repeat(n / 2)],
	];
	for (const [name, text] of shapes) {
		it(`scans a hook with a ${name} in linear time`, async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-sync-452-"));
			try {
				await fs.mkdir(path.join(dir, "hooks"));
				const file = path.join(dir, "hooks", "h.sh");
				// Async work cannot be timed by the sync helper, so time it directly at n and 4n.
				const time = async (n: number): Promise<number> => {
					await fs.writeFile(file, text(n));
					let best = Number.POSITIVE_INFINITY;
					for (let i = 0; i < 7; i++) {
						const t0 = process.cpuUsage();
						await extractToolReferences(dir);
						const d = process.cpuUsage(t0);
						best = Math.min(best, (d.user + d.system) / 1000);
					}
					return best;
				};
				await time(12_500);
				const small = Math.max(await time(12_500), 2);
				const big = await time(50_000);
				if (big > 10_000 || big / small > 10) {
					throw new Error(`superlinear growth: t(n) = ${small} ms, t(4n) = ${big} ms`);
				}
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		});
	}
});
