import type { AuditEntry } from "../repos/auditRepo.ts";
import type { Db } from "../db/kysely.ts";
import type { Repos } from "../repos/index.ts";

export function createAuditService(repos: Repos) {
	return {
		/** Pass the transaction so the audit row commits with the change it describes. */
		record: (entry: AuditEntry, trx?: Db) => repos.audit.insert(entry, trx),
	};
}

export type AuditService = ReturnType<typeof createAuditService>;
