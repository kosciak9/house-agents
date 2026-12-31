import { type ModelSwitch, onModelSwitch } from "../agent/fallback.ts";
import { config, type Model } from "../config.ts";
import { bot, chatId } from "./bot.ts";

const MAX_ERROR_LENGTH = 300;

const modelName = (model: Model): string =>
	`${model.provider}/${model.modelId}`;

const switchText = (change: ModelSwitch): string => {
	if (change.to === "model")
		return `${modelName(change.model)} znów odpowiada.`;
	const own =
		change.model.provider === config().model.provider &&
		change.model.modelId === config().model.modelId;
	const via = own
		? `Odpowiadam przez ${modelName(change.fallback)}.`
		: `Zadania na modelu ${modelName(change.model)} wykonuje teraz ${modelName(change.fallback)}.`;
	return `⚠️ ${modelName(change.model)} nie odpowiada: ${change.error.slice(0, MAX_ERROR_LENGTH)}\n${via}`;
};

/** Tells the chat when the agent turns to its fallback model, and back. */
export const announceModelSwitches = (): void =>
	onModelSwitch((change) => {
		bot.api.sendMessage(chatId, switchText(change)).catch((error) => {
			console.error("Telegram error:", error);
		});
	});
