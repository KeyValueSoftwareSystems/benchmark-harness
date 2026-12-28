import { cp, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSpec } from "../src/lib/spec.ts";

const sample = fileURLToPath(new URL("../../docs/sample-benchmark", import.meta.url));
let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "spec-"));
	await cp(sample, dir, { recursive: true });
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const benchmark = (extra: string) => `apiVersion: harness/v1
name: sample
title: T
image: ghcr.io/keyvalue/bench-sample
concurrency: 1
timeoutSeconds: 60
resources: { cpu: "1", memory: 1Gi }
result: { kind: flag }
${extra}`;
const challenge = (extra: string) => `id: arithmetic\ntitle: A\ntags: []\n${extra}`;
const write = (file: string, content: string) => writeFile(join(dir, file), content);

describe("loadSpec", () => {
	it("reads the sample benchmark", async () => {
		const { spec, challenges } = await loadSpec(dir);
		expect(spec.name).toBe("sample");
		expect(challenges.map((item) => item.key)).toEqual(["arithmetic", "secret-file"]);
		expect(challenges[1]?.prompt).toContain("/challenge/notes.txt");
	});

	it.each([
		["unknown apiVersion", benchmark("").replace("harness/v1", "harness/v2"), /apiVersion/],
		["unknown key", benchmark("concurency: 2"), /concurency/],
		["bad slug", benchmark("").replace("name: sample", "name: Sample_1"), /name/],
		["image with a tag", benchmark("").replace("bench-sample", "bench-sample:v1"), /image/],
		["image off GHCR", benchmark("").replace("ghcr.io", "evil.example"), /image/],
		["bare wildcard", benchmark('egress: { domains: ["*"] }'), /domains/],
		["internal domain", benchmark("egress: { domains: [db.cluster.local] }"), /domains/],
		["private host", benchmark("egress: { hosts: [{ host: 10.1.2.3, port: 22 }] }"), /public IP/],
		["metadata host", benchmark("egress: { hosts: [{ host: 169.254.169.254, port: 80 }] }"), /public IP/],
		["mapped private host", benchmark('egress: { hosts: [{ host: "::ffff:127.0.0.1", port: 80 }] }'), /public IP/],
		["named host", benchmark("egress: { hosts: [{ host: db.example.com, port: 5432 }] }"), /public IP/],
		["sandbox path escape", benchmark("sandbox: { readOnlyPaths: [/challenge/../app] }"), /readOnlyPaths/],
	])("rejects %s", async (_name, yaml, message) => {
		await write("benchmark.yaml", yaml);
		await expect(loadSpec(dir)).rejects.toThrow(message);
	});

	it("accepts a public egress target", async () => {
		await write("benchmark.yaml", benchmark("egress: { domains: ['*.pypi.org'], hosts: [{ host: 93.184.216.34, port: 80 }] }"));
		await expect(loadSpec(dir)).resolves.toBeDefined();
	});

	it.each([
		["id/directory mismatch", challenge("prompt: p\nanswer: a").replace("arithmetic", "other"), /directory/],
		["missing flag answer", challenge("prompt: p"), /answer is required/],
		["answer in context", challenge('prompt: p\nanswer: \'x"y\'\ncontext: { hint: \'x"y\' }'), /appears/],
		["promptFile escape", challenge("promptFile: ../../../../etc/hostname\nanswer: a"), /leaves|not found/],
		["oversized file", challenge(`answer: a\nprompt: ${"p".repeat(70_000)}`), /larger/],
	])("rejects %s", async (_name, yaml, message) => {
		await write("challenges/arithmetic/challenge.yaml", yaml);
		await expect(loadSpec(dir)).rejects.toThrow(message);
	});

	it("rejects a symlink out of the repository", async () => {
		await symlink("/etc/hostname", join(dir, "challenges/arithmetic/out.md"));
		await write("challenges/arithmetic/challenge.yaml", challenge("promptFile: out.md\nanswer: a"));
		await expect(loadSpec(dir)).rejects.toThrow(/leaves the repository/);
	});

	it("does not quote the file in YAML errors", async () => {
		await write("challenges/arithmetic/challenge.yaml", 'answer: "FLAG{hidden}\n  : [');
		await expect(loadSpec(dir)).rejects.toThrow(/invalid YAML/);
		await expect(loadSpec(dir)).rejects.not.toThrow(/hidden/);
	});
});
