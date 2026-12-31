import type { Context } from "@earendil-works/chord";
import {
	type AssistantMessage,
	getCurrentTools,
	Type,
} from "@earendil-works/pi-ai";
import type { CodemodeTool } from "@earendil-works/pi-codemode";
import {
	type ConversationId,
	configure,
	type DocumentReader,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type EntryId,
	type Extension,
	GenerationTask,
	hook,
	LiveDoc,
	ProviderDoc,
	type Registry,
	section,
	type TaskId,
	type TaskRuntime,
	type ToolExecutionApi,
	ToolTask,
	UsageDoc,
} from "@earendil-works/pi-durable";

import { localTools } from "../agent/local-tools.ts";
import { PromptFirstExtension } from "../agent/prompt-first.ts";
import { createCodemodeTool } from "../codemode/tool.ts";
import { config, modelSettings } from "../config.ts";
import { connectLightpanda } from "../lightpanda/connect.ts";
import { type Connection, connectServers } from "../mcp/client.ts";
import { type ServerConfig, workerPolicy } from "../mcp/config.ts";
import type { TokenStore } from "../mcp/oauth.ts";
import { TIME_ZONE } from "../scheduler/schedules.ts";
import { fromWall, toWall } from "../scheduler/wall.ts";
import { general, type SubagentConfig, workerModels } from "./config.ts";
import { type Dispatched, dispatch } from "./dispatcher.ts";
import { intentOf, type Job, Log, logJobs, statusOf } from "./log.ts";

// The agent hands tasks to subagents with one tool, `subagent`, and carries
// on: a background task, owned by the agent's conversation but outside its
// runs, gives each task a conversation of its own and runs them all at once.
// Once every one has answered, it hands the answers back to the agent as one
// input. Every task is standalone, without its parent's transcript. General,
// the agent's worker, runs on the worker's prompt and model with the root's
// extensions (memory, skills) but a codemode of its own: the local tools and
// the MCP tools of the worker's policy, on connections opened for it. Only the
// agent delegates: workers that could passed their whole task on to a worker of
// their own, over 200 deep.
// Specialists keep their configured prompt and isolated tool connections.
//
// A specialist gets the MCP tools its policy allows, and Lightpanda if it has it, on
// connections of its own: opened when it starts and closed once it has
// answered, so each subagent gets a browser of its own. They come in an
// extension of that one conversation, which the agent's default selection
// leaves out.

const RUN_EXTENSION = "subagent-run:";

const MAX_TASKS = 10;

// The tool and its job are linked in one commit, so recovery can await the
// same job rather than spawn a duplicate.
const CallDoc = defineDoc<{ job: TaskId<null> | null }>({
	kind: "subagent.call",
	version: 1,
	scope: "task",
	initial: () => ({ job: null }),
});

const GENERAL_DESCRIPTION =
	"Your worker, in an isolated context: it reaches the sources and services " +
	"(MCP), files and the web, and reads your memory and skills. Use it for " +
	"everything beyond this conversation, including expensive file editing. Pass the " +
	"source fileId and all requirements; have it open a separate working copy " +
	"or clone before editing, and return the exported fileId in its text answer, " +
	"never file bytes. File and working-copy handles (XLSX, DOCX, PPTX) are volatile: after a process " +
	"restart an old handle may be unavailable; report that failure, do not invent " +
	"a replacement.";

/** Every installed extension but those of one subagent's conversation only. */
export const rootExtensions = (registry: Registry): Extension[] =>
	registry
		.snapshot()
		.installed()
		.filter((extension) => !extension.name.startsWith(RUN_EXTENSION));

// A worker brings its own codemode and does its task itself; the scratchpad and
// the wake-ups are the agent's own: a worker is gone before any of its wake-ups
// would fire.
const NOT_FOR_WORKERS = new Set([
	"codemode",
	"subagent",
	"scratchpad",
	"matters",
	"scheduler",
	"subagent-control",
]);

/** The root's extensions a worker gets. */
export const generalExtensions = (registry: Registry): Extension[] =>
	rootExtensions(registry).filter(({ name }) => !NOT_FOR_WORKERS.has(name));

/** A general worker's spend so far in its own conversation, from its ledger. */
const conversationSpend = async (
	reader: DocumentReader,
	conversation: ConversationId,
	context: Context,
): Promise<number> => {
	const usage = await reader.snapshot(UsageDoc, conversation, context);
	if (!usage) return 0;
	return [...Object.values(usage.models), ...Object.values(usage.tools)].reduce(
		(sum, entry) => sum + (entry?.cost?.total ?? 0),
		0,
	);
};

/**
 * The `taskUsd` limit as hooks: once the worker's own conversation has
 * spent the limit, its tools are blocked and it is told to answer now
 * with what it has; the next request also carries every tool removed,
 * so that answer is final and without tools rather than another round
 * of blocked calls. Installed only on a general worker's extension, so
 * neither the root nor specialists are affected.
 */
const taskLimitHooks = () => {
	const taskUsd = config().worker?.limits?.taskUsd;
	if (taskUsd === undefined) return [];
	return [
		hook(ToolTask, {
			beforeTool: async (_call, api, context) => {
				const spent = await conversationSpend(api, api.conversationId, context);
				if (spent < taskUsd) return undefined;
				return {
					block: `This task has spent $${spent.toFixed(2)} of its $${taskUsd} budget, so no more tools run. Answer now with what you have, opening with "Status: partial".`,
				};
			},
		}),
		hook(GenerationTask, {
			beforeRequest: async ({ messages }, api, context) => {
				const spent = await conversationSpend(api, api.conversationId, context);
				if (spent < taskUsd) return undefined;
				const available = getCurrentTools(messages);
				if (available.length === 0) return undefined;
				return {
					messages: [
						...messages,
						{
							role: "system",
							content: `This task has spent $${spent.toFixed(2)} of its $${taskUsd} budget, so tools are no longer available. Answer now with what you have, opening with "Status: partial".`,
							toolsRemoved: available.map(({ name }) => ({ name })),
							timestamp: Date.now(),
						},
					],
				};
			},
		}),
	];
};

/**
 * A worker's own extension, with its codemode over `tools`; installed again,
 * with the local tools only, before resuming an interrupted general
 * conversation, until its run connects the servers again.
 */
export const createGeneralRunExtension = (
	conversation: ConversationId,
	tools: readonly CodemodeTool[] = localTools,
) =>
	defineExtension({
		name: `${RUN_EXTENSION}${conversation}`,
		hooks: taskLimitHooks(),
		tools: [createCodemodeTool(tools)],
		sections: [
			section(
				"subagent-context",
				() =>
					"You are a general subagent working on a standalone task. " +
					"Open your answer with one line, `Status: done`, " +
					"`Status: partial` or `Status: failed`, then report. " +
					"You read the root assistant's long-term memory and skills, " +
					"but not its transcript; only the root writes skills. Return " +
					"a substantive text answer to your parent, not a user-facing " +
					"acknowledgement, reaction or NO_REPLY. File and working-copy " +
					"handles (XLSX, DOCX, PPTX) may not survive a process restart; report " +
					"missing sources explicitly. Return exported fileIds as " +
					"text, never bytes.",
			),
		],
	});

type JobInput = {
	agent: string;
	tasks: string[];
	/** Each task's kind, as the agent labels it (absent in older jobs). */
	intents?: string[];
	/** The worker model each general task picked, by name; `null` the default. */
	models?: (string | null)[];
	/** The root's turn that started it: its jobs report to the root together. */
	batch?: string;
};

type Part = {
	agent: string;
	tasks: string[];
	answers: string[];
	intents?: string[];
	/** Shown once in the report, e.g. the dayUsd default-model note. */
	note?: string;
};

// The root's jobs by the turn that started them, with each one's answers once
// it has them; the last to answer reports for all, so every task started in
// one turn comes back in one report.
const Batches = defineDoc<{
	batches: Record<string, Record<string, Part | null>>;
}>({
	kind: "subagent.batches",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ batches: {} }),
});

type JobState =
	| { phase: "start" }
	| {
			phase: "run";
			conversations: ConversationId[];
			/**
			 * The dispatcher's briefs and model picks, which replace the agent's;
			 * null for a task it left out.
			 */
			briefs?: (string | null)[];
			models?: (string | null)[];
			/** The day's worker spend reached `dayUsd`: tasks ran on the default model. */
			dayLimited?: boolean;
	  };

const completed = {
	status: "terminal",
	outcome: { status: "completed", result: null },
} as const;

const aborted = {
	status: "terminal",
	outcome: { status: "aborted" },
} as const;

const STOPPED = "(stopped before answering)";

/** The job's memo that its task `index` has answered. */
const answeredMemo = (index: number) => `answered:${index}`;

/** The ID the agent knows task `index` of job `job` by, as the log keeps it too. */
const taskIdOf = (job: TaskId, index: number) => `${job}:${index}`;

const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

const answerText = (message: AssistantMessage): string =>
	message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();

const taskTag = (agent: string, intent: string | undefined): string =>
	`<task agent="${agent}"${intent ? ` intent="${intent.replace(/"/g, "'")}"` : ""}>`;

// What the root hears once every job of a turn has answered.
const rootReport = (parts: readonly Part[]): string =>
	[
		"Every subagent you started has answered; they are done and gone. " +
			"The user has not seen their answers: reply to the user with what they asked for, from these answers, or NO_REPLY if they leave nothing worth telling.",
		...parts.flatMap(({ agent, tasks, answers, intents }) =>
			tasks.map(
				(task, index) =>
					`${taskTag(agent, intents?.[index])}\n${task}\n</task>\n<answer>\n${answers[index]}\n</answer>`,
			),
		),
		// At the end, so the note never pushes the answers out of the
		// first 400 characters the guard's transcript keeps of a report.
		...parts.flatMap(({ note }) => (note ? [note] : [])),
	].join("\n\n");

// The input that started the root's turn which made the tool call `taskId`:
// the newest of the root's inputs before the call's assistant message.
const turnOf = async (
	api: { taskId: TaskId; getTask: ToolExecutionApi["getTask"] },
	context: Context,
): Promise<string | undefined> => {
	const call = await api.getTask(api.taskId, context);
	const assistant = (call?.input as { assistant?: EntryId } | undefined)
		?.assistant;
	if (assistant === undefined) return undefined;
	// Imported late: the harness itself is built from these extensions.
	const { root } = await import("../agent/harness.ts");
	let cursor: Parameters<typeof root.entries>[2];
	do {
		const page = await root.entries(
			{ maxEntryId: assistant },
			100,
			cursor,
			context,
		);
		const input = page.items.find((entry) => entry.kind === "pi.user");
		if (input) return input.id.toString();
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
};

export const createSubagentExtension = ({
	registry,
	subagents,
	servers,
	tokens,
}: {
	/** Where each subagent's own MCP tools are installed while it runs. */
	registry: Registry;
	subagents: ReadonlyMap<string, SubagentConfig>;
	servers: ReadonlyMap<string, ServerConfig>;
	tokens: TokenStore;
}) => {
	// A worker's servers one by one: one that cannot be reached is left out
	// rather than failing the whole run.
	const connectWorkerServers = async (): Promise<Connection[]> => {
		const settled = await Promise.allSettled(
			[...workerPolicy].map(([server, allowed]) =>
				connectServers(new Map([[server, allowed]]), servers, tokens),
			),
		);
		return settled.flatMap((result, index) => {
			if (result.status === "fulfilled") return [result.value];
			console.error(
				`MCP ${[...workerPolicy.keys()][index]}: not connected for a worker:`,
				result.reason,
			);
			return [];
		});
	};

	const agentConfig = (name: string) => {
		if (name === "general") return general();
		const specialist = subagents.get(name);
		if (!specialist) throw new Error(`No subagent "${name}"`);
		return specialist;
	};

	// What the tasks of `task` did, for the log.
	const logged = async (
		task: { id: TaskId; input: JobInput },
		runtime: TaskRuntime<JobInput, JobState, null, object>,
		outcomes: readonly Omit<Job, "id" | "intent" | "agent" | "model">[],
		context: Context,
		models: readonly (string | null)[] | undefined = task.input.models,
	): Promise<void> => {
		const { agent, intents } = task.input;
		await runtime.commit(async (tx) => {
			logJobs(
				await tx.doc(Log, runtime.conversationId),
				outcomes.map((outcome, index) => ({
					id: taskIdOf(task.id, index),
					intent: intents?.[index] ?? "",
					agent,
					model: models?.[index] ?? "default",
					...outcome,
				})),
			);
			return undefined;
		}, context);
	};
	// The root hears a job's answers with those of the rest of its batch, once
	// the last of them answers; a retried phase reports once (the request id),
	// and not at all once its batch is gone.
	const reportToRoot = async (
		task: { id: TaskId; input: JobInput },
		runtime: TaskRuntime<JobInput, JobState, null, object>,
		part: Part,
		context: Context,
	): Promise<void> => {
		const { batch } = task.input;
		let parts: Part[] | undefined = batch === undefined ? [part] : undefined;
		let reported: string[] = [];
		if (batch !== undefined) {
			// A task's commit returns its next state; the parts come out aside.
			await runtime.commit(async (tx) => {
				const { batches } = await tx.doc(Batches, runtime.conversationId);
				const jobs = batches[batch];
				if (jobs === undefined) return undefined;
				// A retried phase or an abort keeps the answers already given.
				jobs[task.id] ??= part;
				const all = Object.values(jobs);
				if (all.every((job) => job !== null)) {
					parts = JSON.parse(JSON.stringify(all)) as Part[];
					reported = Object.keys(jobs);
				}
				return undefined;
			}, context);
		}
		if (parts === undefined) return;
		const agent = await runtime.conversation(runtime.conversationId, context);
		await agent?.submit(
			{
				type: "input",
				content: rootReport(parts),
				whenBusy: "followUp",
				requestId:
					batch === undefined
						? `subagent:${task.id}`
						: `subagent:${batch}:${task.id}`,
			},
			context,
		);
		if (batch !== undefined) {
			// A job started in the turn meanwhile stays, to report on its own.
			await runtime.commit(async (tx) => {
				const { batches } = await tx.doc(Batches, runtime.conversationId);
				const jobs = batches[batch];
				if (jobs === undefined) return undefined;
				for (const id of reported) delete jobs[id];
				if (Object.keys(jobs).length === 0) delete batches[batch];
				return undefined;
			}, context);
		}
	};

	// A job that cannot run answers every task with its failure, so that its
	// batch still reports.
	const fail = async (
		task: { id: TaskId; input: JobInput },
		runtime: TaskRuntime<JobInput, JobState, null, object>,
		error: unknown,
		context: Context,
		conversations?: readonly ConversationId[],
	): Promise<void> => {
		if (runtime.signal.aborted) throw error;
		const { agent, tasks, intents } = task.input;
		const answers = tasks.map(() => `(failed: ${errorMessage(error)})`);
		// What a conversation already spent stays in the log (for dayUsd)
		// even when the job fails before it could answer.
		const costs = await Promise.all(
			tasks.map(async (_task, index) => {
				const conversation = conversations?.[index];
				return conversation
					? conversationSpend(runtime, conversation, context).catch(() => 0)
					: 0;
			}),
		);
		await logged(
			task,
			runtime,
			tasks.map((_task, index) => ({
				at: Date.now(),
				status: "failed",
				cost: costs[index] ?? 0,
				seconds: 0,
				tools: [],
			})),
			context,
		);
		await reportToRoot(
			task,
			runtime,
			{ agent, tasks, answers, intents },
			context,
		);
		await runtime.commit(() => completed, context);
	};

	// General tasks go through the dispatcher, when there is one; a
	// failure leaves them as the agent wrote them.
	const dispatchedFor = async (
		task: { input: JobInput },
		runtime: TaskRuntime<JobInput, JobState, null, object>,
		context: Context,
	): Promise<Dispatched[] | undefined> => {
		if (task.input.agent !== "general") return undefined;
		try {
			// Imported late: the harness itself is built from these extensions.
			const { root } = await import("../agent/harness.ts");
			const dispatched = await dispatch(
				task.input.tasks.map((text, index) => ({
					intent: task.input.intents?.[index] ?? "",
					task: text,
					model: task.input.models?.[index] ?? null,
				})),
				root,
				runtime,
				context,
			);
			// An abort is no failure of the dispatcher: the phase stops, and runs
			// again with it, rather than commit the tasks unbriefed.
			runtime.signal.throwIfAborted();
			return dispatched;
		} catch (error) {
			if (runtime.signal.aborted) throw error;
			console.error("The dispatcher failed; the tasks run as asked:", error);
			return undefined;
		}
	};

	const JobTask = defineTask<JobInput, JobState, null>({
		name: "subagent.job",
		version: 1,

		initial: () => ({ phase: "start" }),

		phases: {
			start: async (task, runtime, context) => {
				let subagent: ReturnType<typeof agentConfig>;
				try {
					subagent = agentConfig(task.input.agent);
				} catch (error) {
					await fail(task, runtime, error, context);
					return;
				}

				const dispatched = await dispatchedFor(task, runtime, context);
				// A task the dispatcher left out keeps the agent's pick.
				const dispatchedPicks = dispatched?.map((answer, index) =>
					answer ? answer.model : (task.input.models?.[index] ?? null),
				);
				const picks = dispatchedPicks ?? task.input.models;
				// dayUsd: once the day's logged worker spend (in TIME_ZONE) reaches
				// the limit, general tasks run on the default model whatever was
				// picked. The dispatcher itself still ran above.
				const dayUsd = config().worker?.limits?.dayUsd;
				let dayLimited = false;
				let effectivePicks = picks;
				if (dayUsd !== undefined && task.input.agent === "general") {
					const log = await runtime.snapshot(
						Log,
						runtime.conversationId,
						context,
					);
					const midnight = fromWall(
						`${toWall(Date.now(), TIME_ZONE).slice(0, 10)} 00:00`,
						TIME_ZONE,
					);
					const spentToday = (log?.jobs ?? [])
						.filter((job) => job.at >= midnight)
						.reduce((sum, job) => sum + job.cost, 0);
					if (spentToday >= dayUsd) {
						dayLimited = true;
						effectivePicks = task.input.tasks.map(() => null);
					}
				}
				await runtime.commit(async (tx) => {
					const conversations: ConversationId[] = [];
					for (const [index] of task.input.tasks.entries()) {
						const { id } = await tx.createConversation({
							ownership: { kind: "task", taskId: task.id },
						});
						// One provider session for every subagent of a kind: their
						// prompts are alike, so they share the provider's cache.
						(await tx.doc(ProviderDoc, id)).sessionId =
							`subagent:${task.input.agent}`;
						await configure(tx, id, {
							...modelSettings(
								task.input.agent === "general"
									? general(effectivePicks?.[index]).model
									: subagent.model,
							),
							instructions: subagent.prompt,
							tools: null,
							extensions:
								task.input.agent === "general"
									? generalExtensions(registry)
									: [PromptFirstExtension],
						});
						conversations.push(id);
					}
					return {
						status: "running",
						checkpoint: {
							phase: "run",
							conversations,
							...(dispatched &&
								dispatchedPicks && {
									briefs: dispatched.map((answer) => answer?.brief ?? null),
									models: dayLimited ? effectivePicks : dispatchedPicks,
								}),
							...(!dispatched && dayLimited && { models: effectivePicks }),
							...(dayLimited && { dayLimited: true }),
						},
					};
				}, context);
			},

			run: async (task, runtime, context) => {
				let subagent: ReturnType<typeof agentConfig>;
				try {
					subagent = agentConfig(task.input.agent);
				} catch (error) {
					await fail(
						task,
						runtime,
						error,
						context,
						task.state.checkpoint.conversations,
					);
					return;
				}
				const specialist = subagents.get(task.input.agent);
				const { conversations, briefs } = task.state.checkpoint;
				const picks = task.state.checkpoint.models ?? task.input.models;

				// Every run opens its own connections, and a restart reconnects them.
				const answer = async (
					conversation: ConversationId,
					index: number,
				): Promise<{ text: string; cost: number; tools: string[] }> => {
					const asked = task.input.tasks[index] ?? "";
					const brief = briefs?.[index];
					// The agent's own words go along, so nothing it knew is lost.
					const prompt = brief
						? `${brief}\n\nThe task as the agent asked for it:\n<request>\n${asked}\n</request>`
						: asked;
					const connections: Connection[] = [];
					const run = { name: `${RUN_EXTENSION}${conversation}` };
					// The MCP tools its scripts call, for the log.
					const used = new Set<string>();
					const failed = async (reason: string) => ({
						text: `(failed: ${reason})`,
						// The ledger knows what the conversation spent even when
						// it ends in an error, so dayUsd does not miss it.
						cost: await conversationSpend(runtime, conversation, context).catch(
							() => 0,
						),
						tools: [...used],
					});
					try {
						if (specialist) {
							connections.push(
								await connectServers(specialist.policy, servers, tokens),
							);
							if (specialist.lightpanda) {
								connections.push(await connectLightpanda());
							}
						} else {
							connections.push(...(await connectWorkerServers()));
						}
						const tools = connections.flatMap(({ tools }) =>
							tools.map((tool) => ({
								...tool,
								execute: (...args: Parameters<typeof tool.execute>) => {
									used.add(tool.name);
									return tool.execute(...args);
								},
							})),
						);
						const extension = specialist
							? defineExtension({
									...run,
									tools: tools.length > 0 ? [createCodemodeTool(tools)] : [],
								})
							: createGeneralRunExtension(conversation, [
									...localTools,
									...tools,
								]);
						registry.install(extension);
						await runtime.commit(async (tx) => {
							await configure(tx, conversation, {
								...(specialist
									? {}
									: {
											...modelSettings(general(picks?.[index]).model),
											instructions: subagent.prompt,
										}),
								extensions: [
									...(specialist
										? [PromptFirstExtension]
										: generalExtensions(registry)),
									extension,
								],
							});
						}, context);

						const handle = await runtime.conversation(conversation, context);
						if (!handle) throw new Error("Its conversation is gone");
						const settled = await (
							await handle.submit(
								{
									type: "input",
									content: prompt,
									requestId: `subagent:${conversation}`,
								},
								context,
							)
						).wait(context);
						if (settled.status === "done") {
							// A message the agent sent meanwhile may have started another
							// run after this answer; the last answer is the one to report.
							await handle.waitForIdle(context);
						} else if (settled.reason !== "aborted") {
							return await failed(settled.reason);
						}
						// From now on its answer is taken: no message reaches it.
						await runtime.memo(answeredMemo(index), true, context);

						const { messages } = await runtime.context(conversation, context);
						const last = messages.at(-1);
						// A stopped run's partial answer is left out of the context, so a
						// stopped task, also in a run a message started after its first
						// answer, ends on another message.
						const stopped = last?.role !== "assistant";
						return {
							text: stopped ? STOPPED : answerText(last),
							// The ledger, as on the error path, so paid tools
							// count the same in both.
							cost: await conversationSpend(
								runtime,
								conversation,
								context,
							).catch(() => 0),
							tools: [...used],
						};
					} catch (error) {
						if (runtime.signal.aborted) throw error;
						return await failed(errorMessage(error));
					} finally {
						registry.uninstall(run);
						await Promise.allSettled(connections.map(({ close }) => close()));
					}
				};

				const started = Date.now();
				const outcomes = await Promise.all(
					conversations.map(async (conversation, index) => {
						const outcome = await answer(conversation, index);
						// Also when it failed before its conversation could answer.
						await runtime.memo(answeredMemo(index), true, context);
						return { ...outcome, seconds: (Date.now() - started) / 1000 };
					}),
				);
				const answers = outcomes.map(({ text }) => text);
				await logged(
					task,
					runtime,
					outcomes.map(({ text, cost, tools, seconds }) => ({
						at: Date.now(),
						status: statusOf(text),
						cost,
						seconds: Math.round(seconds),
						tools,
					})),
					context,
					picks,
				);

				const dayLimited = task.state.checkpoint.dayLimited ?? false;
				const dayUsd = config().worker?.limits?.dayUsd;
				const note =
					dayLimited && dayUsd !== undefined
						? `Note: today's general-worker spend has reached the dayUsd limit ($${dayUsd}), so this job ran on the default worker model.`
						: undefined;
				await reportToRoot(
					task,
					runtime,
					{
						agent: task.input.agent,
						tasks: task.input.tasks,
						answers,
						intents: task.input.intents,
						...(note && { note }),
					},
					context,
				);
				await runtime.commit(() => completed, context);
			},
		},

		abort: async (task, runtime, context) => {
			// Its batch must not wait for it forever; a job of its own just stops.
			if (task.input.batch !== undefined) {
				const { agent, tasks, intents } = task.input;
				const answers = tasks.map(() => STOPPED);
				await reportToRoot(
					task,
					runtime,
					{ agent, tasks, answers, intents },
					context,
				);
			}
			await runtime.commit(() => aborted, context);
		},
	});

	const names = ["general", ...subagents.keys()];
	const choices = [...workerModels.keys()];

	const subagentTool = defineTool({
		name: "subagent",
		replay: "safe",
		description:
			"Start subagents in the background, one per task, all at once: put " +
			"every task for them in one call. Their answers come to you by " +
			"themselves, together in one later message, once every one is done; " +
			"don't wait, check or schedule anything for them, and don't do their " +
			"tasks yourself meanwhile. Until a task answers, subagent_send gives " +
			"it more to go on and subagent_cancel stops it. A subagent knows " +
			"nothing of this conversation, so write each task to stand on its " +
			"own. Label each task with its intent, the kind of task it is " +
			"(e.g. calendar.read, mail.draft), the same label for the same kind. " +
			"The subagents:\n" +
			`- general: ${GENERAL_DESCRIPTION}\n` +
			[...subagents]
				.map(([name, { description }]) => `- ${name}: ${description}`)
				.join("\n") +
			(choices.length > 0
				? "\nA general task may pick its worker's model (model); without " +
					"one it runs on the default. Your retro shows how each did on " +
					"which intent. The models:\n" +
					[...workerModels]
						.map(([name, { description }]) => `- ${name}: ${description}`)
						.join("\n")
				: ""),
		parameters: Type.Object({
			agent: Type.Union(names.map((name) => Type.Literal(name))),
			tasks: Type.Array(
				Type.Object({
					intent: Type.String({
						description: "The kind of task, e.g. calendar.read.",
					}),
					task: Type.String({ description: "The task, standing on its own." }),
					...(choices.length > 0 && {
						model: Type.Optional(
							Type.Union(
								choices.map((name) => Type.Literal(name)),
								{ description: "A general task's worker model." },
							),
						),
					}),
				}),
				{
					minItems: 1,
					maxItems: MAX_TASKS,
					description: "One subagent each.",
				},
			),
		}),
		execute: async (args, api, context: Context) => {
			const { tasks } = args;
			const batch = await turnOf(api, context);
			const job = await api.commit(async (tx) => {
				const call = await tx.doc(CallDoc, api.taskId);
				if (call.job !== null) return call.job;
				call.job = await tx.createTask(
					JobTask,
					{
						agent: args.agent,
						tasks: tasks.map(({ task }) => task),
						intents: tasks.map(({ intent }) => intentOf(intent)),
						models: tasks.map(
							(task) =>
								("model" in task && typeof task.model === "string"
									? task.model
									: null) ?? null,
						),
						...(batch && { batch }),
					},
					{
						conversationId: api.conversationId,
						ownership: { kind: "conversation" },
						background: true,
					},
				);
				if (batch !== undefined) {
					const { batches } = await tx.doc(Batches, api.conversationId);
					batches[batch] = { ...batches[batch], [call.job]: null };
				}
				return call.job;
			}, context);
			return {
				content: [
					{
						type: "text",
						text:
							`Started ${tasks.length} "${args.agent}" subagent(s) in ` +
							`the background, as tasks ${tasks.map((_, index) => taskIdOf(job, index)).join(", ")}. ` +
							"Their answers will come to you by themselves; " +
							"end your turn: after a message from the user, tell them briefly " +
							"they are on it; after a scheduled prompt, answer NO_REPLY.",
					},
				],
			};
		},
	});

	return defineExtension({
		name: "subagent",
		tools: [subagentTool],
		tasks: [JobTask],
	});
};

type Found =
	| { status: "unknown" }
	| { status: "answered" }
	| { status: "starting" }
	| { status: "running"; conversation: ConversationId };

// Task `id` of a job the calling conversation started. It is running once
// its conversation works on it, and answered once its job has taken the answer.
const findTask = async (
	id: string,
	api: ToolExecutionApi,
	context: Context,
): Promise<Found> => {
	const match = /^(\d+):(\d+)$/.exec(id.trim());
	if (!match) return { status: "unknown" };
	const job = await api.getTask(Number(match[1]) as TaskId, context);
	const index = Number(match[2]);
	if (
		job?.kind !== "subagent.job" ||
		job.conversationId !== api.conversationId ||
		index >= (job.input as JobInput).tasks.length
	) {
		return { status: "unknown" };
	}
	if (job.state.status === "completing" || job.state.status === "terminal")
		return { status: "answered" };
	if (job.memos?.[answeredMemo(index)] !== undefined)
		return { status: "answered" };
	const checkpoint = job.state.checkpoint as JobState;
	const conversation =
		checkpoint.phase === "run" ? checkpoint.conversations[index] : undefined;
	if (conversation === undefined) return { status: "starting" };
	const live = await api.snapshot(LiveDoc, conversation, context);
	return live?.run === undefined
		? { status: "starting" }
		: { status: "running", conversation };
};

const text = (value: string, isError = false) => ({
	content: [{ type: "text" as const, text: value }],
	isError,
});

const notRunning = (id: string, found: Exclude<Found, { status: "running" }>) =>
	text(
		{
			unknown: `No subagent task "${id}" of yours; the subagent tool's result names them.`,
			answered: `Task ${id} has already answered; its answer comes to you by itself.`,
			starting: `Task ${id} is still starting; try again in a moment.`,
		}[found.status],
		true,
	);

const TASK = Type.String({
	description: "The task's ID, e.g. 12:0, as the subagent tool named it.",
});

const sendTool = defineTool({
	name: "subagent_send",
	replay: "unsafe",
	description:
		"Tell a subagent task still running something more: a correction, an " +
		"answer it needs, a change of plan. It reads it before its next step " +
		"and answers as usual, with this in mind.",
	parameters: Type.Object({
		task: TASK,
		message: Type.String({
			description: "Standing on its own: it knows only its task.",
		}),
	}),
	execute: async ({ task, message }, api, context) => {
		const found = await findTask(task, api, context);
		if (found.status !== "running") return notRunning(task, found);
		const handle = await api.conversation(found.conversation, context);
		if (!handle) return notRunning(task, { status: "answered" });
		await handle.submit(
			{
				type: "input",
				content: `A message from the agent that gave you this task:\n${message}`,
				whenBusy: "steer",
				requestId: `subagent-send:${api.taskId}`,
			},
			context,
		);
		return text(`Sent to task ${task}.`);
	},
});

const cancelTool = defineTool({
	name: "subagent_cancel",
	replay: "safe",
	description:
		"Stop a subagent task still running. Its report comes with the rest of " +
		"its turn's, this one marked stopped.",
	parameters: Type.Object({ task: TASK }),
	execute: async ({ task }, api, context) => {
		const found = await findTask(task, api, context);
		if (found.status !== "running") return notRunning(task, found);
		const handle = await api.conversation(found.conversation, context);
		if (!handle) return notRunning(task, { status: "answered" });
		await handle.abort(context);
		return text(`Task ${task} stopped.`);
	},
});

/**
 * The agent's own control of the subagents it started; a worker waits for
 * its own, so it has none.
 */
export const SubagentControlExtension = defineExtension({
	name: "subagent-control",
	tools: [sendTool, cancelTool],
});
