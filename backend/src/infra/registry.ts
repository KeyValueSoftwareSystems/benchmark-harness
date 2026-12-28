import type { Config } from "../config.ts";

export function createRegistry(_config: Config) {
	return {};
}

export type Registry = ReturnType<typeof createRegistry>;
