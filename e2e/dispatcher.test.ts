// Contract: with a dispatcher (`config.worker.dispatcher`), the agent's general
// task reaches its worker as the dispatcher wrote it, not as the agent asked;
// an answer the harness cannot read leaves the task as the agent wrote it, and
// a worker has no subagents of its own to pass its task on to. The
// scripted model (`e2e/scripted-model.ts`) answers as the agent, as the
// dispatcher (its prompt is a script) and as the worker (each brief is one),
// so this tests the harness, not a model's judgement.
// Runs its own bot process on an empty session. Takes about a minute.

import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Client } from "tdl";

import { type RunningBot, startBot } from "./bot.ts";
import {
	COSTLY_MODEL,
	call,
	SCRIPTED_MODEL,
	say,
	script,
} from "./scripted-model.ts";
import {
	botUsername,
	connectTestUser,
	sendAndWaitForReply,
} from "./telegram/client.ts";

const MINUTE = 60_000;

const runId = Date.now().toString(36).toUpperCase();
// What the worker says when it gets the dispatcher's brief, and its own task.
const briefed = `BRIEFED-${runId}`;
const asked = `ASKED-${runId}`;
const nested = `NESTED-${runId}`;
const NO_TOOL = "Tool subagent is not available";

const directory = mkdtempSync(path.join(tmpdir(), "e2e-dispatcher-"));

let runningBot: RunningBot;
let client: Client;
let bot: string;

before(async () => {
	runningBot = await startBot({
		stateDir: directory,
		model: SCRIPTED_MODEL,
		smallModel: SCRIPTED_MODEL,
		worker: {
			models: {
				strong: { model: SCRIPTED_MODEL, description: "For hard tasks." },
			},
			dispatcher: {
				model: SCRIPTED_MODEL,
				// One task's model and brief; the brief is the worker's script.
				prompt: script(
					say(
						JSON.stringify([
							{
								model: "strong",
								brief: script(say(`Status: done\n${briefed}`)),
							},
						]),
					),
				),
			},
		},
	});
	client = await connectTestUser();
	bot = botUsername();
});

after(async () => {
	await client?.close();
	await runningBot?.stop();
	rmSync(directory, { recursive: true, force: true });
});

// The agent's report once its tasks have answered: the marker, when a worker
// answered it (the report repeats the agent's tasks too, so the match must sit
// in an answer).
const delegate = (tasks: { intent: string; task: string }[], marker: string) =>
	sendAndWaitForReply(
		client,
		bot,
		script(
			call("subagent", { agent: "general", tasks }),
			say(`STARTED-${runId}`),
			say(`{{match:(?<=<answer>\\nStatus: done\\n)${marker}}}`),
		),
		{ matches: (text) => text === marker, timeoutMs: MINUTE },
	);

test("dispatcher: briefs the workers", { timeout: 3 * MINUTE }, async (t) => {
	await t.test("the worker gets the dispatcher's brief", async () => {
		await delegate(
			[
				{
					intent: "e2e.dispatch",
					task: script(say(`Status: done\n${asked}`)),
				},
			],
			briefed,
		);
	});

	await t.test(
		"tasks the dispatcher's answer does not cover run as asked",
		async () => {
			// Two tasks against its one answer: the harness keeps the agent's.
			await delegate(
				[
					{
						intent: "e2e.dispatch",
						task: script(say(`Status: done\n${asked}`)),
					},
					{ intent: "e2e.dispatch", task: script(say("Status: done")) },
				],
				asked,
			);
		},
	);

	await t.test("a worker does its task itself", async () => {
		// Two tasks again, so the worker follows this script, not the brief.
		await delegate(
			[
				{
					intent: "e2e.dispatch",
					task: script(
						call("subagent", {
							agent: "general",
							tasks: [{ intent: "e2e.nested", task: script(say(nested)) }],
						}),
						say(`Status: done\n{{match:(?<=\\[error\\] )${NO_TOOL}}}`),
					),
				},
				{ intent: "e2e.dispatch", task: script(say("Status: done")) },
			],
			NO_TOOL,
		);
	});
});

// The cost limits (`config.worker.limits`), on a bot of its own: the costly
// scripted model charges $1 per answer, so `taskUsd` 2.5 blocks the
// worker's fourth tool call, and its spend then puts the day over `dayUsd` 1,
// so the next task the agent asked to run on it runs on the default instead.
test("cost limits: taskUsd blocks tools, dayUsd forces the default model", {
	timeout: 4 * MINUTE,
}, async () => {
	const limitsDir = mkdtempSync(path.join(tmpdir(), "e2e-limits-"));
	const costlyCalls = path.join(limitsDir, "costly.log");
	writeFileSync(costlyCalls, "");
	process.env.E2E_COSTLY_CALLS_FILE = costlyCalls;
	try {
		await runningBot.stop();
		runningBot = await startBot({
			stateDir: limitsDir,
			model: SCRIPTED_MODEL,
			smallModel: SCRIPTED_MODEL,
			worker: {
				limits: { taskUsd: 2.5, dayUsd: 1 },
				models: {
					strong: { model: COSTLY_MODEL, description: "For hard tasks." },
				},
			},
		});
		const costlyCount = () =>
			readFileSync(costlyCalls, "utf8").split("\n").filter(Boolean).length;

		const blocked = await sendAndWaitForReply(
			client,
			bot,
			script(
				call("subagent", {
					agent: "general",
					tasks: [
						{
							intent: "e2e.cost",
							model: "strong",
							task: script(
								call("codemode", { code: "return 1" }),
								call("codemode", { code: "return 1" }),
								call("codemode", { code: "return 1" }),
								call("codemode", { code: "return 1" }),
								say("Status: partial\n{{result}}"),
							),
						},
					],
				}),
				say(`STARTED-${runId}`),
				say("{{match:Status: partial[\\s\\S]*?budget}}"),
			),
			{
				matches: (text) =>
					text.includes("Status: partial") && text.includes("budget"),
				timeoutMs: MINUTE,
			},
		);
		assert.match(blocked, /Status: partial/);
		assert.match(blocked, /budget/);
		assert.match(blocked, /\$\d+\.\d\d of its \$2\.5 budget/);
		const afterFirst = costlyCount();
		assert.ok(afterFirst >= 4, `costly calls: ${afterFirst}`);

		const limited = await sendAndWaitForReply(
			client,
			bot,
			script(
				call("subagent", {
					agent: "general",
					tasks: [
						{
							intent: "e2e.cost",
							model: "strong",
							task: script(say(`Status: done\nCHEAP-${runId}`)),
						},
					],
				}),
				say(`STARTED2-${runId}`),
				say(
					"{{match:(?<=Note: today's general-worker spend has reached the )day[U]sd}}",
				),
			),
			{ matches: (text) => text.includes("dayUsd"), timeoutMs: MINUTE },
		);
		assert.match(limited, /dayUsd/);
		assert.equal(costlyCount(), afterFirst);
	} finally {
		await runningBot.stop();
		delete process.env.E2E_COSTLY_CALLS_FILE;
		rmSync(limitsDir, { recursive: true, force: true });
	}
});
