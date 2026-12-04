import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it, vi } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { handleUpdate } from '../handler/index';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const TOKEN = '123:ABC';
const USER = 1001;

/** 每段 40 字且带唯一序号(避免周期性文本让不同偏移的切片恰好相等) */
function uniqueChunk(index: number): string {
    return `#${String(index).padStart(3, '0')}${'z'.repeat(36)}`;
}

function sseBody(chunks: string[]): string {
    const lines = chunks.map(
        content => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}`,
    );
    lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`);
    lines.push('data: [DONE]');
    return `${lines.join('\n\n')}\n\n`;
}

function seedEnv(): void {
    ENV.merge({
        TELEGRAM_TOKEN: TOKEN,
        DATABASE: {
            async get(key: string) {
                return key === 'config:global'
                    ? JSON.stringify({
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
                      })
                    : null;
            },
            async put() {},
            async delete() {},
        } as any,
        TAVILY_API_KEY: 'tvly-test',
    });
    ENV.ADMIN_ID = `${USER}`;
    ENV.getConfigStore().invalidate();
}

const UPDATE = {
    update_id: 1,
    message: {
        message_id: 10,
        date: 1700000000,
        chat: { id: USER, type: 'private' },
        from: { id: USER, is_bot: false, first_name: 'U' },
        text: '写一段长回答',
    },
} as Telegram.Update;

interface RecordedMessage {
    id: number;
    texts: string[];
    deleted: boolean;
}

interface TelegramRecorder {
    messages: RecordedMessage[];
    finalTexts: () => string[];
}

/**
 * 记录型桩(与 progressive-commit.test 同款):Telegram 按 message_id 落账;
 * LLM 首轮非流式请求按 mode 回 tool_calls 或纯文本,流式请求回 SSE 长文;
 * Tavily 回一条带信息源的结果。
 */
function installStub(mode: 'tool' | 'plain', chunks: string[]): TelegramRecorder {
    const messages: RecordedMessage[] = [];
    let nextId = 1000;
    globalThis.fetch = (async (input: any, init?: any) => {
        const url = `${input}`;
        if (url.includes('api.telegram.org')) {
            const body = init?.body ? JSON.parse(init.body) : {};
            if (url.includes('/getMe')) {
                return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: 'JSS_ChatBot' } });
            }
            if (url.includes('/sendMessage')) {
                const record: RecordedMessage = { id: nextId++, texts: [body.text], deleted: false };
                messages.push(record);
                return jsonResponse({ ok: true, result: { message_id: record.id } });
            }
            if (url.includes('/editMessageText')) {
                const record = messages.find(m => m.id === body.message_id);
                record?.texts.push(body.text);
                return jsonResponse({ ok: true, result: { message_id: body.message_id } });
            }
            if (url.includes('/deleteMessage')) {
                const record = messages.find(m => m.id === body.message_id);
                if (record) {
                    record.deleted = true;
                }
                return jsonResponse({ ok: true, result: true });
            }
            return jsonResponse({ ok: true, result: { message_id: 7 } });
        }
        if (url.startsWith('https://api.tavily.com/')) {
            return jsonResponse({
                answer: '北京晴。',
                results: [{ title: '天气', url: 'https://example.com', content: '晴天' }],
            });
        }
        if (url.startsWith('https://llm.test/')) {
            const body = init?.body ? JSON.parse(init.body) : {};
            if (body.stream) {
                return new Response(sseBody(chunks), {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                });
            }
            if (mode === 'tool') {
                return jsonResponse({
                    choices: [
                        {
                            message: {
                                role: 'assistant',
                                content: '',
                                tool_calls: [
                                    {
                                        id: 'call_1',
                                        type: 'function',
                                        function: { name: 'web_search', arguments: '{"query":"北京天气"}' },
                                    },
                                ],
                            },
                            finish_reason: 'tool_calls',
                        },
                    ],
                });
            }
            return jsonResponse({
                choices: [{ message: { role: 'assistant', content: '非流式版本' }, finish_reason: 'stop' }],
            });
        }
        throw new Error(`unexpected fetch: ${url}`);
    }) as any;
    return {
        messages,
        finalTexts: () => messages.filter(m => !m.deleted).map(m => m.texts.at(-1) ?? ''),
    };
}

describe('search service label across progressive commits', () => {
    it('appends the Tavily label exactly once, at the very end of the full answer', async () => {
        const chunks = Array.from({ length: 87 }, (_, i) => uniqueChunk(i));
        chunks.push('END!'.repeat(5));
        const body = chunks.join(''); // 3500 字正文,流式期间在 1200/2400 两处定稿
        const recorder = installStub('tool', chunks);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
        } finally {
            errorSpy.mockRestore();
        }
        const expected = `${body}\n\n（本回答使用了联网搜索）\n天气：https://example.com\n\n搜索服务：Tavily`;
        const finals = recorder.finalTexts();
        expect(finals).toHaveLength(3);
        // 已定稿片段是正文的精确前缀,标注只在未定稿尾部里出现一次
        expect(finals[0]).toBe(expected.slice(0, 1200));
        expect(finals[1]).toBe(expected.slice(1200, 2400));
        expect(finals[2]).toBe(expected.slice(2400));
        expect(finals.join('')).toBe(expected);
        expect(finals.join('').match(/搜索服务：/g)).toHaveLength(1);
        expect(finals[0]).not.toContain('搜索服务');
        expect(finals[1]).not.toContain('搜索服务');
        expect(finals.at(-1)?.endsWith('搜索服务：Tavily')).toBe(true);
    });

    it('appends the 未调用 label exactly once when the model never searches', async () => {
        const chunks = Array.from({ length: 87 }, (_, i) => uniqueChunk(i));
        chunks.push('END!'.repeat(5));
        const body = chunks.join('');
        const recorder = installStub('plain', chunks);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
        } finally {
            errorSpy.mockRestore();
        }
        const expected = `${body}\n\n搜索服务：未调用`;
        const finals = recorder.finalTexts();
        expect(finals.join('')).toBe(expected);
        expect(finals.join('').match(/搜索服务：/g)).toHaveLength(1);
        expect(finals.at(-1)?.endsWith('搜索服务：未调用')).toBe(true);
    });
});
