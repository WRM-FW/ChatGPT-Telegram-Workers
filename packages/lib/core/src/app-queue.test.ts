import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it, vi } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { createApp, type QueueBatchLike } from './app';
import type { DeliveryContinuationState } from './bot/chat/delivery-continuation';

/** 与宿主(apps/workers)相同的装配:onRequest 把平台 env 合并进 ENV 单例 */
function makeApp() {
    return createApp({
        onRequest: env => {
            ENV.merge((env as Record<string, any>) ?? {});
            // config store 带 TTL 缓存:逐用例换 KV 时必须失效,否则读到上个用例的配置
            ENV.getConfigStore().invalidate();
        },
    });
}

const TOKEN = '123:ABC';
const USER = 1001;

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 有状态的假 KV:config 与业务键(去重标记/续跑状态/历史)都落同一个 Map */
function statefulKV(config: unknown) {
    const store = new Map<string, string>();
    store.set('config:global', JSON.stringify(config));
    return {
        store,
        async get(key: string) {
            return store.get(key) ?? null;
        },
        async put(key: string, value: string) {
            store.set(key, value);
        },
        async delete(key: string) {
            store.delete(key);
        },
    } as any;
}

const NO_LLM_CONFIG = {
    settings: { allowAllUsers: false, allowedUserIds: [`${USER}`], allowedGroupIds: [], safeMode: true },
    chatProviders: [],
};

const LLM_CONFIG = {
    settings: {
        allowAllUsers: false,
        allowedUserIds: [`${USER}`],
        allowedGroupIds: [],
        groupChatBotEnable: true,
        streamMode: true,
    },
    chatProviders: [
        {
            id: 'tierflow',
            protocol: 'chat-completions',
            label: 'Tierflow',
            enabled: true,
            apiKey: 'sk-test',
            baseUrl: 'https://llm.test/v1',
            model: 'tierflow',
            models: ['tierflow'],
            extraParams: {},
            options: {},
        },
    ],
};

interface FakeQueue {
    sent: unknown[];
    send: (message: unknown) => Promise<void>;
}

function fakeQueue(): FakeQueue {
    const sent: unknown[] = [];
    return {
        sent,
        send: async (message: unknown) => {
            sent.push(message);
        },
    };
}

interface TelegramRecorder {
    /** 每个 message_id 的全部文本版本(发送 + 历次编辑) */
    messages: { id: number; texts: string[] }[];
    sendMessageTexts: string[];
    finalTexts: () => string[];
}

/** 记录型 Telegram 桩;llmResponse 提供时同时充当 LLM 端点 */
function installTelegramStub(llmResponse?: () => Response): TelegramRecorder {
    const messages: { id: number; texts: string[] }[] = [];
    const sendMessageTexts: string[] = [];
    let nextId = 1000;
    globalThis.fetch = (async (input: any, init?: any) => {
        const url = `${input}`;
        if (url.includes('api.telegram.org')) {
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url.includes('/getMe')) {
                return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: 'JSS_ChatBot' } });
            }
            if (url.includes('/sendMessage')) {
                const record = { id: nextId++, texts: [body.text as string] };
                messages.push(record);
                sendMessageTexts.push(body.text as string);
                return jsonResponse({ ok: true, result: { message_id: record.id } });
            }
            if (url.includes('/editMessageText')) {
                const record = messages.find(m => m.id === body.message_id);
                record?.texts.push(body.text as string);
                return jsonResponse({ ok: true, result: { message_id: body.message_id } });
            }
            return jsonResponse({ ok: true, result: { message_id: 7 } });
        }
        if (url.startsWith('https://llm.test/') && llmResponse) {
            return llmResponse();
        }
        throw new Error(`unexpected fetch: ${url}`);
    }) as any;
    return { messages, sendMessageTexts, finalTexts: () => messages.map(m => m.texts.at(-1) ?? '') };
}

function textUpdate(messageId: number, text = 'hello'): Telegram.Update {
    return {
        update_id: messageId,
        message: {
            message_id: messageId,
            date: 1700000000,
            chat: { id: USER, type: 'private' },
            from: { id: USER, is_bot: false, first_name: 'U' },
            text,
        },
    } as Telegram.Update;
}

function webhookRequest(update: Telegram.Update): Request {
    return new Request(`https://worker.test/telegram/${TOKEN}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(update),
    });
}

function queueMessage(body: unknown) {
    return { body, ack: vi.fn(), retry: vi.fn() };
}

function batchOf(message: ReturnType<typeof queueMessage>): QueueBatchLike {
    return { queue: 'tg-updates', messages: [message] } as unknown as QueueBatchLike;
}

function envFor(kv: unknown, queue: FakeQueue | null) {
    // ENV.merge 对 TG_UPDATES_QUEUE 是粘性赋值(生产绑定恒定,无碍);
    // 用例间要切换有/无队列时直接复位单例字段
    ENV.UPDATES_QUEUE = queue;
    return { DATABASE: kv, TELEGRAM_TOKEN: TOKEN, TG_UPDATES_QUEUE: queue };
}

describe('webhook queue offload', () => {
    it('enqueues the raw update and returns 200 without handling it inline', async () => {
        const recorder = installTelegramStub();
        const queue = fakeQueue();
        const app = makeApp();
        const update = textUpdate(501);
        const resp = await app.fetch(webhookRequest(update), envFor(statefulKV(NO_LLM_CONFIG), queue));
        expect(resp.status).toBe(200);
        // 只入队:消息体是原始 update + 路径 token,Telegram 侧零调用(未内联处理)
        expect(queue.sent).toHaveLength(1);
        expect(queue.sent[0]).toMatchObject({ kind: 'update', token: TOKEN });
        expect((queue.sent[0] as any).update).toEqual(JSON.parse(JSON.stringify(update)));
        expect(recorder.messages).toHaveLength(0);
        expect(recorder.sendMessageTexts).toHaveLength(0);
    });

    it('falls back to the legacy inline path when no queue binding exists', async () => {
        const recorder = installTelegramStub();
        const app = makeApp();
        const resp = await app.fetch(webhookRequest(textUpdate(502)), envFor(statefulKV(NO_LLM_CONFIG), null));
        expect(resp.status).toBe(200);
        // 无队列 + 无 ExecutionContext:同步处理到底(LLM 未配置的固定回复
        // 经占位消息编辑落账,故查每条消息的最终文本)
        expect(recorder.finalTexts().some(t => t.includes('LLM is not enable'))).toBe(true);
    });
});

describe('queue consumer', () => {
    it('processes a plain update end-to-end through the same handleUpdate chain and acks', async () => {
        const recorder = installTelegramStub();
        const app = makeApp();
        const message = queueMessage({ kind: 'update', token: TOKEN, update: textUpdate(601) });
        await app.queue(batchOf(message), envFor(statefulKV(NO_LLM_CONFIG), null));
        expect(message.ack).toHaveBeenCalledTimes(1);
        expect(message.retry).not.toHaveBeenCalled();
        expect(recorder.finalTexts().some(t => t.includes('LLM is not enable'))).toBe(true);
    });

    it('schedules a queue retry (not ack) when handling throws before completion', async () => {
        installTelegramStub();
        const app = makeApp();
        // 空 update:构造会话上下文时抛 'Chat id not found',处理未完成;
        // 去重标记只在成功后落,重投不会被吞(见 app-webhook 的去重用例)
        const message = queueMessage({ kind: 'update', token: TOKEN, update: { update_id: 602 } });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await app.queue(batchOf(message), envFor(statefulKV(NO_LLM_CONFIG), null));
        } finally {
            errorSpy.mockRestore();
        }
        expect(message.retry).toHaveBeenCalledTimes(1);
        expect(message.ack).not.toHaveBeenCalled();
    });

    it('acks and drops unknown message bodies instead of retrying forever', async () => {
        installTelegramStub();
        const app = makeApp();
        const message = queueMessage({ kind: 'something-else' });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await app.queue(batchOf(message), envFor(statefulKV(NO_LLM_CONFIG), null));
        } finally {
            errorSpy.mockRestore();
        }
        expect(message.ack).toHaveBeenCalledTimes(1);
        expect(message.retry).not.toHaveBeenCalled();
    });

    it('acks silently when the continuation state is already gone (idempotent redelivery)', async () => {
        installTelegramStub();
        const app = makeApp();
        const message = queueMessage({ kind: 'delivery-continuation', id: 'no-such-id' });
        await app.queue(batchOf(message), envFor(statefulKV(NO_LLM_CONFIG), null));
        expect(message.ack).toHaveBeenCalledTimes(1);
        expect(message.retry).not.toHaveBeenCalled();
    });
});

describe('delivery continuation across hops', () => {
    it('delivers a 45-chunk text over two hops, in order, exactly once, then cleans up', async () => {
        const recorder = installTelegramStub();
        const queue = fakeQueue();
        const kv = statefulKV(NO_LLM_CONFIG);
        // 45 段 × 4096 字:单跳预算 38 次调用投不完,必须跨跳
        const chunks = Array.from({ length: 45 }, (_, i) => `#${String(i).padStart(3, '0')}${'z'.repeat(4092)}`);
        const fullText = chunks.join('');
        const state: DeliveryContinuationState = {
            version: 1,
            id: 'cont-two-hop',
            token: TOKEN,
            chatId: USER,
            chatType: 'private',
            replyToMessageId: 7,
            editMessageId: null,
            firstChunkRich: false,
            remainingText: fullText,
            hops: 0,
            createdAt: Date.now(),
        };
        kv.store.set('delivery:continuation:cont-two-hop', JSON.stringify(state));
        const app = makeApp();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            // 第一跳:预算(38)用满即停,剩余游标回写 KV 并发出接力消息
            const hop1 = queueMessage({ kind: 'delivery-continuation', id: 'cont-two-hop' });
            await app.queue(batchOf(hop1), envFor(kv, queue));
            expect(hop1.ack).toHaveBeenCalledTimes(1);
            expect(hop1.retry).not.toHaveBeenCalled();
            expect(recorder.sendMessageTexts.length).toBe(38);
            expect(queue.sent).toEqual([{ kind: 'delivery-continuation', id: 'cont-two-hop' }]);
            const saved = JSON.parse(kv.store.get('delivery:continuation:cont-two-hop')!);
            expect(saved.remainingText).toBe(fullText.slice(38 * 4096));
            expect(saved.hops).toBe(1);

            // 第二跳:新额度下投完剩余 7 段,KV 记录清理
            const hop2 = queueMessage(queue.sent[0]);
            await app.queue(batchOf(hop2), envFor(kv, queue));
            expect(hop2.ack).toHaveBeenCalledTimes(1);
            expect(kv.store.has('delivery:continuation:cont-two-hop')).toBe(false);
        } finally {
            errorSpy.mockRestore();
        }
        // 全文按序、只投一次:45 段拼接与原文逐字相等
        expect(recorder.sendMessageTexts).toHaveLength(45);
        expect(recorder.sendMessageTexts.join('')).toBe(fullText);
    });

    it('defers an over-budget chat delivery to a continuation hop instead of failing', async () => {
        // 20000 字流式回答:单跳内流式编辑 + 渐进定稿必然烧穿 38 次预算,
        // 尾部应经 KV + 队列续跑在第二跳完整送达(不丢尾、不重复)
        const segments = Array.from({ length: 500 }, (_, i) => `#${String(i).padStart(3, '0')}${'z'.repeat(36)}`);
        const answer = segments.join('');
        const sseBody = [
            ...segments.map(
                content => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}`,
            ),
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
            'data: [DONE]',
        ].join('\n\n');
        const recorder = installTelegramStub(
            () => new Response(`${sseBody}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        );
        const queue = fakeQueue();
        const kv = statefulKV(LLM_CONFIG);
        const app = makeApp();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const hop1 = queueMessage({ kind: 'update', token: TOKEN, update: textUpdate(701, '写一篇两万字的长文') });
            await app.queue(batchOf(hop1), envFor(kv, queue));
            expect(hop1.ack).toHaveBeenCalledTimes(1);
            expect(hop1.retry).not.toHaveBeenCalled();
            // 本跳没有把全文投完:续跑状态已落 KV,游标是原文的精确后缀
            // (已定稿的前缀不在其中),接力消息已入队
            const continuationKeys = [...kv.store.keys()].filter(k => k.startsWith('delivery:continuation:'));
            expect(continuationKeys).toHaveLength(1);
            const state = JSON.parse(kv.store.get(continuationKeys[0])!);
            expect(state.remainingText.length).toBeGreaterThan(0);
            expect(state.remainingText.length).toBeLessThan(answer.length);
            expect(answer.endsWith(state.remainingText)).toBe(true);
            expect(queue.sent).toHaveLength(1);
            expect(queue.sent[0]).toMatchObject({ kind: 'delivery-continuation' });

            // 第二跳:续跑把尾部投完,全文按序拼回原文,KV 清理干净
            const hop2 = queueMessage(queue.sent[0]);
            await app.queue(batchOf(hop2), envFor(kv, queue));
            expect(hop2.ack).toHaveBeenCalledTimes(1);
            expect(recorder.finalTexts().join('')).toBe(answer);
            expect([...kv.store.keys()].filter(k => k.startsWith('delivery:continuation:'))).toHaveLength(0);
        } finally {
            errorSpy.mockRestore();
        }
    });
});
