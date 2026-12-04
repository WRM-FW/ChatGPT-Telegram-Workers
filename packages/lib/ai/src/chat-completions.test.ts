import type { CompletionOptions } from './types';
import {
    buildChatCompletionsBody,
    ChatCompletionsClient,
    dsmlStreamCutIndex,
    normalizeDSMLMarkup,
    parseChatCompletionsResponse,
    parseChatCompletionsSSE,
    parseDSMLToolCalls,
} from './chat-completions';
import { collectStream, imageResponse, jsonResponse, sseEvent, sseResponse } from './testing';

/** PNG 魔数,base64 首字符为 'i',可被格式嗅探识别 */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BASE64 = 'iVBORw0KGgo=';

const options: CompletionOptions = {
    model: 'gpt-4o-mini',
    system: 'be nice',
    messages: [
        { role: 'user', content: 'hi' },
        {
            role: 'user',
            content: [
                { type: 'text', text: 'look' },
                { type: 'image', image: 'https://example.com/cat.png' },
                { type: 'image', image: new Uint8Array([1, 2, 3]), mimeType: 'image/png' },
            ],
        },
    ],
};

describe('buildChatCompletionsBody', () => {
    it('prepends system message and renders image parts', () => {
        expect(buildChatCompletionsBody(options, false)).toEqual({
            model: 'gpt-4o-mini',
            messages: [
                { role: 'system', content: 'be nice' },
                { role: 'user', content: 'hi' },
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: 'look' },
                        { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
                        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
                    ],
                },
            ],
        });
    });

    it('adds stream and sampling params only when set', () => {
        const body = buildChatCompletionsBody(
            { ...options, temperature: 0.5, topP: 0.9, stop: ['END'], maxTokens: 256 },
            true,
        );
        expect(body.stream).toBe(true);
        expect(body.temperature).toBe(0.5);
        expect(body.top_p).toBe(0.9);
        expect(body.stop).toEqual(['END']);
        expect(body.max_tokens).toBe(256);
    });

    it('keeps inline system messages', () => {
        const body = buildChatCompletionsBody(
            {
                model: 'gpt',
                messages: [{ role: 'system', content: 'sys' }],
            },
            false,
        );
        expect(body.messages).toEqual([{ role: 'system', content: 'sys' }]);
    });

    it('omits tools when none are configured', () => {
        expect(buildChatCompletionsBody(options, false).tools).toBeUndefined();
        expect(buildChatCompletionsBody({ ...options, tools: [] }, false).tools).toBeUndefined();
    });

    it('renders tools, assistant tool_calls and tool result messages', () => {
        const body = buildChatCompletionsBody(
            {
                model: 'gpt',
                tools: [
                    {
                        name: 'web_search',
                        description: 'Search the web',
                        parameters: {
                            type: 'object',
                            properties: { query: { type: 'string' } },
                            required: ['query'],
                        },
                    },
                ],
                messages: [
                    { role: 'user', content: 'weather?' },
                    {
                        role: 'assistant',
                        content: '',
                        toolCalls: [{ id: 'call_1', name: 'web_search', arguments: '{"query":"weather"}' }],
                    },
                    { role: 'tool', content: 'sunny', toolCallId: 'call_1' },
                ],
            },
            false,
        );
        expect(body.tools).toEqual([
            {
                type: 'function',
                function: {
                    name: 'web_search',
                    description: 'Search the web',
                    parameters: {
                        type: 'object',
                        properties: { query: { type: 'string' } },
                        required: ['query'],
                    },
                },
            },
        ]);
        expect(body.messages).toEqual([
            { role: 'user', content: 'weather?' },
            {
                role: 'assistant',
                content: '',
                tool_calls: [
                    {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'web_search', arguments: '{"query":"weather"}' },
                    },
                ],
            },
            { role: 'tool', content: 'sunny', tool_call_id: 'call_1' },
        ]);
    });
});

describe('parseChatCompletionsResponse', () => {
    it('extracts text usage and finish reason', () => {
        expect(
            parseChatCompletionsResponse({
                choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            }),
        ).toEqual({
            text: 'hello',
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
            stopReason: 'stop',
        });
    });

    it('joins content part arrays', () => {
        expect(
            parseChatCompletionsResponse({
                choices: [
                    {
                        message: {
                            content: [
                                { type: 'text', text: 'a' },
                                { type: 'text', text: 'b' },
                            ],
                        },
                    },
                ],
            }).text,
        ).toBe('ab');
    });

    it('extracts tool calls from the response message', () => {
        const result = parseChatCompletionsResponse({
            choices: [
                {
                    message: {
                        role: 'assistant',
                        content: null,
                        tool_calls: [
                            {
                                id: 'call_1',
                                type: 'function',
                                function: { name: 'web_search', arguments: '{"query":"weather"}' },
                            },
                            { id: 'call_2', type: 'function', function: { name: '', arguments: '' } },
                        ],
                    },
                    finish_reason: 'tool_calls',
                },
            ],
        });
        expect(result.text).toBe('');
        expect(result.stopReason).toBe('tool_calls');
        expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'web_search', arguments: '{"query":"weather"}' }]);
    });

    it('leaves toolCalls unset for plain text responses', () => {
        const result = parseChatCompletionsResponse({
            choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        });
        expect(result.toolCalls).toBeUndefined();
    });

    describe('DSML fallback (DeepSeek native tool-call markup in content)', () => {
        const dsmlBlock = [
            '<｜DSML｜calls>',
            '<｜DSML｜invoke name="websearch">',
            '<｜DSML｜parameter name="query" string="true">GPT-6.2 Sol OpenAI release</｜DSML｜parameter>',
            '</｜DSML｜invoke>',
            '<｜DSML｜invoke name="websearch">',
            '<｜DSML｜parameter name="query" string="true">"GPT-6.2" Sol 模型 发布</｜DSML｜parameter>',
            '</｜DSML｜invoke>',
            '</｜DSML｜calls>',
        ].join('\n');

        const parseContent = (content: string) =>
            parseChatCompletionsResponse({
                choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
            });

        it('extracts every invoke of a DSML calls block and strips the markup', () => {
            const result = parseContent(dsmlBlock);
            expect(result.text).toBe('');
            expect(result.text).not.toContain('DSML');
            expect(result.toolCalls).toHaveLength(2);
            expect(result.toolCalls?.[0].name).toBe('web_search');
            expect(JSON.parse(result.toolCalls?.[0].arguments ?? '{}')).toEqual({
                query: 'GPT-6.2 Sol OpenAI release',
            });
            expect(result.toolCalls?.[1].name).toBe('web_search');
            expect(JSON.parse(result.toolCalls?.[1].arguments ?? '{}')).toEqual({
                query: '"GPT-6.2" Sol 模型 发布',
            });
            expect(result.toolCalls?.[0].id).not.toBe(result.toolCalls?.[1].id);
        });

        it('normalizes websearch name variants and keeps unknown tool names untouched', () => {
            const result = parseContent(
                [
                    '<｜DSML｜calls>',
                    '<｜DSML｜invoke name="Web_Search">',
                    '<｜DSML｜parameter name="query" string="true">a</｜DSML｜parameter>',
                    '</｜DSML｜invoke>',
                    '<｜DSML｜invoke name="calculator">',
                    '<｜DSML｜parameter name="expr" string="true">1+1</｜DSML｜parameter>',
                    '</｜DSML｜invoke>',
                    '</｜DSML｜calls>',
                ].join('\n'),
            );
            expect(result.toolCalls?.map(call => call.name)).toEqual(['web_search', 'calculator']);
        });

        it('keeps surrounding prose when a DSML block is mixed into text', () => {
            const result = parseContent(`我先帮你查一下。\n${dsmlBlock}`);
            expect(result.text).toBe('我先帮你查一下。');
            expect(result.text).not.toContain('DSML');
            expect(result.toolCalls).toHaveLength(2);
        });

        it('never leaks damaged DSML markup or its parameters', () => {
            const result = parseContent(
                '好的，我来搜索。<｜DSML｜calls><｜DSML｜invoke name="websearch"><｜DSML｜parameter name="query" string="true">未闭合的参数',
            );
            expect(result.toolCalls).toBeUndefined();
            expect(result.text).toBe('好的，我来搜索。');
            expect(result.text).not.toContain('DSML');
            expect(result.text).not.toContain('未闭合');
        });

        // 实测变体二(2026-12-04 /search 强制搜索第二步):双竖线、竖线与 DSML 间带空格
        const dsmlSpacedDoublePipe = [
            '< | | DSML | | calls>',
            '< | | DSML | | invoke name="web_search">',
            '< | | DSML | | parameter name="query" string="true">GPT-6.2 Sol vs Gemini 4 Neon benchmarks pricing context window</ | | DSML | | parameter>',
            '</ | | DSML | | invoke>',
            '</ | | DSML | | calls>',
        ].join('\n');

        // 实测变体三(2026-12-04 普通聊天):单竖线带空格,参数标签与闭合斜杠两侧也带空格,同块两个 invoke
        const dsmlSpacedSlash = [
            '< | DSML | calls>',
            '< | DSML | invoke name="websearch">',
            '< / DSML / parameter name="query" string="true">GPT-6.2 Sol OpenAI 发布 上下文 价格 Artificial Analysis</ / DSML / parameter>',
            '</ | DSML | invoke>',
            '< | DSML | invoke name="websearch">',
            '< / DSML / parameter name="query" string="true">GLM-5.4 发布 价格</ / DSML / parameter>',
            '</ | DSML | invoke>',
            '</ | DSML | calls>',
        ].join('\n');

        it('extracts calls from the spaced double-pipe variant and strips the markup', () => {
            const result = parseContent(dsmlSpacedDoublePipe);
            expect(result.text).toBe('');
            expect(result.text).not.toContain('DSML');
            expect(result.toolCalls).toHaveLength(1);
            expect(result.toolCalls?.[0].name).toBe('web_search');
            expect(JSON.parse(result.toolCalls?.[0].arguments ?? '{}')).toEqual({
                query: 'GPT-6.2 Sol vs Gemini 4 Neon benchmarks pricing context window',
            });
        });

        it('extracts every invoke from the spaced slash variant and strips the markup', () => {
            const result = parseContent(dsmlSpacedSlash);
            expect(result.text).toBe('');
            expect(result.text).not.toContain('DSML');
            expect(result.toolCalls).toHaveLength(2);
            expect(result.toolCalls?.map(call => JSON.parse(call.arguments).query)).toEqual([
                'GPT-6.2 Sol OpenAI 发布 上下文 价格 Artificial Analysis',
                'GLM-5.4 发布 价格',
            ]);
        });

        it('keeps prose and non-DSML tags untouched while normalizing DSML tags', () => {
            const prose = '先看 <b class="a b">重点</b> 部分。';
            const result = parseContent(`${prose}\n${dsmlSpacedSlash}`);
            expect(result.text).toBe(prose);
            expect(normalizeDSMLMarkup(prose)).toBe(prose);
            // 参数正文(query)里的空格不被规范化吞掉
            const parsed = parseDSMLToolCalls(dsmlSpacedDoublePipe);
            expect(JSON.parse(parsed.toolCalls[0].arguments).query).toContain('Sol vs Gemini');
        });

        it('never leaks a damaged spaced DSML variant', () => {
            const result = parseContent(
                '好的，我来搜索。< | DSML | calls>< | DSML | invoke name="websearch">< | DSML | parameter name="query" string="true">未闭合的参数',
            );
            expect(result.toolCalls).toBeUndefined();
            expect(result.text).toBe('好的，我来搜索。');
            expect(result.text).not.toContain('DSML');
        });

        it('prefers structured tool_calls and still strips DSML from the text', () => {
            const result = parseChatCompletionsResponse({
                choices: [
                    {
                        message: {
                            role: 'assistant',
                            content: dsmlBlock,
                            tool_calls: [
                                {
                                    id: 'call_9',
                                    type: 'function',
                                    function: { name: 'websearch', arguments: '{"query":"structured"}' },
                                },
                            ],
                        },
                        finish_reason: 'tool_calls',
                    },
                ],
            });
            expect(result.text).toBe('');
            expect(result.toolCalls).toEqual([
                { id: 'call_9', name: 'web_search', arguments: '{"query":"structured"}' },
            ]);
        });
    });
});

describe('dsmlStreamCutIndex', () => {
    it('points at the first complete DSML marker of every whitespace variant', () => {
        expect(dsmlStreamCutIndex('正文<｜DSML｜calls>')).toBe(2);
        expect(dsmlStreamCutIndex('正文< | | DSML | | calls>')).toBe(2);
        expect(dsmlStreamCutIndex('正文< | DSML | calls>')).toBe(2);
        expect(dsmlStreamCutIndex('正文</ | DSML | invoke>')).toBe(2);
    });

    it('points at a partial marker prefix at the end of the accumulated text', () => {
        expect(dsmlStreamCutIndex('正文< |')).toBe(2);
        expect(dsmlStreamCutIndex('正文< | DS')).toBe(2);
    });

    it('returns -1 when no DSML marker is present', () => {
        expect(dsmlStreamCutIndex('普通正文,没有标记')).toBe(-1);
        expect(dsmlStreamCutIndex('a < b 的比较')).toBe(-1);
    });
});

describe('parseChatCompletionsSSE', () => {
    it('extracts deltas and finishes on [DONE]', () => {
        expect(parseChatCompletionsSSE({ event: null, data: '{"choices":[{"delta":{"content":"Hi"}}]}' })).toEqual({
            delta: 'Hi',
        });
        expect(parseChatCompletionsSSE({ event: null, data: '{"choices":[{"delta":{}}]}' })).toEqual({});
        expect(parseChatCompletionsSSE({ event: null, data: '[DONE]' })).toEqual({ finish: true });
    });

    it('reports in-stream errors', () => {
        expect(parseChatCompletionsSSE({ event: null, data: '{"error":{"message":"quota"}}' })).toEqual({
            error: 'quota',
        });
    });

    it('surfaces finish_reason as stopReason (previously dropped, hiding length truncation)', () => {
        expect(
            parseChatCompletionsSSE({
                event: null,
                data: '{"choices":[{"delta":{},"finish_reason":"length"}]}',
            }),
        ).toEqual({ stopReason: 'length' });
        expect(
            parseChatCompletionsSSE({
                event: null,
                data: '{"choices":[{"delta":{"content":"x"},"finish_reason":null}]}',
            }),
        ).toEqual({ delta: 'x' });
    });
});

describe('chatCompletionsClient', () => {
    it('sends bearer auth and parses completion', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            jsonResponse({
                choices: [{ message: { role: 'assistant', content: 'hey' }, finish_reason: 'stop' }],
            }),
        );
        const client = new ChatCompletionsClient({
            apiKey: 'sk',
            baseUrl: 'https://proxy.example/v1',
            fetch: fetchMock as any,
        });
        const result = await client.complete({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] });

        expect(result.text).toBe('hey');
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('https://proxy.example/v1/chat/completions');
        expect(init.headers.authorization).toBe('Bearer sk');
        expect(JSON.parse(init.body).stream).toBeUndefined();
    });

    it('streams deltas until [DONE]', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                sseResponse([
                    sseEvent(null, '{"choices":[{"delta":{"role":"assistant","content":"Hel"}}]}'),
                    sseEvent(null, '{"choices":[{"delta":{"content":"lo"}}]}'),
                    sseEvent(null, '[DONE]'),
                ]),
            );
        const client = new ChatCompletionsClient({ fetch: fetchMock as any });
        await expect(collectStream(client.stream({ model: 'gpt', messages: [] }))).resolves.toEqual(['Hel', 'lo']);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream).toBe(true);
    });

    it('invokes onStopReason when the stream ends with finish_reason length', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                sseResponse([
                    sseEvent(null, '{"choices":[{"delta":{"content":"半截"}}]}'),
                    sseEvent(null, '{"choices":[{"delta":{},"finish_reason":"length"}]}'),
                    sseEvent(null, '[DONE]'),
                ]),
            );
        const client = new ChatCompletionsClient({ fetch: fetchMock as any });
        const reasons: string[] = [];
        await expect(
            collectStream(client.stream({ model: 'gpt', messages: [], onStopReason: r => reasons.push(r) })),
        ).resolves.toEqual(['半截']);
        expect(reasons).toEqual(['length']);
    });

    it('throws on http failure with error message', async () => {
        const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ error: { message: 'bad key' } }, 401));
        const client = new ChatCompletionsClient({ fetch: fetchMock as any });
        await expect(client.complete({ model: 'gpt', messages: [] })).rejects.toThrow('bad key');
    });

    it('keeps remote image urls by default and inlines them with imageTransfer base64', async () => {
        const fetchMock = vi.fn((url: any, _init: any) => {
            if (String(url).endsWith('.png')) {
                return Promise.resolve(imageResponse(PNG_BYTES));
            }
            return Promise.resolve(jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
        });
        const messages = [
            { role: 'user' as const, content: [{ type: 'image' as const, image: 'https://example.com/cat.png' }] },
        ];

        const urlClient = new ChatCompletionsClient({ fetch: fetchMock as any });
        await urlClient.complete({ model: 'gpt', messages });
        expect(JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content).toEqual([
            { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
        ]);

        const inlineClient = new ChatCompletionsClient({ imageTransfer: 'base64', fetch: fetchMock as any });
        await inlineClient.complete({
            model: 'gpt',
            messages: [{ ...messages[0], content: [...messages[0].content] }],
        });
        expect(JSON.parse(fetchMock.mock.calls[2][1].body).messages[0].content).toEqual([
            { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
        ]);
    });
});
