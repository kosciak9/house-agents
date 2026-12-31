import { createRegistry } from "@earendil-works/pi-durable";

import { EndingsExtension } from "../endings/endings.ts";
import { MattersExtension } from "../matters/matters.ts";
import { servers, tokens } from "../mcp/config.ts";
import { createProgressExtension } from "../progress/extension.ts";
import { SchedulerExtension } from "../scheduler/extension.ts";
import { ScratchpadExtension } from "../scratchpad/scratchpad.ts";
import { SourcesExtension } from "../sources/sources.ts";
import { subagents } from "../subagents/config.ts";
import {
	createSubagentExtension,
	SubagentControlExtension,
} from "../subagents/extension.ts";
import { publishProgress } from "../telegram/progress.ts";
import { ClockExtension } from "./clock.ts";
import { DegradedExtension } from "./fallback.ts";
import { memory } from "./memory.ts";
import { PromptFirstExtension } from "./prompt-first.ts";

// MCP servers install their own extensions once connected (`mcp/start.ts`),
// and each running subagent its own (`subagents/extension.ts`).
export const registry = createRegistry();
registry.install(PromptFirstExtension);
registry.install(ClockExtension);
registry.install(DegradedExtension);
registry.install(memory.extension);
registry.install(EndingsExtension);
registry.install(SchedulerExtension);
registry.install(ScratchpadExtension);
registry.install(MattersExtension);
registry.install(SourcesExtension);
registry.install(createProgressExtension(publishProgress));
registry.install(
	createSubagentExtension({
		registry,
		subagents,
		servers,
		tokens,
	}),
);
registry.install(SubagentControlExtension);
