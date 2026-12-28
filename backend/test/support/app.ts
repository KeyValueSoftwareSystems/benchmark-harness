import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config.ts";
import { createContainer } from "../../src/container.ts";
import type { Role } from "../../src/contracts/session.ts";
import { createTestDb } from "./db.ts";
import { redisUrl } from "./env.ts";
import { sessionAs } from "./session.ts";

/** A wired app on its own database and Redis index, so the running stack never takes the jobs. */
export async function createTestApp(redisIndex: number) {
	const test = await createTestDb();
	const config = loadConfig({
		DATABASE_URL: test.url,
		REDIS_URL: `${redisUrl}/${redisIndex}`,
		BETTER_AUTH_SECRET: "x".repeat(32),
		BETTER_AUTH_URL: "http://localhost:3000",
		GATEWAY_URL: "http://gateway:3000",
		GIT_PROTOCOLS: "https:file",
		REGISTRY: "fake",
		LITELLM_BASE_URL: "http://litellm:4000",
	});
	const container = createContainer(config);
	const addUser = async (role: Role) => {
		const { id } = await test.db
			.insertInto("user")
			.values({ name: role, email: `${role}-${Math.random()}@example.com`, emailVerified: true, role })
			.returning("id")
			.executeTakeFirstOrThrow();
		return { userId: id, role };
	};
	const as = (session: { userId: string; role: Role }) => createApp({ ...container.app, resolveSession: sessionAs(session) });
	const close = async () => {
		await container.close();
		await test.drop();
	};
	return { ...container, db: test.db, config, addUser, as, close };
}

/** The sample benchmark as a local git repository. */
export function createSampleRepo() {
	const dir = mkdtempSync(join(tmpdir(), "sample-repo-"));
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
			encoding: "utf8",
		}).trim();
	cpSync(fileURLToPath(new URL("../../../docs/sample-benchmark", import.meta.url)), dir, { recursive: true });
	const commit = () => {
		git("add", "-A");
		git("commit", "--quiet", "--allow-empty", "-m", "change");
		return git("rev-parse", "HEAD");
	};
	git("init", "--quiet", "--initial-branch=main");
	const sha = commit();
	return { dir, url: pathToFileURL(dir).href, sha, git, commit, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
