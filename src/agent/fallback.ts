import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	isContextOverflow,
	isRetryableAssistantError,
	type Model as ModelSpec,
	type Models,
	type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { defineExtension, section } from "@earendil-works/pi-durable";

import type { Model } from "../config.ts";

/** The agent turned to its fallback model, or back to its own. */
export type ModelSwitch =
	| { to: "fallback"; model: Model; fallback: Model; error: string }
	| { to: "model"; model: Model; fallback: Model };

const listeners = new Set<(change: ModelSwitch) => void>();

/** Hears every switch between a model and its fallback. */
export const onModelSwitch = (
	listener: (change: ModelSwitch) => void,
): void => {
	listeners.add(listener);
};

const emit = (change: ModelSwitch): void => {
	for (const listener of listeners) listener(change);
};

const isModel = (spec: ModelSpec<Api>, model: Model): boolean =>
	spec.provider === model.provider && spec.id === model.modelId;

// A context overflow is no fault of the model: the memory compacts the
// conversation instead.
const failed = (message: AssistantMessage, spec: ModelSpec<Api>): boolean =>
	message.stopReason === "error" &&
	!isContextOverflow(message, spec.contextWindow);

/** How long a model that refuses durably (budget, quota, auth) rests. */
const PAUSE_MS = 15 * 60_000;

// Refusals that will not pass by themselves in seconds: bad or unpaid
// credentials, an exhausted budget / credits / quota, a usage limit.
// Network failures, 5xx, timeouts and per-minute 429 limits are absent
// on purpose. pi-ai's classifier knows the transient shapes, but it
// also calls a 429 "quota exceeded" non-retryable and says nothing
// about expired tokens or a bare usage limit, so the durable phrases
// and the HTTP status are matched here, and a retryable error never
// counts as durable.
const DURABLE_PHRASE =
	/insufficient_quota|subscription_sharing_usage_limit_exceeded|usage limit|token has expired|insufficient (funds|balance|credits?)|credits? (are )?(exhausted|depleted)|(?:budget|quota|billing)[^.\n]{0,40}(exceeded|exhausted|limit)|exceeded[^.\n]{0,40}(budget|quota)|out of budget|payment required|monthly usage limit reached/i;
// 401/402/403 only as a status: at the start, after a colon, in
// parentheses, or named as HTTP/status — never a number that happens
// to occur, like a 402 ms duration in a 503 message.
const DURABLE_STATUS =
	/(?:^|http[/ ]?|status[/ ]?:?\s*|:\s*|\(\s*)(401|402|403)(?!\d)/i;
const TRANSIENT_429 =
	/\b429\b[^.\n]{0,80}(per minute|rate.?limit|too many requests)|(per minute|requests per minute)[^.\n]{0,80}\b429\b/i;

const durable = (error: string): boolean => {
	if (TRANSIENT_429.test(error)) return false;
	const message = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: error,
	} as unknown as AssistantMessage;
	if (isRetryableAssistantError(message)) return false;
	return DURABLE_PHRASE.test(error) || DURABLE_STATUS.test(error);
};

const keyOf = (model: Model): string => `${model.provider}/${model.modelId}`;

type Paused = { until: number; error: string };

const paused = new Map<string, Paused>();

export type Degraded = { model: Model; fallback: Model; since: number };

// Models currently answered through their fallback, since when. A model
// paused for a durable refusal stays here until it answers itself
// again; the agent's own model leaves with a transient failure's
// request, and another model's transient failure never enters.
const degraded = new Map<string, Degraded>();

// The end of a pause only allows a new try: the entry stays in
// `degraded` until the model answers itself again, so it is not
// announced anew on its next refusal.
const isPaused = (key: string): Paused | undefined => {
	const entry = paused.get(key);
	if (!entry) return undefined;
	if (entry.until > Date.now()) return entry;
	paused.delete(key);
	return undefined;
};

/** Models answered by a fallback right now, oldest first. */
export const degradedModels = (): Degraded[] =>
	[...degraded.values()].sort((x, y) => x.since - y.since);

// The agent's own model while it is answered by the fallback, for the
// prompt section; set by withFallback as it enters and leaves it.
let ownOnFallback = false;
let ownModelKey = "";

/**
 * What the prompt section lists: models whose pause is still running,
 * plus the agent's own model while it is on the fallback. A model that
 * failed once and is not asked again stays in degraded (so it is not
 * announced twice) but leaves the section when its pause ends.
 */
const sectionModels = (): Degraded[] =>
	degradedModels().filter(
		(entry) =>
			isPaused(keyOf(entry.model)) !== undefined ||
			(ownOnFallback && keyOf(entry.model) === ownModelKey),
	);

/**
 * The prompt section for degraded models: absent (so the provider cache
 * is untouched) while every model answers itself.
 */
export const DegradedExtension = defineExtension({
	name: "model-degradation",
	sections: [
		section("model-degradation", () => {
			const list = sectionModels();
			if (list.length === 0) return undefined;
			const lines = list.map(
				(entry) =>
					`- ${keyOf(entry.model)} is answered by ${keyOf(entry.fallback)} since ${new Date(entry.since).toISOString()}`,
			);
			return (
				"Degraded models: some models are answered by a fallback model, so you are less reliable meanwhile:\n" +
				lines.join("\n") +
				"\nKeep to simple work, verify facts before stating them, do not start large jobs, and tell the user when a task should wait."
			);
		}),
	],
});

/**
 * `models` where every request that fails is made again on `fallback`, in
 * the same call. A model refused for a durable reason (budget, quota,
 * auth) is paused for 15 minutes and its requests go straight to the
 * fallback meanwhile; afterwards the next request tries it again. Only
 * the agent's own `model` turning to the fallback and back is announced
 * per model; any other model is announced only for a durable refusal,
 * once for that outage, until it answers itself again; its transient
 * failures stay in the console log. In memory
 * only: a restart forgets every pause.
 */
export const withFallback = (
	models: Models,
	model: Model,
	fallback: Model,
): Models => {
	const fallbackSpec = models.getModel(fallback.provider, fallback.modelId);
	if (!fallbackSpec) {
		throw new Error(
			`config.fallbackModel ${fallback.provider}/${fallback.modelId} is unknown`,
		);
	}
	let onFallback = false;
	const ownKey = keyOf(model);
	const fallbackKey = keyOf(fallback);

	ownModelKey = ownKey;
	// Marks `specModel` degraded and announces it: the agent's own model
	// on every entry to the fallback, any other model only when its entry
	// is new (once for that outage, until it answers itself again).
	const enterDegraded = (
		specModel: Model,
		error: string,
		own: boolean,
	): void => {
		const key = keyOf(specModel);
		const already = degraded.has(key);
		if (!already) {
			degraded.set(key, { model: specModel, fallback, since: Date.now() });
		}
		if (own) {
			if (!onFallback) {
				onFallback = true;
				ownOnFallback = true;
				emit({ to: "fallback", model, fallback, error });
			}
			return;
		}
		if (!already) emit({ to: "fallback", model: specModel, fallback, error });
	};

	// Pushes the fallback's answer into `stream`; a durable refusal of
	// the fallback itself pauses it too, so neither side is skipped blindly.
	const viaFallback = async (
		context: Context,
		options: ModelsSimpleStreamOptions | undefined,
		stream: ReturnType<typeof createAssistantMessageEventStream>,
	): Promise<void> => {
		const { reasoning: _reasoning, ...rest } = options ?? {};
		const thinking = fallback.thinkingLevel ?? "off";
		for await (const retried of models.streamSimple(
			fallbackSpec,
			context,
			thinking === "off" ? rest : { ...rest, reasoning: thinking },
		)) {
			if (
				retried.type === "error" &&
				durable(retried.error.errorMessage ?? "")
			) {
				paused.set(fallbackKey, {
					until: Date.now() + PAUSE_MS,
					error: retried.error.errorMessage ?? "error",
				});
			}
			stream.push(retried);
		}
	};

	const streamSimple = (
		spec: ModelSpec<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
	): AssistantMessageEventStream => {
		if (isModel(spec, fallback))
			return models.streamSimple(spec, context, options);
		const own = isModel(spec, model);
		const specModel: Model = { provider: spec.provider, modelId: spec.id };
		const key = keyOf(specModel);

		// Paused for a durable refusal: straight to the fallback, unless
		// the fallback rests for the same reason — then try as today.
		const resting = isPaused(key);
		if (resting && !isPaused(fallbackKey)) {
			enterDegraded(specModel, resting.error, own);
			const stream = createAssistantMessageEventStream();
			void viaFallback(context, options, stream);
			return stream;
		}

		const first = models.streamSimple(spec, context, options);
		const stream = createAssistantMessageEventStream();
		void (async () => {
			for await (const event of first) {
				if (event.type !== "error" || !failed(event.error, spec)) {
					stream.push(event);
					if (event.type === "done") {
						paused.delete(key);
						degraded.delete(key);
						if (own && onFallback) {
							onFallback = false;
							ownOnFallback = false;
							emit({ to: "model", model, fallback });
						}
					}
					continue;
				}
				if (options?.signal?.aborted) {
					stream.push(event);
					return;
				}
				const error = event.error.errorMessage ?? "error";
				console.error(
					`Model ${spec.provider}/${spec.id} failed (${error}); asking ${fallback.provider}/${fallback.modelId}`,
				);
				const rests = durable(error);
				if (rests) {
					paused.set(key, { until: Date.now() + PAUSE_MS, error });
				}
				// Another model's transient failure is logged above only; a
				// durable one enters `degraded` and stays until it answers.
				if (own || rests) enterDegraded(specModel, error, own);
				await viaFallback(context, options, stream);
				if (own && !rests) degraded.delete(key);
				return;
			}
		})();
		return stream;
	};

	return new Proxy(models, {
		get(target, property) {
			if (property === "streamSimple") return streamSimple;
			if (property === "completeSimple") {
				return (
					spec: ModelSpec<Api>,
					context: Context,
					options?: ModelsSimpleStreamOptions,
				) => streamSimple(spec, context, options).result();
			}
			const value = Reflect.get(target, property);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
};
