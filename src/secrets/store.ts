import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { stateFile } from "../config.ts";

// The secrets the user gave the agent, by name, e.g. `GITHUB_TOKEN`, kept in
// one private JSON file in the state, so they survive restarts. Their values
// reach codemode scripts only (`secret_get`); whatever a script hands the
// model has them replaced by `redactSecrets` first.

/** What a secret may be called: an environment-variable style name. */
export const SECRET_NAME = "^[A-Z_][A-Z0-9_]*$";

const file = stateFile("secrets.json");

const isMissingFile = (error: unknown): boolean =>
	error instanceof Error && "code" in error && error.code === "ENOENT";

const load = (): Map<string, string> => {
	let stored: unknown;
	try {
		stored = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		if (isMissingFile(error)) return new Map();
		throw error;
	}
	if (
		typeof stored !== "object" ||
		stored === null ||
		Array.isArray(stored) ||
		!Object.values(stored).every((value) => typeof value === "string")
	) {
		throw new Error(`${file} must be an object of strings`);
	}
	return new Map(Object.entries(stored as Record<string, string>));
};

const secrets = load();

// Values replaced or forgotten since the start, still redacted: a script that
// got one before may still show it.
const retired = new Map<string, string>();

// Writes `next` and only then keeps it, so a failed write changes nothing; a
// file cut short by a crash would keep the agent from starting.
const save = (next: Map<string, string>): void => {
	mkdirSync(path.dirname(file), { recursive: true });
	const written = `${file}.tmp`;
	writeFileSync(written, JSON.stringify(Object.fromEntries(next), null, 2), {
		mode: 0o600,
	});
	renameSync(written, file);
	secrets.clear();
	for (const [name, value] of next) secrets.set(name, value);
};

export const getSecret = (name: string): string | undefined =>
	secrets.get(name);

export const secretNames = (): string[] => [...secrets.keys()].sort();

export const setSecret = (name: string, value: string): void => {
	const old = secrets.get(name);
	save(new Map(secrets).set(name, value));
	if (old !== undefined) retired.set(old, name);
};

/** Whether there was such a secret. */
export const forgetSecret = (name: string): boolean => {
	const old = secrets.get(name);
	if (old === undefined) return false;
	const next = new Map(secrets);
	next.delete(name);
	save(next);
	retired.set(old, name);
	return true;
};

// Shorter values have too many chance matches among encoded text.
const MIN_ENCODED_LENGTH = 8;

// JSON as Python's json.dumps writes it by default.
const asciiJson = (text: string): string =>
	JSON.stringify(text)
		.slice(1, -1)
		.replace(
			/[\u0080-\uffff]/g,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);

// How a value may show up in a result: as it is, inside JSON (once or, in an
// MCP result's JSON text, twice), and encoded.
const forms = (value: string): string[] => {
	const json = JSON.stringify(value).slice(1, -1);
	const all = [
		value,
		json,
		JSON.stringify(json).slice(1, -1),
		asciiJson(value),
		JSON.stringify(asciiJson(value)).slice(1, -1),
	];
	if (value.length >= MIN_ENCODED_LENGTH) {
		const bytes = Buffer.from(value);
		all.push(
			encodeURIComponent(value),
			bytes.toString("base64"),
			bytes.toString("base64url"),
			bytes.toString("hex"),
		);
	}
	// An empty form would match everywhere.
	return all.filter((form) => form.length > 0);
};

/**
 * `text` with every stored secret replaced by `[REDACTED:<name>]`. It guards
 * against a script showing a value by accident, not against one that
 * transforms it on purpose.
 */
export const redactSecrets = (text: string): string => {
	const names = new Map<string, string>();
	for (const [value, name] of retired) {
		for (const form of forms(value)) names.set(form, name);
	}
	for (const [name, value] of secrets) {
		for (const form of forms(value)) names.set(form, name);
	}
	if (names.size === 0) return text;
	// One pass, the longest form first, so a value that contains another is
	// replaced whole and no marker is rewritten.
	const pattern = new RegExp(
		[...names.keys()]
			.sort((a, b) => b.length - a.length)
			.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join("|"),
		"g",
	);
	return text.replace(pattern, (form) => `[REDACTED:${names.get(form)}]`);
};
