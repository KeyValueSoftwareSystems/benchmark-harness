import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import type { Config } from "../config.ts";
import type { Db } from "../db/kysely.ts";
import { log } from "../lib/log.ts";
import { createAuditRepo } from "../repos/auditRepo.ts";
import { createUserRepo } from "../repos/userRepo.ts";

export function createAuth(config: Config, db: Db) {
	const users = createUserRepo(db);
	const audit = createAuditRepo(db);
	const domain = config.ALLOWED_EMAIL_DOMAIN.toLowerCase();
	const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = config;

	return betterAuth({
		database: { db, type: "postgres" },
		secret: config.BETTER_AUTH_SECRET,
		baseURL: config.BETTER_AUTH_URL,
		// Without includeGrantedScopes: false the token also carries whatever the user ever granted this Google project.
		// hd only narrows Google's account picker and ID token; the create hook below is our own check.
		socialProviders: clientId && clientSecret ? { google: { clientId, clientSecret, hd: domain, includeGrantedScopes: false } } : {},
		user: {
			additionalFields: {
				role: { type: "string", required: true, defaultValue: "user", input: false },
				lastLoginAt: { type: "date", required: false, fieldName: "last_login_at", input: false },
			},
		},
		databaseHooks: {
			user: {
				create: {
					before: async (user) => {
						if (user.emailVerified && user.email.toLowerCase().endsWith(`@${domain}`)) return;
						throw new APIError("FORBIDDEN", { code: "company_account_required", message: `Sign in with your @${domain} account` });
					},
				},
			},
			session: {
				create: {
					// On every sign-in, so adding someone to ADMIN_EMAILS also works after their first one.
					after: async ({ userId }) => {
						await db.transaction().execute(async (trx) => {
							const email = await users.recordLogin(userId, trx);
							if (!config.ADMIN_EMAILS.includes(email) || !(await users.promoteToAdmin(userId, trx))) return;
							await audit.insert(
								{ actorUserId: null, action: "user.role_change", targetType: "user", targetId: userId, meta: { role: "admin", source: "ADMIN_EMAILS" } },
								trx,
							);
						});
					},
				},
			},
		},
		logger: { log: (level, message, ...args) => log[level === "error" ? "error" : "warn"](message, { args }) },
		advanced: { database: { generateId: "uuid" } },
	});
}

export type Auth = ReturnType<typeof createAuth>;
