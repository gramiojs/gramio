import { EventQueue } from "@gramio/composer";
import {
	type Context,
	contextsMappings,
	type UpdateName,
} from "@gramio/contexts";
import type { APIMethodParams, TelegramUpdate } from "@gramio/types";
import { Composer } from "./composer.js";
import { TelegramError } from "./errors.js";
import type { AnyBot, PollingStartOptions } from "./types.js";
import { debug$updates, sleep } from "./utils.internal.ts";
import { withRetries } from "./utils.ts";

export class Updates {
	private readonly bot: AnyBot;
	isStarted = false;
	isRequestActive = false;
	private offset = 0;
	composer: InstanceType<typeof Composer>;
	queue: EventQueue<TelegramUpdate>;
	stopPollingPromiseResolve: ((value?: undefined) => void) | undefined;

	constructor(
		bot: AnyBot,
		onError: (context: Context<any>, error: Error) => unknown,
	) {
		this.bot = bot;
		this.composer = new Composer();
		this.composer.onError(async ({ error, context }) => {
			await onError(context as Context<any>, error as Error);
			return true;
		});
		this.queue = new EventQueue(this.handleUpdate.bind(this));
	}

	async handleUpdate(data: TelegramUpdate) {
		const updateType = Object.keys(data).find(
			(key) => key !== "update_id",
		) as UpdateName;

		const UpdateContext = contextsMappings[updateType];
		if (!UpdateContext) throw new Error(updateType);

		const updatePayload =
			data[updateType as Exclude<keyof typeof data, "update_id">];
		if (!updatePayload) throw new Error("Unsupported event??");
		try {
			let context = new UpdateContext({
				bot: this.bot,
				update: data,
				// @ts-expect-error
				payload: updatePayload,
				type: updateType,
				updateId: data.update_id,
			});

			if ("isEvent" in context && context.isEvent() && context.eventType) {
				const payload =
					data.message ??
					data.edited_message ??
					data.channel_post ??
					data.edited_channel_post ??
					data.business_message;
				if (!payload) throw new Error("Unsupported event??");

				context = new contextsMappings[context.eventType]({
					bot: this.bot,
					update: data,
					payload,
					// @ts-expect-error
					type: context.eventType,
					updateId: data.update_id,
				});
			}

			// Context subclass doesn't carry the index signature that Composer's TIn requires
			return this.composer.run(
				context as unknown as Context<AnyBot> & Record<string, unknown>,
			);
		} catch (_error) {
			throw new Error(`[UPDATES] Update type ${updateType} not supported.`);
		}
	}

	/** @deprecated use bot.start instead @internal */
	startPolling(
		params: APIMethodParams<"getUpdates"> = {},
		options: PollingStartOptions = {},
	) {
		if (this.isStarted) throw new Error("[UPDATES] Polling already started!");

		this.isStarted = true;

		this.startFetchLoop(params, options);

		return;
	}

	async startFetchLoop(
		params: APIMethodParams<"getUpdates"> = {},
		options: PollingStartOptions = {},
	) {
		if (options.dropPendingUpdates)
			await this.dropPendingUpdates(options.deleteWebhookOnConflict);

		while (this.isStarted) {
			try {
				this.isRequestActive = true;
				let updates: TelegramUpdate[];
				try {
					updates = await withRetries(() =>
						this.bot.api.getUpdates({
							timeout: 30,
							...params,
							offset: this.offset,
						}),
					);
				} finally {
					this.isRequestActive = false;
				}

				// If stop() flipped isStarted to false while we awaited getUpdates,
				// leave offset+queue untouched. Telegram only confirms updates on the
				// next getUpdates with a higher offset, so abandoning this batch is
				// safe — it will be re-delivered on the next start. Without this,
				// the batch is locally dropped AND marked confirmed on Telegram's side.
				if (!this.isStarted) break;

				const updateId = updates.at(-1)?.update_id;
				this.offset = updateId ? updateId + 1 : this.offset;

				this.queue.addBatch(updates);
			} catch (error) {
				if (!this.isStarted) break;

				if (error instanceof TelegramError) {
					if (error.code === 409 && error.message.includes("deleteWebhook")) {
						if (options.deleteWebhookOnConflict)
							await this.bot.api.deleteWebhook();
						continue;
					}
				}

				// TODO: possible to remove logs
				console.error("Error received when fetching updates", error);
				await sleep(this.bot.options.api.retryGetUpdatesWait ?? 1000);
			}
		}

		this.stopPollingPromiseResolve?.();
	}

	async dropPendingUpdates(deleteWebhookOnConflict = false): Promise<void> {
		const result = await this.bot.api.getUpdates({
			// The negative offset can be specified to retrieve updates starting from *-offset* update from the end of the updates queue.
			// All previous updates will be forgotten.
			offset: -1,
			timeout: 0,
			suppress: true,
		});

		if (result instanceof TelegramError) {
			if (result.code === 409 && result.message.includes("deleteWebhook")) {
				if (deleteWebhookOnConflict) {
					await this.bot.api.deleteWebhook({
						drop_pending_updates: true,
					});

					return;
				}
			}

			throw result;
		}

		const lastUpdateId = result.at(-1)?.update_id;

		debug$updates(
			"Dropping pending updates... Set offset to last update id %s + 1",
			lastUpdateId,
		);

		this.offset = lastUpdateId ? lastUpdateId + 1 : this.offset;
	}

	/**
	 * ! Soon waitPendingRequests param default will changed to true
	 */
	stopPolling(waitPendingRequests = false): Promise<void> {
		this.isStarted = false;

		if (!this.isRequestActive || !waitPendingRequests) return Promise.resolve();

		return new Promise((resolve) => {
			this.stopPollingPromiseResolve = resolve;
		});
	}
}
