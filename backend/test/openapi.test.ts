import { expect, it } from "vitest";
import { openapi } from "../src/openapi.ts";
import { createRouters } from "../src/routers/index.ts";
import type { Services } from "../src/services/index.ts";

interface Layer {
	route?: { path: string; stack: { method: string }[] };
}

it("documents every API route", () => {
	const routes = createRouters({} as Services).flatMap((router) =>
		(router.stack as unknown as Layer[]).flatMap(({ route }) =>
			route ? route.stack.map(({ method }) => `${method} /api${route.path.replace(/:(\w+)/g, "{$1}")}`) : [],
		),
	);
	const documented = Object.entries(openapi.paths)
		.filter(([path]) => path.startsWith("/api/"))
		.flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method} ${path}`));
	expect(documented.sort()).toEqual(routes.sort());
});
