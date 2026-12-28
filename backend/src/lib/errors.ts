export class AppError extends Error {
	status: number;
	code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

export const invalid = (message: string) => new AppError(400, "invalid", message);
export const unauthorized = () => new AppError(401, "unauthorized", "Sign in required");
export const forbidden = () => new AppError(403, "forbidden", "Not allowed");
export const notFound = (what: string) => new AppError(404, "not_found", `${what} not found`);
export const conflict = (message: string) => new AppError(409, "conflict", message);
