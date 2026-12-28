import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { join, posix, sep } from "node:path";
import { parse, YAMLError } from "yaml";
import { z } from "zod";

const MAX_FILE_BYTES = 64 * 1024;
const MAX_CHALLENGES = 500;

export class SpecError extends Error {}

export const slug = z.string().regex(/^[a-z0-9-]+$/, "must match [a-z0-9-]+").max(50);
const text = z.string().min(1);

const privateRanges = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 3],
] as const) {
	privateRanges.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
	["::", 127],
	["64:ff9b::", 96],
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
] as const) {
	privateRanges.addSubnet(network, prefix, "ipv6");
}

const isPublicIp = (host: string) => {
	const family = isIP(host);
	return family !== 0 && !privateRanges.check(host, family === 4 ? "ipv4" : "ipv6");
};

const domain = z
	.string()
	.regex(/^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, "must be a hostname or *.example.com")
	.refine((name) => !/\.(local|localhost|internal|svc|arpa)$/.test(name), "internal names are not allowed");

// An IP, not a name: a NetworkPolicy cannot express a name, and a name can be repointed at a private address.
const tcpHost = z.strictObject({
	host: z.string().refine(isPublicIp, "must be a public IP address"),
	port: z.number().int().min(1).max(65535),
});

const resources = z.strictObject({
	cpu: z.string().regex(/^(\d+m|\d+(\.\d+)?)$/),
	memory: z.string().regex(/^\d+(Ki|Mi|Gi|K|M|G)?$/),
});

// Restricted to GHCR so digest lookup never calls a host chosen by the benchmark author.
const image = z.string().regex(/^ghcr\.io(\/[a-z0-9]+([._-][a-z0-9]+)*){2,}$/, "must be a ghcr.io repository without a tag");

const env = z.record(z.string().regex(/^[A-Za-z_]\w*$/), z.string());

const sandboxPath = z
	.string()
	.refine(
		(path) => path.startsWith("/") && posix.normalize(path) === path && path !== "/" && !/^\/(app|proc|sys|var\/run|run)(\/|$)/.test(path),
		"must be an absolute normalised path outside /, /app, /proc, /sys and /run",
	);

export const benchmarkSpecSchema = z.strictObject({
	apiVersion: z.literal("harness/v1"),
	name: slug,
	title: text,
	description: z.string().default(""),
	image,
	concurrency: z.number().int().min(1).max(20),
	timeoutSeconds: z.number().int().min(1).max(86_400),
	resources,
	egress: z
		.strictObject({ domains: z.array(domain).default([]), hosts: z.array(tcpHost).default([]) })
		.default({ domains: [], hosts: [] }),
	targets: z
		.array(
			z.strictObject({
				name: slug,
				image,
				port: z.number().int().min(1).max(65535),
				readiness: z.string().regex(/^(\/\S*|tcp:\d+)$/),
				env: env.default({}),
				resources,
			}),
		)
		.refine((targets) => new Set(targets.map((target) => target.name)).size === targets.length, "duplicate target name")
		.default([]),
	sandbox: z
		.strictObject({
			readOnlyPaths: z.array(sandboxPath).default([]),
			env: z.array(z.string()).default([]),
			unshareNet: z.boolean().default(false),
		})
		.default({ readOnlyPaths: [], env: [], unshareNet: false }),
	result: z.strictObject({ kind: z.enum(["flag", "score", "custom"]) }),
});
export type BenchmarkSpec = z.infer<typeof benchmarkSpecSchema>;

const challengeSchema = z
	.strictObject({
		id: slug,
		title: text,
		prompt: text.optional(),
		promptFile: text.optional(),
		tags: z.array(text).default([]),
		answer: text.optional(),
		context: z.json().optional(),
	})
	.refine((challenge) => (challenge.prompt === undefined) !== (challenge.promptFile === undefined), "set prompt or promptFile");

export interface ChallengeSpec {
	key: string;
	title: string;
	prompt: string;
	tags: string[];
	context: unknown;
	answer: string | null;
}

// Rejects symlinks and ".." that lead outside the clone.
async function insideRepo(root: string, relative: string): Promise<string> {
	const path = await realpath(join(root, relative)).catch(() => {
		throw new SpecError(`${relative}: not found`);
	});
	if (!path.startsWith(root + sep)) throw new SpecError(`${relative}: path leaves the repository`);
	return path;
}

async function readRepoFile(root: string, relative: string): Promise<string> {
	const path = await insideRepo(root, relative);
	const info = await stat(path);
	if (!info.isFile()) throw new SpecError(`${relative}: not a file`);
	if (info.size > MAX_FILE_BYTES) throw new SpecError(`${relative}: larger than ${MAX_FILE_BYTES} bytes`);
	return readFile(path, "utf8");
}

async function readYaml<T>(root: string, relative: string, schema: z.ZodType<T>): Promise<T> {
	const source = await readRepoFile(root, relative);
	let data: unknown;
	try {
		// Pretty errors quote the source, which may be the line holding the answer.
		data = parse(source, { prettyErrors: false });
	} catch (error) {
		throw new SpecError(`${relative}: invalid YAML${error instanceof YAMLError ? ` (${error.code})` : ""}`);
	}
	const result = schema.safeParse(data);
	if (result.success) return result.data;
	const problems = result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
	throw new SpecError(`${relative}: ${problems.join("; ")}`);
}

async function readChallenge(root: string, id: string, kind: BenchmarkSpec["result"]["kind"]): Promise<ChallengeSpec> {
	const file = `challenges/${id}/challenge.yaml`;
	const { promptFile, ...challenge } = await readYaml(root, file, challengeSchema);
	if (challenge.id !== id) throw new SpecError(`${file}: id must match the directory name`);
	if ((kind === "flag") !== (challenge.answer !== undefined)) {
		throw new SpecError(`${file}: answer is ${kind === "flag" ? "required" : "not allowed"} when result.kind is ${kind}`);
	}
	const prompt = challenge.prompt ?? (await readRepoFile(root, posix.join("challenges", id, promptFile as string)));
	const context = challenge.context ?? null;
	if (challenge.answer !== undefined) {
		const shown = JSON.stringify([challenge.title, prompt, challenge.tags, context]);
		if (shown.includes(JSON.stringify(challenge.answer).slice(1, -1))) {
			throw new SpecError(`${file}: the answer appears in the title, prompt, tags or context`);
		}
	}
	return { key: id, title: challenge.title, prompt, tags: challenge.tags, context, answer: challenge.answer ?? null };
}

export async function loadSpec(directory: string): Promise<{ spec: BenchmarkSpec; challenges: ChallengeSpec[] }> {
	const root = await realpath(directory);
	const spec = await readYaml(root, "benchmark.yaml", benchmarkSpecSchema);
	const entries = await readdir(await insideRepo(root, "challenges"), { withFileTypes: true });
	const ids = entries.filter((entry) => !entry.isFile()).map((entry) => entry.name).sort();
	if (ids.length === 0) throw new SpecError("challenges: no challenges found");
	if (ids.length > MAX_CHALLENGES) throw new SpecError(`challenges: more than ${MAX_CHALLENGES}`);
	const challenges: ChallengeSpec[] = [];
	for (const id of ids) challenges.push(await readChallenge(root, id, spec.result.kind));
	return { spec, challenges };
}
