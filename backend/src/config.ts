import { z } from "zod";

const optional = z.string().optional();

const schema = z.object({
	NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
	PORT: z.coerce.number().int().positive().default(3000),
	DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
	REDIS_URL: z.url({ protocol: /^rediss?$/ }),
	BETTER_AUTH_SECRET: z.string().min(32),
	BETTER_AUTH_URL: z.url({ protocol: /^https?$/ }),
	GOOGLE_CLIENT_ID: optional,
	GOOGLE_CLIENT_SECRET: optional,
	ALLOWED_EMAIL_DOMAIN: z.string().default("keyvalue.systems"),
	ADMIN_EMAILS: z
		.string()
		.default("")
		.transform((list) => list.split(",").map((email) => email.trim().toLowerCase()).filter(Boolean))
		.pipe(z.array(z.email())),
	GATEWAY_URL: z.url({ protocol: /^https?$/ }),
	MAX_CONCURRENT_RUNS: z.coerce.number().int().positive().default(2),
	PROXY_MAX_CALLS: z.coerce.number().int().positive().default(200),
	GIT_TOKEN: optional,
	// "https:file" and "fake" are for local runs without a real benchmark repo or image.
	GIT_PROTOCOLS: z.enum(["https", "https:file"]).default("https"),
	REGISTRY: z.enum(["ghcr", "fake"]).default("ghcr"),
	NETRA_TRACE_BASE_URL: z.url().optional(),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
	// Compose passes unset variables as empty strings.
	const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
	const result = schema.safeParse(set);
	if (result.success) return result.data;
	// Names and reasons only: values may be secrets.
	const problems = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
	throw new Error(`invalid configuration: ${problems.join("; ")}`);
}
