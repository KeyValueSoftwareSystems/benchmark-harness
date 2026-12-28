import { fromNodeHeaders } from "better-auth/node";
import type { Role, Session, SessionResolver } from "../contracts/session.ts";
import { forbidden } from "../lib/errors.ts";
import type { Auth } from "./auth.ts";

export function createSessionResolver(auth: Auth): SessionResolver {
	return async (req) => {
		// A refresh here would drop the new cookie; the client's get-session call refreshes instead.
		const found = await auth.api.getSession({ headers: fromNodeHeaders(req.headers), query: { disableRefresh: true } });
		return found && { userId: found.user.id, role: found.user.role as Role };
	};
}

export function assertAdmin(session: Session): void {
	if (session.role !== "admin") throw forbidden();
}
