import { assertAdmin } from "../auth/session.ts";
import type { Session } from "../contracts/session.ts";
import { conflict, notFound } from "../lib/errors.ts";
import type { NewModel } from "../repos/modelRepo.ts";
import type { ServiceDeps } from "./deps.ts";

export function createModelService({ db, repos, audit }: ServiceDeps) {
	return {
		list: (includeArchived: boolean) => repos.model.list(includeArchived),

		create(session: Session, input: NewModel) {
			assertAdmin(session);
			return db.transaction().execute(async (trx) => {
				const model = await repos.model.insert(input, trx);
				if (!model) throw conflict("A model with this name already exists, possibly archived");
				await audit.record(
					{ actorUserId: session.userId, action: "model.create", targetType: "model", targetId: model.id, meta: { modelName: model.modelName } },
					trx,
				);
				return model;
			});
		},

		async remove(session: Session, id: string): Promise<void> {
			assertAdmin(session);
			await db.transaction().execute(async (trx) => {
				const model = await repos.model.lock(id, trx);
				if (!model) throw notFound("Model");
				const used = await repos.model.isUsed(id, trx);
				if (used && model.archived) return;
				await (used ? repos.model.archive(id, trx) : repos.model.delete(id, trx));
				await audit.record(
					{
						actorUserId: session.userId,
						action: used ? "model.archive" : "model.delete",
						targetType: "model",
						targetId: id,
						meta: { modelName: model.modelName },
					},
					trx,
				);
			});
		},
	};
}
