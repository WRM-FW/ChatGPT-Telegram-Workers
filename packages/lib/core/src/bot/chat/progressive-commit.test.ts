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

function buildChunks(count: number, tailText?: string): string[] {
    const chunks = Array.from({ length: count }, (_, i) => uniqueChunk(i));
    if (tailText) {
        chunks.push(tailText);
    }
    return chunks;
}

function sseBody(chunks: string[]): string {
    const lines = chunks.map(
        content => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}`,
    );
    lines.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`);
    lines.push('data: [DONE]');
    return `${lines.join('\n\n')}\n\n`;
}

/**
 * 逐段吐出 chunks、被读完后让流报错的响应(模拟生成中途被中断)。
 * 用 pull 逐段喂:同步 enqueue 后立即 error 会连已排队的数据一起丢弃,
 * 测不出「先吐了一部分」的中断形态。
 */
function sseErrorBody(chunks: string[]): Response {
    const encoder = new TextEncoder();
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index < chunks.length) {
                const content = chunks[index++];
                controller.enqueue(
                    encoder.encode(
                        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`,
                    ),
                );
                return;
            }
            controller.error(new Error('boom'));
        },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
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
    deletedIds: number[];
    finalTexts: () => string[];
}

/**
 * 记录型 Telegram 桩:sendMessage 分配递增 message_id,editMessageText 按
 * message_id 落账,deleteMessage 标记删除。editHook 可对每次编辑改判结果
 * (返回一个 Response 表示拦截、返回 null 表示放行)。
 */
function installTelegramStub(llmResponse: () => Response, editHook?: (body: any) => Response | null): TelegramRecorder {
    const messages: RecordedMessage[] = [];
    const deletedIds: number[] = [];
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
                const intercepted = editHook?.(body);
                if (intercepted) {
                    return intercepted;
                }
                const record = messages.find(m => m.id === body.message_id);
                record?.texts.push(body.text);
                return jsonResponse({ ok: true, result: { message_id: body.message_id } });
            }
            if (url.includes('/deleteMessage')) {
                deletedIds.push(body.message_id);
                const record = messages.find(m => m.id === body.message_id);
                if (record) {
                    record.deleted = true;
                }
                return jsonResponse({ ok: true, result: true });
            }
            return jsonResponse({ ok: true, result: { message_id: 7 } });
        }
        if (url.startsWith('https://llm.test/')) {
            return llmResponse();
        }
        throw new Error(`unexpected fetch: ${url}`);
    }) as any;
    return {
        messages,
        deletedIds,
        finalTexts: () => messages.filter(m => !m.deleted).map(m => m.texts.at(-1) ?? ''),
    };
}

function serverError(): Response {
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

/** 定稿编辑的特征:纯文本(parse_mode 缺省)、无流式「...」后缀、长度达到定稿阈值 */
function isCommitEdit(body: any): boolean {
    return (
        body.parse_mode === undefined &&
        typeof body.text === 'string' &&
        !body.text.endsWith('\n...') &&
        body.text.length >= 1200
    );
}

describe('progressive commit delivery', () => {
    it('commits segments progressively and delivers only the tail at the end, in order', async () => {
        const chunks = buildChunks(87, 'END!'.repeat(5));
        const answer = chunks.join(''); // 3480 + 20 = 3500 字
        const recorder = installTelegramStub(() => new Response(sseBody(chunks), { status: 200 }));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
            // 3500 字:在 1200、2400 两处定稿,最终投递只发剩余 1100 字尾部;
            // 三条消息的最终文本按序拼接恰为全文,无一带流式「...」后缀
            const finals = recorder.finalTexts();
            expect(finals).toHaveLength(3);
            expect(finals[0]).toBe(answer.slice(0, 1200));
            expect(finals[1]).toBe(answer.slice(1200, 2400));
            expect(finals[2]).toBe(answer.slice(2400));
            expect(finals.join('')).toBe(answer);
            for (const text of finals) {
                expect(text.endsWith('\n...')).toBe(false);
            }
            expect(recorder.deletedIds).toHaveLength(0);
        } finally {
            errorSpy.mockRestore();
        }
    }, 20_000);

    it('keeps committed segments delivered exactly once when the stream breaks mid-way', async () => {
        const chunks = buildChunks(40);
        const partial = chunks.join(''); // 1600 字,定稿点在 1200
        const recorder = installTelegramStub(() => sseErrorBody(chunks));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
            // 流在 1600 字后中断:已定稿的 1200 字片段只出现一次、不重发;
            // 尾部(剩余 400 字 + 中断注记)由最终投递落上,顺序拼接为完整结果
            const finals = recorder.finalTexts();
            expect(finals).toHaveLength(2);
            expect(finals[0]).toBe(partial.slice(0, 1200));
            expect(finals[1]).toBe(`${partial.slice(1200)}\nError: boom`);
            expect(finals.join('')).toBe(`${partial}\nError: boom`);
        } finally {
            errorSpy.mockRestore();
        }
    }, 20_000);

    it('retries a failed commit through the sender retry path and still commits exactly once', async () => {
        const chunks = buildChunks(87, 'END!'.repeat(5));
        const answer = chunks.join('');
        let commitAttempts = 0;
        const recorder = installTelegramStub(
            () => new Response(sseBody(chunks), { status: 200 }),
            body => {
                if (isCommitEdit(body)) {
                    commitAttempts++;
                    if (commitAttempts === 1) {
                        // 首次定稿直发失败一次,靠 MessageSender 既有分段重试接住
                        return serverError();
                    }
                }
                return null;
            },
        );
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
            expect(commitAttempts).toBeGreaterThanOrEqual(2);
            const finals = recorder.finalTexts();
            expect(finals.join('')).toBe(answer);
            expect(finals.filter(t => t === answer.slice(0, 1200))).toHaveLength(1);
        } finally {
            errorSpy.mockRestore();
        }
    }, 20_000);

    it('falls back to full final delivery when commits keep failing, without duplicating segments', async () => {
        const chunks = buildChunks(87, 'END!'.repeat(5));
        const answer = chunks.join('');
        const recorder = installTelegramStub(
            () => new Response(sseBody(chunks), { status: 200 }),
            // 定稿编辑全程失败(最终投递走富文本路径,不受此拦截影响)
            body => (isCommitEdit(body) ? serverError() : null),
        );
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
            // 没有任何片段定稿成功:最终投递把全文一次性落上,不缺不重
            const finals = recorder.finalTexts();
            expect(finals).toHaveLength(1);
            expect(finals[0]).toBe(answer);
            const logged = errorSpy.mock.calls.map(args => args.join(' ')).join('\n');
            expect(logged).toContain('progressive commit failed');
        } finally {
            errorSpy.mockRestore();
        }
    }, 20_000);

    it('deletes the leftover placeholder instead of sending an empty tail when everything is committed', async () => {
        const chunks = buildChunks(30);
        const answer = chunks.join(''); // 恰好 1200 字:一次流式回调即触发定稿且定稿即全文
        const recorder = installTelegramStub(() => new Response(sseBody([answer]), { status: 200 }));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        try {
            await handleUpdate(TOKEN, UPDATE);
            // 消息一:占位被定稿为全文,只出现一次;消息二:定稿后新开的占位,
            // 尾部为空被删除收尾,不留「...」残影、也不发空消息
            expect(recorder.messages).toHaveLength(2);
            expect(recorder.messages[0].texts.at(-1)).toBe(answer);
            expect(recorder.messages[1].deleted).toBe(true);
            expect(recorder.deletedIds).toEqual([recorder.messages[1].id]);
            expect(recorder.finalTexts()).toEqual([answer]);
        } finally {
            errorSpy.mockRestore();
        }
    }, 20_000);
});
