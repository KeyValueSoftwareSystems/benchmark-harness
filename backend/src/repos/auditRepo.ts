import type { Db } from "../db/kysely.ts";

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
