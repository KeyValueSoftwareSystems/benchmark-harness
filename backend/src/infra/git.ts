import type { Config } from "../config.ts";

export function createGit(_config: Config) {
	return {};
}

export type Git = ReturnType<typeof createGit>;
