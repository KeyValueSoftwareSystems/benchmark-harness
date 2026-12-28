import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../config.ts";
import { invalid } from "../lib/errors.ts";

const run = promisify(execFile);
export const isCommitSha = (ref: string) => /^[0-9a-f]{40}$/.test(ref);

export function createGit(config: Config) {
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		GIT_ALLOW_PROTOCOL: config.GIT_PROTOCOLS,
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
	if (config.GIT_TOKEN) {
		// Scoped to github.com so the token never reaches another host an admin typed in.
		env.GIT_CONFIG_COUNT = "1";
		env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraHeader";
		env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`x-access-token:${config.GIT_TOKEN}`).toString("base64")}`;
	}
	const git = async (args: string[]) => (await run("git", args, { env, timeout: 60_000 })).stdout;

	return {
		async resolve(url: string, ref: string): Promise<string> {
			if (isCommitSha(ref)) return ref;
			const names = ref === "HEAD" ? ["HEAD"] : [`refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`];
			const output = await git(["ls-remote", "--", url, ...names]).catch(() => {
				throw invalid("cannot read the git repository");
			});
			const found = new Map(output.split("\n").map((line) => line.split("\t").reverse() as [string, string]));
			const sha = names.map((name) => found.get(name)).find(Boolean);
			if (!sha) throw invalid("ref not found in the git repository");
			return sha;
		},
		// shortcut: no size limit on the clone; add one if non-admins can ever register repositories.
		async checkout(url: string, sha: string) {
			const dir = await mkdtemp(join(tmpdir(), "bench-"));
			const cleanup = () => rm(dir, { recursive: true, force: true });
			try {
				await git(["init", "--quiet", dir]);
				await git(["-C", dir, "fetch", "--quiet", "--depth", "1", "--no-tags", "--", url, sha]);
				await git(["-C", dir, "checkout", "--quiet", "FETCH_HEAD"]);
			} catch (error) {
				await cleanup();
				throw error;
			}
			return { dir, cleanup };
		},
	};
}

export type Git = ReturnType<typeof createGit>;
