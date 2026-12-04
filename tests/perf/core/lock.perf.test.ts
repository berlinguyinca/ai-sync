import { describe, expect, it } from "vitest";
import { runSigkillTakeover } from "../../fixtures/lock-takeover.js";

describe("withSyncLock performance", () => {
	it("takes over promptly from a SIGKILLed holder", async () => {
		const { durationMs } = await runSigkillTakeover();
		expect(durationMs).toBeLessThan(3000);
	}, 30_000);
});
