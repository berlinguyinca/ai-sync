import { afterEach, describe, expect, it } from "vitest";
import { fetchFabricHosts } from "../../../../src/core/fabric/client.js";
import { startServer, type TestServer } from "../../../core/fabric/helpers.js";

let server: TestServer | undefined;
afterEach(async () => {
	await server?.close();
	server = undefined;
});

describe("fabric client performance", () => {
	it("times out on a stalled server within the bound", async () => {
		server = await startServer(() => {
			// never respond
		});
		const started = Date.now();
		await expect(fetchFabricHosts(server.url, {})).rejects.toMatchObject({ kind: "timeout" });
		expect(Date.now() - started).toBeLessThan(8000);
	}, 15_000);
});
