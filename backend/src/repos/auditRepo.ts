import { sql } from "kysely";
import type { Db } from "../db/kysely.ts";

export interface AuditFilter {
	actor?: string;
	action?: string;
	from?: Date;
	to?: Date;
	/** Id of the last row of the previous page. */
	cursor?: string;
	limit: number;
}

export interface AuditEntry {
	actorUserId: string | null;
	action: string;
	targetType: string;
	targetId?: string;
	/** Never key material, flags or answers. */
	meta?: Record<string, unknown>;
}

export function createAuditRepo(db: Db) {
	return {
		list({ actor, action, from, to, cursor, limit }: AuditFilter) {
			let query = db
				.selectFrom("audit_log")
				.leftJoin("user", "user.id", "audit_log.actor_user_id")
				.select([
					"audit_log.id",
					"audit_log.at",
					"audit_log.actor_user_id as actorUserId",
					"user.name as actorName",
					"audit_log.action",
					"audit_log.target_type as targetType",
					"audit_log.target_id as targetId",
					"audit_log.meta",
				])
				.orderBy("audit_log.at", "desc")
				.orderBy("audit_log.id", "desc")
				.limit(limit);
			if (actor) query = query.where("audit_log.actor_user_id", "=", actor);
			if (action) query = query.where("audit_log.action", "=", action);
			if (from) query = query.where("audit_log.at", ">=", from);
			if (to) query = query.where("audit_log.at", "<=", to);
			// Compared inside Postgres: a JS Date would drop the microseconds.
			if (cursor) query = query.where(sql<boolean>`(audit_log.at, audit_log.id) < (select at, id from audit_log where id = ${cursor})`);
			return query.execute();
		},

		async insert(entry: AuditEntry, trx: Db = db): Promise<void> {
			await trx
				.insertInto("audit_log")
				.values({
					actor_user_id: entry.actorUserId,
					action: entry.action,
					target_type: entry.targetType,
					target_id: entry.targetId ?? null,
					meta: entry.meta,
				})
				.execute();
		},
	};
}
