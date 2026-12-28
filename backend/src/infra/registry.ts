import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config } from "../config.ts";
import { invalid } from "../lib/errors.ts";

const MANIFESTS = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const tokenSchema = z.object({ token: z.string() });

export function createRegistry(config: Config, request: typeof fetch = fetch) {
	return {
		/** The digest of `image:tag`; image is a ghcr.io repository. */
		async digest(image: string, tag: string): Promise<string> {
			if (config.REGISTRY === "fake") return `sha256:${createHash("sha256").update(`${image}:${tag}`).digest("hex")}`;
			const repository = image.replace(/^ghcr\.io\//, "");
			const missing = () => invalid(`image not found: ${image}:${tag}`);
			const login = config.GIT_TOKEN
				? { authorization: `Basic ${Buffer.from(`x:${config.GIT_TOKEN}`).toString("base64")}` }
				: undefined;
			const auth = await request(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repository}:pull`, {
				headers: login,
				signal: AbortSignal.timeout(10_000),
			});
			if (!auth.ok) throw missing();
			const { token } = tokenSchema.parse(await auth.json());
			// shortcut: the image revision label is not compared, the tag is already the commit SHA; check it if tags get moved.
			const manifest = await request(`https://ghcr.io/v2/${repository}/manifests/${tag}`, {
				method: "HEAD",
				headers: { authorization: `Bearer ${token}`, accept: MANIFESTS },
				signal: AbortSignal.timeout(10_000),
			});
			const digest = manifest.headers.get("docker-content-digest");
			if (!manifest.ok || !digest) throw missing();
			return digest;
		},
	};
}

export type Registry = ReturnType<typeof createRegistry>;
