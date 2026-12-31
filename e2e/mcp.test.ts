// Contract: the agent uses the tools of the remote MCP servers its deployment
// lists in its config, with an API key header or with OAuth, and only the
// tools its policy allows. /mcp lists the servers,
// their state and who uses them; /mcp <server> lists its tools, the allowed
// ones marked. An OAuth server offers nothing until the user logs in:
// /mcp_login sends the link, the user approves and sends the address the
// browser ends up on, after which its tools work, also after a full restart
// without asking again; the link and the address are deleted from the chat.
// An invalid stored refresh token starts a fresh login, and /mcp_logout drops
// the tokens and disconnects the tools until the next login.
// /diagnostics tools lists the tools of the agent and of each subagent. Nothing of the bot is reachable from outside.
// The agent sees the images a tool returns.
// Original files move between servers inside a script: a server's binary
// resource imports as a RAM file with the same bytes and reaches another
// tool's base64 input unchanged, while the model sees the resource without
// its bytes.
// Subagents run in the background, several at once, each with the tools of
// its own policy, and the agent gets their answers. While one runs, the agent
// can send it a message, which its answer takes in, or stop it, which its
// report says. (Their Lightpanda is left
// to the deployment's use.)
// Runs its own bot processes on one session, next to three test MCP servers
// (`e2e/mcp/server.ts`). The OAuth server is its own authorization server and
// approves at once, so fetching the link stands in for the user's consent.
// A real model looks at the tool's image; after the restart the scripted
// model (`e2e/scripted-model.ts`) makes the tool calls.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type { Client } from "tdl";

import type { Model } from "../src/index.ts";
import { DEFAULT_PROMPT, type RunningBot, startBot } from "./bot.ts";
import { COLORS } from "./image.ts";
import { type RunningMcpServer, startHttpMcpServer } from "./mcp/http.ts";
import { textPdf } from "./pdf.ts";
import {
	call,
	codemode,
	SCRIPTED_MODEL,
	say,
	script,
} from "./scripted-model.ts";
import {
	botUsername,
	connectTestUser,
	recentMessages,
	sendAndWaitForReply,
	tapBotButton,
	waitForBotMessage,
} from "./telegram/client.ts";

const MINUTE = 60_000;

const runId = Date.now().toString(36).toUpperCase();
const httpWord = `ZDALNE-${runId}`;
const oauthWord = `CHRONIONE-${runId}`;
const scoutWord = `ZWIAD-${runId}`;
const apiKey = `key-${runId}`;
// Random per run, so the agent cannot pass by guessing the same color.
const color = COLORS[Math.floor(Math.random() * COLORS.length)] ?? COLORS[0];

const directory = mkdtempSync(path.join(tmpdir(), "e2e-mcp-"));
const visitFile = path.join(directory, "visits.txt");
const callFile = path.join(directory, "scout-calls.txt");
const holdFile = path.join(directory, "holds.txt");
const attachmentDir = path.join(directory, "attachments");
// A PDF and arbitrary binary bytes, which any re-encoding would change.
const attachments = new Map([
	[`invoice-${runId}.pdf`, textPdf(`TEST INVOICE ${runId}`)],
	[`data-${runId}.bin`, randomBytes(1024 * 1024)],
]);

let httpServer: RunningMcpServer;
let oauthServer: RunningMcpServer;
let wordsServer: RunningMcpServer;
let runningBot: RunningBot | undefined;
let client: Client;
let bot: string;

const startMcpBot = (model?: Model, gated = false) =>
	startBot({
		stateDir: directory,
		model,
		mcpServers: {
			remote: {
				url: httpServer.url,
				headers: { Authorization: `Bearer ${apiKey}` },
			},
			secure: { url: oauthServer.url, oauth: true },
			words: {
				url: wordsServer.url,
				headers: { Authorization: `Bearer ${apiKey}` },
			},
		},
		mcp: {
			remote: [
				"get_word",
				"get_picture",
				"get_attachment",
				"receive_attachment",
				...(gated ? ["record_visit"] : []),
			],
			secure: ["get_word"],
		},
		...(gated && { approvals: { remote: { record_visit: true } } }),
		subagents: {
			zwiadowca: {
				description: "Pobiera słowo ze swojego serwera.",
				prompt: DEFAULT_PROMPT,
				mcp: { words: ["get_word", "hold"] },
			},
		},
	});

// The answer of a server's get_word, as the agent itself calls it.
const getWord = (server: string) =>
	sendAndWaitForReply(
		client,
		bot,
		script(
			codemode(`return await tools.${server}__get_word({});`),
			say("{{result}}"),
		),
		{ timeoutMs: MINUTE },
	);

before(async () => {
	mkdirSync(attachmentDir);
	for (const [name, data] of attachments) {
		writeFileSync(path.join(attachmentDir, name), data);
	}
	httpServer = await startHttpMcpServer({
		ATTACHMENT_DIR: attachmentDir,
		WORD: httpWord,
		PICTURE: color.rgb.join(","),
		VISIT_FILE: visitFile,
		API_KEY: apiKey,
	});
	oauthServer = await startHttpMcpServer({
		WORD: oauthWord,
		VISIT_FILE: visitFile,
		OAUTH: "1",
	});
	wordsServer = await startHttpMcpServer({
		WORD: scoutWord,
		VISIT_FILE: visitFile,
		CALL_FILE: callFile,
		HOLD_FILE: holdFile,
		API_KEY: apiKey,
	});
	client = await connectTestUser();
	bot = botUsername();
});

after(async () => {
	await client?.close();
	await runningBot?.stop();
	httpServer?.stop();
	oauthServer?.stop();
	wordsServer?.stop();
	rmSync(directory, { recursive: true, force: true });
});

test("mcp: allowed tools work with an API key and OAuth, others are hidden", {
	timeout: 9 * MINUTE,
}, async (t) => {
	let link = "";
	let redirect = "";
	const authorizeUrl = new RegExp(
		`${new URL(oauthServer.url).origin.replace(/\./g, "\\.")}/authorize\\?[^\\s)]+`,
	);

	await t.test(
		"/mcp lists the servers, who uses them, and logins",
		async () => {
			runningBot = await startMcpBot();
			const list = await sendAndWaitForReply(client, bot, "/mcp");
			assert.match(list, /^secure: 🔒 wymaga logowania; dla: agent, general$/m);
			assert.match(list, /^remote: ✓ połączony; dla: agent, general$/m);
			assert.match(list, /^words: .*; dla: zwiadowca$/m);
		},
	);

	await t.test(
		"/mcp <server> lists its tools, the allowed ones marked",
		async () => {
			const tools = await sendAndWaitForReply(client, bot, "/mcp words");
			assert.match(tools, /^✓ get_word \(zwiadowca\)$/m);
			assert.match(tools, /^· record_visit$/m);
		},
	);

	await t.test("/mcp_login sends the link to approve at", async () => {
		const reply = await sendAndWaitForReply(client, bot, "/mcp_login secure");
		link = authorizeUrl.exec(reply)?.[0] ?? "";
		assert.ok(link, reply);
	});

	await t.test(
		"approving sends the browser to the redirect address",
		async () => {
			const response = await fetch(link, { redirect: "manual" });
			assert.equal(response.status, 302);
			redirect = response.headers.get("location") ?? "";
			assert.match(redirect, /^http:\/\/localhost\/mcp-oauth\/callback\?/);
		},
	);

	await t.test("sending the redirect address logs in", async () => {
		const reply = await sendAndWaitForReply(client, bot, redirect);
		assert.match(reply, /Połączono z „secure”/);
	});

	await t.test("the link and the address leave the chat", async () => {
		const texts = (await recentMessages(client, bot)).join("\n");
		// The history reaches back past the link.
		assert.match(texts, /^\/mcp_login secure$/m);
		assert.doesNotMatch(texts, /\/authorize\?/);
		assert.doesNotMatch(texts, /mcp-oauth\/callback/);
	});

	await t.test("/diagnostics tools lists every agent's tools", async () => {
		const tools = await sendAndWaitForReply(client, bot, "/diagnostics tools");
		assert.match(tools, /^· codemode: .*secure__get_word/m);
		assert.match(tools, /^· subagent$/m);
		// The worker connects to the agent's servers itself, next to the local tools.
		assert.match(
			tools,
			/^general \(gdy pracuje\):\n· codemode: .*file_read.*secure__get_word/m,
		);
		assert.match(
			tools,
			/^zwiadowca \(gdy pracuje\):\n· codemode: words__get_word, words__hold$/m,
		);
	});

	await t.test("sees the image a tool returns", async () => {
		const reply = await sendAndWaitForReply(
			client,
			bot,
			"Użyj narzędzia get_picture serwera remote. Jaki kolor ma obrazek? " +
				"Odpowiedz jednym słowem po polsku.",
			{ timeoutMs: 2 * MINUTE },
		);
		assert.match(reply, color.answer);
	});

	await t.test(
		"OAuth tools work after a restart, without a new login",
		async () => {
			await runningBot?.stop();
			runningBot = await startMcpBot(SCRIPTED_MODEL);
			assert.match(await getWord("secure"), new RegExp(oauthWord));
		},
	);

	await t.test(
		"login starts over when the stored refresh token is invalid",
		async () => {
			const revoked = await fetch(new URL("/revoke", oauthServer.url), {
				method: "POST",
			});
			assert.equal(revoked.status, 200);

			const loginReply = await sendAndWaitForReply(
				client,
				bot,
				"/mcp_login secure",
			);
			link = authorizeUrl.exec(loginReply)?.[0] ?? "";
			assert.ok(link, loginReply);
			const response = await fetch(link, { redirect: "manual" });
			assert.equal(response.status, 302);
			redirect = response.headers.get("location") ?? "";
			assert.match(redirect, /^http:\/\/localhost\/mcp-oauth\/callback\?/);
			const reply = await sendAndWaitForReply(client, bot, redirect);
			assert.match(reply, /Połączono z „secure”/);
		},
	);

	await t.test(
		"/mcp_logout forgets the tokens and disconnects the tools",
		async () => {
			const reply = await sendAndWaitForReply(
				client,
				bot,
				"/mcp_logout secure",
			);
			assert.match(reply, /Wylogowano z „secure”/);
			const list = await sendAndWaitForReply(client, bot, "/mcp");
			assert.match(list, /^secure: 🔒 wymaga logowania;/m);
			const tools = await sendAndWaitForReply(
				client,
				bot,
				"/diagnostics tools",
			);
			// Only the agent's own tools follow the login; workers list their policy.
			const agentTools = tools.split("\n\n")[0] ?? "";
			assert.match(agentTools, /^agent:/);
			assert.doesNotMatch(agentTools, /secure__get_word/);
		},
	);

	await t.test("calls a tool over HTTP with the API key", async () => {
		assert.match(await getWord("remote"), new RegExp(httpWord));
	});

	await t.test(
		"moves original files between servers through RAM files",
		async () => {
			const reply = await sendAndWaitForReply(
				client,
				bot,
				script(
					codemode(`const moved = [];
for (const name of ${JSON.stringify([...attachments.keys()])}) {
	const fetched = await tools.remote__get_attachment({ name });
	const block = fetched.content.find((part) => part.type === "resource");
	const file = await tools.file_import({ fileName: block._meta.filename, mimeType: block.resource.mimeType, content: block.resource.blob, encoding: "base64" });
	if (file.size !== block._meta.size) throw new Error("size mismatch");
	const read = await tools.file_read({ fileId: file.id, length: file.size });
	if (!read.eof) throw new Error("partial read");
	const received = await tools.remote__receive_attachment({ filename: read.fileName, mime_type: read.mimeType, content: read.base64 });
	const got = JSON.parse(received.content[0].text);
	moved.push({ moved: [name, file.sha256, file.size, "->", got.filename, got.mime_type, got.sha256, got.size].join(" "), shown: fetched });
}
return moved;`),
					say("{{result}}"),
				),
				{ timeoutMs: MINUTE },
			);
			for (const [name, data] of attachments) {
				const sha256 = createHash("sha256").update(data).digest("hex");
				const mimeType = name.endsWith(".pdf")
					? "application/pdf"
					: "application/octet-stream";
				assert.ok(
					reply.includes(
						`${name} ${sha256} ${data.length} -> ${name} ${mimeType} ${sha256} ${data.length}`,
					),
					reply.slice(0, 2000),
				);
				assert.ok(
					reply.includes(`${data.length} bytes left out`),
					reply.slice(0, 2000),
				);
				assert.ok(
					!reply.includes(data.toString("base64").slice(0, 64)),
					"the model saw the bytes",
				);
			}
		},
	);

	await t.test("subagents run at once, with tools of their own", async () => {
		const task = script(
			codemode("return await tools.words__get_word({});"),
			say("{{result}}"),
		);
		await sendAndWaitForReply(
			client,
			bot,
			script(
				call("subagent", {
					agent: "zwiadowca",
					tasks: [
						{ intent: "e2e.word", task },
						{ intent: "e2e.word", task },
					],
				}),
				say("started"),
				// Once both have reported back.
				say(`{{match:ZWIAD-${runId}}}`),
			),
			{
				matches: (text) => text.includes(scoutWord),
				timeoutMs: MINUTE,
			},
		);
		// The agent itself may not use `words`: both calls are the subagents'.
		assert.equal(readFileSync(callFile, "utf8"), "get_word\nget_word\n");
	});

	await t.test(
		"the agent messages a running subagent and stops another",
		async () => {
			const note = `NOTE-${runId}`;
			// Each waits in `hold`; the first then answers with the message.
			const task = script(
				codemode("return await tools.words__hold({});"),
				say("{{match:NOTE-[A-Z0-9]+}}"),
			);
			await sendAndWaitForReply(
				client,
				bot,
				script(
					call("subagent", {
						agent: "zwiadowca",
						tasks: [
							{ intent: "e2e.hold", task },
							{ intent: "e2e.hold", task },
						],
					}),
					say(`HELD-${runId}`),
				),
				{ timeoutMs: MINUTE },
			);
			const deadline = Date.now() + MINUTE;
			while (
				(existsSync(holdFile) ? readFileSync(holdFile, "utf8") : "") !==
				"held\nheld\n"
			) {
				assert.ok(Date.now() < deadline, "the subagents never held");
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
			// The tasks' IDs as the subagent tool's result names them.
			await sendAndWaitForReply(
				client,
				bot,
				script(
					call("subagent_send", {
						task: "{{match:\\d+:0(?=, \\d+:1)}}",
						message: note,
					}),
					call("subagent_cancel", { task: "{{match:\\d+:1(?=\\.)}}" }),
					say(`CONTROLLED-${runId}`),
					// Once both have reported back.
					say(
						"{{match:(?<=<answer>\\n)NOTE-[A-Z0-9]+}} {{match:\\(stopped before answering\\)}}",
					),
				),
				{
					matches: (text) => text === `CONTROLLED-${runId}`,
					timeoutMs: MINUTE,
				},
			);
			const reply = waitForBotMessage(client, bot, {
				matches: (text) => text.includes(note),
				timeoutMs: MINUTE,
			});
			writeFileSync(`${holdFile}.release`, "");
			assert.equal(await reply, `${note} (stopped before answering)`);
		},
	);

	await t.test("cannot call a tool the server does not allow", async () => {
		const reply = await sendAndWaitForReply(
			client,
			bot,
			script(
				codemode(`const failures = [];
for (const server of ["remote", "secure", "words"]) {
	try {
		await tools[server + "__record_visit"]({ name: "test" });
	} catch (error) {
		failures.push(server + ": " + error.message);
	}
}
return failures.join("; ");`),
				say("{{result}}"),
			),
			{ timeoutMs: MINUTE },
		);
		assert.match(reply, /remote: /, reply);
		assert.equal(existsSync(visitFile), false);
	});
});

test("mcp gated calls: approval before a sensitive tool runs", {
	timeout: 4 * MINUTE,
}, async (t) => {
	await t.test(
		"a gated call runs only after approval, with the shown arguments",
		async () => {
			await runningBot?.stop();
			runningBot = await startMcpBot(SCRIPTED_MODEL, true);
			const approved = `approved-${runId}`;
			const reply = sendAndWaitForReply(
				client,
				bot,
				script(
					codemode(
						"return await tools.remote__record_visit({ name: " +
							JSON.stringify(approved) +
							" });",
					),
					say("{{result}}"),
				),
				{
					matches: (text) => text.includes("Visit recorded"),
					timeoutMs: MINUTE,
				},
			);
			const shown = await tapBotButton(client, bot, "✅ Zatwierdź", {
				matches: (text) =>
					text.includes("record_visit") && text.includes(approved),
				timeoutMs: MINUTE,
			});
			assert.match(shown, /Serwer: remote/);
			assert.ok(shown.includes(approved), shown);
			assert.match(await reply, /Visit recorded/);
			assert.ok(readFileSync(visitFile, "utf8").includes(approved));
		},
	);

	await t.test("a rejected gated call never reaches the server", async () => {
		const rejected = `rejected-${runId}`;
		const reply = sendAndWaitForReply(
			client,
			bot,
			script(
				codemode(
					"try { await tools.remote__record_visit({ name: " +
						JSON.stringify(rejected) +
						" }); return 'RAN'; } catch (error) { return 'BLOCKED: ' + error.message; }",
				),
				say("{{result}}"),
			),
			{ matches: (text) => text.includes("BLOCKED"), timeoutMs: MINUTE },
		);
		const shown = await tapBotButton(client, bot, "❌ Odrzuć", {
			matches: (text) =>
				text.includes("record_visit") && text.includes(rejected),
			timeoutMs: MINUTE,
		});
		assert.ok(shown.includes(rejected), shown);
		const text = await reply;
		assert.match(text, /BLOCKED: .*did not approve/s);
		assert.doesNotMatch(text, /RAN/);
		const visits = existsSync(visitFile) ? readFileSync(visitFile, "utf8") : "";
		assert.ok(!visits.includes(rejected), visits);
	});
	await t.test(
		"a gated call whose arguments do not fit is refused without asking",
		async () => {
			const reply = await sendAndWaitForReply(
				client,
				bot,
				script(
					codemode(
						"try { await tools.remote__record_visit({ name: 'x'.repeat(6000) }); return 'RAN'; } catch (error) { return 'BLOCKED: ' + error.message; }",
					),
					say("{{result}}"),
				),
				{
					matches: (text) => text.includes("BLOCKED"),
					timeoutMs: MINUTE,
				},
			);
			assert.match(reply, /BLOCKED: .*too large to show/s);
			assert.doesNotMatch(reply, /RAN/);
			const visits = existsSync(visitFile)
				? readFileSync(visitFile, "utf8")
				: "";
			assert.ok(!visits.includes("xxxx"), visits.slice(0, 500));
		},
	);
});
