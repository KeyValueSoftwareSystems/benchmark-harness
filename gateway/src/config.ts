import { z } from "zod";

const schema = z.object({
	PORT: z.coerce.number().int().positive().default(3000),
	REDIS_URL: z.url({ protocol: /^rediss?$/ }),
	// Ends before /v1: the proxy appends the canonical /v1 path itself.
	LITELLM_BASE_URL: z
		.url({ protocol: /^https?$/ })
		.transform((url) => url.replace(/\/+$/, "").replace(/\/v1$/, "")),
	LITELLM_API_KEY: z.string().min(1),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
	const result = schema.safeParse(env);
	if (result.success) return result.data;
	// Names and reasons only: values may be secrets.
	const problems = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
	throw new Error(`invalid configuration: ${problems.join("; ")}`);
}
