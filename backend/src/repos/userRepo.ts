import type { Role } from "../contracts/session.ts";
import type { Db } from "../db/kysely.ts";

export function createUserRepo(db: Db) {
	return {
		find: (id: string) => db.selectFrom("user").select(["id", "email", "name", "role"]).where("id", "=", id).executeTakeFirst(),

		list: () => db.selectFrom("user").select(["id", "email", "name", "role", "last_login_at as lastLoginAt"]).orderBy("email").execute(),

		/** Locked until the transaction ends, so two demotions cannot both see another admin. */
		lockAdminIds: async (trx: Db): Promise<string[]> =>
			(await trx.selectFrom("user").select("id").where("role", "=", "admin").orderBy("id").forUpdate().execute()).map((row) => row.id),

		setRole: (id: string, role: Role, trx: Db = db) =>
			trx.updateTable("user").set({ role, updatedAt: new Date() }).where("id", "=", id).returning(["id", "email", "name", "role"]).executeTakeFirst(),

		async recordLogin(id: string, trx: Db = db): Promise<string> {
			const { email } = await trx
				.updateTable("user")
				.set({ last_login_at: new Date() })
				.where("id", "=", id)
				.returning("email")
				.executeTakeFirstOrThrow();
			return email;
		},

		/** False if already an admin. */
		async promoteToAdmin(id: string, trx: Db = db): Promise<boolean> {
			const row = await trx
				.updateTable("user")
				.set({ role: "admin", updatedAt: new Date() })
				.where("id", "=", id)
				.where("role", "=", "user")
				.returning("id")
				.executeTakeFirst();
			return row !== undefined;
		},
	};
}
