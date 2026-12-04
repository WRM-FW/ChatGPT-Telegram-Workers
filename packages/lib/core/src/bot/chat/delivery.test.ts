import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it, vi } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import {
    configureTelegram,
    isNetworkDeliveryFailure,
    MessageSender,
    splitMessageText,
} from '@chatgpt-telegram-workers/telegram';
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
        expect(edits).toEqual(['最终回答文本\n\n搜索服务：未调用', '最终回答文本\n\n搜索服务：未调用']);
    });
});

/** 永不自行 settle、只在 AbortSignal 触发时按真实 fetch 语义 reject 的挂死请求 */
function hangingFetch(onCall?: (input: any, init?: any) => void): any {
    return (input: any, init?: any) =>
        new Promise((_resolve, reject) => {
            onCall?.(input, init);
            const signal: AbortSignal | undefined = init?.signal;
            if (!signal) {
                return;
            }
            if (signal.aborted) {
                reject(signal.reason);
                return;
            }
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
}

const TEST_MESSAGE = {
    message_id: 10,
    date: 1700000000,
    chat: { id: 1001, type: 'private' },
    from: { id: 1001, is_bot: false, first_name: 'U' },
    text: 'hi',
} as Telegram.Message;

describe('Telegram request timeout hardening', () => {
    it('times out a hung Telegram request and reports failure instead of hanging forever', async () => {
        configureTelegram({
            apiDomain: 'https://api.telegram.org',
            defaultParseMode: 'Markdown',
            renderMessage: null,
            apiRequestTimeoutMs: 50,
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        let calls = 0;
        // 只数编辑请求:同文件其它用例有 setTimeout 迟到的 sendChatAction
        // 可能落进本用例的 fetch 桩,不计入以免串扰
        globalThis.fetch = hangingFetch((input: any) => {
            if (`${input}`.includes('editMessageText')) {
                calls++;
            }
        });
        const sender = MessageSender.fromMessage('123:ABC', TEST_MESSAGE);
        sender.update({ message_id: 42 });
        const started = Date.now();
        try {
            const resp = await sender.sendPlainText('短文本');
            // 直发 1 次 + 分段逐段重试 3 次,每次都被单请求超时(50ms)掐断,
            // 最终如实返回失败(502),而不是整轮永久悬挂
            expect(calls).toBe(4);
            expect(resp.status).toBe(502);
            expect(Date.now() - started).toBeLessThan(10_000);
        } finally {
            errorSpy.mockRestore();
        }
    }, 15_000);

    it('falls back to a plain-text send after the primary final delivery path fails', async () => {
        const edits: string[] = [];
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = `${input}`;
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url.includes('api.telegram.org')) {
                if (url.includes('/getMe')) {
                    return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: 'JSS_ChatBot' } });
                }
                if (url.includes('/editMessageText')) {
                    edits.push(body.text);
                    if (edits.length <= 12) {
                        // 富文本 4 次(直发+分段 3 次)+ 两轮纯文本重试各 4 次 = 12 次全失败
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
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        ENV.merge({
            TELEGRAM_TOKEN: '123:ABC',
            DATABASE: {
                async get(key: string) {
                    return key === 'config:global'
                        ? JSON.stringify({
                              settings: {
                                  allowAllUsers: false,
                                  allowedUserIds: ['1001'],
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
                          })
                        : null;
                },
                async put() {},
                async delete() {},
            } as any,
            TAVILY_API_KEY: 'tvly-test',
        });
        ENV.ADMIN_ID = '1001';
        ENV.getConfigStore().invalidate();
        const update = {
            update_id: 1,
            message: {
                ...TEST_MESSAGE,
                chat: { id: 1001, type: 'private' },
                from: { id: 1001, is_bot: false, first_name: 'U' },
            },
        } as Telegram.Update;
        try {
            await handleUpdate('123:ABC', update);
            // 前 12 次编辑全失败后,兜底纯文本单发(第 13 次)把全文送达
            expect(edits).toHaveLength(13);
            expect(edits.at(-1)).toBe('最终回答文本\n\n搜索服务：未调用');
            expect(errorSpy.mock.calls.flat().join(' ')).toContain('plain-text fallback');
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('completes the round instead of freezing when every Telegram edit request stalls', async () => {
        configureTelegram({
            apiDomain: 'https://api.telegram.org',
            defaultParseMode: 'Markdown',
            renderMessage: null,
            apiRequestTimeoutMs: 50,
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        let editCalls = 0;
        const hang = hangingFetch(() => {
            editCalls++;
        });
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = `${input}`;
            if (url.includes('api.telegram.org')) {
                if (url.includes('/getMe')) {
                    return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: 'JSS_ChatBot' } });
                }
                if (url.includes('/editMessageText')) {
                    // 编辑请求全部挂死:连接不响应也不断开,只靠单请求超时收口
                    return hang(input, init);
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
            TELEGRAM_TOKEN: '123:ABC',
            DATABASE: {
                async get(key: string) {
                    return key === 'config:global'
                        ? JSON.stringify({
                              settings: {
                                  allowAllUsers: false,
                                  allowedUserIds: ['1001'],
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
                          })
                        : null;
                },
                async put() {},
                async delete() {},
            } as any,
            TAVILY_API_KEY: 'tvly-test',
        });
        ENV.ADMIN_ID = '1001';
        ENV.getConfigStore().invalidate();
        const update = {
            update_id: 1,
            message: {
                ...TEST_MESSAGE,
                chat: { id: 1001, type: 'private' },
                from: { id: 1001, is_bot: false, first_name: 'U' },
            },
        } as Telegram.Update;
        const started = Date.now();
        try {
            // 旧行为:第一次编辑挂死即整轮永久冻结;现在每段请求 50ms 超时、
            // 逐段重试与纯文本兜底依次收口,整轮在有限时间内完成(结果是
            // 投递失败留痕,而不是 webhook 无限悬挂)
            await handleUpdate('123:ABC', update);
            expect(editCalls).toBeGreaterThan(0);
            expect(Date.now() - started).toBeLessThan(25_000);
            expect(errorSpy.mock.calls.flat().join(' ')).toContain('final answer delivery failed');
        } finally {
            errorSpy.mockRestore();
        }
    }, 30_000);
});

describe('Telegram error logging', () => {
    it('logs the error name, message and cause for network-level send failures', async () => {
        configureTelegram({ apiDomain: 'https://api.telegram.org', defaultParseMode: 'Markdown', renderMessage: null });
        const failure = Object.assign(new TypeError('telegram socket exploded'), {
            cause: new Error('read ECONNRESET'),
        });
        globalThis.fetch = (async () => {
            throw failure;
        }) as any;
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const sender = MessageSender.fromMessage('123:ABC', TEST_MESSAGE);
        sender.update({ message_id: 42 });
        try {
            const resp = await sender.sendPlainText('短文本');
            // 全部尝试都在网络层抛错:合成 502 且带网络层失败标记
            expect(resp.status).toBe(502);
            expect(isNetworkDeliveryFailure(resp)).toBe(true);
            const logged = errorSpy.mock.calls.map(args => args.join(' ')).join('\n');
            // 日志字符串本身必须带错误名/消息/cause:此前只打错误对象,
            // Observability 只留下堆栈,14:07 那次 reject 的原因无从查起
            expect(logged).toContain('[telegram] direct send threw, falling back to chunked delivery');
            expect(logged).toContain('TypeError: telegram socket exploded');
            expect(logged).toContain('read ECONNRESET');
            expect(logged).toContain('attempt 1 threw: TypeError: telegram socket exploded');
        } finally {
            errorSpy.mockRestore();
        }
    });
});
