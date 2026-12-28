import type { SessionResolver } from "../contracts/session.ts";
import type { Auth } from "./auth.ts";

// Everyone is signed out until Google sign-in is built.
export function createSessionResolver(_auth: Auth): SessionResolver {
	return async () => null;
}
