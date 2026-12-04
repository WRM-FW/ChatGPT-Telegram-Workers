import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { Update2MessageHandler } from '@chatgpt-telegram-workers/telegram';
import { handleUpdate } from './index';
import { OldMessageFilter } from './handlers';

const TOKEN = '123:ABC';
const USER = 1001;
const LAST_MESSAGE_KEY = 'last_message_id:history:1001:123';

/** 有状态的假 KV:get/put 真正落 Map,跨多次投递可见 */
function statefulKV(config?: unknown) {
    const store = new Map<string, string>();
    if (config !== undefined) {
        store.set('config:global', JSON.stringify(config));
    }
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

function fakeContext(): any {
    return { SHARE_CONTEXT: { lastMessageKey: LAST_MESSAGE_KEY } };
}

function fakeMessage(messageId: number): Telegram.Message {
    return {
        message_id: messageId,
        date: 1700000000,
        chat: { id: USER, type: 'private' },
        from: { id: USER, is_bot: false, first_name: 'U' },
        text: 'hello',
    } as Telegram.Message;
}

function markedIds(kv: any): number[] {
    const raw = kv.store.get(LAST_MESSAGE_KEY);
    return raw ? (JSON.parse(raw) as number[]) : [];
}

/** 与 handler/index.ts 相同的组装方式:过滤器只检查,完成钩子落标记 */
function buildChain(filter: OldMessageFilter, downstream: (calls: { count: number }) => any, calls: { count: number }) {
    return new Update2MessageHandler(
        [
            filter,
            {
                handle: async () => {
                    calls.count++;
                    return downstream(calls);
                },
            },
        ],
        { onMessageHandled: (message, context) => filter.markProcessed(message, context) },
    );
}

describe('OldMessageFilter: mark only after successful handling', () => {
    it('checks without marking: handle alone never writes the processed list', async () => {
        const kv = statefulKV();
        ENV.DATABASE = kv;
        ENV.CONFIG = { settings: { safeMode: true } } as any;
        const filter = new OldMessageFilter();
        await expect(filter.handle(fakeMessage(55), fakeContext())).resolves.toBeNull();
        expect(markedIds(kv)).toEqual([]);
    });

    it('reprocesses a redelivery when the first handling failed, then ignores it after success', async () => {
        const kv = statefulKV();
        ENV.DATABASE = kv;
        ENV.CONFIG = { settings: { safeMode: true } } as any;
        const filter = new OldMessageFilter();
        const calls = { count: 0 };
        const chain = buildChain(
            filter,
            c => {
                if (c.count === 1) {
                    throw new Error('handling blew up');
                }
                return null;
            },
            calls,
        );
        const update = { update_id: 1, message: fakeMessage(55) } as Telegram.Update;
        // 首次处理抛错:不落标记
        await expect(chain.handle(update, fakeContext())).rejects.toThrow('handling blew up');
        expect(markedIds(kv)).toEqual([]);
        // 同一 message_id 重发:被放行重新处理,这次成功并落标记
        await expect(chain.handle(update, fakeContext())).resolves.toBeNull();
        expect(calls.count).toBe(2);
        expect(markedIds(kv)).toEqual([55]);
        // 成功后再重发:被当作旧消息忽略,下游不再被调用
        await expect(chain.handle(update, fakeContext())).rejects.toThrow('Ignore old message');
        expect(calls.count).toBe(2);
    });

    it('marks after a handler finishes the chain early with a Response', async () => {
        const kv = statefulKV();
        ENV.DATABASE = kv;
        ENV.CONFIG = { settings: { safeMode: true } } as any;
        const filter = new OldMessageFilter();
        const calls = { count: 0 };
        const chain = buildChain(filter, () => new Response('handled', { status: 200 }), calls);
        const update = { update_id: 1, message: fakeMessage(56) } as Telegram.Update;
        const resp = await chain.handle(update, fakeContext());
        expect(resp?.status).toBe(200);
        expect(markedIds(kv)).toEqual([56]);
        await expect(chain.handle(update, fakeContext())).rejects.toThrow('Ignore old message');
        expect(calls.count).toBe(1);
    });

    it('does nothing when safeMode is off', async () => {
        const kv = statefulKV();
        ENV.DATABASE = kv;
        ENV.CONFIG = { settings: { safeMode: false } } as any;
        const filter = new OldMessageFilter();
        const calls = { count: 0 };
        const chain = buildChain(
            filter,
            () => {
                throw new Error('always fails');
            },
            calls,
        );
        const update = { update_id: 1, message: fakeMessage(57) } as Telegram.Update;
        await expect(chain.handle(update, fakeContext())).rejects.toThrow('always fails');
        await expect(chain.handle(update, fakeContext())).rejects.toThrow('always fails');
        expect(calls.count).toBe(2);
        expect(markedIds(kv)).toEqual([]);
    });
});

describe('handleUpdate: dedup marking through the real chain', () => {
    function seedChatEnv(kv: any): void {
        ENV.merge({
            TELEGRAM_TOKEN: TOKEN,
            DATABASE: kv,
        });
        ENV.ADMIN_ID = `${USER}`;
        ENV.getConfigStore().invalidate();
    }

    function stubTelegram(sent: string[]): void {
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = `${input}`;
            if (url.includes('api.telegram.org')) {
                const body = init?.body ? JSON.parse(init.body) : {};
                if (typeof body.text === 'string') {
                    sent.push(body.text);
                }
                return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
            throw new Error(`unexpected fetch: ${url}`);
        }) as any;
    }

    it('ignores a redelivery after successful handling and sends the reply only once', async () => {
        const kv = statefulKV({
            settings: { allowAllUsers: false, allowedUserIds: [`${USER}`], allowedGroupIds: [], safeMode: true },
            chatProviders: [],
        });
        seedChatEnv(kv);
        const sent: string[] = [];
        stubTelegram(sent);
        const update = {
            update_id: 1,
            message: {
                message_id: 77,
                date: 1700000000,
                chat: { id: USER, type: 'private' },
                from: { id: USER, is_bot: false, first_name: 'U' },
                text: 'hello',
            },
        } as Telegram.Update;
        const first = await handleUpdate(TOKEN, update);
        expect(first?.status).toBe(200);
        // 无 LLM 时的回复只发一次,且 message_id 已在成功后落标记
        expect(sent.filter(t => t.includes('LLM is not enable'))).toHaveLength(1);
        expect(markedIds(kv)).toEqual([77]);
        // 同一条消息重发:被去重忽略,不再产生任何回复
        const sentBefore = sent.length;
        const second = await handleUpdate(TOKEN, update);
        expect(second?.status).toBe(500);
        expect(sent.length).toBe(sentBefore);
    });

    it('does not mark a message whose handling failed before completion', async () => {
        const kv = statefulKV({
            settings: { allowAllUsers: false, allowedUserIds: [`${USER}`], allowedGroupIds: [], safeMode: true },
            chatProviders: [],
        });
        seedChatEnv(kv);
        const sent: string[] = [];
        stubTelegram(sent);
        // 不支持的消息类型(sticker 无 text/caption/photo):MessageFilter
        // 在 OldMessageFilter 之前抛错,处理未完成,不许落标记
        const update = {
            update_id: 1,
            message: {
                message_id: 78,
                date: 1700000000,
                chat: { id: USER, type: 'private' },
                from: { id: USER, is_bot: false, first_name: 'U' },
                sticker: { file_id: 'stk', width: 512, height: 512, is_animated: false, is_video: false },
            },
        } as unknown as Telegram.Update;
        const first = await handleUpdate(TOKEN, update);
        expect(first?.status).toBe(500);
        expect(markedIds(kv)).toEqual([]);
        // 重发仍被放行重新处理(再次以同样的失败收尾,而不是被当旧消息吞掉)
        const second = await handleUpdate(TOKEN, update);
        expect(second?.status).toBe(500);
        const body = (await second!.text()) as string;
        expect(body).toContain('Not supported message type');
        expect(markedIds(kv)).toEqual([]);
    });
});
