import type { Session, SessionResolver } from "../../src/contracts/session.ts";

/** Stand-in until sign-in exists. Lives in test/ so it cannot run in production. */
export const sessionAs = (session: Session): SessionResolver => async () => session;
