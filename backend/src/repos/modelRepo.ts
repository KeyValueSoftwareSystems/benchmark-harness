import type { Insertable } from "kysely";
import type { Db } from "../db/kysely.ts";
import type { Database } from "../db/schema.ts";

export type NewModel = Insertable<Database["models"]>;

const columns = [
	"id",
	"model_name as modelName",
	"display_name as displayName",
	"api_type as apiType",
	"thinking_level as thinkingLevel",
	"pricing",
	"context_window as contextWindow",
	"max_output_tokens as maxOutputTokens",
	"archived",
	"created_at as createdAt",
] as const;

export function createModelRepo(db: Db) {
	return {
		list(includeArchived: boolean) {
			let query = db.selectFrom("models").select(columns).orderBy("model_name");
			if (!includeArchived) query = query.where("archived", "=", false);
			return query.execute();
		},

		/** Undefined if the model name is already taken. */
		insert: (model: NewModel, trx: Db = db) =>
			trx
				.insertInto("models")
				.values(model)
				.onConflict((c) => c.column("model_name").doNothing())
				.returning(columns)
				.executeTakeFirst(),

		/** Locks the row until the transaction ends, so a run cannot start while it is archived or deleted. */
		lock: (id: string, trx: Db) => trx.selectFrom("models").select(columns).where("id", "=", id).forUpdate().executeTakeFirst(),

		async isUsed(id: string, trx: Db = db): Promise<boolean> {
			const row = await trx.selectFrom("run_requests").select("id").where("model_id", "=", id).limit(1).executeTakeFirst();
			return row !== undefined;
		},

		archive: (id: string, trx: Db = db) => trx.updateTable("models").set({ archived: true }).where("id", "=", id).execute(),

		delete: (id: string, trx: Db = db) => trx.deleteFrom("models").where("id", "=", id).execute(),
	};
}
