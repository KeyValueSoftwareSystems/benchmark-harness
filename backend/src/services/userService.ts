import type { Role, Session } from "../contracts/session.ts";
import { conflict, notFound, unauthorized } from "../lib/errors.ts";
import type { ServiceDeps } from "./deps.ts";

export function createUserService({ db, repos, audit }: ServiceDeps) {
	return {
		async me(session: Session) {
			const user = await repos.user.find(session.userId);
			if (!user) throw unauthorized();
			return user;
		},

		list: () => repos.user.list(),

		setRole(session: Session, id: string, role: Role) {
			return db.transaction().execute(async (trx) => {
				const admins = await repos.user.lockAdminIds(trx);
				if (role === "user" && admins.length === 1 && admins[0] === id) throw conflict("the last admin cannot be demoted");
				const user = await repos.user.setRole(id, role, trx);
				if (!user) throw notFound("User");
				await audit.record({ actorUserId: session.userId, action: "user.role_change", targetType: "user", targetId: id, meta: { role } }, trx);
				return user;
			});
		},
	};
}
