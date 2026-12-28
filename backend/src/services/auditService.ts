import { z } from "zod";
import type { AuditEntry } from "../repos/auditRepo.ts";
import type { Db } from "../db/kysely.ts";
import type { Repos } from "../repos/index.ts";

const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const listSchema = z.object({
	actor: z.uuid().optional(),
	action: z.string().max(100).optional(),
	from: date.optional(),
	to: date.optional(),
	cursor: z.uuid().optional(),
	limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function createAuditService(repos: Repos) {
	return {
		/** Pass the transaction so the audit row commits with the change it describes. */
		record: (entry: AuditEntry, trx?: Db) => repos.audit.insert(entry, trx),
		async list(query: unknown) {
			const { limit, ...filter } = listSchema.parse(query);
			const rows = await repos.audit.list({ ...filter, limit: limit + 1 });
			const items = rows.slice(0, limit);
			return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
		},
	};
}

export type AuditService = ReturnType<typeof createAuditService>;
