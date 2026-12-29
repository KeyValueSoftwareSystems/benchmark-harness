import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createContainer } from "../src/container.ts";
import { createTestDb } from "./support/db.ts";
import { redisUrl } from "./support/env.ts";
import { signInWithGoogle } from "./support/google.ts";

let test: Awaited<ReturnType<typeof createTestDb>>;
let container: ReturnType<typeof createContainer>;
let app: Express;

beforeAll(async () => {
	test = await createTestDb();
	container = createContainer(
		loadConfig({
			DATABASE_URL: test.url,
			REDIS_URL: redisUrl,
			BETTER_AUTH_SECRET: "x".repeat(32),
			BETTER_AUTH_URL: "http://localhost:3000",
			GATEWAY_URL: "http://gateway:3000",
			GOOGLE_CLIENT_ID: "test-client",
			GOOGLE_CLIENT_SECRET: "test-secret",
			ADMIN_EMAILS: "Boss@keyvalue.systems",
		}),
	);
	app = createApp(container.app);
});
afterAll(async () => {
	await container.close();
	await test.drop();
});

const company = (email: string) => ({ email, email_verified: true, hd: "keyvalue.systems" });
const users = () => test.db.selectFrom("user").select(["email", "role", "last_login_at"]).execute();
const roleChanges = () => test.db.selectFrom("audit_log").selectAll().where("action", "=", "user.role_change").execute();

describe("sign-in", () => {
	it("needs a session", async () => {
		await request(app).get("/api/me").expect(401);
		await request(app).get("/api/me").set("cookie", "better-auth.session_token=forged").expect(401);
	});

	it("signs a company account in as a user", async () => {
		const { agent, authorize, callback } = await signInWithGoogle(app, company("dev@keyvalue.systems"));
		expect(authorize.searchParams.get("hd")).toBe("keyvalue.systems");
		expect(authorize.searchParams.get("scope")?.split(" ").sort()).toEqual(["email", "openid", "profile"]);
		expect(authorize.searchParams.has("include_granted_scopes")).toBe(false);
		expect(callback.headers.location).toBe("/api/me");
		const me = await agent.get("/api/me").expect(200);
		expect(me.body).toEqual({ id: expect.any(String), email: "dev@keyvalue.systems", name: "Test Person", role: "user" });
		expect((await users())[0]?.last_login_at).toBeInstanceOf(Date);
		expect(await roleChanges()).toEqual([]);
	});

	it("makes ADMIN_EMAILS members admins, with one audit row", async () => {
		await signInWithGoogle(app, company("boss@keyvalue.systems"));
		const { agent } = await signInWithGoogle(app, company("boss@keyvalue.systems"));
		expect((await agent.get("/api/me").expect(200)).body.role).toBe("admin");
		expect(await roleChanges()).toHaveLength(1);
	});

	it.each([
		["another domain", { email: "a@gmail.com", email_verified: true, hd: "keyvalue.systems" }],
		["a look-alike domain", { email: "a@evilkeyvalue.systems", email_verified: true, hd: "keyvalue.systems" }],
		["an unverified email", { email: "new@keyvalue.systems", email_verified: false, hd: "keyvalue.systems" }],
		["no hosted domain", { email: "b@keyvalue.systems", email_verified: true }],
	])("rejects %s", async (_name, claims) => {
		const before = await users();
		const { agent, callback } = await signInWithGoogle(app, claims);
		expect(callback.headers.location).toContain("error=");
		await agent.get("/api/me").expect(401);
		expect(await users()).toEqual(before);
	});

	it("ends the session on sign-out", async () => {
		const { agent } = await signInWithGoogle(app, company("out@keyvalue.systems"));
		await agent.post("/api/auth/sign-out").set("origin", "http://localhost:3000").send({}).expect(200);
		await agent.get("/api/me").expect(401);
	});
});
