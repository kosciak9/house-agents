import { config } from "../config.ts";

// The gate between an MCP call and the chat: `src/mcp/client.ts` asks here
// and the owner taps in Telegram (`src/telegram/approvals.ts` registers
// itself, the way the secret tools reach the chat through `localTools`).
// Keeping the slot here leaves `src/mcp` free of Telegram imports.

export type ApprovalOutcome =
	| "approved"
	| "rejected"
	| "timeout"
	| "aborted"
	| "unavailable"
	| "too_large";

export type ApprovalRequest = {
	server: string;
	tool: string;
	/** A snapshot of the call's arguments, taken before asking. */
	args: Record<string, unknown>;
	signal?: AbortSignal;
};

export type ApprovalAsker = (
	request: ApprovalRequest,
) => Promise<ApprovalOutcome>;

let asker: ApprovalAsker | undefined;

/** Registers who asks the owner; the Telegram adapter does, on load. */
export const setApprovalAsker = (fn: ApprovalAsker): void => {
	asker = fn;
};

/**
 * Whether the config gates this call; a predicate that throws, or does
 * not return exactly false (a wrong or async rule), gates it too.
 */
export const needsApproval = (
	server: string,
	tool: string,
	args: Record<string, unknown>,
): boolean => {
	const rule = config().approvals?.[server]?.[tool];
	if (rule === undefined) return false;
	if (rule === true) return true;
	try {
		return rule(args) !== false;
	} catch {
		return true;
	}
};

/** Asks the owner, or reports that asking is impossible right now. */
export const askApproval = async (
	request: ApprovalRequest,
): Promise<ApprovalOutcome> => {
	if (!asker) return "unavailable";
	try {
		return await asker(request);
	} catch (error) {
		console.error("Asking for approval failed:", error);
		return "unavailable";
	}
};
