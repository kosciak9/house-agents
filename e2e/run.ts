// `pnpm e2e [name ...] [--grep <pattern>]`: runs the E2E files named
// (`cron` or `e2e/cron.test.ts`; by default all but the smoke test, whose
// contract every other file covers) one at a time, with the compact reporter
// of `e2e/reporter.ts`. Runs from every checkout share the test bot, so a run
// waits for any other one to finish first. `--grep` matches top-level test
// names only: node matches a top-level test before any t.test() step inside
// it runs, so a pattern matching none would leave the file's before() still
// going while after() stops what never started, hanging the run (and the
// lock) forever. Such runs are refused below instead.
import { spawn } from "node:child_process";
import {
	globSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const LOCK_FILE = "state/e2e.lock";
const LOCK_POLL_MS = 5_000;
const SMOKE_TEST = path.join("e2e", "smoke.test.ts");

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { grep: { type: "string" } },
});

const testFile = (name: string): string =>
	name.endsWith(".ts") ? name : path.join("e2e", `${name}.test.ts`);

const files =
	positionals.length > 0
		? positionals.map(testFile)
		: globSync("e2e/*.test.ts")
				.filter((file) => file !== SMOKE_TEST)
				.sort();

// With --grep, only files with a matching top-level test run; a pattern
// matching none anywhere is an error, not a silent pass.
if (values.grep) {
	const pattern = new RegExp(values.grep);
	const matching = files.filter((file) =>
		[...readFileSync(file, "utf8").matchAll(/^test\("([^"]+)"/gm)].some(
			(match) => pattern.test(match[1] as string),
		),
	);
	if (matching.length === 0) {
		console.error(
			`--grep '${values.grep}' matches no top-level test in: ${files.join(", ")}`,
		);
		process.exit(1);
	}
	files.splice(0, files.length, ...matching);
}

const isAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// One lock for every checkout: worktrees link `state/` to the main one.
const acquireLock = async (): Promise<void> => {
	mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
	let announced = false;
	for (;;) {
		try {
			const fd = openSync(LOCK_FILE, "wx");
			writeSync(fd, String(process.pid));
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const owner = Number(readFileSync(LOCK_FILE, "utf8"));
		if (!Number.isSafeInteger(owner) || !isAlive(owner)) {
			rmSync(LOCK_FILE, { force: true });
			continue;
		}
		if (!announced) {
			console.log(`Waiting for another E2E run to finish (pid ${owner})…`);
			announced = true;
		}
		await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
	}
};

const releaseLock = () => {
	try {
		if (Number(readFileSync(LOCK_FILE, "utf8")) === process.pid) {
			rmSync(LOCK_FILE, { force: true });
		}
	} catch {}
};

await acquireLock();
process.on("exit", releaseLock);

const child = spawn(
	process.execPath,
	[
		"--env-file-if-exists=.env",
		"--import",
		"tsx",
		"--test",
		"--test-concurrency=1",
		"--test-reporter=./e2e/reporter.ts",
		...(values.grep ? ["--test-name-pattern", values.grep] : []),
		...files,
	],
	{ stdio: "inherit" },
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => child.kill(signal));
}

child.on("exit", (code, signal) => {
	process.exitCode = code ?? (signal ? 1 : 0);
});
