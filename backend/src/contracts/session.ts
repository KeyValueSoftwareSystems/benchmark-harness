import type { Request, RequestHandler } from "express";
import { unauthorized } from "../lib/errors.ts";

export type Role = "user" | "admin";

export interface Session {
	userId: string;
	role: Role;
}

export type SessionResolver = (req: Request) => Promise<Session | null>;

declare global {
	namespace Express {
		interface Request {
			session?: Session;
		}
	}
}

export function requireSession(resolve: SessionResolver): RequestHandler {
	return async (req, _res, next) => {
		const session = await resolve(req);
		if (!session) throw unauthorized();
		req.session = session;
		next();
	};
}

/** For handlers mounted behind requireSession. */
export function sessionOf(req: Request): Session {
	if (!req.session) throw unauthorized();
	return req.session;
}
