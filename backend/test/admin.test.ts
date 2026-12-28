import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support/app.ts";

let app: Awaited<ReturnType<typeof createTestApp>>;
let admin: Awaited<ReturnType<typeof app.signIn>>;
let user: typeof admin;

beforeAll(async () => {
	app = await createTestApp(3);
	admin = await app.signIn("admin");
	user = await app.signIn("user");
});
afterAll(() => app.close());

const setRole = (id: string, role: string) => admin.agent.put(`/api/admin/users/${id}/role`).send({ role });

describe("users and roles", () => {
	it("is for admins only", async () => {
		await user.agent.get("/api/admin/users").expect(403);
		await user.agent.put(`/api/admin/users/${user.userId}/role`).send({ role: "admin" }).expect(403);
	});

	it("changes a role at once and never demotes the last admin", async () => {
		const list = await admin.agent.get("/api/admin/users").expect(200);
		expect(list.body.items.map((item: { role: string }) => item.role).sort()).toEqual(["admin", "user"]);
		await setRole(admin.userId, "user").expect(409);
		await setRole(user.userId, "admin").expect(200);
		await user.agent.get("/api/admin/users").expect(200);
		await setRole(user.userId, "user").expect(200);
		await user.agent.get("/api/admin/users").expect(403);
		await setRole("00000000-0000-4000-8000-000000000000", "user").expect(404);
		await setRole(user.userId, "root").expect(400);
	});
});
