import type { CommandMiddleware, Context } from "grammy";

import { harness, root } from "../agent/harness.ts";
import type { Mcp } from "../mcp/start.ts";
import { handleApprovalCallback } from "./approvals.ts";
import { bot, chatId, environment } from "./bot.ts";
import {
	createDiagnosticsCommand,
	handleDiagnosticsMemoryCallback,
} from "./diagnostics.ts";
import { announceModelSwitches } from "./fallback.ts";
import {
	handleCompactCommand,
	handleDocumentMessage,
	handlePhotoMessage,
	handleReaction,
	handleTextMessage,
	handleVoiceMessage,
} from "./inbound.ts";
import {
	handleCancelCommand,
	handleLoginCommand,
	handleLogoutCommand,
	takeLoginAnswer,
} from "./login.ts";
import {
	cancelMcpLogin,
	createLoginAnswer,
	createLoginCommand,
	createLogoutCommand,
	createMcpCommand,
	LOGIN_COMMAND,
	LOGOUT_COMMAND,
} from "./mcp.ts";
import { forwardAssistantMessages } from "./outbound.ts";
import {
	cancelSecretRequest,
	deleteEndedRequest,
	FORGET_COMMAND,
	handleForgetSecretCommand,
	handleSecretsCommand,
	takeSecretAnswer,
} from "./secrets.ts";

/**
 * Sends every answer of the conversation to the chat, a word whenever the
 * agent turns to its fallback model or back.
 */
export const forwardToTelegram = (): Promise<void> => {
	announceModelSwitches();
	return forwardAssistantMessages(harness, root.id);
};

/** Starts taking messages from the chat. */
export const startTelegram = async ({ mcp }: { mcp: Mcp }): Promise<void> => {
	const chat = bot.filter((ctx) => ctx.chat?.id === chatId);
	// Commands are for the bot itself; they never reach the agent. The chat's
	// command menu lists them as they are here.
	const commands: {
		command: string;
		description: string;
		handlers: CommandMiddleware<Context>[];
	}[] = [
		{
			command: "compact",
			description: "Skompaktuj rozmowę: zapisz ją w pamięci, zacznij od nowa",
			handlers: [handleCompactCommand],
		},
		{
			command: "login",
			description: "Zaloguj się do dostawcy modeli",
			handlers: [handleLoginCommand],
		},
		{
			command: "logout",
			description: "Wyloguj się z dostawcy modeli",
			handlers: [handleLogoutCommand],
		},
		{
			command: "mcp",
			description: "Serwery MCP i ich narzędzia",
			handlers: [createMcpCommand(mcp)],
		},
		{
			command: LOGIN_COMMAND,
			description: "Zaloguj się do serwera MCP",
			handlers: [createLoginCommand(mcp)],
		},
		{
			command: LOGOUT_COMMAND,
			description: "Wyloguj się z serwera MCP",
			handlers: [createLogoutCommand(mcp)],
		},
		{
			command: "secrets",
			description: "Sekrety, które agent ma zapisane",
			handlers: [handleSecretsCommand],
		},
		{
			command: FORGET_COMMAND,
			description: "Zapomnij sekret",
			handlers: [handleForgetSecretCommand],
		},
		{
			command: "cancel",
			description: "Odmów sekretu albo przerwij trwające logowanie",
			handlers: [cancelSecretRequest, cancelMcpLogin, handleCancelCommand],
		},
		{
			command: "diagnostics",
			description: "Zużycie, bieżąca sesja, pamięć, skille i narzędzia agenta",
			handlers: [createDiagnosticsCommand(mcp)],
		},
	];
	for (const { command, handlers } of commands) {
		chat.command(command, ...handlers);
	}
	chat.callbackQuery(/^diagnostics-memory:/, handleDiagnosticsMemoryCallback);
	chat.callbackQuery(/^approval:/, handleApprovalCallback);
	// Only the menu: Telegram keeps the last one, and the bot neither waits for it
	// nor fails without it.
	void bot.api
		.setMyCommands(
			commands.map(({ command, description }) => ({ command, description })),
			{ scope: { type: "chat", chat_id: chatId } },
		)
		.catch((error) => console.error("Setting the command menu failed:", error));
	chat.on(
		"message:text",
		takeSecretAnswer,
		createLoginAnswer(mcp),
		takeLoginAnswer,
		handleTextMessage,
	);
	chat.on("message:photo", handlePhotoMessage);
	chat.on("message:voice", handleVoiceMessage);
	chat.on("message:document", handleDocumentMessage);
	chat.on("message_reaction", handleReaction);
	// Only the cause: the context it comes with holds the bot's token.
	bot.catch(({ error, ctx }) => {
		console.error(`Telegram error in update ${ctx.update.update_id}:`, error);
	});

	await deleteEndedRequest();
	await bot.start({
		// In the test environment, messages sent while no bot was running belong
		// to an earlier test and must not leak into the next one.
		drop_pending_updates: environment === "test",
		// Telegram sends reactions only to a bot that asks for them.
		allowed_updates: ["message", "callback_query", "message_reaction"],
		// E2E waits for this line to know the bot is ready.
		onStart: (me) => console.log(`Bot @${me.username} started`),
	});
};
