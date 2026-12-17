import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { quote } from "shell-quote";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderPiDenyFloor } from "../../../../src/core/policy/harness/pi.js";
import { matchDenyFloor } from "../../../../src/core/policy/permissions.js";
import { FloorRuleKind, type Policy } from "../../../../src/core/policy/schema.js";

const FLOOR = FloorRuleKind.options.map((kind) => ({
	id: kind,
	kind,
	pattern: kind,
	provenance: { source: "builtin", addedAt: "2026-01-01T00:00:00Z" },
}));

type Handler = (event: unknown) => Promise<{ block: true; reason: string } | undefined>;

let dir: string;
let prevPi: string | undefined;
let handler: Handler;

beforeAll(async () => {
	prevPi = process.env.PI_CODING_AGENT_DIR;
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-sync-port-perf-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	const policy = { permissions: { denyFloor: FLOOR } } as unknown as Policy;
	const file = renderPiDenyFloor(policy).files[0];
	if (!file) throw new Error("no file rendered");
	const target = path.join(dir, "port.mjs");
	fs.writeFileSync(target, String(file.next));
	const mod = (await import(target)) as {
		default: (pi: { on: (name: string, h: Handler) => void }) => void;
	};
	mod.default({
		on: (name, h) => {
			if (name === "tool_call") handler = h;
		},
	});
});

afterAll(() => {
	if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevPi;
	fs.rmSync(dir, { recursive: true, force: true });
});

const OPEN = ["$", "{a:-b}"].join("");

/** One word of `count` adjacent expansions followed by `fill` plain characters, nested via sh -c. */
function nested(count: number, fill: number, depth: number): string {
	const level = (inner: string | null): string =>
		`echo ${OPEN.repeat(count)}${"x".repeat(fill)}${inner === null ? "" : ` ; sh -c ${quote([inner])}`}`;
	let command = level(null);
	for (let d = 0; d < depth; d++) command = level(command);
	return command;
}

describe("issue #519: the Pi port stays as cheap as the hook on nested commands", () => {
	it("nested sh -c with many parameter expansions per level is not multiplied", async () => {
		const command = nested(127, 50_000, 4);
		expect(command.length).toBeLessThan(262_144);
		const hookStart = performance.now();
		const real = matchDenyFloor(command, FLOOR);
		const hookMs = performance.now() - hookStart;
		const start = performance.now();
		const ours = await handler({ toolName: "bash", input: { command } });
		const portMs = performance.now() - start;
		expect(ours?.block ?? false).toBe(real !== null);
		expect(portMs).toBeLessThan(Math.max(700, hookMs * 4));
	});
});
