// Contract: what the agent hears from the chat besides single messages.
// A message reaches it at once, and what is sent while it answers reaches it
// as one input after that answer; a
// reply comes with the message it answers; a reaction starts no turn, but the
// next message tells it which emoji landed on which of its messages. The scripted model (`e2e/scripted-model.ts`)
// repeats what it was given, so this tests the adapter, not a model's
// judgement.
// A script asks for a secret: the chat asks the user, whose next message is
// its value; it reaches the script, the model sees it redacted, and the
// request and the value leave the chat. It is kept across a restart, while a
// request the restart ended leaves the chat; a replaced value stays
// redacted. /secrets lists the names, /secret_forget forgets one, /cancel
// refuses a request.
// Runs its own bot processes on an empty session.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Client } from "tdl";

import { type RunningBot, startBot } from "./bot.ts";
import { codemode, SCRIPTED_MODEL, say, script } from "./scripted-model.ts";
import {
	botUsername,
	connectTestUser,
	expectNoBotMessage,
	newestBotMessage,
	reactInBotChat,
	recentMessages,
	replyToBot,
	sendAndWaitForReply,
	sendToBot,
	waitForBotMessage,
} from "./telegram/client.ts";

const MINUTE = 60_000;

// Unique per run, so a message from an earlier run never satisfies this one.
const runId = Date.now().toString(36).toUpperCase();
const second = `SECOND-${runId}`;
const ok = `OK-${runId}`;
// JSON and the chat must carry it unchanged; a slash makes it no command.
const secret = `/sekret "${runId}" żółw`;

const directory = mkdtempSync(path.join(tmpdir(), "e2e-chat-"));
// Returns the secret and its length, so the reply shows both.
const getSecret = script(
	codemode(
		'const { value } = await tools.secret_get({ name: "E2E_SECRET", reason: "do testu" }); return { value, length: value.length };',
	),
	say("{{result}}"),
);
const redacted = `{"value":"[REDACTED:E2E_SECRET]","length":${secret.length}}`;

// Deletions reach the user's client a moment after the bot's next message.
const expectGone = async (pattern: RegExp): Promise<void> => {
	const deadline = Date.now() + 10_000;
	let texts = "";
	do {
		texts = (await recentMessages(client, bot)).join("\n");
		if (!pattern.test(texts)) return;
		await new Promise((resolve) => setTimeout(resolve, 500));
	} while (Date.now() < deadline);
	assert.doesNotMatch(texts, pattern);
};

let runningBot: RunningBot | undefined;
let client: Client;
let bot: string;

before(async () => {
	runningBot = await startBot({ stateDir: directory, model: SCRIPTED_MODEL });
	client = await connectTestUser();
	bot = botUsername();
});

after(async () => {
	await client?.close();
	await runningBot?.stop();
	rmSync(directory, { recursive: true, force: true });
});

test("chat: batched messages, replies, reactions and secrets", {
	timeout: 4 * MINUTE,
}, async (t) => {
	await t.test("hears what came while it answered as one", async () => {
		const first = `FIRST-${runId}`;
		const answered = waitForBotMessage(client, bot, {
			matches: (text) => text === first,
			timeoutMs: MINUTE,
		});
		const repeated = waitForBotMessage(client, bot, {
			matches: (text) => text === second,
			timeoutMs: MINUTE,
		});
		// It answers the first at once, and slowly, so the next two come meanwhile.
		await sendToBot(
			client,
			bot,
			script(
				// Code mode has no timers: it keeps busy.
				codemode("const end = Date.now() + 4000; while (Date.now() < end) {}"),
				say(first),
			),
		);
		// Apart, the script would be answered before the second came, with
		// nothing to repeat.
		await sendToBot(client, bot, script(say("{{match:SECOND-\\w+}}")));
		await sendToBot(client, bot, second);
		await answered;
		assert.equal(await repeated, second);
	});

	await t.test("hears which message a reply answers", async () => {
		await sendAndWaitForReply(
			client,
			bot,
			script(
				say(ok),
				say('{{match:replies to your message: "[^"]*"}}'),
				say('{{match:reacted with \\S+ to your message: "[^"]*"}}'),
			),
			{ matches: (text) => text === ok },
		);
		const { id } = await newestBotMessage(client, bot);
		const reply = waitForBotMessage(client, bot, { timeoutMs: MINUTE });
		await replyToBot(client, bot, id, "Co tu napisałeś?");
		assert.equal(await reply, `replies to your message: "${ok}"`);
	});

	await t.test("hears a reaction with the next message", async () => {
		const { id } = await newestBotMessage(client, bot);
		// The newest is the answer to the reply; the one before it says OK.
		await reactInBotChat(client, bot, id, "🔥");
		// Past the debounce: a turn it started would have answered by then.
		await expectNoBotMessage(client, bot, { durationMs: 6_000 });
		assert.match(
			await sendAndWaitForReply(client, bot, "A teraz?", { timeoutMs: MINUTE }),
			/^reacted with 🔥 to your message: "replies to/,
		);
	});

	await t.test(
		"an answer Telegram refuses does not stop later ones",
		async () => {
			// Telegram refuses a rich message this long (RICH_MESSAGE_TEXT_TOO_LONG).
			await sendAndWaitForReply(
				client,
				bot,
				script(codemode('return "x".repeat(40000);'), say("{{result}}")),
				{ matches: (text) => /Nie udało się wysłać odpowiedzi/.test(text) },
			);
			const after = `AFTER-${runId}`;
			assert.equal(
				await sendAndWaitForReply(client, bot, script(say(after)), {
					matches: (text) => text === after,
				}),
				after,
			);
		},
	);

	await t.test("asks for a secret past the agent", async () => {
		const asked = waitForBotMessage(client, bot, {
			matches: (text) => text.startsWith("🔑"),
			timeoutMs: MINUTE,
		});
		const answered = waitForBotMessage(client, bot, {
			matches: (text) => text.includes("REDACTED"),
			timeoutMs: MINUTE,
		});
		await sendToBot(client, bot, getSecret);
		assert.match(await asked, /E2E_SECRET: do testu/);
		await sendToBot(client, bot, secret);
		assert.equal(await answered, redacted);
	});

	await t.test("the request and the value leave the chat", async () => {
		await expectGone(/🔑|\/sekret/);
		assert.match(
			(await recentMessages(client, bot)).join("\n"),
			/Zapisano sekret E2E_SECRET/,
		);
	});

	await t.test("keeps the secret across a restart, not a request", async () => {
		await sendAndWaitForReply(
			client,
			bot,
			script(
				codemode(
					'await tools.secret_get({ name: "E2E_OTHER", reason: "do testu" });',
				),
			),
			{ matches: (text) => text.startsWith("🔑") },
		);
		// The bot keeps the open request once Telegram has confirmed it.
		const recorded = path.join(directory, "secret-request.json");
		while (!existsSync(recorded)) {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		await runningBot?.stop();
		runningBot = await startBot({ stateDir: directory, model: SCRIPTED_MODEL });
		await expectGone(/🔑/);
		assert.equal(
			await sendAndWaitForReply(client, bot, getSecret, { timeoutMs: MINUTE }),
			redacted,
		);
		assert.match(
			await sendAndWaitForReply(client, bot, "/secrets"),
			/^E2E_SECRET$/m,
		);
	});

	await t.test("a replaced value stays redacted", async () => {
		const answered = waitForBotMessage(client, bot, {
			matches: (text) => text.includes("REDACTED"),
			timeoutMs: MINUTE,
		});
		await sendAndWaitForReply(
			client,
			bot,
			script(
				codemode(
					'const { value } = await tools.secret_get({ name: "E2E_SECRET", reason: "x" }); await tools.secret_get({ name: "E2E_SECRET", reason: "nowy", replace: true }); return value;',
				),
				say("{{result}}"),
			),
			{ matches: (text) => text.startsWith("🔑") },
		);
		await sendToBot(client, bot, `NEW-${runId}`);
		assert.equal(await answered, '"[REDACTED:E2E_SECRET]"');
	});
	await t.test("/secret_forget forgets it; /cancel refuses", async () => {
		assert.match(
			await sendAndWaitForReply(client, bot, "/secret_forget E2E_SECRET"),
			/Zapomniano sekret E2E_SECRET/,
		);
		const failed = waitForBotMessage(client, bot, {
			matches: (text) => text.includes("refused"),
			timeoutMs: MINUTE,
		});
		await sendAndWaitForReply(client, bot, getSecret, {
			matches: (text) => text.startsWith("🔑"),
		});
		assert.match(
			await sendAndWaitForReply(client, bot, "/cancel"),
			/Odmówiono sekretu E2E_SECRET/,
		);
		assert.match(await failed, /The user refused to give E2E_SECRET/);
		await expectGone(/🔑/);
	});
});
