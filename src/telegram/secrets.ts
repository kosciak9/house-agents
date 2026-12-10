import { readFileSync, rmSync, writeFileSync } from "node:fs";

import type { CodemodeTool } from "@earendil-works/pi-codemode";
import type { CommandContext, Context, Filter, NextFunction } from "grammy";
import { Type } from "typebox";

import { localTool } from "../codemode/local-tool.ts";
import { stateFile } from "../config.ts";
import {
	forgetSecret,
	getSecret,
	SECRET_NAME,
	secretNames,
	setSecret,
} from "../secrets/store.ts";
import { bot, chatId } from "./bot.ts";

// A codemode script asks for a secret (`secret_get`); the user gives it in the
// chat, past the agent: while a request is open, the next text message is its
// value. It never reaches the conversation, and the request and the value
// leave the chat once it is stored. One request is open at a time, the others
// wait for it; /cancel refuses it. `/secrets` lists the stored names and
// `/secret_forget <name>` forgets one.

export const FORGET_COMMAND = "secret_forget";

const ANSWER_TIMEOUT_MS = 10 * 60_000;

// Opens every request, so that an answer to one from before a restart is
// recognized.
const PROMPT_PREFIX = "🔑 Agent prosi o sekret";

type SecretRequest = {
	name: string;
	reason: string;
	/** The message that asks for it, once it is sent. */
	promptId: number | undefined;
	/** Starts the time the user has to answer, once it is asked. */
	startTimer: () => void;
	settle: (error?: Error) => void;
};

// The first is the open request; the others wait for it.
const queue: SecretRequest[] = [];

// The open request's prompt, kept until it ends: a restart ends it, and the
// next start deletes it from the chat (`deleteEndedRequest`), so no answer
// to it is sent as an ordinary message.
const openPromptFile = stateFile("secret-request.json");

const readOpenPrompt = (): unknown => {
	try {
		return JSON.parse(readFileSync(openPromptFile, "utf8"));
	} catch {
		return undefined;
	}
};

// Only once the prompt is gone from the chat, and only this one.
const forgetOpenPrompt = (messageId: number): void => {
	if (readOpenPrompt() === messageId) rmSync(openPromptFile, { force: true });
};

// Read before anything can ask anew: a resumed run may ask for a secret
// before the chat starts.
const endedPromptId = readOpenPrompt();

/** Deletes the prompt of a request the last process left open. */
export const deleteEndedRequest = async (): Promise<void> => {
	if (typeof endedPromptId === "number") await deletePrompt(endedPromptId);
};

const deletePrompt = (messageId: number): Promise<unknown> =>
	bot.api
		.deleteMessage(chatId, messageId)
		.then(() => forgetOpenPrompt(messageId))
		.catch((error) =>
			console.error("Deleting a secret request failed:", error),
		);

const prompt = async (request: SecretRequest): Promise<void> => {
	try {
		const sent = await bot.api.sendMessage(
			chatId,
			`${PROMPT_PREFIX} ${request.name}: ${request.reason}\n\n` +
				"Wyślij jego wartość w następnej wiadomości. Nie trafi do rozmowy " +
				"z agentem, a z czatu ją usunę. /cancel odmawia.",
			{
				link_preview_options: { is_disabled: true },
				reply_markup: {
					force_reply: true,
					input_field_placeholder: request.name,
				},
			},
		);
		// Ended while it was being sent: an answer to it would reach the agent.
		if (queue[0] !== request) {
			await deletePrompt(sent.message_id);
			return;
		}
		request.promptId = sent.message_id;
		writeFileSync(openPromptFile, JSON.stringify(sent.message_id), {
			mode: 0o600,
		});
		request.startTimer();
	} catch (error) {
		console.error(`Asking for the secret ${request.name} failed:`, error);
		end([request], {
			error: new Error(
				`Could not ask the user for ${request.name} in the chat`,
			),
		});
	}
};

/**
 * Ends `requests` and opens the next one. An open request that ends without
 * a value leaves the chat with `note`, so that an answer sent later is not
 * taken for an ordinary message.
 */
const end = (
	requests: SecretRequest[],
	outcome: { error?: undefined } | { error: Error; note?: string } = {},
): void => {
	const open = queue[0];
	for (const request of requests) {
		const index = queue.indexOf(request);
		if (index < 0) continue;
		queue.splice(index, 1);
		request.settle(outcome.error);
	}
	if (
		outcome.error &&
		open &&
		!queue.includes(open) &&
		open.promptId !== undefined
	) {
		void deletePrompt(open.promptId);
		if (outcome.note) {
			bot.api
				.sendMessage(chatId, outcome.note)
				.catch((error) => console.error("Sending a note failed:", error));
		}
	}
	const next = queue[0];
	if (next && next !== open) void prompt(next);
};

/** Resolves once the user has given `name`, which is then stored. */
const requestSecret = (
	name: string,
	reason: string,
	signal: AbortSignal,
): Promise<void> =>
	new Promise((resolve, reject) => {
		let timer: NodeJS.Timeout | undefined;
		const request: SecretRequest = {
			name,
			reason,
			promptId: undefined,
			startTimer: () => {
				timer = setTimeout(
					() =>
						end([request], {
							error: new Error(
								`The user did not give ${name} within 10 minutes`,
							),
							note: `Nie czekam już na sekret ${name}: minęło 10 minut.`,
						}),
					ANSWER_TIMEOUT_MS,
				);
			},
			settle: (error) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				if (error) reject(error);
				else resolve();
			},
		};
		const abort = () =>
			end([request], {
				error: new Error(`Asking for ${name} was aborted`),
				note: `Nie czekam już na sekret ${name}: agent przestał na niego czekać.`,
			});
		signal.addEventListener("abort", abort, { once: true });
		queue.push(request);
		if (queue.length === 1) void prompt(request);
	});
export const secretTools: readonly CodemodeTool[] = [
	{
		...localTool(
			"secret_get",
			"Get a secret (password, API key, token) by name, e.g. GITHUB_TOKEN, for this script only; the user is asked for it in the chat when it is not stored yet or `replace` is true. " +
				"Never ask the user to write a secret into the conversation: ask with this, giving the reason the user sees. " +
				"Use the value inside the script, e.g. in a tool's arguments; whatever the script outputs or returns shows it as [REDACTED:<name>]. " +
				"Stored secrets persist across restarts.",
			Type.Object(
				{
					name: Type.String({ pattern: SECRET_NAME, maxLength: 64 }),
					reason: Type.String({ minLength: 1, maxLength: 500 }),
					replace: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
			async ({ name, reason, replace }, { signal }) => {
				if (replace || getSecret(name) === undefined) {
					await requestSecret(name, reason, signal);
				}
				const value = getSecret(name);
				if (value === undefined) throw new Error(`${name} was forgotten`);
				return { value };
			},
		),
		outputSchema: {
			type: "object",
			properties: { value: { type: "string" } },
			required: ["value"],
		},
	},
];

/**
 * While a request is open, the next text message is its value; commands the
 * bot knows never get here. An answer to a request that ended, e.g. with a
 * restart, is deleted as well, and stored nowhere.
 */
export const takeSecretAnswer = async (
	ctx: Filter<Context, "message:text">,
	next: NextFunction,
): Promise<void> => {
	const request = queue[0];
	const replied = ctx.message.reply_to_message;
	const answersEnded =
		replied?.from?.id === bot.botInfo.id &&
		replied.text?.startsWith(PROMPT_PREFIX) &&
		replied.message_id !== request?.promptId;
	if (answersEnded) {
		await ctx.api
			.deleteMessages(chatId, [replied.message_id, ctx.message.message_id])
			.then(() => forgetOpenPrompt(replied.message_id))
			.catch((error) =>
				console.error("Deleting an ended secret request failed:", error),
			);
		await ctx.reply("Ta prośba o sekret już wygasła; niczego nie zapisano.");
		return;
	}
	const promptId = request?.promptId;
	if (promptId === undefined) {
		await next();
		return;
	}

	let stored = true;
	try {
		setSecret(request.name, ctx.message.text);
		// Every request for the same name waits for this value.
		end(queue.filter(({ name }) => name === request.name));
	} catch (error) {
		console.error(`Storing the secret ${request.name} failed:`, error);
		stored = false;
		end([request], { error: new Error(`Could not store ${request.name}`) });
	}
	await ctx.api
		.deleteMessages(chatId, [promptId, ctx.message.message_id])
		.then(() => forgetOpenPrompt(promptId))
		.catch((error) =>
			console.error("Deleting the secret's messages failed:", error),
		);
	await ctx.reply(
		stored
			? `Zapisano sekret ${request.name}.`
			: `Nie udało się zapisać sekretu ${request.name}.`,
	);
};

/** `/cancel` refuses the open request, or goes on to the next handler. */
export const cancelSecretRequest = async (
	ctx: CommandContext<Context>,
	next: NextFunction,
): Promise<void> => {
	const request = queue[0];
	if (!request) {
		await next();
		return;
	}
	end([request], {
		error: new Error(`The user refused to give ${request.name}`),
	});
	await ctx.reply(`Odmówiono sekretu ${request.name}.`);
};

/** `/secrets` lists the names of the stored secrets, never their values. */
export const handleSecretsCommand = async (
	ctx: CommandContext<Context>,
): Promise<void> => {
	const names = secretNames();
	await ctx.reply(
		names.length === 0
			? "Nie ma zapisanych sekretów."
			: [
					"Zapisane sekrety:",
					...names,
					"",
					`Zapomnij: /${FORGET_COMMAND} <nazwa>`,
				].join("\n"),
	);
};

/** `/secret_forget <name>` forgets a stored secret. */
export const handleForgetSecretCommand = async (
	ctx: CommandContext<Context>,
): Promise<void> => {
	const name = ctx.match.trim();
	await ctx.reply(
		forgetSecret(name)
			? `Zapomniano sekret ${name}.`
			: `Nie ma sekretu „${name}”. Zobacz /secrets.`,
	);
};
