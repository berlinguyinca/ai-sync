import { describe, it } from "vitest";
import { parseFabricUrl } from "../../../../src/core/fabric/config.js";
import { expectLinear } from "../../helpers/linear-time.js";

describe("issue #452: trailing-slash strip runs in linear time", () => {
	it("parses a url with a long slash run in linear time", () => {
		expectLinear((n) => parseFabricUrl(`https://example.com/${"/".repeat(n)}?a`), { n: 12_500 });
	});
});
