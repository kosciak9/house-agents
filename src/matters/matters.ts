import { Type } from "@earendil-works/pi-ai";
import {
	defineDoc,
	defineExtension,
	defineTool,
	section,
	type Tx,
} from "@earendil-works/pi-durable";

import { config } from "../config.ts";
import { formatTime, TIME_ZONE } from "../scheduler/schedules.ts";
import { momentOf } from "../scheduler/tools.ts";
import { keepWakesIn, type Wake } from "../scheduler/wakes.ts";
import { fromWall, toWall } from "../scheduler/wall.ts";

// The register of open matters: one authoritative document instead of the
// guard re-deriving a list from the transcript. A matter is open with a time
// to come back to it, or closed with when and why; closed matters are not
// raised again unless the user brings them back (only the agent, with
// reopen: true, can reopen one). Every open matter with a future time has
// exactly one wake-up, under the "matters" origin, keyed by its id.

export const MATTERS_ORIGIN = "matters";
// Wake-ups of the guard's old origin, cleared only once a guard answer has
// been applied, so they may still fire until then.
export const GUARD_ORIGIN = "guard";

export const DEFAULT_WAKE = "Back to this open matter:";
export const DEFAULT_HEADING = "Open matters:";

const DAY = 24 * 60 * 60 * 1000;
// How long a closed matter is kept in view, so it is not resurrected.
export const CLOSED_WINDOW = 30 * DAY;
export const MAX_RECENT_CLOSED = 20;
// The guard's bounds.
export const MAX_OPEN_MATTERS = 30;
export const MAX_NEW_PER_REVIEW = 5;

const NOTE_LIMIT = 300;
// The guard's times stay in the day.
const MORNING = "08:00";
const NIGHT_HOUR = 22;

export type MatterBy = "agent" | "guard";

type MatterBase = {
	id: string;
	title: string;
	note: string;
	openedAt: number;
	changedAt: number;
	by: MatterBy;
};

export type Matter =
	| (MatterBase & { status: "open"; at: number })
	| (MatterBase & { status: "closed"; closedAt: number; why: string });

export type MattersDoc = { next: number; matters: Matter[] };

export const Matters = defineDoc<MattersDoc>({
	kind: "matters",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ next: 1, matters: [] }),
});

/** The last move on a matter, clipped so the register stays readable. */
export const clipNote = (text: string): string =>
	text.replace(/\s+/g, " ").trim().slice(0, NOTE_LIMIT).trim();

/** A title as the guard's duplicate check compares it. */
export const normalizeTitle = (title: string): string =>
	title
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

export const openMatters = (matters: readonly Matter[]): Matter[] =>
	matters
		.filter((matter) => matter.status === "open")
		.sort((a, b) => {
			const openA = a as Extract<Matter, { status: "open" }>;
			const openB = b as Extract<Matter, { status: "open" }>;
			return (
				openA.at - openB.at || Number(a.id.slice(1)) - Number(b.id.slice(1))
			);
		});

export const recentClosed = (
	matters: readonly Matter[],
	now: number,
): Matter[] =>
	matters
		.filter(
			(matter) =>
				matter.status === "closed" && matter.closedAt >= now - CLOSED_WINDOW,
		)
		.sort((a, b) => {
			const closedA = a as Extract<Matter, { status: "closed" }>;
			const closedB = b as Extract<Matter, { status: "closed" }>;
			return closedB.closedAt - closedA.closedAt;
		})
		.slice(0, MAX_RECENT_CLOSED);

/** An at kept in the day, as the guard's times always were. */
export const inDay = (at: number, timeZone: string): number => {
	const day = toWall(at, timeZone).slice(0, 10);
	const hour = Number(toWall(at, timeZone).slice(11, 13));
	if (hour >= NIGHT_HOUR) {
		return fromWall(
			`${toWall(at + DAY, timeZone).slice(0, 10)} ${MORNING}`,
			timeZone,
		);
	}
	if (toWall(at, timeZone).slice(11) < MORNING) {
		return fromWall(`${day} ${MORNING}`, timeZone);
	}
	return at;
};

/**
 * One wake-up per open matter, at its time. A matter whose wake-up has
 * fired stays open (and overdue) until the agent sets a new time or closes
 * it; keepWakesIn does not recreate a past wake-up, but keeps one not yet
 * delivered.
 */
export const wakesOf = (matters: readonly Matter[], wake: string): Wake[] =>
	openMatters(matters).map((matter) => {
		const open = matter as Extract<Matter, { status: "open" }>;
		return {
			key: open.id,
			at: open.at,
			prompt:
				wake +
				" " +
				open.id +
				": " +
				open.title +
				(open.note ? `\n${open.note}` : ""),
		};
	});

/** Keeps the matter wake-ups inside tx; clears the guard's old ones only when asked. */
export const syncMatterWakesIn = async (
	tx: Tx,
	conversationId: Parameters<typeof keepWakesIn>[1],
	wake: string,
	clearGuard = false,
): Promise<MattersDoc> => {
	const doc = await tx.doc(Matters, conversationId);
	await keepWakesIn(
		tx,
		conversationId,
		MATTERS_ORIGIN,
		wakesOf(doc.matters, wake),
	);
	if (clearGuard) {
		await keepWakesIn(tx, conversationId, GUARD_ORIGIN, []);
	}
	return doc;
};

/** The prompt that opens a matter's wake-up; a default without a guard. */
export const wakePrefix = (): string =>
	config().reviews?.guard?.wake ?? DEFAULT_WAKE;

const openLine = (matter: Matter, now: number, timeZone: string): string => {
	if (matter.status !== "open") return "";
	const overdue = matter.at <= now ? " \u00b7 overdue" : "";
	return (
		"- " +
		matter.id +
		" \u00b7 " +
		toWall(matter.at, timeZone) +
		overdue +
		" \u00b7 " +
		matter.title +
		(matter.note ? ` \u2014 ${matter.note}` : "")
	);
};

const closedLine = (matter: Matter, timeZone: string): string => {
	if (matter.status !== "closed") return "";
	return (
		"- " +
		matter.id +
		" \u00b7 closed " +
		toWall(matter.closedAt, timeZone) +
		" \u00b7 " +
		matter.title +
		(matter.why ? ` \u2014 ${matter.why}` : "")
	);
};

/** The open matters, nearest first, overdue ones marked. */
export const openLines = (
	matters: readonly Matter[],
	now: number,
	timeZone: string,
): string[] =>
	openMatters(matters).map((matter) => openLine(matter, now, timeZone));

/** Open matters and the recently closed, one line each, for a prompt. */
export const registerLines = (
	matters: readonly Matter[],
	now: number,
	timeZone: string,
): string[] => [
	...openLines(matters, now, timeZone),
	...recentClosed(matters, now).map((matter) => closedLine(matter, timeZone)),
];

const reply = (text: string) => ({
	content: [{ type: "text" as const, text }],
});

export const matterSetTool = defineTool({
	name: "matter_set",
	description:
		"Record a matter to come back to, or update one by id (m1, m2, \u2026). " +
		"Record a matter whenever you promise to come back to something or the " +
		"user puts something off: at is required and must be in the future, so " +
		"a promise without a time to come back is refused. The matter gets a " +
		"wake-up at its time; changing the time moves it. Close it with " +
		"matter_close as soon as the user settles or dismisses it. A closed " +
		"matter is not raised again unless the user brings it back: updating " +
		"one needs reopen: true, only for then. Open and recently closed " +
		"matters are listed in your prompt; the scratchpad is for loose notes, " +
		"a matter is what you owe a return to.",
	parameters: Type.Object({
		id: Type.Optional(
			Type.String({ description: "An existing matter to update, e.g. m3." }),
		),
		title: Type.Optional(
			Type.String({
				description: "The matter in a few words. Required for a new matter.",
			}),
		),
		note: Type.Optional(
			Type.String({
				description: "The last move on it, in a sentence or two.",
			}),
		),
		at: Type.String({
			description:
				"Required, in the future: a " +
				TIME_ZONE +
				" wall time (YYYY-MM-DD HH:MM) or a delay from now (+20s, +15m, +2h, +1d).",
		}),
		reopen: Type.Optional(
			Type.Boolean({
				description:
					"Only when the user brought a closed matter back: reopen it instead of refusing.",
			}),
		),
	}),
	execute: async (args, api, context) => {
		const fireAt = momentOf(args.at);
		if (Number.isNaN(fireAt)) {
			return reply(
				"Not saved: give at as YYYY-MM-DD HH:MM in " +
					TIME_ZONE +
					", or a delay such as +2h.",
			);
		}
		if (fireAt <= Date.now()) {
			return reply(
				"Not saved: " +
					args.at +
					" has passed; it is " +
					formatTime(Date.now()) +
					" now. A matter needs a future time to come back to.",
			);
		}
		if (args.title !== undefined && !args.title.trim()) {
			return reply("Not saved: the title is empty.");
		}
		const now = Date.now();
		const outcome = await api.commit(async (tx) => {
			const doc = await tx.doc(Matters, api.conversationId);
			const wake = wakePrefix();
			if (args.id !== undefined) {
				const index = doc.matters.findIndex((matter) => matter.id === args.id);
				if (index < 0) return { status: "unknown" as const };
				const matter = doc.matters[index] as Matter;
				if (matter.status === "closed" && !args.reopen) {
					return { status: "closed" as const, matter: { ...matter } };
				}
				const updated: Matter =
					matter.status === "closed"
						? {
								id: matter.id,
								title: args.title?.trim() || matter.title,
								note:
									args.note !== undefined ? clipNote(args.note) : matter.note,
								openedAt: matter.openedAt,
								changedAt: now,
								by: matter.by,
								status: "open",
								at: fireAt,
							}
						: {
								...matter,
								title: args.title?.trim() || matter.title,
								...(args.note !== undefined && { note: clipNote(args.note) }),
								at: fireAt,
								changedAt: now,
							};
				doc.matters[index] = updated;
				await syncMatterWakesIn(tx, api.conversationId, wake);
				return { status: "saved" as const, matter: { ...updated } };
			}
			if (!args.title?.trim()) return { status: "title" as const };
			const normalized = normalizeTitle(args.title);
			const existing = doc.matters.find(
				(matter) =>
					normalizeTitle(matter.title) === normalized &&
					(matter.status === "open" || matter.closedAt >= now - CLOSED_WINDOW),
			);
			if (existing) {
				return {
					status: "duplicate" as const,
					matter: { ...existing },
				};
			}
			const matter: Matter = {
				id: `m${doc.next}`,
				title: args.title.trim(),
				note: clipNote(args.note ?? ""),
				openedAt: now,
				changedAt: now,
				by: "agent",
				status: "open",
				at: fireAt,
			};
			doc.next += 1;
			doc.matters.push(matter);
			await syncMatterWakesIn(tx, api.conversationId, wake);
			return { status: "saved" as const, matter: { ...matter } };
		}, context);
		if (outcome.status === "unknown") {
			return reply(
				'Not saved: no matter "' +
					args.id +
					'". Your prompt lists the open matters by id.',
			);
		}
		if (outcome.status === "closed") {
			return reply(
				"Not saved: " +
					args.id +
					" is closed and stays closed unless the user brought it back (reopen: true is only for then).",
			);
		}
		if (outcome.status === "title") {
			return reply("Not saved: a new matter needs a title.");
		}
		if (outcome.status === "duplicate") {
			const existing = outcome.matter;
			return reply(
				'Not saved: a matter titled "' +
					args.title +
					'" already exists as ' +
					existing.id +
					" (" +
					existing.status +
					"). Update it by id" +
					(existing.status === "closed"
						? ", with reopen: true only if the user brought it back"
						: "") +
					", instead of creating it again.",
			);
		}
		const matter = outcome.matter;
		const at = matter.status === "open" ? matter.at : now;
		return reply(
			"Matter " +
				matter.id +
				" saved: " +
				matter.title +
				" \u2014 back at " +
				formatTime(at) +
				" (" +
				TIME_ZONE +
				").",
		);
	},
});

export const matterCloseTool = defineTool({
	name: "matter_close",
	description:
		"Close a matter by id, with the reason, as soon as the user settles or " +
		"dismisses it. Its wake-up is cancelled, and a closed matter is not " +
		"raised again unless the user brings it back.",
	parameters: Type.Object({
		id: Type.String({ description: "The matter's id, e.g. m3." }),
		reason: Type.String({ description: "Why it is closed, in a few words." }),
	}),
	execute: async (args, api, context) => {
		if (!args.reason.trim()) {
			return reply("Not closed: give the reason it is closed.");
		}
		const now = Date.now();
		const outcome = await api.commit(async (tx) => {
			const doc = await tx.doc(Matters, api.conversationId);
			const index = doc.matters.findIndex((matter) => matter.id === args.id);
			if (index < 0) return { status: "unknown" as const };
			const matter = doc.matters[index] as Matter;
			if (matter.status === "closed") {
				return { status: "closed" as const, matter: { ...matter } };
			}
			const closed: Matter = {
				id: matter.id,
				title: matter.title,
				note: matter.note,
				openedAt: matter.openedAt,
				changedAt: now,
				by: matter.by,
				status: "closed",
				closedAt: now,
				why: clipNote(args.reason),
			};
			doc.matters[index] = closed;
			await syncMatterWakesIn(tx, api.conversationId, wakePrefix());
			return { status: "saved" as const, matter: { ...closed } };
		}, context);
		if (outcome.status === "unknown") {
			return reply(
				'Not closed: no matter "' +
					args.id +
					'". Your prompt lists the open matters by id.',
			);
		}
		if (outcome.status === "closed") {
			return reply(`Matter ${args.id} is already closed.`);
		}
		return reply(
			"Matter " +
				outcome.matter.id +
				" closed: " +
				outcome.matter.title +
				". It will not be raised again unless the user brings it back.",
		);
	},
});

export const MattersExtension = defineExtension({
	name: "matters",
	sections: [
		section("matters", async (input, context) => {
			const doc = await input.read.snapshot(
				Matters,
				input.conversationId,
				context,
			);
			const now = Date.now();
			const open = doc ? openLines(doc.matters, now, TIME_ZONE) : [];
			const closed = doc
				? recentClosed(doc.matters, now).map((matter) =>
						closedLine(matter, TIME_ZONE),
					)
				: [];
			const lines = [
				"Your open matters, nearest first (keep them current with matter_set and matter_close):",
				...(open.length > 0 ? open : ["- (none)"]),
				...(closed.length > 0
					? [
							"Recently closed \u2014 a closed matter is not raised again unless the user brings it back:",
							...closed,
						]
					: []),
			];
			return lines.join("\n");
		}),
	],
	tools: [matterSetTool, matterCloseTool],
});
