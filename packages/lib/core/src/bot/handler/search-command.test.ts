import type * as Telegram from 'telegram-bot-api-types';
import { describe, expect, it } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { handleUpdate } from './index';

const TOKEN = '123:ABC';
const USER = 1001;
const GROUP = -1001234567;
const BOT_NAME = 'JSS_ChatBot';

interface Recorded {
    telegramTexts: string[];
    llmBodies: any[];
    tavilyBodies: any[];
    pluginCalls: number;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** 按 URL 路由的 fetch 桩:Telegram API / LLM(chat-completions)/ Tavily / 插件目标 */
function stubFetchRouter(): Recorded {
    const recorded: Recorded = { telegramTexts: [], llmBodies: [], tavilyBodies: [], pluginCalls: 0 };
    globalThis.fetch = (async (input: any, init?: any) => {
        const url = `${input}`;
        const body = init?.body ? JSON.parse(init.body) : {};
        if (url.includes('api.telegram.org')) {
            if (url.includes('/getMe')) {
                return jsonResponse({ ok: true, result: { id: 123, is_bot: true, username: BOT_NAME } });
            }
            if (typeof body?.text === 'string') {
                recorded.telegramTexts.push(body.text);
            }
            return jsonResponse({ ok: true, result: { message_id: 1 } });
        }
        if (url.startsWith('https://api.tavily.com/')) {
            recorded.tavilyBodies.push(body);
            return jsonResponse({
                answer: '搜索答案:鹤壁今天晴天。',
                results: [{ title: '天气预报', url: 'https://example.com/w', content: '晴,2-15℃' }],
            });
        }
        if (url.startsWith('https://llm.test/')) {
            recorded.llmBodies.push(body);
            return jsonResponse({
                choices: [{ message: { role: 'assistant', content: '模型基于搜索的回答' }, finish_reason: 'stop' }],
            });
        }
        if (url.startsWith('https://plugin.test/')) {
            recorded.pluginCalls++;
            return new Response('插件原始响应', { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
    }) as any;
    return recorded;
}

function fakeKV(config: unknown) {
    return {
        async get(key: string) {
            return key === 'config:global' ? JSON.stringify(config) : null;
        },
        async put() {},
        async delete() {},
    } as any;
}

const chatProvider = {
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
};

const searchPlugin = {
    id: 'p-search',
    command: '/search',
    description: 'Tavily 联网搜索(插件版)',
    scope: ['all_private_chats', 'all_group_chats'],
    template: JSON.stringify({
        url: 'https://plugin.test/search',
        method: 'GET',
        input: { type: 'text', required: true },
        response: {
            content: { input_type: 'text', output_type: 'text', output: '插件搜索结果' },
            error: { input_type: 'text', output_type: 'text', output: '插件搜索出错' },
        },
    }),
    env: {},
    enabled: true,
};

function seedEnv(extra: Record<string, unknown> = {}): void {
    ENV.merge({
        TELEGRAM_TOKEN: TOKEN,
        DATABASE: fakeKV({
            settings: {
                allowAllUsers: false,
                allowedUserIds: [`${USER}`],
                allowedGroupIds: [`${GROUP}`],
                groupChatBotEnable: true,
                streamMode: false,
            },
            chatProviders: [chatProvider],
            ...extra,
        }),
        TAVILY_API_KEY: 'tvly-test',
    });
    ENV.ADMIN_ID = `${USER}`;
    // 配置存储带 5 秒 TTL 缓存,重新播种后必须失效,否则会读到上一个用例的配置
    ENV.getConfigStore().invalidate();
}

function privateMessage(text: string): Telegram.Update {
    return {
        update_id: 1,
        message: {
            message_id: 10,
            date: 1700000000,
            chat: { id: USER, type: 'private' },
            from: { id: USER, is_bot: false, first_name: 'U' },
            text,
        },
    } as Telegram.Update;
}

function groupMessage(text: string, entities?: Telegram.MessageEntity[]): Telegram.Update {
    return {
        update_id: 2,
        message: {
            message_id: 11,
            date: 1700000000,
            chat: { id: GROUP, type: 'supergroup', title: 'G' },
            from: { id: USER, is_bot: false, first_name: 'U' },
            text,
            ...(entities ? { entities } : {}),
        },
    } as Telegram.Update;
}

describe('/search forced web search command', () => {
    it('replies with usage only when the query is empty (no LLM, no Tavily)', async () => {
        const recorded = stubFetchRouter();
        seedEnv();
        await handleUpdate(TOKEN, privateMessage('/search'));
        expect(recorded.telegramTexts.some(t => t.includes('用法：/search <你想查的问题>'))).toBe(true);
        expect(recorded.tavilyBodies).toHaveLength(0);
        expect(recorded.llmBodies).toHaveLength(0);
    });

    it('forces exactly one Tavily search and feeds the result into the single LLM request', async () => {
        const recorded = stubFetchRouter();
        seedEnv();
        await handleUpdate(TOKEN, privateMessage('/search 鹤壁今天天气'));
        // 恰好一次搜索,query 为命令参数
        expect(recorded.tavilyBodies).toHaveLength(1);
        expect(recorded.tavilyBodies[0].query).toBe('鹤壁今天天气');
        // 只发一次 LLM 请求(无工具探测轮),不带 tools,消息里带 tool 结果
        expect(recorded.llmBodies).toHaveLength(1);
        const llm = recorded.llmBodies[0];
        expect(llm.tools).toBeUndefined();
        expect(JSON.stringify(llm.messages)).toContain('搜索答案:鹤壁今天晴天。');
        expect(llm.messages.some((m: any) => m.role === 'tool')).toBe(true);
        // 最终发给用户的是模型回答
        expect(recorded.telegramTexts.some(t => t.includes('模型基于搜索的回答'))).toBe(true);
    });

    it('recognizes the group /search@Bot form via the bot_command entity', async () => {
        const recorded = stubFetchRouter();
        seedEnv();
        const text = `/search@${BOT_NAME} 鹤壁今天天气`;
        const entities = [
            { type: 'bot_command', offset: 0, length: `/search@${BOT_NAME}`.length },
        ] as Telegram.MessageEntity[];
        await handleUpdate(TOKEN, groupMessage(text, entities));
        expect(recorded.tavilyBodies).toHaveLength(1);
        expect(recorded.tavilyBodies[0].query).toBe('鹤壁今天天气');
        expect(recorded.llmBodies).toHaveLength(1);
        expect(recorded.telegramTexts.some(t => t.includes('模型基于搜索的回答'))).toBe(true);
    });

    it('normalizes the private /search@Bot form in the command dispatcher', async () => {
        const recorded = stubFetchRouter();
        seedEnv();
        await handleUpdate(TOKEN, privateMessage(`/search@${BOT_NAME} 鹤壁今天天气`));
        expect(recorded.tavilyBodies).toHaveLength(1);
        expect(recorded.tavilyBodies[0].query).toBe('鹤壁今天天气');
        expect(recorded.llmBodies).toHaveLength(1);
        expect(recorded.telegramTexts.some(t => t.includes('模型基于搜索的回答'))).toBe(true);
    });

    it('lets an enabled /search plugin intercept before the system command (no LLM, no code-side Tavily)', async () => {
        const recorded = stubFetchRouter();
        seedEnv({ plugins: [searchPlugin] });
        await handleUpdate(TOKEN, privateMessage('/search 鹤壁今天天气'));
        expect(recorded.pluginCalls).toBe(1);
        expect(recorded.telegramTexts.some(t => t.includes('插件搜索结果'))).toBe(true);
        expect(recorded.llmBodies).toHaveLength(0);
        expect(recorded.tavilyBodies).toHaveLength(0);
    });
});
