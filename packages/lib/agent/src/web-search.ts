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

// ---------------------------------------------------------------------------
// Exa:第二个搜索引擎(与 Tavily 组成双引擎)。
// API 依据 Exa 官方文档 docs.exa.ai/reference/search:
// POST https://api.exa.ai/search,请求头 x-api-key;请求体 query(必填)、
// type(auto/keyword/neural/fast/deep)、numResults、contents{text,highlights};
// 响应 results[] 每条含 title、url、publishedDate、author、text、highlights[]。
// ---------------------------------------------------------------------------

const EXA_SEARCH_URL = 'https://api.exa.ai/search';
/** Exa 请求的结果条数(与 Tavily 的 max_results 对齐) */
const EXA_NUM_RESULTS = 3;
/** Exa 每条结果请求返回的正文上限(字符);喂回模型前还会再按 RESULT_CONTENT_LIMIT 截断 */
const EXA_TEXT_MAX_CHARACTERS = 1000;

/** 把 Exa 响应格式化为与 Tavily 相同形状的纯文本(无 answer 字段,只有逐条结果) */
export function formatExaResults(data: any): string {
    const sections: string[] = [];
    const results = Array.isArray(data?.results) ? data.results : [];
    for (const [index, result] of results.entries()) {
        const title = typeof result?.title === 'string' ? result.title.trim() : '';
        const url = typeof result?.url === 'string' ? result.url.trim() : '';
        const excerpt = exaResultExcerpt(result);
        const lines = [`[${index + 1}] ${title || url}`];
        if (url) {
            lines.push(url);
        }
        if (excerpt) {
            lines.push(excerpt);
        }
        sections.push(lines.join('\n'));
    }
    const text = sections.join('\n\n').trim();
    return text ? truncate(text, TOTAL_RESULT_LIMIT) : 'No search results.';
}

/** Exa 单条结果的正文摘录:优先 highlights(为查询摘出的片段),缺失时退回 text 正文 */
function exaResultExcerpt(result: any): string {
    const highlights = Array.isArray(result?.highlights)
        ? result.highlights.filter((h: unknown) => typeof h === 'string' && h.trim())
        : [];
    if (highlights.length) {
        return truncate(highlights.join(' … '), RESULT_CONTENT_LIMIT);
    }
    return typeof result?.text === 'string' ? truncate(result.text.trim(), RESULT_CONTENT_LIMIT) : '';
}

/** 从 Exa 响应里按返回顺序提取信息源(标题 + URL);无 URL 的条目跳过 */
export function extractExaSources(data: any): WebSearchSource[] {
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
 * 调用 Exa 搜索 API,返回格式化文本与结构化信息源。
 * 失败(HTTP 非 2xx / 网络错误)直接抛错,由路由层做故障转移。
 */
export async function searchExaWithSources(
    query: string,
    apiKey: string,
    fetchFn: typeof fetch = fetch,
    signal?: AbortSignal,
): Promise<{ text: string; sources: WebSearchSource[] }> {
    const response = await fetchFn(EXA_SEARCH_URL, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
        },
        body: JSON.stringify({
            query,
            type: 'auto',
            numResults: EXA_NUM_RESULTS,
            contents: {
                text: { maxCharacters: EXA_TEXT_MAX_CHARACTERS },
                highlights: true,
            },
        }),
        signal,
    });
    if (!response.ok) {
        throw new Error(`Exa search failed with HTTP ${response.status}`);
    }
    const data = await response.json();
    return { text: formatExaResults(data), sources: extractExaSources(data) };
}

// ---------------------------------------------------------------------------
// 双引擎路由:auto 按查询信号选引擎,首选失败/超时/空结果时自动转移到另一
// 引擎重试一次;指定引擎(forced)时不转移。web_search 工具调用与 /search、
// /exa、/tavily 命令共用这一套判定,不在各调用点另写。
// ---------------------------------------------------------------------------

/** 搜索引擎标识 */
export type SearchEngine = 'tavily' | 'exa';

/** 引擎偏好:auto 自动路由,或强制指定单个引擎 */
export type SearchEnginePreference = 'auto' | SearchEngine;

/** 双引擎的 API Key 集合;某引擎 Key 缺失即视为该引擎不可用 */
export interface WebSearchKeys {
    tavily?: string;
    exa?: string;
}

/** 时效信号词:命中任一 → 优先 Tavily(新闻/时效是 Tavily 的强项) */
export const NEWS_QUERY_SIGNALS: readonly string[] = [
    '今天',
    '今日',
    '现在',
    '最新',
    '新闻',
    '天气',
    '价格',
    '股价',
    '股票',
    '汇率',
    '赛程',
    '比分',
    '战况',
    '直播',
    '实时',
    '刚刚',
    '昨天',
    '明天',
    '本周',
    '本月',
    '今年',
    'today',
    'latest',
    'news',
    'weather',
    'price',
    'stock',
    'score',
    'live',
];

/** 研究信号词:命中任一(且无时效信号)→ 优先 Exa(语义检索对研究型问题更准) */
export const RESEARCH_QUERY_SIGNALS: readonly string[] = [
    '原理',
    '为什么',
    '为何',
    '如何',
    '怎么',
    '对比',
    '比较',
    '区别',
    '差异',
    '调研',
    '研究',
    '学术',
    '论文',
    '文档',
    '背景',
    '历史',
    '综述',
    '介绍',
    '教程',
    'why',
    'how does',
    'how do',
    'how to',
    'what is',
    'compare',
    'comparison',
    'versus',
    ' vs ',
    'research',
    'paper',
    'documentation',
    'background',
    'history of',
    'explain',
];

/** 明确日期信号(如 2026-12-04、2026年12月4日、12月4日):视为时效查询 */
const DATE_SIGNAL_PATTERN = /(?:20\d{2}[-/])?\d{1,2}[-/]\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日|\d{1,2}月\d{1,2}日/;

function hasAnySignal(query: string, signals: readonly string[]): boolean {
    const lower = query.toLowerCase();
    return signals.some(signal => lower.includes(signal));
}

/** 引擎是否可用(对应 Key 已配置) */
export function isEngineAvailable(engine: SearchEngine, keys: WebSearchKeys): boolean {
    return engine === 'tavily' ? !!keys.tavily : !!keys.exa;
}

/**
 * 集中的引擎判定(全仓唯一的路由决策点):
 * - 强制指定:该引擎可用则用它,不可用返回 null(不擅自换引擎);
 * - auto:Exa 未配置 → Tavily;Tavily 未配置 → Exa;双引擎都在时,
 *   时效信号/日期信号 → Tavily,研究信号 → Exa,其余默认 Tavily;
 * - 两边都不可用返回 null。
 */
export function pickSearchEngine(
    query: string,
    keys: WebSearchKeys,
    preference: SearchEnginePreference = 'auto',
): SearchEngine | null {
    if (preference !== 'auto') {
        return isEngineAvailable(preference, keys) ? preference : null;
    }
    const tavily = isEngineAvailable('tavily', keys);
    const exa = isEngineAvailable('exa', keys);
    if (!tavily && !exa) {
        return null;
    }
    if (!exa) {
        return 'tavily';
    }
    if (!tavily) {
        return 'exa';
    }
    if (DATE_SIGNAL_PATTERN.test(query) || hasAnySignal(query, NEWS_QUERY_SIGNALS)) {
        return 'tavily';
    }
    if (hasAnySignal(query, RESEARCH_QUERY_SIGNALS)) {
        return 'exa';
    }
    return 'tavily';
}

/** 一次搜索的结果(附实际使用的引擎,供日志与排查) */
export interface WebSearchResult {
    text: string;
    sources: WebSearchSource[];
    engine: SearchEngine;
}

/** 结果是否为空:无信息源且格式化文本就是空占位(Tavily 只有 answer 无结果条目时不算空) */
function isEmptySearchResult(result: { text: string; sources: WebSearchSource[] }): boolean {
    return result.sources.length === 0 && result.text === 'No search results.';
}

async function runEngineSearch(
    engine: SearchEngine,
    query: string,
    keys: WebSearchKeys,
    fetchFn: typeof fetch,
    signal?: AbortSignal,
): Promise<{ text: string; sources: WebSearchSource[] }> {
    return engine === 'tavily'
        ? searchTavilyWithSources(query, keys.tavily as string, fetchFn, signal)
        : searchExaWithSources(query, keys.exa as string, fetchFn, signal);
}

/**
 * 统一搜索入口(工具调用与强制搜索命令共用):
 * 按 pickSearchEngine 选首选引擎执行;auto 模式下首选抛错或返回空结果时,
 * 自动改用另一可用引擎重试一次,两边都失败/都空才抛错(调用方据此走失败
 * 注记)。强制指定引擎时只打该引擎,失败/空结果直接抛错、不转移。
 * 引擎选择与每次转移都打日志(engine= / failover=)。
 * onEngineInvoked 在每次真正向某引擎发起请求之前回调(首选与转移各一次,
 * 失败/空结果也算已发起):调用方据此累计「本轮实际调用过的引擎集合」,
 * 供文末搜索服务标注使用——抛错路径没有返回值,集合只能靠回调带出。
 */
export async function searchWebWithSources(
    query: string,
    keys: WebSearchKeys,
    options: {
        preference?: SearchEnginePreference;
        fetchFn?: typeof fetch;
        signal?: AbortSignal;
        onEngineInvoked?: (engine: SearchEngine) => void;
    } = {},
): Promise<WebSearchResult> {
    const preference = options.preference ?? 'auto';
    const fetchFn = options.fetchFn ?? fetch;
    const primary = pickSearchEngine(query, keys, preference);
    if (!primary) {
        throw new Error(
            preference === 'auto'
                ? 'web search is not configured (no engine API key)'
                : `web search engine not available: ${preference}`,
        );
    }
    console.log(`[web-search] engine=${primary} preference=${preference} query=${JSON.stringify(query)}`);
    try {
        options.onEngineInvoked?.(primary);
        const result = await runEngineSearch(primary, query, keys, fetchFn, options.signal);
        if (!isEmptySearchResult(result)) {
            return { ...result, engine: primary };
        }
        if (preference !== 'auto') {
            throw new Error(`${primary} search returned no results`);
        }
        console.log(`[web-search] failover=${primary}->other reason=empty query=${JSON.stringify(query)}`);
    } catch (e) {
        if (preference !== 'auto') {
            throw e;
        }
        console.log(
            `[web-search] failover=${primary}->other reason=error error=${(e as Error).message} query=${JSON.stringify(query)}`,
        );
    }
    const fallback: SearchEngine = primary === 'tavily' ? 'exa' : 'tavily';
    if (!isEngineAvailable(fallback, keys)) {
        throw new Error(`${primary} search failed and fallback engine ${fallback} is not configured`);
    }
    options.onEngineInvoked?.(fallback);
    const result = await runEngineSearch(fallback, query, keys, fetchFn, options.signal);
    if (isEmptySearchResult(result)) {
        throw new Error(`both search engines returned no results (primary=${primary}, fallback=${fallback})`);
    }
    return { ...result, engine: fallback };
}
