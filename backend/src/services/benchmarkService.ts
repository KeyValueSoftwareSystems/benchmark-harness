import { z } from "zod";
import { isCommitSha } from "../infra/git.ts";
import { AppError, notFound } from "../lib/errors.ts";
import { log } from "../lib/log.ts";
import { loadSpec, SpecError } from "../lib/spec.ts";
import type { ServiceDeps } from "./deps.ts";

export function createBenchmarkService({ config, db, repos, queue, git, registry, audit }: ServiceDeps) {
	const registerSchema = z.strictObject({
		gitUrl: z.string().refine((value) => {
			const url = URL.parse(value);
			const protocols = config.GIT_PROTOCOLS.split(":");
			return url !== null && protocols.includes(url.protocol.slice(0, -1)) && !url.username && !url.password;
		}, "must be an https URL without credentials"),
		ref: z
			.string()
			.max(200)
			.regex(/^[\w./-]+$/)
			.refine((ref) => !ref.startsWith("-"), "must not start with -"),
	});

	type Row = NonNullable<Awaited<ReturnType<typeof repos.benchmark.findById>>>;
	const summary = (row: Pick<Row, "id" | "name" | "title" | "description" | "commit_sha" | "status">) => ({
		id: row.id,
		name: row.name,
		title: row.title,
		description: row.description,
		commitSha: row.commit_sha,
		status: row.status,
	});

	const find = async (id: string) => {
		const row = await repos.benchmark.findById(z.uuid().parse(id));
		if (!row) throw notFound("Benchmark");
		return row;
	};

	const fetchVersion = async (gitUrl: string, sha: string) => {
		const checkout = await git.checkout(gitUrl, sha);
		try {
			const { spec, challenges } = await loadSpec(checkout.dir);
			const imageDigest = await registry.digest(spec.image, sha);
			const targets = [];
			for (const target of spec.targets) targets.push({ ...target, digest: await registry.digest(target.image, sha) });
			return { spec: { ...spec, targets }, imageDigest, challenges };
		} finally {
			await checkout.cleanup();
		}
	};

	const service = {
		async register(input: unknown, actorUserId: string) {
			const { gitUrl, ref } = registerSchema.parse(input);
			const sha = isCommitSha(ref) ? ref : await git.resolve(gitUrl, ref);
			const row = await db.transaction().execute(async (trx) => {
				await repos.benchmark.lock(gitUrl, sha, trx);
				const existing = await repos.benchmark.findByCommit(gitUrl, sha, trx);
				if (existing && existing.status !== "failed") return existing;
				const loading = existing
					? await repos.benchmark.retryFailed(existing.id, trx)
					: await repos.benchmark.insertLoading({ git_url: gitUrl, ref, commit_sha: sha, registered_by: actorUserId }, trx);
				await audit.record(
					{ actorUserId, action: "benchmark.register", targetType: "benchmark", targetId: loading.id, meta: { gitUrl, ref, commitSha: sha } },
					trx,
				);
				return loading;
			});
			// Also when it was already loading: a lost job is recovered by registering again.
			if (row.status === "loading") await queue.enqueueLoad(row.id);
			return summary(row);
		},

		/** A new version from the same URL; without a ref, the one registered before. */
		async refresh(id: string, input: unknown, actorUserId: string) {
			const { ref } = z.strictObject({ ref: z.string().optional() }).parse(input ?? {});
			const row = await find(id);
			return service.register({ gitUrl: row.git_url, ref: ref ?? row.ref }, actorUserId);
		},

		/** Run by the load worker. Does nothing unless the row is still loading. */
		async load(id: string): Promise<void> {
			const row = await repos.benchmark.findById(id);
			if (row?.status !== "loading" || !row.commit_sha) return;
			try {
				const { challenges, ...version } = await fetchVersion(row.git_url, row.commit_sha);
				await db.transaction().execute(async (trx) => {
					if (await repos.benchmark.markReady(id, version, trx)) await repos.challenge.insertMany(id, challenges, trx);
				});
			} catch (error) {
				log.warn("benchmark load failed", { benchmarkId: id, error });
				const known = error instanceof SpecError || error instanceof AppError;
				const duplicate = (error as { code?: unknown }).code === "23505";
				await repos.benchmark.markFailed(
					id,
					known ? error.message : duplicate ? "this commit is already registered from another URL" : "could not load the repository",
				);
			}
		},

		async list() {
			return (await repos.benchmark.listCurrent()).map((row) => ({ ...summary(row), challengeCount: row.challengeCount }));
		},

		async listAll() {
			return (await repos.benchmark.listAll()).map(({ commit_sha, ...row }) => ({ ...row, commitSha: commit_sha }));
		},

		async get(id: string) {
			const row = await find(id);
			if (row.status !== "ready") throw notFound("Benchmark");
			return { ...summary(row), challenges: await repos.challenge.listPublic(row.id) };
		},

		async status(id: string) {
			const row = await find(id);
			// The spec was validated before it was stored.
			const egress = (row.spec as { egress?: unknown } | null)?.egress ?? null;
			return { id: row.id, status: row.status, error: row.load_error, egress };
		},
	};
	return service;
}
