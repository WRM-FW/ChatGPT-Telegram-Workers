import type { CompletionOptions, CompletionResult, LLMClient } from '@chatgpt-telegram-workers/ai';
import { normalizeConfig } from '@chatgpt-telegram-workers/config';
import { chatWithWebSearchTool, WEB_SEARCH_FAILED_NOTE } from './providers';
import { formatTavilyResults, parseWebSearchQuery, searchTavily } from './web-search';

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
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, 'tvly-key');

        expect(text).toBe('今天晴天,气温 2 到 15 度。');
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
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, 'tvly-key');
        expect(text).toBe('直接回答');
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
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, 'tvly-key');
        expect(text).toBe('流式回答');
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
        const text = await chatWithWebSearchTool(client, baseOptions, async () => {}, settings, 'tvly-key');
        expect(text).toBe('带搜索的回答');
        expect(client.completeCalls).toHaveLength(1);
        expect(client.streamCalls).toHaveLength(1);
        expect(client.streamCalls[0].messages.at(-1)?.role).toBe('tool');
    });

    it('degrades to a plain answer with a note when Tavily fails', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
        const client = fakeClient({
            complete: async (_options, call) => (call === 1 ? toolCallResult : { text: '普通回答' }),
        });
        const text = await chatWithWebSearchTool(client, baseOptions, null, settings, 'tvly-key');
        expect(text).toBe(`普通回答${WEB_SEARCH_FAILED_NOTE}`);
        expect(client.completeCalls).toHaveLength(2);
        // 降级的次轮请求不带工具消息
        expect(client.completeCalls[1].messages).toEqual(baseOptions.messages);
    });
});
