import { createServer, type Server, type ServerResponse } from "node:http";
import { log } from "./log.ts";
import { createProxyHandler, type ProxyDeps } from "./proxy.ts";

function send(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function createGateway(deps: ProxyDeps): Server {
	const proxy = createProxyHandler(deps);
	return createServer(async (req, res) => {
		try {
			if (req.method === "GET" && req.url === "/healthz") return send(res, 200, { status: "ok" });
			if (req.method === "GET" && req.url === "/readyz") {
				const ready = await deps.redis.ping().then(
					() => true,
					() => false,
				);
				return send(res, ready ? 200 : 503, { status: ready ? "ok" : "unavailable" });
			}
			await proxy(req, res);
		} catch (error) {
			log.error("request failed", { error });
			if (res.headersSent) res.destroy();
			else send(res, 500, { error: { code: "internal" } });
		}
	});
}
