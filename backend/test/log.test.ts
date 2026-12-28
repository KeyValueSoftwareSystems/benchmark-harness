import { describe, expect, it } from "vitest";
import { redact } from "../src/lib/log.ts";

describe("redact", () => {
	it("hides secret fields and key-shaped strings", () => {
		const out = redact({
			apiKey: "a1",
			proxyId: "a2",
			answer: "a3",
			note: "Bearer a4 sk-a5a5a5a5a5 postgres://u:a6@host/db proxy:a7",
			error: new Error("upstream said sk-a8a8a8a8a8"),
			inputTokens: 12,
		});
		for (const secret of ["a1", "a2", "a3", "a4", "a5a5", "a6", "a7", "a8a8"]) expect(out).not.toContain(secret);
		expect(out).toContain('"inputTokens":12');
	});
});
