import type { ToolCall, ToolDefinition } from '@chatgpt-telegram-workers/ai';

/** 模型可调用的联网搜索工具名 */
export const WEB_SEARCH_TOOL_NAME = 'web_search';

/** 提供给模型的 web_search 工具定义:参数只有一个 query 字符串 */
export const WEB_SEARCH_TOOL: ToolDefinition = {
    name: WEB_SEARCH_TOOL_NAME,
    description:
        'Search the web for current or external information (news, weather, prices, recent events, facts you are unsure about). Returns a short answer plus source titles, URLs and excerpts.',
    parameters: {
        type: 'object',
        properties: {
            query: { type: 'string', description: 'The search query' },
        },
        required: ['query'],
    },
};

/** 同一轮对话里实际执行 Tavily 搜索的次数上限(模型一次发多个调用时封顶) */
export const MAX_WEB_SEARCH_CALLS_PER_ROUND = 3;

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
/** 每条结果 content 截断长度(字符) */
const RESULT_CONTENT_LIMIT = 400;
/** 格式化后喂回模型的搜索结果总长上限(字符) */
const TOTAL_RESULT_LIMIT = 2000;

/** 从 tool call 的原始 arguments(JSON 字符串)里取 query;解析失败返回空串 */
export function parseWebSearchQuery(call: ToolCall): string {
    try {
        const args = JSON.parse(call.arguments || '{}');
        return typeof args?.query === 'string' ? args.query.trim() : '';
    } catch {
        return '';
    }
}

function truncate(text: string, limit: number): string {
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 把 Tavily 响应格式化为喂回模型的纯文本:answer + 每条 title/url + content 截断,总长封顶 */
export function formatTavilyResults(data: any): string {
    const sections: string[] = [];
    if (typeof data?.answer === 'string' && data.answer.trim()) {
        sections.push(`Answer: ${data.answer.trim()}`);
    }
    const results = Array.isArray(data?.results) ? data.results : [];
    for (const [index, result] of results.entries()) {
        const title = typeof result?.title === 'string' ? result.title.trim() : '';
        const url = typeof result?.url === 'string' ? result.url.trim() : '';
        const content =
            typeof result?.content === 'string' ? truncate(result.content.trim(), RESULT_CONTENT_LIMIT) : '';
        const lines = [`[${index + 1}] ${title || url}`];
        if (url) {
            lines.push(url);
        }
        if (content) {
            lines.push(content);
        }
        sections.push(lines.join('\n'));
    }
    const text = sections.join('\n\n').trim();
    return text ? truncate(text, TOTAL_RESULT_LIMIT) : 'No search results.';
}

/** 一条信息源(标题可为空,为空时清单里只写 URL) */
export interface WebSearchSource {
    title: string;
    url: string;
}

/** 从 Tavily 响应里按返回顺序提取信息源(标题 + URL);无 URL 的条目跳过 */
export function extractTavilySources(data: any): WebSearchSource[] {
    const results = Array.isArray(data?.results) ? data.results : [];
    const sources: WebSearchSource[] = [];
    for (const result of results) {
        const url = typeof result?.url === 'string' ? result.url.trim() : '';
        if (!url) {
            continue;
        }
        sources.push({ title: typeof result?.title === 'string' ? result.title.trim() : '', url });
    }
    return sources;
}

/**
 * 调用 Tavily 搜索 API,返回格式化文本与结构化信息源。
 * 失败(HTTP 非 2xx / 网络错误)直接抛错,由调用方降级处理。
 */
export async function searchTavilyWithSources(
    query: string,
    apiKey: string,
    fetchFn: typeof fetch = fetch,
    signal?: AbortSignal,
): Promise<{ text: string; sources: WebSearchSource[] }> {
    const response = await fetchFn(TAVILY_SEARCH_URL, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            query,
            search_depth: 'basic',
            max_results: 3,
            include_answer: 'basic',
        }),
        signal,
    });
    if (!response.ok) {
        throw new Error(`Tavily search failed with HTTP ${response.status}`);
    }
    const data = await response.json();
    return { text: formatTavilyResults(data), sources: extractTavilySources(data) };
}

/** 调用 Tavily 搜索 API,只返回喂回模型的格式化文本(信息源用 searchTavilyWithSources) */
export async function searchTavily(
    query: string,
    apiKey: string,
    fetchFn: typeof fetch = fetch,
    signal?: AbortSignal,
): Promise<string> {
    return (await searchTavilyWithSources(query, apiKey, fetchFn, signal)).text;
}
