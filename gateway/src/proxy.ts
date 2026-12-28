import type { IncomingMessage, ServerResponse } from "node:http";
import type { Redis } from "ioredis";
import type { Config } from "./config.ts";

export interface ProxyDeps {
	config: Config;
	redis: Redis;
}

// Forwarding is not built yet; see specs/gateway.md.
export function createProxyHandler(_deps: ProxyDeps) {
	return async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
		res.writeHead(501, { "content-type": "application/json" }).end('{"error":{"code":"not_implemented"}}');
	};
}
