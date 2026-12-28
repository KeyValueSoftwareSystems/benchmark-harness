import type { Config } from "../config.ts";
import type { Services } from "../services/index.ts";

export function startLoadProcessor(_config: Config, _services: Services) {
	return { close: async (): Promise<void> => {} };
}
