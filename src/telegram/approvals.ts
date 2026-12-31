import { randomUUID } from "node:crypto";

import {
	type CallbackQueryContext,
	type Context,
	InlineKeyboard,
} from "grammy";

import {
	type ApprovalOutcome,
	type ApprovalRequest,
	setApprovalAsker,
} from "../mcp/approval.ts";
import { redactSecrets } from "../secrets/store.ts";
import { bot, chatId } from "./bot.ts";

// An MCP call the config gates waits here for the owner's tap in the chat:
// the prompt names the server, the tool and the arguments of exactly this
// call, and the two buttons answer it. Several requests can be open at
// once; each settles once (tap, 15-minute timeout, abort, or asking
// fails), and its message is then edited to the outcome without buttons.
// A tap on a request from before a restart finds no open entry and only
// answers that it expired — nothing runs.

const TIMEOUT_MS = 15 * 60_000;
// Telegram's text limit is 4096 characters; stay well under it.
const MAX_TEXT = 4000;

/** Opens every prompt, so a tap on one from before a restart is known. */
const PROMPT_PREFIX = "🔐 Zgoda na wywołanie narzędzia";

const OUTCOME_TEXT: Record<ApprovalOutcome, string> = {
	approved: "✅ Zatwierdzono.",
	rejected: "❌ Odrzucono — niczego nie wykonano.",
	timeout: "⏰ Minęło 15 minut bez odpowiedzi — niczego nie wykonano.",
	aborted: "Przerwano — niczego nie wykonano.",
	unavailable: "Nie udało się zapytać właściciela — niczego nie wykonano.",
	too_large:
		"Argumentów nie da się pokazać w całości właścicielowi — niczego nie wykonano.",
};

type Pending = {
	promptId: number | undefined;
	settled: ApprovalOutcome | undefined;
	settle: (outcome: ApprovalOutcome) => void;
};

const pending = new Map<string, Pending>();

const fullPrompt = (request: ApprovalRequest): string => {
	const args = JSON.stringify(request.args, null, 2) ?? "{}";
	return (
		`${PROMPT_PREFIX}\nSerwer: ${request.server}\nNarzędzie: ${request.tool}\nArgumenty:\n` +
		args
	);
};

// What the owner sees: the full arguments, with stored secrets replaced
// by markers — and a note saying so when any were. Callers gate on the
// unredacted length first: a call whose arguments do not fit in full is
// never offered for approval.
const promptText = (request: ApprovalRequest): string => {
	const full = fullPrompt(request);
	const shown = redactSecrets(full);
	return shown === full
		? shown
		: `${shown}\n\n(Wartości sekretów zastąpiono markerami [REDACTED:\u2026].)`;
};

const outcomeText = (
	request: ApprovalRequest,
	outcome: ApprovalOutcome,
): string =>
	`${PROMPT_PREFIX} — ${request.server}/${request.tool}\n\n${OUTCOME_TEXT[outcome]}`;

const editOutcome = async (
	request: ApprovalRequest,
	promptId: number,
	outcome: ApprovalOutcome,
): Promise<void> => {
	try {
		await bot.api.editMessageText(
			chatId,
			promptId,
			outcomeText(request, outcome),
			{
				reply_markup: { inline_keyboard: [] },
			},
		);
	} catch (error) {
		console.error("Editing an approval outcome failed:", error);
	}
};

const askApprovalInChat = ({
	server,
	tool,
	args,
	signal,
}: ApprovalRequest): Promise<ApprovalOutcome> =>
	new Promise((resolve) => {
		if (signal?.aborted) {
			resolve("aborted");
			return;
		}
		if (fullPrompt({ server, tool, args }).length > MAX_TEXT) {
			resolve("too_large");
			return;
		}
		const id = randomUUID().replaceAll("-", "");
		const request: ApprovalRequest = { server, tool, args, signal };
		let timer: NodeJS.Timeout | undefined;
		const entry: Pending = {
			promptId: undefined,
			settled: undefined,
			settle: (outcome) => {
				if (entry.settled !== undefined) return;
				entry.settled = outcome;
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				pending.delete(id);
				resolve(outcome);
				if (entry.promptId !== undefined) {
					void editOutcome(request, entry.promptId, outcome);
				}
			},
		};
		const abort = (): void => entry.settle("aborted");
		signal?.addEventListener("abort", abort, { once: true });
		timer = setTimeout(() => entry.settle("timeout"), TIMEOUT_MS);
		timer.unref();
		pending.set(id, entry);
		void (async () => {
			try {
				const keyboard = new InlineKeyboard()
					.text("✅ Zatwierdź", `approval:${id}:approve`)
					.text("❌ Odrzuć", `approval:${id}:reject`);
				const sent = await bot.api.sendMessage(chatId, promptText(request), {
					link_preview_options: { is_disabled: true },
					reply_markup: keyboard,
				});
				entry.promptId = sent.message_id;
				if (entry.settled !== undefined) {
					await editOutcome(request, sent.message_id, entry.settled);
				}
			} catch (error) {
				console.error(
					`Asking for approval of ${server}/${tool} failed:`,
					error,
				);
				entry.settle("unavailable");
			}
		})();
	});

setApprovalAsker(askApprovalInChat);

/** Taps: settle the open request, or answer that it already expired. */
export const handleApprovalCallback = async (
	ctx: CallbackQueryContext<Context>,
): Promise<void> => {
	const match = /^approval:([0-9a-f]+):(approve|reject)$/.exec(
		ctx.callbackQuery.data ?? "",
	);
	if (!match) return;
	const entry = pending.get(match[1] as string);
	if (!entry) {
		// Already settled or from before a restart: say only that it is
		// no longer active — it may have been approved a moment earlier.
		try {
			await ctx.answerCallbackQuery({
				text: "Ta prośba o zgodę nie jest już aktywna.",
				show_alert: true,
			});
		} catch (error) {
			console.error("Answering an expired approval tap failed:", error);
		}
		return;
	}
	// Settle first, so the tool call runs on the tap even if answering
	// the callback query itself fails.
	entry.settle(match[2] === "approve" ? "approved" : "rejected");
	try {
		await ctx.answerCallbackQuery();
	} catch (error) {
		console.error("Answering an approval tap failed:", error);
	}
};
