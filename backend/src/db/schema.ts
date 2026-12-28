import type { ColumnType, Generated } from "kysely";
import type { ApiType } from "../contracts/proxy.ts";
import type { Role } from "../contracts/session.ts";

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, Date | string>;
type Json<T> = ColumnType<T, T, T>;

export type BenchmarkStatus = "loading" | "ready" | "failed";
export type RunStatus = "queued" | "starting" | "running" | "done" | "error" | "cancelled" | "timeout";

export interface Pricing {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface Database {
	user: {
		id: Generated<string>;
		name: string;
		email: string;
		emailVerified: boolean;
		image: string | null;
		createdAt: CreatedAt;
		updatedAt: CreatedAt;
		role: Generated<Role>;
		last_login_at: Timestamp | null;
	};
	session: {
		id: Generated<string>;
		expiresAt: Timestamp;
		token: string;
		createdAt: CreatedAt;
		updatedAt: Timestamp;
		ipAddress: string | null;
		userAgent: string | null;
		userId: string;
	};
	account: {
		id: Generated<string>;
		accountId: string;
		providerId: string;
		userId: string;
		accessToken: string | null;
		refreshToken: string | null;
		idToken: string | null;
		accessTokenExpiresAt: Timestamp | null;
		refreshTokenExpiresAt: Timestamp | null;
		scope: string | null;
		password: string | null;
		createdAt: CreatedAt;
		updatedAt: Timestamp;
	};
	verification: {
		id: Generated<string>;
		identifier: string;
		value: string;
		expiresAt: Timestamp;
		createdAt: CreatedAt;
		updatedAt: CreatedAt;
	};
	benchmarks: {
		id: Generated<string>;
		name: string | null;
		title: string | null;
		description: string | null;
		git_url: string;
		ref: string;
		commit_sha: string | null;
		image: string | null;
		image_digest: string | null;
		spec: Json<unknown> | null;
		status: BenchmarkStatus;
		load_error: string | null;
		registered_by: string;
		created_at: CreatedAt;
	};
	challenges: {
		id: Generated<string>;
		benchmark_id: string;
		key: string;
		title: string;
		prompt: string;
		tags: Generated<string[]>;
		context: Json<unknown> | null;
		answer: string | null;
	};
	models: {
		id: Generated<string>;
		model_name: string;
		display_name: string | null;
		api_type: ApiType;
		thinking_level: string | null;
		pricing: Json<Pricing>;
		context_window: number;
		max_output_tokens: number;
		archived: Generated<boolean>;
		created_at: CreatedAt;
	};
	run_requests: {
		id: Generated<string>;
		user_id: string;
		model_id: string;
		benchmark_id: string;
		challenge_keys: string[];
		request_id: string;
		created_at: CreatedAt;
	};
	runs: {
		id: Generated<string>;
		request_id: string;
		user_id: string;
		model_id: string;
		model_name_snapshot: string;
		settings_snapshot: Json<unknown>;
		benchmark_id: string;
		challenge_id: string;
		status: Generated<RunStatus>;
		cancel_requested: Generated<boolean>;
		result: Json<unknown> | null;
		error: string | null;
		trace_url: string | null;
		turns: number | null;
		duration_ms: number | null;
		input_tokens: number | null;
		output_tokens: number | null;
		cost_usd: ColumnType<string | null, number | string | null | undefined, number | string | null>;
		queued_at: CreatedAt;
		started_at: Timestamp | null;
		finished_at: Timestamp | null;
	};
	audit_log: {
		id: Generated<string>;
		at: CreatedAt;
		actor_user_id: string | null;
		action: string;
		target_type: string;
		target_id: string | null;
		meta: ColumnType<Record<string, unknown>, Record<string, unknown> | undefined, never>;
	};
}
