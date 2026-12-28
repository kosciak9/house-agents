import { Bot, HttpError } from "grammy";

import { config } from "../config.ts";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
	throw new Error("TELEGRAM_BOT_TOKEN is required");
}

// The bot serves exactly one chat; messages from any other chat are ignored.
export const chatId = config().telegram.chatId;

export const environment = config().telegram.environment ?? "prod";

export const bot = new Bot(token, { client: { environment } });

// A failed request's error quotes its URL, which holds the token, and these
// errors end up in the log.
bot.api.config.use(async (prev, method, payload, signal) => {
	try {
		return await prev(method, payload, signal);
	} catch (error) {
		if (error instanceof HttpError && error.error instanceof Error) {
			const cause = error.error;
			cause.message = cause.message.replaceAll(token, "<token>");
			cause.stack = cause.stack?.replaceAll(token, "<token>");
		}
		throw error;
	}
});
