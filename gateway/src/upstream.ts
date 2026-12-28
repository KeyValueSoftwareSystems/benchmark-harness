import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";

const metadata = new BlockList();
metadata.addSubnet("169.254.0.0", 16, "ipv4");
metadata.addAddress("fd00:ec2::254", "ipv6");

/** Private addresses are fine (the platform's own LiteLLM); cloud metadata is not. */
export async function assertNotMetadata(baseUrl: string): Promise<void> {
	const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "");
	for (const { address, family } of await lookup(host, { all: true })) {
		if (metadata.check(address, family === 6 ? "ipv6" : "ipv4")) {
			throw new Error("invalid configuration: LITELLM_BASE_URL resolves to a cloud metadata address");
		}
	}
}
