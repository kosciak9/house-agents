import { defineDoc } from "@earendil-works/pi-durable";

// Every task the agent's own turns hand to a subagent, once it has answered:
// what kind of task it was (its intent), on which model, how it went, what it
// cost and which MCP tools it used. The retro reads the day's to learn which
// model fits which kind of task.

export type Status = "done" | "partial" | "failed" | "stopped";

export type Job = {
	/** The job's task id and the task's index in it: one entry per task. */
	id: string;
	at: number;
	intent: string;
	agent: string;
	/** The picked model's name, or `default`. */
	model: string;
	/** As the subagent's answer opens; `null` when it says none. */
	status: Status | null;
	cost: number;
	seconds: number;
	tools: string[];
};

const MAX_JOBS = 500;

export const Log = defineDoc<{ jobs: Job[] }>({
	kind: "subagent.log",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ jobs: [] }),
});

/** An intent as the log keeps it, so the retro groups one kind together. */
export const intentOf = (intent: string): string => intent.trim().toLowerCase();

/** Appends `jobs` not logged yet, keeping the newest `MAX_JOBS`. */
export const logJobs = (log: { jobs: Job[] }, jobs: readonly Job[]): void => {
	const known = new Set(log.jobs.map(({ id }) => id));
	log.jobs.push(...jobs.filter(({ id }) => !known.has(id)));
	if (log.jobs.length > MAX_JOBS)
		log.jobs.splice(0, log.jobs.length - MAX_JOBS);
};

const STATUS = /^\W*status:\s*(done|partial|failed)\b/i;

/** How an answer says its task went: its opening `Status:` line. */
export const statusOf = (answer: string): Status | null => {
	if (answer.startsWith("(failed")) return "failed";
	// The agent stopped it: that says nothing of how its model did.
	if (answer.startsWith("(stopped")) return "stopped";
	const match = STATUS.exec(answer);
	return match ? ((match[1] as string).toLowerCase() as Status) : null;
};
