// Contract: one conversation, as the user lives it. The agent is who its
// prompt says; it hears voice messages (photos: `e2e/photo.test.ts`). While
// it works the chat shows "typing…" and a draft listing its tool calls; a
// message that needs no words back gets an emoji reaction instead. A
// full process restart keeps the conversation and its pending wake-ups: one
// that fell due while the bot was down reaches the chat once it is back.
// It comes back on a model that fails, xAI's, which E2E never logs in to:
// the chat hears so, and the fallback model answers in its place from then
// on. Commands answer at once, even while the agent works on a message. The
// chat's menu offers /compact, which says when it starts and when it is done;
// the lines of memory the session leaves are merged in the background, without
// a word to the chat. After it ends the conversation and starts a new context, the agent still knows what it was
// told, down to details its memory has no room for. A skill it is taught
// names the conversation it came from: this one, then its session of memory;
// the prompt does not list it, yet a new context finds it when it is needed.
// Runs its own bot processes on one session that outlives each of them; the
// steps build on each other, so they run as one chain.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Client } from "tdl";

import { DEFAULT_PROMPT, type RunningBot, startBot } from "./bot.ts";
import {
	FAILING_MODEL,
	SCRIPTED_MODEL,
	script,
	call as scriptCall,
	say as scriptSay,
} from "./scripted-model.ts";
import {
	botCommands,
	botUsername,
	connectTestUser,
	recentMessages,
	sendAndWaitForReaction,
	sendAndWaitForReply,
	sendToBot,
	sendVoiceAndWaitForReply,
	waitForBotMessage,
	watchBotActivity,
} from "./telegram/client.ts";

const MINUTE = 60_000;
const WAKEUP_DELAY_SECONDS = 20;
const PROMPT = `Masz na imię Zefiryn. ${DEFAULT_PROMPT}`;

// Unique per run, so a message from an earlier run never satisfies this one.
const runId = Date.now().toString(36).toUpperCase();
const token = `WAKEUP-${runId}`;
const cat = `Fik${runId.slice(-4)}`;
const isTick = (text: string) =>
	new RegExp(`^[\\s"'\`*.!]*${token}[\\s"'\`*.!]*$`).test(text);
const isNotTick = (text: string) => !isTick(text);

// Too long for the one line a conversation is remembered by.
const ITEMS = [
	"skucie płytek",
	"wywóz gruzu",
	"wylewka",
	"hydroizolacja",
	"hydraulika",
	"elektryka",
	"gładzie",
	"malowanie sufitu",
	"montaż brodzika",
	"montaż wanny",
	"montaż umywalki",
	"montaż WC",
	"stelaż podtynkowy",
	"kładzenie płytek",
	"fugowanie",
	"silikonowanie",
	"listwy",
	"drzwi",
	"wentylacja",
	"sprzątanie",
];
const quote = ITEMS.map(
	(item) => [item, 100 + Math.floor(Math.random() * 3900)] as const,
);
const [asked, askedPrice] = quote[14];

// "Jaka jest stolica Francji? Odpowiedz jednym słowem po polsku.", spoken by
// espeak-ng and encoded as a Telegram voice note (mono OGG Opus).
const VOICE_FILE = path.resolve("e2e/fixtures/question.ogg");

const directory = mkdtempSync(path.join(tmpdir(), "e2e-conversation-"));

let runningBot: RunningBot | undefined;
let client: Client;
let bot: string;
let initialUsage = 0;

const usedTokens = (text: string): number => {
	const match = /Razem: ([\d\s]+) tokenów/.exec(text);
	assert.ok(match, `Missing token total in: ${text}`);
	return Number(match[1].replace(/\s/g, ""));
};

const say = (text: string) =>
	sendAndWaitForReply(client, bot, text, {
		matches: isNotTick,
		timeoutMs: 2 * MINUTE,
	});

// The memory writes and merges its lines in the background, at a cost.
const settledMemory = async (): Promise<string> => {
	for (let attempt = 0; attempt < 60; attempt++) {
		const memory = await say("/diagnostics memory");
		if (!memory.includes("Oczekuje na")) return memory;
		await new Promise((resolve) => setTimeout(resolve, 2000));
	}
	assert.fail("The memory did not settle within two minutes");
};

before(async () => {
	runningBot = await startBot({ stateDir: directory, prompt: PROMPT });
	client = await connectTestUser();
	bot = botUsername();
});

after(async () => {
	await client?.close();
	await runningBot?.stop();
	rmSync(directory, { recursive: true, force: true });
});

test("conversation: persona, voice, restart, fallback and compaction", {
	timeout: 12 * MINUTE,
}, async (t) => {
	await t.test("introduces itself by its prompt's name", async () => {
		assert.match(
			await say("Jak masz na imię? Odpowiedz jednym słowem."),
			/Zefiryn/i,
		);
	});

	await t.test(
		"diagnostics report tokens and estimated USD without calling the model",
		async () => {
			const usage = await say("/diagnostics usage");
			for (const label of [
				"Input:",
				"Output:",
				"Cache read:",
				"Cache write:",
				"Koszt szacunkowy (USD): $",
			])
				assert.ok(usage.includes(label), `Missing ${label}`);
			initialUsage = usedTokens(usage);
			assert.ok(initialUsage > 0);
			assert.match(usage, /Koszt szacunkowy \(USD\): \$(?!0\.000000)\d+\.\d+/);
			const current = await say("/diagnostics current");
			assert.equal(
				current.split("\n").slice(1).join("\n"),
				usage.split("\n").slice(1).join("\n"),
			);
			assert.match(await say("/diagnostics memory"), /Pamięć jest pusta/);
			assert.equal(await say("/diagnostics usage"), usage);
		},
	);

	await t.test("answers what a voice message says", async () => {
		const reply = await sendVoiceAndWaitForReply(client, bot, VOICE_FILE, {
			matches: isNotTick,
			timeoutMs: 2 * MINUTE,
		});
		assert.match(reply, /pary/i);
	});

	await t.test("hears a fact and schedules a wake-up, progress", async () => {
		const activity = await watchBotActivity(client, bot);
		await say(
			`Mam nowego kota, wabi się ${cat}. ` +
				`Ustaw też pobudkę za ${WAKEUP_DELAY_SECONDS} sekund z promptem: ` +
				`"Odpowiedz dokładnie tekstem: ${token}". Potwierdź jednym zdaniem.`,
		);
		// While it works the chat sees "typing…", and its tool calls in a draft.
		assert.deepEqual(activity.stop(), { typing: true, drafts: true });
	});

	await t.test("stays down past the wake-up's due time", async () => {
		await runningBot?.stop();
		runningBot = undefined;
		await new Promise((resolve) =>
			setTimeout(resolve, (WAKEUP_DELAY_SECONDS + 10) * 1000),
		);
	});

	await t.test(
		"delivers the missed wake-up after restart, on the fallback",
		async () => {
			const ticked = waitForBotMessage(client, bot, {
				matches: isTick,
				timeoutMs: 2 * MINUTE,
			});
			const warned = waitForBotMessage(client, bot, {
				matches: (text) => /xai\/grok-4\.7.*gpt-6-luna/is.test(text),
				timeoutMs: 2 * MINUTE,
			});
			runningBot = await startBot({
				stateDir: directory,
				prompt: PROMPT,
				model: { provider: "xai", modelId: "grok-4.7" },
				fallbackModel: { provider: "openai-codex", modelId: "gpt-6-luna" },
			});
			await Promise.all([ticked, warned]);
		},
	);

	await t.test("still knows the conversation after restart", async () => {
		assert.match(
			await say("Jak wabi się mój kot? Odpowiedz samym imieniem."),
			new RegExp(cat, "i"),
		);
		assert.ok(usedTokens(await say("/diagnostics usage")) > initialUsage);
	});

	await t.test("answers thanks with a reaction alone", async () => {
		const thanks = "Dzięki! Wystarczy sama reakcja 👍, bez słów.";
		const emoji = await sendAndWaitForReaction(client, bot, thanks, {
			timeoutMs: 2 * MINUTE,
		});
		assert.equal(emoji, "👍");
		assert.deepEqual(await recentMessages(client, bot, 1), [thanks]);
	});

	await t.test("answers a command while the agent works", async () => {
		const order: string[] = [];
		const answered = waitForBotMessage(client, bot, {
			matches: (text) => /KONIEC/.test(text),
			timeoutMs: 2 * MINUTE,
		}).then(() => order.push("answer"));
		await sendToBot(
			client,
			bot,
			"Napisz czterowersowy wierszyk o kocie, a na końcu słowo KONIEC.",
		);
		const diagnosed = waitForBotMessage(client, bot, {
			matches: (text) => /Razem: /.test(text),
			timeoutMs: MINUTE,
		}).then(() => order.push("diagnostics"));
		await sendToBot(client, bot, "/diagnostics usage");
		await Promise.all([answered, diagnosed]);
		assert.deepEqual(order, ["diagnostics", "answer"]);
	});

	await t.test("hears a long quote", async () => {
		await say(
			"Wycena remontu łazienki od firmy Kafelek, pozycja po pozycji: " +
				`${quote.map(([item, price]) => `${item} ${price} zł`).join(", ")}. ` +
				"Potwierdź jednym zdaniem, bez powtarzania pozycji.",
		);
	});

	await t.test("keeps a skill it is taught", async () => {
		await say(
			"Zapisz skill o nazwie wyceny-remontow: każdą wycenę remontu podsumowuj " +
				"jedną kwotą łączną i kończ słowem Szach-mat. Potwierdź jednym zdaniem.",
		);
		assert.match(
			await say("/diagnostics skills"),
			/- wyceny-remontow: .*\(from this conversation\)/,
		);
		assert.match(await say("/diagnostics skills wyceny-remontow"), /kwot/i);
	});

	await t.test("offers /compact in the chat's menu", async () => {
		assert.ok((await botCommands(client, bot)).includes("compact"));
	});

	await t.test("knows both in a new context", async () => {
		await sendAndWaitForReply(client, bot, "/compact", {
			matches: (text) => /skompaktowana/i.test(text),
			timeoutMs: MINUTE,
		});
		await settledMemory();
		const reply = await sendAndWaitForReply(
			client,
			bot,
			`Jak wabi się mój kot i ile Kafelek policzył za pozycję "${asked}"? ` +
				"Odpowiedz w formacie: imię, kwota.",
			{ matches: isNotTick, timeoutMs: 3 * MINUTE },
		);
		assert.match(reply, new RegExp(cat, "i"));
		assert.match(reply.replace(/\s/g, ""), new RegExp(String(askedPrice)));
	});

	await t.test("finds the skill in a new context", async () => {
		assert.match(
			await say(
				"Wyceniam remont łazienki: kafelki 3000 zł, robocizna 5000 zł. Podsumuj wycenę tak, jak lubię.",
			),
			/szach-mat/i,
		);
	});

	await t.test(
		"diagnostics current resets at compaction, memory is read-only and zoomable, skills name their session",
		async () => {
			const memory = await settledMemory();
			const usage = await say("/diagnostics usage");
			const current = await say("/diagnostics current");
			assert.ok(usedTokens(current) > 0);
			assert.ok(usedTokens(current) < usedTokens(usage));
			assert.match(memory, /Pamięć — 1 zakończonych sesji/);
			const leaf = /\[[0-9a-f]{8}\] [^\n]+/.exec(memory)?.[0];
			assert.ok(leaf, `Missing saved memory in: ${memory}`);
			assert.ok((await say("/diagnostics memory #0-1")).includes(leaf));
			const session = leaf.slice(0, 10);
			assert.ok(
				(await say("/diagnostics skills")).includes(`(from ${session})`),
				`The skill does not name ${session}`,
			);
			assert.match(await say("/diagnostics memory #1-2"), /Użycie:/);
			assert.equal(await say("/diagnostics memory"), memory);
			assert.equal(await say("/diagnostics usage"), usage);
		},
	);
});

test("fallback breaker: a budget refusal pauses the model", {
	timeout: 3 * MINUTE,
}, async () => {
	const callsFile = path.join(tmpdir(), `e2e-failing-${runId}.txt`);
	process.env.E2E_FAILING_CALLS_FILE = callsFile;
	const dir = mkdtempSync(path.join(tmpdir(), "e2e-fallback-"));
	try {
		await runningBot?.stop();
		runningBot = await startBot({
			stateDir: dir,
			model: FAILING_MODEL,
			fallbackModel: SCRIPTED_MODEL,
		});
		const warned = waitForBotMessage(client, bot, {
			matches: (text) =>
				/e2e\/failing.*Odpowiadam przez e2e\/scripted/s.test(text),
			timeoutMs: MINUTE,
		});
		const first = `FIRST-${runId}`;
		const reply = sendAndWaitForReply(client, bot, script(scriptSay(first)), {
			matches: (text) => text.includes(first),
			timeoutMs: MINUTE,
		});
		await Promise.all([warned, reply]);
		const degraded = await sendAndWaitForReply(
			client,
			bot,
			script(scriptSay("{{match:less[ ]reliable}}")),
			{ matches: (text) => text.length > 0, timeoutMs: MINUTE },
		);
		assert.match(degraded, /less reliable/);
		// The paused model was not asked again for the second reply.
		assert.equal(readFileSync(callsFile, "utf8"), "call\n");
	} finally {
		await runningBot?.stop();
		runningBot = undefined;
		rmSync(dir, { recursive: true, force: true });
		rmSync(callsFile, { force: true });
		delete process.env.E2E_FAILING_CALLS_FILE;
	}
});

test("fallback breaker: a worker model's durable refusal is announced once", {
	timeout: 4 * MINUTE,
}, async () => {
	const callsFile = path.join(tmpdir(), `e2e-failing-worker-${runId}.txt`);
	process.env.E2E_FAILING_CALLS_FILE = callsFile;
	const dir = mkdtempSync(path.join(tmpdir(), "e2e-fallback-worker-"));
	try {
		await runningBot?.stop();
		runningBot = await startBot({
			stateDir: dir,
			model: SCRIPTED_MODEL,
			smallModel: SCRIPTED_MODEL,
			fallbackModel: SCRIPTED_MODEL,
			worker: { model: FAILING_MODEL },
		});
		// A marker unique to this run: announcements newer than it in the
		// chat history are this run's (history read before any message of
		// this run would miss the older ones still loading).
		const marker = `MARKER-${runId}`;
		await sendAndWaitForReply(client, bot, script(scriptSay(marker)), {
			matches: (text) => text === marker,
			timeoutMs: MINUTE,
		});
		const taskFor = (token: string) =>
			script(
				scriptCall("subagent", {
					agent: "general",
					tasks: [
						{
							intent: "e2e.fallback-worker",
							task: script(scriptSay(`Status: done\n${token}`)),
						},
					],
				}),
				scriptSay(`STARTED-${token}`),
				// Inside <answer> only: the report repeats the task, token and all.
				scriptSay(`{{match:(?<=<answer>\\nStatus: done\\n)${token}}}`),
			);
		const warned = waitForBotMessage(client, bot, {
			matches: (text) =>
				/Zadania na modelu e2e\/failing.*wykonuje teraz e2e\/scripted/s.test(
					text,
				),
			timeoutMs: MINUTE,
		});
		const firstToken = `WORKER-${runId}`;
		const first = await sendAndWaitForReply(client, bot, taskFor(firstToken), {
			// The exact token, not STARTED-<token>: only the worker's real
			// answer, relayed by the agent, is exactly this.
			matches: (text) => text === firstToken,
			timeoutMs: MINUTE,
		});
		await warned;
		assert.match(first, new RegExp(firstToken));
		const secondToken = `WORKER2-${runId}`;
		const second = await sendAndWaitForReply(
			client,
			bot,
			taskFor(secondToken),
			{
				matches: (text) => text === secondToken,
				timeoutMs: MINUTE,
			},
		);
		assert.match(second, new RegExp(secondToken));
		// The paused worker model was not asked again, and the chat heard
		// of its durable refusal only once.
		assert.equal(readFileSync(callsFile, "utf8"), "call\n");
		const history = await recentMessages(client, bot, 50);
		const markerAt = history.indexOf(marker);
		assert.ok(markerAt >= 0, history.join(" | "));
		const announcements = history
			.slice(0, markerAt)
			.filter((text) => text.includes("Zadania na modelu e2e/failing"));
		assert.equal(announcements.length, 1, announcements.join(" | "));
	} finally {
		await runningBot?.stop();
		runningBot = undefined;
		rmSync(dir, { recursive: true, force: true });
		rmSync(callsFile, { force: true });
		delete process.env.E2E_FAILING_CALLS_FILE;
	}
});
