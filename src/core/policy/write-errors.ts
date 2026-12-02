/** A policy write was refused or failed validation; the target file is left untouched. */
export class WriteError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WriteError";
	}
}

export type PlainObject = Record<string, unknown>;

export function isPlainObject(v: unknown): v is PlainObject {
	return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}
