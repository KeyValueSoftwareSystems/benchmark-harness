import type { Session } from "../contracts/session.ts";
import { unauthorized } from "../lib/errors.ts";
import type { ServiceDeps } from "./deps.ts";

export function createUserService({ repos }: ServiceDeps) {
	return {
		async me(session: Session) {
			const user = await repos.user.find(session.userId);
			if (!user) throw unauthorized();
			return user;
		},
	};
}
