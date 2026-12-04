import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it, vi } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { handleUpdate } from '../handler/index';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const TOKEN = '123:ABC';
const USER = 1001;
const ANSWER_CHUNK = '流式回答内容片段。'.repeat(4); // 每段 36 字,跨过 30 字推送步长
const ANSWER = ANSWER_CHUNK.repeat(10); // 全文 360 字,流式期间约触发 10 次编辑

function sseBody(): string {
    const lines: string[] = [];
    for (let i = 0; i < 10; i++) {
        lines.push(
            `data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER_CHUNK }, finish_reason: null }] })}`,
        );
    }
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
    });
    ENV.ADMIN_ID = `${USER}`;
    ENV.getConfigStore().invalidate();
}

describe('stream edit circuit breaker', () => {
    it('stops streaming edits after a network-level edit failure but still runs final delivery', async () => {
        const editTexts: string[] = [];
        globalThis.fetch = (async (input: any, init?: any) => {
            const url = `${input}`;
            if (url.includes('api.telegram.org')) {
                if (url.includes('/getMe')) {
                    return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: 'JSS_ChatBot' } });
                }
                if (url.includes('/editMessageText')) {
                    const body = init?.body ? JSON.parse(init.body) : {};
                    editTexts.push(body.text);
                    // 编辑请求在网络层即时 reject(2026-12-04 14:07 实测形态)
                    throw Object.assign(new TypeError('fetch failed'), { cause: new Error('read ECONNRESET') });
                }
                return jsonResponse({ ok: true, result: { message_id: 7 } });
            }
            if (url.startsWith('https://llm.test/')) {
                return new Response(sseBody(), { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            throw new Error(`unexpected fetch: ${url}`);
        }) as any;
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        seedEnv();
        const update = {
            update_id: 1,
            message: {
                message_id: 10,
                date: 1700000000,
                chat: { id: USER, type: 'private' },
                from: { id: USER, is_bot: false, first_name: 'U' },
                text: '写一段长回答',
            },
        } as Telegram.Update;
        try {
            // 整轮必须完成(不冻结):生成照常跑完,定稿投递照常尝试
            await handleUpdate(TOKEN, update);
            const logged = errorSpy.mock.calls.map(args => args.join(' ')).join('\n');
            // 熔断日志只出现一次:第一次流式编辑网络层失败后,剩余约 9 次
            // 流式编辑全部跳过,不再逐次重跑投递级联
            expect(logged.match(/stream edit failed at network level/g)).toHaveLength(1);
            // 编辑调用次数:流式阶段仅第一次编辑的级联(直发 1 + 分段 3)=4,
            // 定稿阶段 sendFinalAnswer 的级联(富文本 4 + 两轮纯文本重试 8
            // + 兜底 4)=16,合计 20;未熔断时流式阶段就会有约 40 次
            expect(editTexts).toHaveLength(20);
            // 定稿投递确实尝试过全文(最后的兜底单发带的是完整答案)
            expect(editTexts.at(-1)).toBe(ANSWER);
        } finally {
            errorSpy.mockRestore();
        }
    }, 20_000);
});
