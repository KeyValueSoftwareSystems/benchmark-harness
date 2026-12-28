import type { Express } from "express";
import request from "supertest";
import { vi } from "vitest";

const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString("base64url");

/**
 * Runs better-auth's real redirect flow with only Google's token endpoint faked.
 * Returns the cookie-keeping agent and the callback response.
 */
export async function signInWithGoogle(app: Express, claims: Record<string, unknown>) {
	const agent = request.agent(app);
	const start = await agent.post("/api/auth/sign-in/social").send({ provider: "google", callbackURL: "/api/me" }).expect(200);
	const authorize = new URL(start.body.url);
	const idToken = `${encode({ alg: "RS256" })}.${encode({ sub: claims.email, name: "Test Person", ...claims })}.sig`;
	vi.stubGlobal("fetch", async (input: string | URL | Request) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.href !== "https://oauth2.googleapis.com/token") throw new Error(`unexpected request to ${url.origin}`);
		return Response.json({ access_token: "access", id_token: idToken, token_type: "Bearer", expires_in: 3600 });
	});
	try {
		const callback = await agent.get("/api/auth/callback/google").query({ code: "code", state: authorize.searchParams.get("state") });
		return { agent, authorize, callback };
	} finally {
		vi.unstubAllGlobals();
	}
}
