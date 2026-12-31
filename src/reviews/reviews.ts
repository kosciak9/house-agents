import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { Cron } from "croner";

import { agentModels, SMALL_MODEL } from "../agent/models.ts";
import type { Retro, Reviews } from "../config.ts";
import {
	CLOSED_WINDOW,
	clipNote,
	DEFAULT_HEADING,
	DEFAULT_WAKE,
	inDay,
	MAX_NEW_PER_REVIEW,
	MAX_OPEN_MATTERS,
	type Matter,
	Matters,
	type MattersDoc,
	normalizeTitle,
	openLines,
	openMatters,
	registerLines,
	syncMatterWakesIn,
} from "../matters/matters.ts";
import { ask } from "../memory/llm.ts";
import { scheduledInput } from "../scheduler/scheduled.ts";
import { TIME_ZONE } from "../scheduler/schedules.ts";
import { momentOf } from "../scheduler/tools.ts";
import { toWall } from "../scheduler/wall.ts";
import { Scratchpad } from "../scratchpad/scratchpad.ts";
import { type Job, Log } from "../subagents/log.ts";

// At every review moment the harness wakes the agent with the review prompt.
// Before it, the guard reads the last day of the conversation, across
// compactions, the scratchpad and the register of matters, and answers with
// operations on the register; the prompt then carries the open matters from
// the register, whose wake-ups the register keeps. The nightly retro gives
// the agent the same day to learn from. Timers live in this process: a
// firing missed while it was down still runs within CATCH_UP, once (the
// request id), and is lost after.

const DAY = 24 * 60 * 60 * 1000;
const CATCH_UP = 30 * 60 * 1000;
// Each thing said, clipped, so that a day fits the guard's request.
const CLIP = 400;
const REPORT = /^Every (".+" )?subagent you started has answered/;

const textOf = (message: Message): string =>
	typeof message.content === "string"
		? message.content
		: message.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");

const clip = (text: string): string =>
	text.replace(/\s+/g, " ").trim().slice(0, CLIP);

// What was said: the user's and scheduled inputs and the agent's answers,
// not the sources' notes nor bookkeeping entries.
const SAID = new Set(["pi.user", "pi.assistant"]);

// A delegated task, or an older call's bare text.
const delegation = (task: unknown): string => {
	if (typeof task === "string") return task;
	const { intent, task: text } = (task ?? {}) as {
		intent?: unknown;
		task?: unknown;
	};
	return `${String(intent ?? "")}: ${String(text ?? "")}`;
};

// Who said what, one line each; tool calls other than delegations are left out.
const linesOf = (message: Message, timeZone: string): string[] => {
	const at = `[${toWall(message.timestamp, timeZone)}]`;
	if (message.role === "user") {
		const text = textOf(message);
		const who = text.startsWith("<scheduled>")
			? "scheduled"
			: REPORT.test(text)
				? "report"
				: "user";
		const body = text.replace(/<\/?scheduled>/g, "");
		return [`${at} ${who}: ${clip(body)}`];
	}
	if (message.role !== "assistant") return [];
	const said = clip(textOf(message));
	return [
		...message.content.flatMap((part) =>
			part.type === "toolCall" && part.name === "subagent"
				? [
						`${at} agent delegated: ${clip(
							[part.arguments.tasks ?? []]
								.flat()
								// A task, or an older call's bare text.
								.map(delegation)
								.join(" | "),
						)}`,
					]
				: [],
		),
		...(said && said !== "NO_REPLY" ? [`${at} agent: ${said}`] : []),
	];
};

/** The conversation since `since`, oldest first, whatever context it was in. */
export const transcript = async (
	conversation: Conversation,
	since: number,
	timeZone: string,
): Promise<string> => {
	const lines: string[][] = [];
	let cursor: Awaited<ReturnType<Conversation["entries"]>>["next"];
	for (;;) {
		const page = await conversation.entries(
			{},
			100,
			cursor,
			BACKGROUND_CONTEXT,
		);
		for (const entry of page.items) {
			if (!SAID.has(entry.kind)) continue;
			const messages = (entry.model ?? []).filter(
				(message) => message.timestamp >= since,
			);
			if (messages.length < (entry.model ?? []).length) {
				lines.push(messages.flatMap((m) => linesOf(m, timeZone)));
				return lines.reverse().flat().join("\n");
			}
			lines.push(messages.flatMap((m) => linesOf(m, timeZone)));
		}
		if (page.next === undefined) return lines.reverse().flat().join("\n");
		cursor = page.next;
	}
};

// The format appended to the guard prompt, as the dispatcher appends its own.
const operationsFormat = (timeZone: string): string =>
	"Answer with ONLY a JSON array of operations on the register of matters, one object per operation:\n" +
	'- open a new matter: {"op": "open", "title": "...", "note": "the last move", "at": "YYYY-MM-DD HH:MM"} (the time in ' +
	timeZone +
	")\n" +
	'- update an open matter: {"op": "update", "id": "m1", "note": "...", "at": "YYYY-MM-DD HH:MM"} with note and/or at\n' +
	'- close an open matter: {"op": "close", "id": "m1", "why": "..."}\n' +
	"Use the ids in <matters>. A closed matter is never reopened or changed; " +
	"a new matter duplicating a title already there is dropped. An empty array when nothing changed.";

const drop = (reason: string): void =>
	console.error(`The guard dropped a matter operation: ${reason}`);

// Its answer, checked as far as an array; each operation is checked on its own when applied.
const parseOperations = (text: string): unknown[] | undefined => {
	let value: unknown;
	try {
		value = JSON.parse(
			text.slice(text.indexOf("["), text.lastIndexOf("]") + 1),
		);
	} catch {
		return undefined;
	}
	return Array.isArray(value) ? value : undefined;
};

// Applies the guard's operations to the current register, inside the commit that
// writes it: the register may have changed while its model call ran. Code, not
// the prompt, keeps a closed matter untouched and a duplicate title out.
const applyOperations = (
	doc: MattersDoc,
	ops: readonly unknown[],
	now: number,
	timeZone: string,
	snapshot: readonly Matter[],
): void => {
	const text = (value: unknown): string | undefined =>
		typeof value === "string" ? value : undefined;
	// The time as parsed, before the day clamp; a new or changed time must
	// already be in the future before it is clamped into the day.
	const atOf = (value: unknown): number => {
		const wall = text(value);
		return wall === undefined ? Number.NaN : momentOf(wall, timeZone);
	};
	// Which matters an update or close may touch, worked out once, before any
	// operation is applied: open in the snapshot the guard saw and unchanged
	// in the current register since. The register may have moved while its
	// call ran, and an id created meanwhile (by the agent, or by an earlier
	// open here) was never in the snapshot. Computing it once lets a second
	// operation on the same matter (update the note, then close) apply even
	// though the first changed its changedAt.
	const eligible = new Set(
		snapshot
			.filter((seen) => seen.status === "open")
			.filter(
				(seen) =>
					doc.matters.find((matter) => matter.id === seen.id)?.changedAt ===
					seen.changedAt,
			)
			.map((seen) => seen.id),
	);
	let opened = 0;
	for (const raw of ops) {
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			drop("not an operation object");
			continue;
		}
		const operation = raw as Record<string, unknown>;
		if (operation.op === "open") {
			const title = text(operation.title)?.trim();
			const note = operation.note === undefined ? "" : text(operation.note);
			const parsed = atOf(operation.at);
			if (!title || note === undefined || Number.isNaN(parsed)) {
				drop("an open needs a title, a note and a time");
				continue;
			}
			if (parsed <= now) {
				drop("an open has no future time");
				continue;
			}
			const at = inDay(parsed, timeZone);
			if (opened >= MAX_NEW_PER_REVIEW) {
				drop(`more than ${MAX_NEW_PER_REVIEW} new matters in one review`);
				continue;
			}
			const normalized = normalizeTitle(title);
			const duplicate = doc.matters.some(
				(matter) =>
					normalizeTitle(matter.title) === normalized &&
					(matter.status === "open" || matter.closedAt >= now - CLOSED_WINDOW),
			);
			if (duplicate) {
				drop(`a matter titled "${title}" is already there`);
				continue;
			}
			if (openMatters(doc.matters).length >= MAX_OPEN_MATTERS) {
				drop(`the register already has ${MAX_OPEN_MATTERS} open matters`);
				continue;
			}
			doc.matters.push({
				id: `m${doc.next}`,
				title: clipNote(title),
				note: clipNote(note),
				openedAt: now,
				changedAt: now,
				by: "guard",
				status: "open",
				at,
			});
			doc.next += 1;
			opened += 1;
		} else if (operation.op === "update") {
			const id = text(operation.id);
			const index =
				id === undefined
					? -1
					: doc.matters.findIndex((matter) => matter.id === id);
			const matter = index < 0 ? undefined : doc.matters[index];
			if (!id || !matter) {
				drop("an update names no known matter");
				continue;
			}
			if (matter.status === "closed") {
				drop(`${id} is closed and stays closed`);
				continue;
			}
			if (!eligible.has(id)) {
				drop(`${id} changed since the guard saw it`);
				continue;
			}
			const hasNote = "note" in operation;
			const note = hasNote ? text(operation.note) : undefined;
			const hasAt = "at" in operation;
			const parsed = hasAt ? atOf(operation.at) : undefined;
			// Repeating the matter's current time (same minute) is no change:
			// keep it as the user chose it, instead of clamping it into the day.
			const repeats =
				hasAt &&
				parsed !== undefined &&
				!Number.isNaN(parsed) &&
				Math.floor(parsed / 60_000) === Math.floor(matter.at / 60_000);
			if (
				(!hasNote && !hasAt) ||
				(hasNote && note === undefined) ||
				(hasAt &&
					(parsed === undefined ||
						Number.isNaN(parsed) ||
						(!repeats && parsed <= now)))
			) {
				drop(`an update of ${id} needs a note and/or a future time`);
				continue;
			}
			const at =
				hasAt && !repeats && parsed !== undefined
					? inDay(parsed, timeZone)
					: undefined;
			doc.matters[index] = {
				...matter,
				...(hasNote && note !== undefined && { note: clipNote(note) }),
				...(at !== undefined && { at }),
				changedAt: now,
			};
		} else if (operation.op === "close") {
			const id = text(operation.id);
			const why = text(operation.why)?.trim();
			const index =
				id === undefined
					? -1
					: doc.matters.findIndex((matter) => matter.id === id);
			const matter = index < 0 ? undefined : doc.matters[index];
			if (!id || !matter || !why) {
				drop("a close needs a known matter and why");
				continue;
			}
			if (matter.status === "closed") {
				drop(`${id} is already closed`);
				continue;
			}
			if (!eligible.has(id)) {
				drop(`${id} changed since the guard saw it`);
				continue;
			}
			doc.matters[index] = {
				id: matter.id,
				title: matter.title,
				note: matter.note,
				openedAt: matter.openedAt,
				changedAt: now,
				by: matter.by,
				status: "closed",
				closedAt: now,
				why: clipNote(why),
			};
		} else {
			drop(`unknown operation ${JSON.stringify(operation.op)}`);
		}
	}
};

// The register as it stands, with its wake-ups kept.
const syncRegister = async (
	conversation: Conversation,
	wake: string,
): Promise<Matter[]> =>
	conversation.commit(async (tx) => {
		const doc = await syncMatterWakesIn(tx, conversation.id, wake);
		return doc.matters.map((matter) => ({ ...matter }));
	}, BACKGROUND_CONTEXT);

// The matters after the guard's operations, applied to the current register.
const guardMatters = async (
	conversation: Conversation,
	guard: NonNullable<Reviews["guard"]>,
	timeZone: string,
): Promise<Matter[]> => {
	const wake = guard.wake ?? DEFAULT_WAKE;
	const now = Date.now();
	const lines = await transcript(conversation, now - DAY, timeZone);
	const before = await conversation.commit(async (tx) => {
		const register = await tx.doc(Matters, conversation.id);
		const pad = (await tx.doc(Scratchpad, conversation.id)).text;
		return { matters: register.matters.map((matter) => ({ ...matter })), pad };
	}, BACKGROUND_CONTEXT);
	const answer = await ask(agentModels, guard.model ?? SMALL_MODEL, {
		system: `${guard.prompt}\n\n${operationsFormat(timeZone)}`,
		prompt:
			"Now: " +
			toWall(now, timeZone) +
			" (" +
			timeZone +
			")\n" +
			"<conversation>\n" +
			(lines || "(empty)") +
			"\n</conversation>\n\n" +
			"<scratchpad>\n" +
			(before.pad || "(empty)") +
			"\n</scratchpad>\n\n" +
			"<matters>\n" +
			(registerLines(before.matters, now, timeZone).join("\n") || "(none)") +
			"\n</matters>",
	});
	if (!answer.ok) {
		console.error("The guard failed:", answer.error);
		return syncRegister(conversation, wake);
	}
	const ops = parseOperations(answer.text);
	if (ops === undefined) {
		console.error(
			"The guard's answer did not parse as operations; the register is unchanged",
		);
		return syncRegister(conversation, wake);
	}
	return conversation.commit(async (tx) => {
		const doc = await tx.doc(Matters, conversation.id);
		applyOperations(doc, ops, Date.now(), timeZone, before.matters);
		// A parsed answer replaces the guard's old wake-ups; before this
		// they may still fire as before.
		await syncMatterWakesIn(tx, conversation.id, wake, true);
		return doc.matters.map((matter) => ({ ...matter }));
	}, BACKGROUND_CONTEXT);
};

const review = async (
	conversation: Conversation,
	reviews: Reviews,
	timeZone: string,
	scheduledFor: number,
): Promise<void> => {
	let prompt = reviews.prompt;
	const { guard } = reviews;
	const wake = guard?.wake ?? DEFAULT_WAKE;
	let matters: Matter[] | undefined;
	try {
		matters = guard
			? await guardMatters(conversation, guard, timeZone)
			: await syncRegister(conversation, wake);
	} catch (error) {
		console.error("The guard failed:", error);
		try {
			matters = await syncRegister(conversation, wake);
		} catch {
			matters = undefined;
		}
	}
	const open = openLines(matters ?? [], Date.now(), timeZone);
	if (open.length > 0) {
		prompt += `\n\n${guard?.heading ?? DEFAULT_HEADING}\n${open.join("\n")}`;
	}
	await conversation.submit(
		{
			type: "input",
			content: scheduledInput(prompt),
			whenBusy: "followUp",
			requestId: `review:${scheduledFor}`,
		},
		BACKGROUND_CONTEXT,
	);
};

// Runs `fire` at every firing of `cron`, and once at start for a firing
// missed within `CATCH_UP`.
const startRoutine = (
	name: string,
	{ cron, timeZone }: { cron: string; timeZone?: string },
	fire: (scheduledFor: number) => Promise<void>,
): void => {
	const run = (scheduledFor: number) =>
		fire(scheduledFor).catch((error) =>
			console.error(`The ${name} failed:`, error),
		);
	const schedule = new Cron(cron, { timezone: timeZone, unref: true });
	const missed = schedule.nextRun(new Date(Date.now() - CATCH_UP))?.getTime();
	if (missed !== undefined && missed <= Date.now()) void run(missed);
	schedule.schedule((self: Cron) => {
		void run(self.currentRun()?.getTime() ?? Date.now());
	});
};

const zoneOf = (timeZone: string | undefined): string => timeZone ?? TIME_ZONE;

/** Wakes `conversation` for a review at every firing of `reviews.cron`. */
export const startReviews = (
	conversation: Conversation,
	reviews: Reviews,
): void => {
	const model = reviews.guard?.model;
	if (model && !agentModels.getModel(model.provider, model.modelId)) {
		throw new Error(
			`config.reviews.guard.model ${model.provider}/${model.modelId} is unknown`,
		);
	}
	startRoutine("review", reviews, (scheduledFor) =>
		review(conversation, reviews, zoneOf(reviews.timeZone), scheduledFor),
	);
};

// One line per task of the day, for the retro to learn which model fits
// which kind of task.
const jobLine = (job: Job, timeZone: string): string =>
	[
		`[${toWall(job.at, timeZone)}] ${job.intent || "(no intent)"}`,
		job.agent === "general" ? job.model : job.agent,
		job.status ?? "no status",
		`$${job.cost.toFixed(4)}`,
		`${job.seconds}s`,
		job.tools.length > 0 ? job.tools.join(", ") : "no MCP tools",
	].join(" | ");

/**
 * Gives `conversation` its last day for a retro at every firing of
 * `retro.cron`: what was said, in <day>, and the tasks its subagents did, in
 * <jobs>.
 */
export const startRetro = (conversation: Conversation, retro: Retro): void =>
	startRoutine("retro", retro, async (scheduledFor) => {
		const since = Date.now() - DAY;
		const timeZone = zoneOf(retro.timeZone);
		const lines = await transcript(conversation, since, timeZone);
		const jobs = await conversation.commit(
			async (tx) =>
				(await tx.doc(Log, conversation.id)).jobs
					.filter((job) => job.at >= since)
					.map((job) => jobLine(job, timeZone)),
			BACKGROUND_CONTEXT,
		);
		const day = lines || "(empty)";
		const done = jobs.join("\n") || "(none)";
		await conversation.submit(
			{
				type: "input",
				content: scheduledInput(
					`${retro.prompt}\n\n<day>\n${day}\n</day>\n\n<jobs>\n` +
						"The tasks your subagents did: when | intent | model | status | cost | time | MCP tools.\n" +
						`${done}\n</jobs>`,
				),
				whenBusy: "followUp",
				requestId: `retro:${scheduledFor}`,
			},
			BACKGROUND_CONTEXT,
		);
	});
