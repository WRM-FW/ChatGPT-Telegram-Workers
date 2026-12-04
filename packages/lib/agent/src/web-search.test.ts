import type { CompletionOptions, CompletionResult, LLMClient } from '@chatgpt-telegram-workers/ai';
import { normalizeConfig } from '@chatgpt-telegram-workers/config';
import {
    ANSWER_STALLED_NOTE,
    ANSWER_TRUNCATED_NOTE,
    CONTINUATION_INSTRUCTION,
    chatWithForcedWebSearch,
    chatWithWebSearchTool,
    formatSearchServiceLabel,
    formatSourcesNote,
    FORCED_SEARCH_TOOL_CALL_ID,
    stripSearchServiceLabel,
    WEB_SEARCH_FAILED_NOTE,
    WEB_SEARCH_LIMIT_NOTE,
} from './providers';
import {
    extractExaSources,
    extractTavilySources,
    formatExaResults,
    formatTavilyResults,
    parseWebSearchQuery,
    pickSearchEngine,
    searchExaWithSources,
    searchTavily,
    searchWebWithSources,
} from './web-search';

const settings = normalizeConfig({}).settings;
const baseOptions: CompletionOptions = {
    model: 'm',
    messages: [{ role: 'user', content: '今天天气怎么样?' }],
};

function fakeClient(impl: {
    complete: (options: CompletionOptions, call: number) => Promise<CompletionResult>;
    stream?: (options: CompletionOptions) => AsyncIterable<string>;
}): LLMClient & { completeCalls: CompletionOptions[]; streamCalls: CompletionOptions[] } {
    const completeCalls: CompletionOptions[] = [];
    const streamCalls: CompletionOptions[] = [];
    return {
        protocol: 'chat-completions',
        completeCalls,
        streamCalls,
        complete: async options => {
            completeCalls.push(options);
            return impl.complete(options, completeCalls.length);
        },
        stream: options => {
            streamCalls.push(options);
            if (!impl.stream) {
                throw new Error('stream not expected');
            }
            return impl.stream(options);
        },
    };
}

const toolCallResult: CompletionResult = {
    text: '',
    stopReason: 'tool_calls',
    toolCalls: [{ id: 'call_1', name: 'web_search', arguments: '{"query":"北京天气"}' }],
};

function tavilyResponse(body: any, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('parseWebSearchQuery', () => {
    it('extracts the query and tolerates bad arguments', () => {
        expect(parseWebSearchQuery({ id: '1', name: 'web_search', arguments: '{"query":" hi "}' })).toBe('hi');
        expect(parseWebSearchQuery({ id: '1', name: 'web_search', arguments: 'not json' })).toBe('');
        expect(parseWebSearchQuery({ id: '1', name: 'web_search', arguments: '{}' })).toBe('');
    });
});

describe('formatTavilyResults', () => {
    it('formats answer and results with truncation caps', () => {
        const text = formatTavilyResults({
            answer: '今天晴天。',
            results: [
                { title: '天气预报', url: 'https://example.com/w', content: '晴'.repeat(1000) },
                { title: '新闻', url: 'https://example.com/n', content: '内容' },
            ],
        });
        expect(text).toContain('Answer: 今天晴天。');
        expect(text).toContain('[1] 天气预报\nhttps://example.com/w');
        expect(text).toContain('[2] 新闻');
        expect(text.length).toBeLessThanOrEqual(2001);
        expect(text).not.toContain('晴'.repeat(500));
    });

    it('falls back to a placeholder when empty', () => {
        expect(formatTavilyResults({})).toBe('No search results.');
        expect(formatTavilyResults({ results: [] })).toBe('No search results.');
    });
});

describe('searchTavily', () => {
    it('posts to the Tavily API with the expected payload', async () => {
        const fetchMock = vi.fn().mockResolvedValue(tavilyResponse({ answer: 'A', results: [] }));
        const text = await searchTavily('q', 'tvly-key', fetchMock as any);
        expect(text).toBe('Answer: A');
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.tavily.com/search');
        expect(init.headers.authorization).toBe('Bearer tvly-key');
        expect(JSON.parse(init.body)).toEqual({
            query: 'q',
            search_depth: 'basic',
            max_results: 3,
            include_answer: 'basic',
        });
    });

    it('throws on HTTP failure', async () => {
        const fetchMock = vi.fn().mockResolvedValue(tavilyResponse({}, 401));
        await expect(searchTavily('q', 'bad', fetchMock as any)).rejects.toThrow('HTTP 401');
    });
});

describe('chatWithWebSearchTool', () => {
    it('runs one search round and feeds the tool result into the second request', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(
                tavilyResponse({
                    answer: '晴,2-15℃。',
                    results: [{ title: '天气', url: 'https://example.com', content: '晴天' }],
                }),
            ),
        );
        const client = fakeClient({
            complete: async (_options, call) => (call === 1 ? toolCallResult : { text: '今天晴天,气温 2 到 15 度。' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });

        // 文末由代码附信息源清单(注记行 + 「标题：URL」一行)
        expect(text).toBe('今天晴天,气温 2 到 15 度。\n\n（本回答使用了联网搜索）\n天气：https://example.com\n\n搜索服务：Tavily');
        expect(client.completeCalls).toHaveLength(2);
        // 首轮带 tools,次轮不再带
        expect(client.completeCalls[0].tools?.map(t => t.name)).toEqual(['web_search']);
        expect(client.completeCalls[1].tools).toBeUndefined();
        // 次轮消息追加了 assistant(tool_calls) + tool(结果)
        const secondMessages = client.completeCalls[1].messages;
        expect(secondMessages).toHaveLength(3);
        expect(secondMessages[1].role).toBe('assistant');
        expect(secondMessages[1].toolCalls).toEqual(toolCallResult.toolCalls);
        expect(secondMessages[2].role).toBe('tool');
        expect(secondMessages[2].toolCallId).toBe('call_1');
        expect(secondMessages[2].content).toContain('晴,2-15℃。');
    });

    it('returns the first answer untouched when the model does not call the tool', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: '直接回答' }) });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });
        expect(text).toBe('直接回答\n\n搜索服务：未调用');
        expect(client.completeCalls).toHaveLength(1);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('falls back to the streamed flow when the model does not call the tool and streaming is on', async () => {
        const client = fakeClient({
            complete: async () => ({ text: '非流式版本' }),
            stream: async function* () {
                yield '流式';
                yield '回答';
            },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });
        expect(text).toBe('流式回答\n\n搜索服务：未调用');
        expect(client.streamCalls).toHaveLength(1);
        expect(client.streamCalls[0].tools).toBeUndefined();
    });

    it('streams the final answer after a search round', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(tavilyResponse({ answer: 'A', results: [] })));
        const client = fakeClient({
            complete: async () => toolCallResult,
            stream: async function* () {
                yield '带搜索';
                yield '的回答';
            },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });
        expect(text).toBe('带搜索的回答\n\n搜索服务：Tavily');
        expect(client.completeCalls).toHaveLength(1);
        expect(client.streamCalls).toHaveLength(1);
        expect(client.streamCalls[0].messages.at(-1)?.role).toBe('tool');
    });

    it('executes every web_search call of a multi-call round and appends one tool result per call', async () => {
        const fetchMock = vi.fn().mockImplementation(async (_url: string, init: any) => {
            const { query } = JSON.parse(init.body);
            return tavilyResponse({ answer: `结果:${query}`, results: [] });
        });
        vi.stubGlobal('fetch', fetchMock);
        const multiCallResult: CompletionResult = {
            text: '',
            stopReason: 'tool_calls',
            toolCalls: [
                { id: 'call_1', name: 'web_search', arguments: '{"query":"北京天气"}' },
                { id: 'call_2', name: 'web_search', arguments: '{"query":"上海天气"}' },
            ],
        };
        const client = fakeClient({
            complete: async (_options, call) => (call === 1 ? multiCallResult : { text: '两地都是晴天。' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });

        expect(text).toBe('两地都是晴天。\n\n搜索服务：Tavily');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(client.completeCalls).toHaveLength(2);
        const secondMessages = client.completeCalls[1].messages;
        expect(secondMessages).toHaveLength(4);
        expect(secondMessages[1].toolCalls).toEqual(multiCallResult.toolCalls);
        expect(secondMessages[2]).toMatchObject({ role: 'tool', toolCallId: 'call_1' });
        expect(secondMessages[2].content).toContain('结果:北京天气');
        expect(secondMessages[3]).toMatchObject({ role: 'tool', toolCallId: 'call_2' });
        expect(secondMessages[3].content).toContain('结果:上海天气');
    });

    it('caps executed searches at 3 per round and answers excess calls with the limit note', async () => {
        const fetchMock = vi.fn().mockResolvedValue(tavilyResponse({ answer: 'A', results: [] }));
        vi.stubGlobal('fetch', fetchMock);
        const fourCallResult: CompletionResult = {
            text: '',
            stopReason: 'tool_calls',
            toolCalls: [1, 2, 3, 4].map(i => ({
                id: `call_${i}`,
                name: 'web_search',
                arguments: `{"query":"q${i}"}`,
            })),
        };
        const client = fakeClient({
            complete: async (_options, call) => (call === 1 ? fourCallResult : { text: '汇总回答' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });

        expect(text).toBe('汇总回答\n\n搜索服务：Tavily');
        expect(fetchMock).toHaveBeenCalledTimes(3);
        const secondMessages = client.completeCalls[1].messages;
        expect(secondMessages).toHaveLength(6);
        expect(secondMessages.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'call_4' });
        expect(secondMessages.at(-1)?.content).toBe(WEB_SEARCH_LIMIT_NOTE);
    });

    it('degrades to a plain answer with a note when Tavily fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
        const client = fakeClient({
            complete: async (_options, call) => (call === 1 ? toolCallResult : { text: '普通回答' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });
        expect(text).toBe(`普通回答${WEB_SEARCH_FAILED_NOTE}\n\n搜索服务：Tavily`);
        expect(client.completeCalls).toHaveLength(2);
        // 降级的次轮请求不带工具消息
        expect(client.completeCalls[1].messages).toEqual(baseOptions.messages);
    });
});

describe('chatWithForcedWebSearch', () => {
    it('searches Tavily exactly once with the given query and injects the tool exchange without tools', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            tavilyResponse({
                answer: '鹤壁今天晴天。',
                results: [{ title: '天气', url: 'https://example.com/w', content: '晴' }],
            }),
        );
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: '鹤壁今天晴天,适合出门。' }) });
        const text = await chatWithForcedWebSearch(client, baseOptions, null, settings, { tavily: 'tvly-key' }, '鹤壁今天天气');

        // 文末由代码附信息源清单(注记行 + 「标题：URL」一行)
        expect(text).toBe('鹤壁今天晴天,适合出门。\n\n（本回答使用了联网搜索）\n天气：https://example.com/w\n\n搜索服务：Tavily');
        // 恰好一次 Tavily 搜索,query 即指定问题
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.tavily.com/search');
        expect(JSON.parse(init.body).query).toBe('鹤壁今天天气');
        expect(JSON.parse(init.body).max_results).toBe(3);
        // 只发一次补全请求,不带 tools,消息末尾是 assistant(tool_calls) + tool(结果)
        expect(client.completeCalls).toHaveLength(1);
        const request = client.completeCalls[0];
        expect(request.tools).toBeUndefined();
        expect(request.messages).toHaveLength(3);
        expect(request.messages[0]).toEqual(baseOptions.messages[0]);
        expect(request.messages[1].role).toBe('assistant');
        expect(request.messages[1].toolCalls).toEqual([
            { id: FORCED_SEARCH_TOOL_CALL_ID, name: 'web_search', arguments: '{"query":"鹤壁今天天气"}' },
        ]);
        expect(request.messages[2].role).toBe('tool');
        expect(request.messages[2].toolCallId).toBe(FORCED_SEARCH_TOOL_CALL_ID);
        expect(request.messages[2].content).toContain('鹤壁今天晴天。');
    });

    it('streams the final answer after the forced search', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(tavilyResponse({ answer: '搜索答案', results: [] })));
        const client = fakeClient({
            complete: async () => {
                throw new Error('complete not expected in stream mode');
            },
            stream: async function* () {
                yield '流式';
                yield '最终回答';
            },
        });
        const text = await chatWithForcedWebSearch(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' }, '问题');

        expect(text).toBe('流式最终回答\n\n搜索服务：Tavily');
        expect(client.completeCalls).toHaveLength(0);
        expect(client.streamCalls).toHaveLength(1);
        expect(client.streamCalls[0].tools).toBeUndefined();
        expect(client.streamCalls[0].messages.at(-1)?.role).toBe('tool');
        expect(client.streamCalls[0].messages.at(-1)?.content).toContain('搜索答案');
    });

    it('degrades to a plain answer with the failure note when Tavily fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
        const client = fakeClient({ complete: async () => ({ text: '普通回答' }) });
        const text = await chatWithForcedWebSearch(client, baseOptions, null, settings, { tavily: 'tvly-key' }, '问题');

        expect(text).toBe(`普通回答${WEB_SEARCH_FAILED_NOTE}\n\n搜索服务：Tavily`);
        expect(client.completeCalls).toHaveLength(1);
        // 降级请求是原始消息,不带工具交换、也不带 tools
        expect(client.completeCalls[0].messages).toEqual(baseOptions.messages);
        expect(client.completeCalls[0].tools).toBeUndefined();
    });
});

// 实测变体二(双竖线带空格)与变体三(单竖线/斜杠带空格)的 DSML 文本,
// 模型在不带 tools 的补全轮次里追加搜索时以这种形态喊出
const dsmlSpacedDoublePipe = (query: string) =>
    [
        '< | | DSML | | calls>',
        '< | | DSML | | invoke name="web_search">',
        `< | | DSML | | parameter name="query" string="true">${query}</ | | DSML | | parameter>`,
        '</ | | DSML | | invoke>',
        '</ | | DSML | | calls>',
    ].join('\n');

const dsmlSpacedSlash = (query: string) =>
    [
        '< | DSML | calls>',
        '< | DSML | invoke name="websearch">',
        `< / DSML / parameter name="query" string="true">${query}</ / DSML / parameter>`,
        '</ | DSML | invoke>',
        '</ | DSML | calls>',
    ].join('\n');

/** 按 query 路由的 Tavily 桩:map 里没有的 query 抛错 */
function tavilyByQuery(map: Record<string, any>) {
    return vi.fn().mockImplementation(async (_url: string, init: any) => {
        const { query } = JSON.parse(init.body);
        if (!(query in map)) {
            throw new Error(`unexpected query: ${query}`);
        }
        return tavilyResponse(map[query]);
    });
}

describe('formatSourcesNote / extractTavilySources', () => {
    it('dedupes by URL, keeps injection order, and omits the title when missing', () => {
        const note = formatSourcesNote([
            { title: '甲', url: 'https://a.example' },
            { title: '乙', url: 'https://b.example' },
            { title: '甲二', url: 'https://a.example' },
            { title: '', url: 'https://c.example' },
            { title: '无链接', url: '' },
        ]);
        expect(note).toBe('（本回答使用了联网搜索）\n甲：https://a.example\n乙：https://b.example\nhttps://c.example');
        expect(formatSourcesNote([])).toBe('');
    });

    it('extracts title/url pairs in order and skips entries without a URL', () => {
        expect(
            extractTavilySources({
                results: [
                    { title: '标题', url: 'https://x.example' },
                    { title: '无链接' },
                    { url: 'https://y.example' },
                ],
            }),
        ).toEqual([
            { title: '标题', url: 'https://x.example' },
            { title: '', url: 'https://y.example' },
        ]);
    });
});

describe('DSML follow-up searches in no-tools rounds', () => {
    it('executes a DSML call leaked into the streamed final round and appends combined sources', async () => {
        const fetchMock = tavilyByQuery({
            北京天气: {
                answer: '北京晴。',
                results: [{ title: '北京天气网', url: 'https://example.com/bj', content: '晴' }],
            },
            上海天气: {
                answer: '上海雨。',
                results: [{ title: '上海天气网', url: 'https://example.com/sh', content: '雨' }],
            },
        });
        vi.stubGlobal('fetch', fetchMock);
        let streamCount = 0;
        const client = fakeClient({
            complete: async () => toolCallResult,
            stream: async function* () {
                streamCount++;
                if (streamCount === 1) {
                    // 第一轮流式最终回答:正文 + 变体二 DSML 追加搜索(分片到达)
                    // 正文需越过 300 字的流式编辑步长,中途展示才会真正推送一次
                    yield '我再帮你确认一下上海的天气情况，稍等一下。' + '正在多方核对中。'.repeat(50);
                    yield '< | | DSML | | calls>\n< | | DSML | | invoke name="web_search">\n';
                    yield '< | | DSML | | parameter name="query" string="true">上海天气</ | | DSML | | parameter>\n</ | | DSML | | invoke>\n</ | | DSML | | calls>';
                } else {
                    yield '两地天气已确认。';
                }
            },
        });
        const emitted: string[] = [];
        const text = await chatWithWebSearchTool(
            client,
            baseOptions,
            async (t: string) => {
                emitted.push(t);
            },
            settings,
            { tavily: 'tvly-key' },
        );

        // 首轮结构化搜索 1 次 + DSML 追加搜索 1 次
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(client.streamCalls).toHaveLength(2);
        // 追加轮消息末尾是 assistant(tool_calls) + tool(上海结果)
        const followMessages = client.streamCalls[1].messages;
        expect(followMessages.at(-2)?.role).toBe('assistant');
        expect(followMessages.at(-2)?.toolCalls?.[0].name).toBe('web_search');
        expect(followMessages.at(-1)?.role).toBe('tool');
        expect(followMessages.at(-1)?.content).toContain('上海雨。');
        // 最终文本无 DSML 残留,文末清单含两次搜索的信息源(按注入顺序)
        expect(text).toBe(
            '两地天气已确认。\n\n（本回答使用了联网搜索）\n北京天气网：https://example.com/bj\n上海天气网：https://example.com/sh\n\n搜索服务：Tavily',
        );
        expect(text).not.toContain('DSML');
        // 流式中途编辑从未把 DSML 推给用户
        expect(emitted.length).toBeGreaterThan(0);
        for (const chunk of emitted) {
            expect(chunk).not.toContain('DSML');
        }
    });

    it('executes a DSML follow-up after a forced search and dedupes sources across both searches', async () => {
        const fetchMock = tavilyByQuery({
            'GLM5.4介绍': {
                answer: '智谱发布。',
                results: [
                    { title: '智谱官网', url: 'https://example.com/zhipu', content: '发布' },
                    { title: '发布报道', url: 'https://example.com/news', content: '报道' },
                ],
            },
            'GPT-6.2 Sol 发布': {
                answer: '已发布。',
                results: [
                    { title: '发布报道', url: 'https://example.com/news', content: '重复来源' },
                    { title: '', url: 'https://example.com/oa', content: '无标题来源' },
                ],
            },
        });
        vi.stubGlobal('fetch', fetchMock);
        let streamCount = 0;
        const client = fakeClient({
            complete: async () => {
                throw new Error('complete not expected in stream mode');
            },
            stream: async function* () {
                streamCount++;
                if (streamCount === 1) {
                    yield dsmlSpacedSlash('GPT-6.2 Sol 发布');
                } else {
                    yield '介绍与对比如下。';
                }
            },
        });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            async () => {},
            settings,
            { tavily: 'tvly-key' },
            'GLM5.4介绍',
        );

        // 强制搜索 1 次 + DSML 追加 1 次(合并计数,未超上限 3)
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(client.streamCalls).toHaveLength(2);
        // 重复 URL 只出现一次,无标题来源只写 URL
        expect(text).toBe(
            '介绍与对比如下。\n\n（本回答使用了联网搜索）\n智谱官网：https://example.com/zhipu\n发布报道：https://example.com/news\nhttps://example.com/oa\n\n搜索服务：Tavily',
        );
        expect(text).not.toContain('DSML');
    });

    it('answers excess DSML calls with the limit note once the per-turn budget is spent', async () => {
        const fetchMock = vi.fn().mockResolvedValue(tavilyResponse({ answer: 'A', results: [] }));
        vi.stubGlobal('fetch', fetchMock);
        const threeCallResult: CompletionResult = {
            text: '',
            stopReason: 'tool_calls',
            toolCalls: [1, 2, 3].map(i => ({
                id: `call_${i}`,
                name: 'web_search',
                arguments: `{"query":"q${i}"}`,
            })),
        };
        let streamCount = 0;
        const client = fakeClient({
            complete: async () => threeCallResult,
            stream: async function* () {
                streamCount++;
                if (streamCount === 1) {
                    yield dsmlSpacedDoublePipe('q4');
                } else {
                    yield '汇总完成。';
                }
            },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });

        // 首轮已用满 3 次,追加调用不再真正执行 Tavily,但仍补一轮让模型写出回答
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(client.streamCalls).toHaveLength(2);
        expect(client.streamCalls[1].messages.at(-1)?.content).toBe(WEB_SEARCH_LIMIT_NOTE);
        expect(text).toBe('汇总完成。\n\n搜索服务：Tavily');
        expect(text).not.toContain('DSML');
    });

    it('executes a DSML follow-up in a non-streamed final round as well', async () => {
        const fetchMock = tavilyByQuery({
            北京天气: {
                answer: '北京晴。',
                results: [{ title: '北京天气网', url: 'https://example.com/bj', content: '晴' }],
            },
            上海天气: {
                answer: '上海雨。',
                results: [{ title: '上海天气网', url: 'https://example.com/sh', content: '雨' }],
            },
        });
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({
            complete: async (_options, call) => {
                if (call === 1) {
                    return toolCallResult;
                }
                if (call === 2) {
                    // 非流式最终轮:解析层已把 DSML 提取为 toolCalls、text 已清理
                    return {
                        text: '',
                        stopReason: 'tool_calls',
                        toolCalls: [{ id: 'call_dsml_0', name: 'web_search', arguments: '{"query":"上海天气"}' }],
                    };
                }
                return { text: '两地都确认了。' };
            },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(client.completeCalls).toHaveLength(3);
        expect(text).toBe(
            '两地都确认了。\n\n（本回答使用了联网搜索）\n北京天气网：https://example.com/bj\n上海天气网：https://example.com/sh\n\n搜索服务：Tavily',
        );
    });

    it('keeps the sources note and drops the failure note when only the DSML follow-up fails', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                tavilyResponse({
                    answer: '鹤壁晴。',
                    results: [{ title: '鹤壁天气', url: 'https://example.com/hb', content: '晴' }],
                }),
            )
            .mockRejectedValue(new Error('network down'));
        vi.stubGlobal('fetch', fetchMock);
        let streamCount = 0;
        const client = fakeClient({
            complete: async () => {
                throw new Error('complete not expected in stream mode');
            },
            stream: async function* () {
                streamCount++;
                if (streamCount === 1) {
                    yield dsmlSpacedSlash('鹤壁明天天气');
                } else {
                    yield '已尽力回答。';
                }
            },
        });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            async () => {},
            settings,
            { tavily: 'tvly-key' },
            '鹤壁今天天气',
        );

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(text).toBe('已尽力回答。\n\n（本回答使用了联网搜索）\n鹤壁天气：https://example.com/hb\n\n搜索服务：Tavily');
        expect(text).not.toContain('联网搜索失败');
        expect(text).not.toContain('DSML');
    });

    it('strips a DSML block from a plain streamed answer when the model never called the tool', async () => {
        const fetchMock = tavilyByQuery({
            北京天气: {
                answer: '北京晴。',
                results: [{ title: '北京天气网', url: 'https://example.com/bj', content: '晴' }],
            },
        });
        vi.stubGlobal('fetch', fetchMock);
        let streamCount = 0;
        const client = fakeClient({
            complete: async () => ({ text: '非流式版本' }),
            stream: async function* () {
                streamCount++;
                if (streamCount === 1) {
                    yield dsmlSpacedDoublePipe('北京天气');
                } else {
                    yield '北京今天晴。';
                }
            },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });

        // 没走结构化调用、流式回答里喊出 DSML:被检出并真正执行,而不是只清除
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(client.streamCalls).toHaveLength(2);
        expect(text).toBe('北京今天晴。\n\n（本回答使用了联网搜索）\n北京天气网：https://example.com/bj\n\n搜索服务：Tavily');
        expect(text).not.toContain('DSML');
    });
});

describe('length truncation continuation', () => {
    it('continues a length-truncated streamed final round and concatenates the parts', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(
                tavilyResponse({
                    answer: 'A',
                    results: [{ title: '天气', url: 'https://example.com', content: '晴' }],
                }),
            ),
        );
        let streamCount = 0;
        // consumeTextStream 每累计 300 字符才推送一次,测试文本需足够长才会触发流式展示
        const part1 = '半截回答'.repeat(100);
        const part2 = '续写部分'.repeat(100);
        const client = fakeClient({
            complete: async () => toolCallResult,
            stream: (options: CompletionOptions) => {
                streamCount++;
                const count = streamCount;
                return (async function* () {
                    if (count === 1) {
                        yield part1;
                        options.onStopReason?.('length');
                    } else {
                        yield part2;
                        options.onStopReason?.('stop');
                    }
                })();
            },
        });
        const streamed: string[] = [];
        const text = await chatWithWebSearchTool(
            client,
            baseOptions,
            async t => {
                streamed.push(t);
            },
            settings,
            { tavily: 'tvly-key' },
        );
        // 续写轮被发起:消息里带半截回答(assistant)+ 续写指令(user)
        expect(client.streamCalls).toHaveLength(2);
        const contMessages = client.streamCalls[1].messages;
        expect(contMessages.at(-2)).toMatchObject({ role: 'assistant', content: part1 });
        expect(contMessages.at(-1)).toMatchObject({ role: 'user', content: CONTINUATION_INSTRUCTION });
        // 两段拼接为完整回答,后附信息源清单,无截断注记
        expect(text).toBe(`${part1}${part2}\n\n（本回答使用了联网搜索）\n天气：https://example.com\n\n搜索服务：Tavily`);
        expect(text).not.toContain('未能写完');
        // 流式展示是拼上前文的(不「重开」):最后一次推送包含拼接后的全文
        expect(streamed.length).toBeGreaterThan(0);
        expect(streamed.at(-1)).toContain(`${part1}${part2}`);
    });

    it('appends the truncation note when the continuation is truncated again', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(tavilyResponse({ answer: 'A', results: [] })));
        const client = fakeClient({
            complete: async () => toolCallResult,
            stream: (options: CompletionOptions) =>
                (async function* () {
                    yield '半截';
                    options.onStopReason?.('length');
                })(),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });
        // 只续写一轮:共 2 次流式请求;仍被截断则明确标注,不静默
        expect(client.streamCalls).toHaveLength(2);
        expect(text).toContain('半截半截');
        expect(text).toContain(ANSWER_TRUNCATED_NOTE);
    });

    it('continues a length-truncated non-streamed first answer without tool calls', async () => {
        const client = fakeClient({
            complete: async (_options, call) =>
                call === 1 ? { text: '半截', stopReason: 'length' } : { text: '续写', stopReason: 'stop' },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });
        expect(client.completeCalls).toHaveLength(2);
        expect(client.completeCalls[1].messages.at(-1)).toMatchObject({
            role: 'user',
            content: CONTINUATION_INSTRUCTION,
        });
        expect(text).toBe('半截续写\n\n搜索服务：未调用');
    });

    it('does not continue when the answer ends normally', async () => {
        const client = fakeClient({
            complete: async () => ({ text: '完整回答', stopReason: 'stop' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tvly-key' });
        expect(client.completeCalls).toHaveLength(1);
        expect(text).toBe('完整回答\n\n搜索服务：未调用');
    });
});

describe('stalled / broken stream handling', () => {
    it('continues once and still finalizes when the streamed round stalls (no new chunks)', async () => {
        vi.useFakeTimers();
        try {
            const part1 = '半截回答'.repeat(10);
            const part2 = '续写部分'.repeat(10);
            let streamCount = 0;
            const client = fakeClient({
                complete: async () => ({ text: '首轮文本', stopReason: 'stop' }),
                stream: (options: CompletionOptions) => {
                    streamCount++;
                    const count = streamCount;
                    return (async function* () {
                        if (count === 1) {
                            yield part1;
                            // 上游连接悬挂:再也不吐字、也不断开
                            await new Promise(() => {});
                        } else {
                            yield part2;
                            options.onStopReason?.('stop');
                        }
                    })();
                },
            });
            const promise = chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });
            // 推进 60 秒触发无活动看门狗:停滞被中止、走续写轮、最终正常收尾
            await vi.advanceTimersByTimeAsync(60_000);
            const text = await promise;
            expect(client.streamCalls).toHaveLength(2);
            expect(text).toBe(`${part1}${part2}\n\n搜索服务：未调用`);
            expect(text).not.toContain('未能写完');
        } finally {
            vi.useRealTimers();
        }
    });

    it('appends the stalled note when the continuation stalls as well', async () => {
        vi.useFakeTimers();
        try {
            const client = fakeClient({
                complete: async () => ({ text: '首轮文本', stopReason: 'stop' }),
                stream: () =>
                    (async function* () {
                        yield '半截'.repeat(20);
                        await new Promise(() => {});
                    })(),
            });
            const promise = chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tvly-key' });
            await vi.advanceTimersByTimeAsync(120_000);
            const text = await promise;
            // 只续写一轮;两轮都停滞则附中断注记,绝不静默交付半截回答
            expect(client.streamCalls).toHaveLength(2);
            expect(text).toContain(ANSWER_STALLED_NOTE);
        } finally {
            vi.useRealTimers();
        }
    });

    it('still runs finalizeAnswer (sources note) when the stream throws mid-way', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(
                tavilyResponse({
                    answer: 'A',
                    results: [{ title: '天气', url: 'https://example.com', content: '晴' }],
                }),
            ),
        );
        const client = fakeClient({
            complete: async () => ({ text: '', stopReason: 'stop' }),
            stream: async function* () {
                yield '开头内容'.repeat(10);
                throw new Error('upstream boom');
            },
        });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            async () => {},
            settings,
            { tavily: 'tvly-key' },
            '鹤壁天气',
        );
        // 流抛错只保留部分文本,但收尾逻辑仍执行:信息源清单照常附上
        expect(text).toContain('开头内容');
        expect(text).toContain('（本回答使用了联网搜索）\n天气：https://example.com');
    });
});

function exaResponse(body: any, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const EXA_RESULT_BODY = {
    results: [
        {
            title: 'Exa 结果一',
            url: 'https://example.com/exa1',
            text: '正文'.repeat(500),
            highlights: ['高亮片段一', '高亮片段二'],
        },
        { title: 'Exa 结果二', url: 'https://example.com/exa2', text: '第二条正文' },
        { title: '无链接结果', text: '没有 URL 应被跳过' },
    ],
};

/** 按 URL 区分 Tavily / Exa 的 fetch 桩;impl 返回 Response 或抛错 */
function engineFetchStub(impl: { tavily?: (body: any) => Promise<Response>; exa?: (body: any) => Promise<Response> }) {
    return vi.fn().mockImplementation(async (url: string, init: any) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        if (`${url}`.startsWith('https://api.tavily.com/')) {
            if (!impl.tavily) {
                throw new Error('tavily not expected');
            }
            return impl.tavily(body);
        }
        if (`${url}`.startsWith('https://api.exa.ai/')) {
            if (!impl.exa) {
                throw new Error('exa not expected');
            }
            return impl.exa(body);
        }
        throw new Error(`unexpected fetch: ${url}`);
    });
}

describe('Exa result mapping', () => {
    it('formats results with highlights preferred over text and the same shape as Tavily', () => {
        const text = formatExaResults(EXA_RESULT_BODY);
        expect(text).toContain('[1] Exa 结果一\nhttps://example.com/exa1\n高亮片段一 … 高亮片段二');
        expect(text).toContain('[2] Exa 结果二\nhttps://example.com/exa2\n第二条正文');
        expect(text.length).toBeLessThanOrEqual(2001);
    });

    it('falls back to a placeholder when empty', () => {
        expect(formatExaResults({})).toBe('No search results.');
        expect(formatExaResults({ results: [] })).toBe('No search results.');
    });

    it('extracts title/url pairs in order and skips entries without a URL', () => {
        expect(extractExaSources(EXA_RESULT_BODY)).toEqual([
            { title: 'Exa 结果一', url: 'https://example.com/exa1' },
            { title: 'Exa 结果二', url: 'https://example.com/exa2' },
        ]);
    });

    it('posts to the Exa API with the documented endpoint, header and payload', async () => {
        const fetchMock = vi.fn().mockResolvedValue(exaResponse(EXA_RESULT_BODY));
        const { text, sources } = await searchExaWithSources('q', 'exa-key', fetchMock as any);
        expect(text).toContain('Exa 结果一');
        expect(sources).toHaveLength(2);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://api.exa.ai/search');
        expect(init.headers['x-api-key']).toBe('exa-key');
        const body = JSON.parse(init.body);
        expect(body.query).toBe('q');
        expect(body.type).toBe('auto');
        expect(body.numResults).toBe(3);
        expect(body.contents.highlights).toBe(true);
        expect(body.contents.text.maxCharacters).toBeGreaterThan(0);
    });

    it('throws on HTTP failure', async () => {
        const fetchMock = vi.fn().mockResolvedValue(exaResponse({}, 401));
        await expect(searchExaWithSources('q', 'bad', fetchMock as any)).rejects.toThrow('HTTP 401');
    });
});

describe('pickSearchEngine routing', () => {
    const both = { tavily: 'tk', exa: 'ek' };

    it('routes freshness queries to Tavily', () => {
        expect(pickSearchEngine('今天北京的天气怎么样', both)).toBe('tavily');
        expect(pickSearchEngine('最新新闻头条', both)).toBe('tavily');
        expect(pickSearchEngine('latest stock price of AAPL', both)).toBe('tavily');
        expect(pickSearchEngine('2026-12-04 的黄金价格', both)).toBe('tavily');
        expect(pickSearchEngine('12月4日的发布会有什么', both)).toBe('tavily');
    });

    it('routes research queries to Exa', () => {
        expect(pickSearchEngine('检索增强生成的原理是什么', both)).toBe('exa');
        expect(pickSearchEngine('为什么天空是蓝色的', both)).toBe('exa');
        expect(pickSearchEngine('对比一下 Postgres 和 MySQL 的区别', both)).toBe('exa');
        expect(pickSearchEngine('how does photosynthesis work', both)).toBe('exa');
    });

    it('defaults to Tavily without any signal', () => {
        expect(pickSearchEngine('法国的首都是哪里', both)).toBe('tavily');
        expect(pickSearchEngine('写一首关于秋天的诗', both)).toBe('tavily');
    });

    it('falls back to the only configured engine', () => {
        expect(pickSearchEngine('为什么天空是蓝色的', { tavily: 'tk' })).toBe('tavily');
        expect(pickSearchEngine('今天天气', { exa: 'ek' })).toBe('exa');
        expect(pickSearchEngine('今天天气', {})).toBeNull();
    });

    it('honours a forced engine only when it is configured', () => {
        expect(pickSearchEngine('今天天气', both, 'exa')).toBe('exa');
        expect(pickSearchEngine('为什么天空是蓝色的', both, 'tavily')).toBe('tavily');
        expect(pickSearchEngine('今天天气', { tavily: 'tk' }, 'exa')).toBeNull();
    });
});

describe('searchWebWithSources failover', () => {
    it('fails over to Exa when the Tavily request throws', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () => {
                throw new Error('tavily down');
            },
            exa: async () => exaResponse(EXA_RESULT_BODY),
        });
        const result = await searchWebWithSources('今天天气', { tavily: 'tk', exa: 'ek' }, { fetchFn: fetchMock as any });
        expect(result.engine).toBe('exa');
        expect(result.sources).toHaveLength(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('fails over to Tavily when Exa returns no results for a research query', async () => {
        const fetchMock = engineFetchStub({
            exa: async () => exaResponse({ results: [] }),
            tavily: async () => tavilyResponse({ answer: 'T', results: [{ title: 'T1', url: 'https://t.example', content: 'c' }] }),
        });
        const result = await searchWebWithSources('为什么天空是蓝色的', { tavily: 'tk', exa: 'ek' }, { fetchFn: fetchMock as any });
        expect(result.engine).toBe('tavily');
        expect(result.sources).toEqual([{ title: 'T1', url: 'https://t.example' }]);
    });

    it('throws when both engines fail', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () => {
                throw new Error('tavily down');
            },
            exa: async () => {
                throw new Error('exa down');
            },
        });
        await expect(
            searchWebWithSources('今天天气', { tavily: 'tk', exa: 'ek' }, { fetchFn: fetchMock as any }),
        ).rejects.toThrow();
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('never fails over when an engine is forced', async () => {
        const fetchMock = engineFetchStub({
            exa: async () => {
                throw new Error('exa down');
            },
            tavily: async () => tavilyResponse({ answer: 'T', results: [] }),
        });
        await expect(
            searchWebWithSources('问题', { tavily: 'tk', exa: 'ek' }, { preference: 'exa', fetchFn: fetchMock as any }),
        ).rejects.toThrow('exa down');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('uses Tavily only when Exa is not configured', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () => tavilyResponse({ answer: 'T', results: [{ title: 'T1', url: 'https://t.example', content: 'c' }] }),
        });
        const result = await searchWebWithSources('为什么天空是蓝色的', { tavily: 'tk' }, { fetchFn: fetchMock as any });
        expect(result.engine).toBe('tavily');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('dual-engine chat pipeline', () => {
    it('routes a research tool call to Exa and appends its sources', async () => {
        const fetchMock = engineFetchStub({ exa: async () => exaResponse(EXA_RESULT_BODY) });
        vi.stubGlobal('fetch', fetchMock);
        const researchCall: CompletionResult = {
            text: '',
            stopReason: 'tool_calls',
            toolCalls: [{ id: 'call_1', name: 'web_search', arguments: '{"query":"为什么天空是蓝色的"}' }],
        };
        const client = fakeClient({
            complete: async (_options, call) => (call === 1 ? researchCall : { text: '因为瑞利散射。' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tk', exa: 'ek' });
        expect(text).toBe(
            '因为瑞利散射。\n\n（本回答使用了联网搜索）\nExa 结果一：https://example.com/exa1\nExa 结果二：https://example.com/exa2\n\n搜索服务：Exa',
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(`${fetchMock.mock.calls[0][0]}`).toContain('api.exa.ai');
    });

    it('forced search fails over from Tavily to Exa and lists Exa sources', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () => {
                throw new Error('tavily down');
            },
            exa: async () => exaResponse(EXA_RESULT_BODY),
        });
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: '基于 Exa 的回答' }) });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            null,
            settings,
            { tavily: 'tk', exa: 'ek' },
            '今天有什么新闻',
        );
        expect(text).toContain('基于 Exa 的回答');
        expect(text).toContain('Exa 结果一：https://example.com/exa1');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('forced /exa does not fail over: failure note plus a hint to try /tavily', async () => {
        const fetchMock = engineFetchStub({
            exa: async () => {
                throw new Error('exa down');
            },
            tavily: async () => tavilyResponse({ answer: 'T', results: [] }),
        });
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: '普通回答' }) });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            null,
            settings,
            { tavily: 'tk', exa: 'ek' },
            '某个问题',
            undefined,
            'exa',
        );
        expect(text).toBe(`普通回答${WEB_SEARCH_FAILED_NOTE}\n（可改用 /tavily <问题> 重试）\n\n搜索服务：Exa`);
        // 只打了 Exa 一次, Tavily 从未被调用
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(`${fetchMock.mock.calls[0][0]}`).toContain('api.exa.ai');
    });

    it('forced /tavily uses only Tavily even for a research query', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () => tavilyResponse({ answer: 'T', results: [{ title: 'T1', url: 'https://t.example', content: 'c' }] }),
        });
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: '回答' }) });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            null,
            settings,
            { tavily: 'tk', exa: 'ek' },
            '为什么天空是蓝色的',
            undefined,
            'tavily',
        );
        expect(text).toContain('T1：https://t.example');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(`${fetchMock.mock.calls[0][0]}`).toContain('api.tavily.com');
    });
});

describe('search service label (文末搜索服务标注)', () => {
    describe('formatSearchServiceLabel / stripSearchServiceLabel', () => {
        it('maps the invoked-engine set to the four fixed label lines', () => {
            expect(formatSearchServiceLabel(new Set())).toBe('搜索服务：未调用');
            expect(formatSearchServiceLabel(new Set(['tavily']))).toBe('搜索服务：Tavily');
            expect(formatSearchServiceLabel(new Set(['exa']))).toBe('搜索服务：Exa');
            // 双引擎顺序固定为 Exa + Tavily,与集合插入顺序无关
            expect(formatSearchServiceLabel(new Set(['tavily', 'exa']))).toBe('搜索服务：Exa + Tavily');
            expect(formatSearchServiceLabel(new Set(['exa', 'tavily']))).toBe('搜索服务：Exa + Tavily');
        });

        it('strips a trailing label line but leaves other text untouched', () => {
            expect(stripSearchServiceLabel('正文\n\n搜索服务：Exa')).toBe('正文');
            expect(stripSearchServiceLabel('搜索服务：Tavily')).toBe('');
            expect(stripSearchServiceLabel('正文\n搜索服务：未调用\n')).toBe('正文');
            // 标注字样不在末尾行时不动
            expect(stripSearchServiceLabel('搜索服务：Exa\n后续正文')).toBe('搜索服务：Exa\n后续正文');
            // 末尾行不完全一致(多一个句号)不动
            expect(stripSearchServiceLabel('正文\n搜索服务：Exa。')).toBe('正文\n搜索服务：Exa。');
            expect(stripSearchServiceLabel('普通正文')).toBe('普通正文');
        });
    });

    describe('onEngineInvoked tracking in searchWebWithSources', () => {
        it('records only the primary engine on success', async () => {
            const invoked: string[] = [];
            const fetchMock = engineFetchStub({ exa: async () => exaResponse(EXA_RESULT_BODY) });
            await searchWebWithSources(
                '为什么天空是蓝色的',
                { tavily: 'tk', exa: 'ek' },
                { fetchFn: fetchMock as any, onEngineInvoked: engine => invoked.push(engine) },
            );
            expect(invoked).toEqual(['exa']);
        });

        it('records both engines in invocation order on failover, even when both fail', async () => {
            const invoked: string[] = [];
            const fetchMock = engineFetchStub({
                tavily: async () => {
                    throw new Error('tavily down');
                },
                exa: async () => {
                    throw new Error('exa down');
                },
            });
            await expect(
                searchWebWithSources(
                    '今天天气',
                    { tavily: 'tk', exa: 'ek' },
                    { fetchFn: fetchMock as any, onEngineInvoked: engine => invoked.push(engine) },
                ),
            ).rejects.toThrow();
            // 抛错路径没有返回值,两个引擎的调用只能靠回调带出
            expect(invoked).toEqual(['tavily', 'exa']);
        });

        it('records only the forced engine when an engine is forced', async () => {
            const invoked: string[] = [];
            const fetchMock = engineFetchStub({
                tavily: async () => tavilyResponse({ answer: 'T', results: [] }),
            });
            await searchWebWithSources(
                '为什么天空是蓝色的',
                { tavily: 'tk', exa: 'ek' },
                { preference: 'tavily', fetchFn: fetchMock as any, onEngineInvoked: engine => invoked.push(engine) },
            );
            expect(invoked).toEqual(['tavily']);
        });
    });

    it('labels a failover answer Exa + Tavily, after the sources note, as the last line', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () => {
                throw new Error('tavily down');
            },
            exa: async () => exaResponse(EXA_RESULT_BODY),
        });
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: '综合回答' }) });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            null,
            settings,
            { tavily: 'tk', exa: 'ek' },
            '今天有什么新闻',
        );
        // 首选 Tavily 被实际调用过(失败)、Exa 出结果:标双引擎,与谁出结果无关
        expect(text).toBe(
            '综合回答\n\n（本回答使用了联网搜索）\nExa 结果一：https://example.com/exa1\nExa 结果二：https://example.com/exa2\n\n搜索服务：Exa + Tavily',
        );
        expect(text.split('\n').at(-1)).toBe('搜索服务：Exa + Tavily');
        expect(text.indexOf('搜索服务：')).toBeGreaterThan(text.indexOf('（本回答使用了联网搜索）'));
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('gives only the label when a search ran but returned zero sources (no fabricated links)', async () => {
        // Tavily 只回 answer、无 results 条目:搜索真实执行,但零信息源
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(tavilyResponse({ answer: 'A', results: [] })));
        const client = fakeClient({ complete: async () => ({ text: '简短回答' }) });
        const text = await chatWithForcedWebSearch(client, baseOptions, null, settings, { tavily: 'tk' }, '某个冷门问题');
        expect(text).toBe('简短回答\n\n搜索服务：Tavily');
        expect(text).not.toContain('（本回答使用了联网搜索）');
        expect(text).not.toContain('http');
    });

    it('labels a forced /exa answer with Exa only', async () => {
        const fetchMock = engineFetchStub({ exa: async () => exaResponse(EXA_RESULT_BODY) });
        vi.stubGlobal('fetch', fetchMock);
        const client = fakeClient({ complete: async () => ({ text: 'Exa 回答' }) });
        const text = await chatWithForcedWebSearch(
            client,
            baseOptions,
            null,
            settings,
            { tavily: 'tk', exa: 'ek' },
            '某个问题',
            undefined,
            'exa',
        );
        expect(text).toBe(
            'Exa 回答\n\n（本回答使用了联网搜索）\nExa 结果一：https://example.com/exa1\nExa 结果二：https://example.com/exa2\n\n搜索服务：Exa',
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('accumulates engines across rounds: tool round on Tavily + DSML follow-up on Exa', async () => {
        const fetchMock = engineFetchStub({
            tavily: async () =>
                tavilyResponse({
                    answer: '北京晴。',
                    results: [{ title: '北京天气网', url: 'https://example.com/bj', content: '晴' }],
                }),
            exa: async () =>
                exaResponse({ results: [{ title: '散射原理', url: 'https://example.com/scatter', text: '瑞利散射' }] }),
        });
        vi.stubGlobal('fetch', fetchMock);
        let streamCount = 0;
        const client = fakeClient({
            complete: async () => toolCallResult,
            stream: async function* () {
                streamCount++;
                if (streamCount === 1) {
                    yield dsmlSpacedSlash('为什么天空是蓝色的');
                } else {
                    yield '天气和原理都确认了。';
                }
            },
        });
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, { tavily: 'tk', exa: 'ek' });
        // 首轮工具调用走 Tavily(天气),DSML 追加轮走 Exa(研究类):集合跨轮累计
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(text).toBe(
            '天气和原理都确认了。\n\n（本回答使用了联网搜索）\n北京天气网：https://example.com/bj\n散射原理：https://example.com/scatter\n\n搜索服务：Exa + Tavily',
        );
    });

    describe('model-imitated labels are stripped and corrected', () => {
        it('replaces a fake Exa label with the real Tavily label when only Tavily ran', async () => {
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValue(
                    tavilyResponse({
                        answer: '晴,2-15℃。',
                        results: [{ title: '天气', url: 'https://example.com', content: '晴天' }],
                    }),
                ),
            );
            const client = fakeClient({
                complete: async (_options, call) =>
                    call === 1 ? toolCallResult : { text: '今天晴天。\n\n搜索服务：Exa' },
            });
            const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tk', exa: 'ek' });
            // 仿写行先被剥掉(不夹在正文与清单之间),全文只有代码追加的一行标注
            expect(text).toBe('今天晴天。\n\n（本回答使用了联网搜索）\n天气：https://example.com\n\n搜索服务：Tavily');
            expect(text.match(/搜索服务：/g)).toHaveLength(1);
            expect(text).not.toContain('搜索服务：Exa');
        });

        it('replaces a fake label with 未调用 when no search ran at all', async () => {
            const fetchMock = vi.fn();
            vi.stubGlobal('fetch', fetchMock);
            const client = fakeClient({ complete: async () => ({ text: '普通回答\n\n搜索服务：Tavily' }) });
            const text = await chatWithWebSearchTool(client, baseOptions, null, settings, { tavily: 'tk', exa: 'ek' });
            expect(text).toBe('普通回答\n\n搜索服务：未调用');
            expect(text.match(/搜索服务：/g)).toHaveLength(1);
            expect(fetchMock).not.toHaveBeenCalled();
        });
    });
});
