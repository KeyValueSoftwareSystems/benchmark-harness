import { describe, expect, it } from "vitest";
import fixture from "../../contracts/fixtures/proxy-record.json" with { type: "json" };
import { proxyCallsKey, proxyKey, proxyRecordSchema } from "../src/contracts/proxy.ts";

describe("proxy record contract", () => {
	it("matches the shared fixture", () => {
		expect(proxyRecordSchema.parse(fixture.record)).toEqual(fixture.record);
		expect(proxyKey(fixture.proxyId)).toBe(fixture.key);
		expect(proxyCallsKey(fixture.proxyId)).toBe(fixture.callsKey);
	});
});
