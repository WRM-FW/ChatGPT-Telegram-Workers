import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it, vi } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { configureTelegram, MessageSender, splitMessageText } from '@chatgpt-telegram-workers/telegram';
import { handleUpdate } from '../handler/index';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('splitMessageText', () => {
    it('keeps short text in one chunk', () => {
        expect(splitMessageText('hello')).toEqual(['hello']);
        expect(splitMessageText('a'.repeat(4096))).toEqual(['a'.repeat(4096)]);
    });

    it('prefers a paragraph boundary near the limit instead of a hard cut', () => {
        const text = `${'a'.repeat(3500)}\n\n${'b'.repeat(2000)}`;
        const chunks = splitMessageText(text);
        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toBe('a'.repeat(3500));
        expect(chunks[1]).toBe('b'.repeat(2000));
    });

    it('does not cut a URL when a newline boundary exists inside the window', () => {
        const url = `https://example.com/${'p'.repeat(200)}`;
        const text = `${'x'.repeat(3900)}\n${url}`;
        const chunks = splitMessageText(text);
        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toBe('x'.repeat(3900));
        expect(chunks[1]).toBe(url);
        for (const chunk of chunks) {
            expect(chunk.length).toBeLessThanOrEqual(4096);
        }
    });

    it('hard-cuts unbroken text at the limit', () => {
        const chunks = splitMessageText('a'.repeat(9000));
        expect(chunks.map(c => c.length)).toEqual([4096, 4096, 808]);
        expect(chunks.join('')).toBe('a'.repeat(9000));
    });

    it('never splits a surrogate pair at the cut point', () => {
        const text = `${'a'.repeat(4095)}😀${'b'.repeat(100)}`;
        const chunks = splitMessageText(text);
        expect(chunks[0]).toBe('a'.repeat(4095));
        expect(chunks[1].startsWith('😀')).toBe(true);
        expect(chunks.join('')).toBe(text);
    });
});

describe('MessageSender long-message delivery', () => {
    it('edits the tracked message with chunk 1 and sends the rest as new messages, delivering the full text', async () => {
        configureTelegram({ apiDomain: 'https://api.telegram.org', defaultParseMode: 'Markdown', renderMessage: null });
        const calls: { method: string; text: string; message_id?: number }[] = [];
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = `${input}`;
            const body = init?.body ? JSON.parse(init.body) : {};
            const method = url.split('/').at(-1) ?? '';
            calls.push({ method, text: body.text, message_id: body.message_id });
            return jsonResponse({ ok: true, result: { message_id: 42 } });
        }) as any;
        const message = {
            message_id: 10,
            date: 1700000000,
            chat: { id: 1001, type: 'private' },
            from: { id: 1001, is_bot: false, first_name: 'U' },
            text: 'hi',
        } as Telegram.Message;
        const sender = MessageSender.fromMessage('123:ABC', message);
        sender.update({ message_id: 42 });
        const longText = `${'甲'.repeat(3500)}\n\n${'乙'.repeat(2500)}`;
        const resp = await sender.sendPlainText(longText);
        expect(resp.status).toBe(200);
        // 第一片段编辑占位消息,其余片段新发;合起来是全文(仅切点换行被吃掉)
        expect(calls[0].method).toBe('editMessageText');
        expect(calls[0].message_id).toBe(42);
        expect(calls.slice(1).every(c => c.method === 'sendMessage')).toBe(true);
        expect(calls.map(c => c.text).join('')).toBe(longText.replace('\n\n', ''));
        for (const call of calls) {
            expect(call.text.length).toBeLessThanOrEqual(4096);
        }
    });

    it('treats "message is not modified" as delivered instead of re-sending a duplicate', async () => {
        configureTelegram({ apiDomain: 'https://api.telegram.org', defaultParseMode: 'Markdown', renderMessage: null });
        let count = 0;
        globalThis.fetch = (async () => {
            count++;
            return jsonResponse(
                { ok: false, error_code: 400, description: 'Bad Request: message is not modified' },
                400,
            );
        }) as any;
        const message = {
            message_id: 10,
            date: 1700000000,
            chat: { id: 1001, type: 'private' },
            from: { id: 1001, is_bot: false, first_name: 'U' },
            text: 'hi',
        } as Telegram.Message;
        const sender = MessageSender.fromMessage('123:ABC', message);
        sender.update({ message_id: 42 });
        await sender.sendPlainText('同样的内容');
        // 只尝试一次编辑,不再走分段回退新发一条重复消息
        expect(count).toBe(1);
    });

    it('retries a rate-limited middle chunk and still delivers the whole long message', async () => {
        configureTelegram({ apiDomain: 'https://api.telegram.org', defaultParseMode: 'Markdown', renderMessage: null });
        const calls: string[] = [];
        let bAttempts = 0;
        globalThis.fetch = (async (input: any, init?: any) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            calls.push(body.text);
            if (typeof body.text === 'string' && body.text.startsWith('B')) {
                bAttempts++;
                if (bAttempts === 1) {
                    return jsonResponse(
                        {
                            ok: false,
                            error_code: 429,
                            description: 'Too Many Requests: retry after 0',
                            parameters: { retry_after: 0 },
                        },
                        429,
                    );
                }
            }
            return jsonResponse({ ok: true, result: { message_id: 42 } });
        }) as any;
        const message = {
            message_id: 10,
            date: 1700000000,
            chat: { id: 1001, type: 'private' },
            from: { id: 1001, is_bot: false, first_name: 'U' },
            text: 'hi',
        } as Telegram.Message;
        const sender = MessageSender.fromMessage('123:ABC', message);
        sender.update({ message_id: 42 });
        const longText = `${'A'.repeat(3500)}\n\n${'B'.repeat(3500)}\n\n${'C'.repeat(1000)}`;
        const resp = await sender.sendPlainText(longText);
        expect(resp.status).toBe(200);
        // 中间片段被 429 后重试成功(B 出现两次:失败一次+成功一次),整篇完整投递
        expect(bAttempts).toBe(2);
        expect(calls.filter(t => t.startsWith('A'))).toHaveLength(1);
        expect(calls.filter(t => t.startsWith('C'))).toHaveLength(1);
    });

    it('keeps sending later chunks when a middle chunk fails permanently, and reports the failure', async () => {
        configureTelegram({ apiDomain: 'https://api.telegram.org', defaultParseMode: 'Markdown', renderMessage: null });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const calls: string[] = [];
        let bAttempts = 0;
        globalThis.fetch = (async (input: any, init?: any) => {
            const body = init?.body ? JSON.parse(init.body) : {};
            calls.push(body.text);
            if (typeof body.text === 'string' && body.text.startsWith('B')) {
                bAttempts++;
                return jsonResponse(
                    {
                        ok: false,
                        error_code: 500,
                        description: 'Internal Server Error',
                        parameters: { retry_after: 0 },
                    },
                    500,
                );
            }
            return jsonResponse({ ok: true, result: { message_id: 42 } });
        }) as any;
        const message = {
            message_id: 10,
            date: 1700000000,
            chat: { id: 1001, type: 'private' },
            from: { id: 1001, is_bot: false, first_name: 'U' },
            text: 'hi',
        } as Telegram.Message;
        const sender = MessageSender.fromMessage('123:ABC', message);
        sender.update({ message_id: 42 });
        const longText = `${'A'.repeat(3500)}\n\n${'B'.repeat(3500)}\n\n${'C'.repeat(1000)}`;
        try {
            const resp = await sender.sendPlainText(longText);
            // B 段重试耗尽(1+2 次)后被记录为缺失段,但 C 段照常发出,不整篇放弃;
            // 返回的响应状态如实反映投递不完整
            expect(bAttempts).toBe(3);
            expect(calls.filter(t => t.startsWith('C'))).toHaveLength(1);
            expect(resp.status).toBe(500);
            expect(errorSpy.mock.calls.flat().join(' ')).toContain('missing chunks');
        } finally {
            errorSpy.mockRestore();
        }
    });
});

describe('chatWithMessage final delivery retry', () => {
    const TOKEN = '123:ABC';
    const USER = 1001;

    function fakeKV(config: unknown) {
        return {
            async get(key: string) {
                return key === 'config:global' ? JSON.stringify(config) : null;
            },
            async put() {},
            async delete() {},
        } as any;
    }

    it('retries the final edit after a 429 (retry_after from the response body) and lands the full answer', async () => {
        const edits: string[] = [];
        let editAttempts = 0;
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = `${input}`;
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url.includes('api.telegram.org')) {
                if (url.includes('/getMe')) {
                    return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: 'JSS_ChatBot' } });
                }
                if (url.includes('/editMessageText')) {
                    editAttempts++;
                    edits.push(body.text);
                    if (editAttempts === 1) {
                        // Telegram 的 429:retry_after 在响应体 parameters 里,没有 Retry-After 头
                        return jsonResponse(
                            {
                                ok: false,
                                error_code: 429,
                                description: 'Too Many Requests: retry after 0',
                                parameters: { retry_after: 0 },
                            },
                            429,
                        );
                    }
                    return jsonResponse({ ok: true, result: { message_id: 7 } });
                }
                return jsonResponse({ ok: true, result: { message_id: 7 } });
            }
            if (url.startsWith('https://llm.test/')) {
                return jsonResponse({
                    choices: [{ message: { role: 'assistant', content: '最终回答文本' }, finish_reason: 'stop' }],
                });
            }
            throw new Error(`unexpected fetch: ${url}`);
        }) as any;
        ENV.merge({
            TELEGRAM_TOKEN: TOKEN,
            DATABASE: fakeKV({
                settings: {
                    allowAllUsers: false,
                    allowedUserIds: [`${USER}`],
                    allowedGroupIds: [],
                    groupChatBotEnable: true,
                    streamMode: false,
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
            }),
            TAVILY_API_KEY: 'tvly-test',
        });
        ENV.ADMIN_ID = `${USER}`;
        ENV.getConfigStore().invalidate();
        const update = {
            update_id: 1,
            message: {
                message_id: 10,
                date: 1700000000,
                chat: { id: USER, type: 'private' },
                from: { id: USER, is_bot: false, first_name: 'U' },
                text: '你好',
            },
        } as Telegram.Update;
        await handleUpdate(TOKEN, update);
        // 第一次最终编辑被 429 拒绝后重试成功,全文落上(旧行为:静默放弃,消息残留流式半截文本)
        expect(editAttempts).toBe(2);
        expect(edits).toEqual(['最终回答文本', '最终回答文本']);
    });
});
