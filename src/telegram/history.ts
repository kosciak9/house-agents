import { redactSecrets } from "../secrets/store.ts";

// What the latest messages of the chat said, by id: a reaction names only the
// message it lands on, and a reply may point at one with no text of its own
// (a voice message). Kept in memory, so after a restart older messages are
// unknown.
const LIMIT = 500;

export type Said = { from: "user" | "agent"; text: string };

const said = new Map<number, Said>();

// A reply or a reaction brings the text to the model: a script may have sent
// a secret in a caption.
export const remember = (messageId: number, entry: Said): void => {
	said.delete(messageId);
	said.set(messageId, { ...entry, text: redactSecrets(entry.text) });
	for (const oldest of said.keys()) {
		if (said.size <= LIMIT) break;
		said.delete(oldest);
	}
};

export const recall = (messageId: number): Said | undefined =>
	said.get(messageId);
