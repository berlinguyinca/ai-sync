import { describe, it } from "vitest";
import { trimEndChars } from "../../../../src/core/strings/trim-end.js";
import { expectLinear } from "../../helpers/linear-time.js";

describe("trimEndChars performance", () => {
	it("is linear on a long non-trailing run", () => {
		expectLinear((n) => trimEndChars(`${"/".repeat(n)}x`, "/"), { n: 12_500 });
	});
});
