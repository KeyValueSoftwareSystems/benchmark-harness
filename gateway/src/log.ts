const SECRET_FIELD = /api_?key|secret|token$|password|authorization|cookie|proxy_?id|^answer$|^flag$/i;
export const SECRET_VALUE = /\bsk-[\w-]{8,}|\bBearer\s+[^\s"']+|(?<=:\/\/[^/\s:@]*:)[^/\s@]+(?=@)|(?<=\bproxy:)[\w-]+/g;

export function redact(value: unknown): string {
	return JSON.stringify(value, (key, field: unknown) => {
		if (SECRET_FIELD.test(key) && field !== undefined && field !== null) return "[redacted]";
		if (field instanceof Error) return { name: field.name, message: field.message, stack: field.stack };
		return typeof field === "string" ? field.replace(SECRET_VALUE, "[redacted]") : field;
	});
}

function write(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void {
	process.stdout.write(`${redact({ time: new Date().toISOString(), level, msg, ...fields })}\n`);
}

export const log = {
	info: (msg: string, fields?: Record<string, unknown>) => write("info", msg, fields),
	warn: (msg: string, fields?: Record<string, unknown>) => write("warn", msg, fields),
	error: (msg: string, fields?: Record<string, unknown>) => write("error", msg, fields),
};
