import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { createApp, type ExecutionContextLike } from './app';

const TOKEN = '123:ABC';
const USER = 1001;

/** 有状态的假 KV:config 从 Map 读,处理标记等写入也落 Map */
function statefulKV() {
    const store = new Map<string, string>();
    store.set(
        'config:global',
        JSON.stringify({
            settings: { allowAllUsers: false, allowedUserIds: [`${USER}`], allowedGroupIds: [], safeMode: true },
            chatProviders: [],
        }),
    );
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

function webhookRequest(messageId: number): Request {
    const update = {
        update_id: messageId,
        message: {
            message_id: messageId,
            date: 1700000000,
            chat: { id: USER, type: 'private' },
            from: { id: USER, is_bot: false, first_name: 'U' },
            text: 'hello',
        },
    } as Telegram.Update;
    return new Request(`https://worker.test/telegram/${TOKEN}/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(update),
    });
}

interface Gate {
    release: () => void;
    sentTexts: string[];
}

/** Telegram 发送全部卡在 gate 上:release 前任何发送都不返回 */
function gatedTelegram(): Gate {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const sentTexts: string[] = [];
    globalThis.fetch = (async (_input: any, init?: any) => {
        await gate;
        const body = init?.body ? JSON.parse(init.body) : {};
        if (typeof body.text === 'string') {
            sentTexts.push(body.text);
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    }) as any;
    return { release, sentTexts };
}

const tick = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('telegram webhook ack', () => {
    it('returns 200 immediately with an ExecutionContext and finishes handling in the background', async () => {
        const kv = statefulKV();
        const telegram = gatedTelegram();
        const app = createApp({ onRequest: env => ENV.merge((env as Record<string, any>) ?? {}) });
        const background: Promise<unknown>[] = [];
        const ctx: ExecutionContextLike = {
            waitUntil(promise: Promise<unknown>) {
                background.push(promise);
            },
        };
        const env = { TELEGRAM_TOKEN: TOKEN, DATABASE: kv };
        // 发送还卡在 gate 上,fetch 就已经拿到 200:响应不再等处理完成
        const resp = await app.fetch(webhookRequest(501), env, ctx);
        expect(resp.status).toBe(200);
        expect(background).toHaveLength(1);
        expect(telegram.sentTexts).toEqual([]);
        // 放行后后台处理最终完成:占位与回复都发出,去重标记也已落
        telegram.release();
        await background[0];
        expect(telegram.sentTexts.some(t => t.includes('LLM is not enable'))).toBe(true);
        const marked = kv.store.get('last_message_id:history:1001:123');
        expect(marked ? (JSON.parse(marked) as number[]) : []).toEqual([501]);
    }, 15_000);

    it('processes synchronously before responding when no ExecutionContext is given', async () => {
        const kv = statefulKV();
        const telegram = gatedTelegram();
        const app = createApp({ onRequest: env => ENV.merge((env as Record<string, any>) ?? {}) });
        const env = { TELEGRAM_TOKEN: TOKEN, DATABASE: kv };
        let settled = false;
        const pending = app.fetch(webhookRequest(502), env).then(resp => {
            settled = true;
            return resp;
        });
        // gate 未放行时响应不得先行返回(旧同步语义)
        await tick(100);
        expect(settled).toBe(false);
        telegram.release();
        const resp = await pending;
        expect(resp.status).toBe(200);
        // 响应返回时处理已经完成:回复已发出
        expect(telegram.sentTexts.some(t => t.includes('LLM is not enable'))).toBe(true);
    }, 15_000);
});
