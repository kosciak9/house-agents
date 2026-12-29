import type { Context } from "@earendil-works/chord";
import type {
	ConversationId,
	Harness,
	Registry,
} from "@earendil-works/pi-durable";

import { modelSettings } from "../config.ts";
import { general } from "./config.ts";
import { createGeneralRunExtension, generalExtensions } from "./extension.ts";

const isConversationId = (value: unknown): value is ConversationId =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Call after installing root tools and before enabling the harness scheduler. */
export const refreshGeneralSubagents = async (
	{ harness, registry }: { harness: Harness; registry: Registry },
	context: Context,
): Promise<void> => {
	const { tasks } = await harness.inspect(context);
	const extensions = generalExtensions(registry);
	for (const { record } of tasks) {
		if (record.kind !== "subagent.job") continue;
		const input = record.input;
		if (
			typeof input !== "object" ||
			input === null ||
			Array.isArray(input) ||
			input.agent !== "general"
		)
			continue;
		// Opening the harness left the running ones pending.
		if (record.state.status !== "pending") continue;
		const checkpoint = record.state.checkpoint;
		if (
			typeof checkpoint !== "object" ||
			checkpoint === null ||
			Array.isArray(checkpoint) ||
			checkpoint.phase !== "run" ||
			!Array.isArray(checkpoint.conversations)
		)
			continue;
		const picks = (checkpoint.models ?? input.models) as
			| (string | null)[]
			| undefined;
		for (const [index, id] of checkpoint.conversations.entries()) {
			if (!isConversationId(id)) continue;
			const conversation = await harness.conversation(id, context);
			if (!conversation) continue;
			const extension = createGeneralRunExtension(conversation.id);
			registry.install(extension);
			const { model, prompt } = general(picks?.[index]);
			await conversation.configure(
				{
					...modelSettings(model),
					instructions: prompt,
					tools: null,
					extensions: [...extensions, extension],
				},
				context,
			);
		}
	}
};
