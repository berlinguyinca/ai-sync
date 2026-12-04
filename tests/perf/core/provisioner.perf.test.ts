import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";
import { extractToolReferences } from "../../../src/core/provisioner.js";
import { expectLinearAsync } from "../helpers/linear-time.js";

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
				await expectLinearAsync(
					async (n) => {
						await fs.writeFile(file, text(n));
						return extractToolReferences(dir);
					},
					{ n: 12_500 },
				);
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		});
	}
});
