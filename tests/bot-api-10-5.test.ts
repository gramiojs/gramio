import { expect, expectTypeOf, test } from "bun:test";
import { TelegramTestEnvironment } from "@gramio/test";
import type { TelegramBotFullInfo } from "@gramio/types";
import { Bot } from "../src/bot.ts";
import {
	mapEventToAllowedUpdates,
	buildAllowedUpdates,
} from "../src/allowed-updates.ts";
import { webhookHandler } from "../src/webhook/index.ts";

test("widget updates are accepted by allowed_updates and routed through the core", async () => {
	const received: string[] = [];
	const bot = new Bot("test")
		.on("widget_query", async (ctx) => {
			expectTypeOf(ctx.data).toEqualTypeOf<string>();
			received.push(ctx.from.firstName);
			await ctx.answer("ok");
		})
		.on("shared_widget_query", async (ctx) => {
			received.push(ctx.widgetId);
			await ctx.answer("shared");
		});
	// @ts-expect-error source Bot vs packaged AnyBot
	const env = new TelegramTestEnvironment(bot);
	const from = env.createUser({ first_name: "Ada" }).payload;
	await env.emitUpdate({
		update_id: 0,
		widget_query: {
			id: "widget",
			from,
			type: { type: "data" },
			data: "refresh",
			chat_instance: "chat",
			inline_message_id: "inline",
		},
	});
	await env.emitUpdate({
		update_id: 0,
		shared_widget_query: {
			id: "shared",
			from,
			type: { type: "data" },
			data: "refresh",
			widget_id: "shared-id",
		},
	});
	expect(received).toEqual(["Ada", "shared-id"]);
	expect(
		env.filterApiCalls("answerWidgetQuery").map((call) => call.params.data),
	).toEqual(["ok", "shared"]);
	expect(mapEventToAllowedUpdates("widget_query")).toEqual(["widget_query"]);
	expect(mapEventToAllowedUpdates("shared_widget_query")).toEqual([
		"shared_widget_query",
	]);
	expect(buildAllowedUpdates(bot).toArray()).toContain("widget_query");
	env.dispose();
});

test("getMe initializes full bot info and webhook dispatches widgets", async () => {
	const bot = new Bot("test").on("widget_query", (ctx) => ctx.answer());
	// @ts-expect-error source Bot vs packaged AnyBot
	const env = new TelegramTestEnvironment(bot);
	// Force init to use getMe rather than the environment's cached identity.
	const readInfo = () => bot.info;
	bot.info = undefined;
	await bot.init();
	const info = readInfo();
	expectTypeOf(info).toEqualTypeOf<TelegramBotFullInfo | undefined>();
	expect(info?.has_topic_sidebar).toBe(false);
	const handle = webhookHandler(bot, "std/http", { shouldWait: true });
	const response = await handle(
		new Request("https://example.com/webhook", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				update_id: 2,
				widget_query: {
					id: "query",
					from: env.createUser().payload,
					type: { type: "data" },
					data: "ping",
					chat_instance: "chat",
					inline_message_id: "inline",
				},
			}),
		}),
	);
	expect(response.status).toBe(200);
	expect(env.lastApiCall("answerWidgetQuery")?.params.widget_query_id).toBe(
		"query",
	);
	env.dispose();
});
