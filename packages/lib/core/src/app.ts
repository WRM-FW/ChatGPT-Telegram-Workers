import type * as Telegram from 'telegram-bot-api-types';
import { ENV } from '@chatgpt-telegram-workers/config';
import { PAGE_HTML } from '@chatgpt-telegram-workers/web';
import { createAdminMethods, requireAuth } from './admin';
import {
    beginSubrequestBudget,
    commandsBindScope,
    commandsDocument,
    configureTelegram,
    createTelegramBotAPI,
    endSubrequestBudget,
    formatError,
    handleUpdate,
    resumeDeliveryContinuation,
} from './bot';
import { createRpcHandler, type RpcMethods } from './rpc';

const DOCS_URL = 'https://github.com/TBXark/ChatGPT-Telegram-Workers/tree/master/doc';
const REPO_URL = 'https://github.com/TBXark/ChatGPT-Telegram-Workers';
const ISSUES_URL = 'https://github.com/TBXark/ChatGPT-Telegram-Workers/issues';

/** 唯一的数据端点:POST /rpc,请求体 `{ method, params }` */
export const RPC_PATH = '/rpc';

/** 返回单页 HTML 的路径;具体渲染由前端按 pathname 路由。 */
const PAGE_PATHS = new Set(['/', '/help', '/init', '/admin', '/interpolate']);

export interface AppOptions {
    /**
     * 每次请求进入分发前调用,宿主平台在此把环境变量合并进 ENV。
     * Cloudflare Workers 传 `env => ENV.merge(env ?? {})`,Node/Vercel 传 process.env 等。
     */
    onRequest?: (env: unknown) => void | Promise<void>;
    /** 覆盖内置单页 HTML(默认使用 web 包构建期内联的页面) */
    adminHtml?: string;
}

/** fetch 兼容的应用对象:可直接作为 Workers 默认导出,也可交给 node-server 的 serve。 */
export interface App {
    fetch(request: Request, env?: unknown, ctx?: ExecutionContextLike): Promise<Response>;
    /** Cloudflare Queues consumer 入口(与 fetch 并列);无队列的宿主不会被调用 */
    queue(batch: QueueBatchLike, env?: unknown): Promise<void>;
}

/**
 * 队列消息的结构子集:core 只需要 body 与 ack/retry,理由同
 * ExecutionContextLike——用结构类型保证 core 不依赖平台类型、
 * 在任何宿主上可编译可测。
 */
export interface QueueMessageLike {
    body: unknown;
    ack(): void;
    retry(): void;
}

export interface QueueBatchLike {
    queue: string;
    messages: QueueMessageLike[];
}

/** 更新队列里的消息体:原始 update 一条,或投递续跑一条(按 id 去 KV 取状态) */
export type UpdateQueueMessageBody =
    | { kind: 'update'; token: string; update: Telegram.Update }
    | { kind: 'delivery-continuation'; id: string };

/**
 * Cloudflare Workers ExecutionContext 的结构子集:core 只需要 waitUntil
 * 把 webhook 处理放到后台。用结构类型而非平台类型,保证 core 在
 * Node/Vercel 等无此概念的宿主上照常编译与运行(不传 ctx 即同步处理)。
 */
export interface ExecutionContextLike {
    waitUntil(promise: Promise<unknown>): void;
}

function errorToString(e: Error | any): string {
    return JSON.stringify({ message: e.message, stack: e.stack });
}

/** Telegram 只会重试 4xx/5xx,webhook 的所有错误统一返回 200。 */
function makeResponse200(resp: Response | null): Response {
    if (resp === null) {
        return new Response('NOT HANDLED', { status: 200 });
    }
    if (resp.status === 200) {
        return resp;
    }
    // Headers 实例没有可枚举自有属性,对象展开复制不到任何头;必须逐项拷贝,
    // 否则会丢掉原来的 Content-Type 等响应头。
    const headers = new Headers(resp.headers);
    headers.set('Original-Status', `${resp.status}`);
    return new Response(resp.body, { status: 200, headers });
}

function html(body: string): Response {
    return new Response(body, {
        status: 200,
        // 单文件页面无版本化资源 URL,必须禁掉 webview 的启发式缓存,
        // 否则 Telegram 客户端会停留在旧版本页面上
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, must-revalidate' },
    });
}

/** 绑定 webhook 与命令:返回 Telegram setWebhook / setMyCommands / setChatMenuButton 的结果。 */
async function bindWebhook(domain: string): Promise<unknown> {
    const token = ENV.TELEGRAM_TOKEN;
    if (!token) {
        return { ok: false, message: 'TELEGRAM_TOKEN is not set' };
    }
    const api = createTelegramBotAPI(token);
    const hookMode = ENV.API_GUARD ? 'safehook' : 'webhook';
    const envBase = ENV.PUBLIC_BASE_URL;
    const kvBase = ENV.CONFIG.settings.publicBaseUrl?.replace(/\/+$/, '');
    const base = envBase || kvBase || `https://${domain}`;
    // 环境变量未指定且 KV 未保存时,把本次探测到的公网地址持久化到 KV,
    // 后续 /admin、菜单按钮等直接使用,无需依赖 getWebhookInfo 推断
    if (!envBase && !kvBase) {
        try {
            const config = { ...ENV.CONFIG, settings: { ...ENV.CONFIG.settings, publicBaseUrl: base } };
            ENV.CONFIG = await ENV.getConfigStore().save(config);
            console.log(`publicBaseUrl saved to KV: ${base}`);
        } catch (e) {
            console.error('save publicBaseUrl to KV failed:', errorToString(e));
        }
    }
    const url = `${base}/telegram/${token.trim()}/${hookMode}`;
    const result: any = {
        webhook: await api
            .setWebhook({
                url,
                ...(ENV.TELEGRAM_SECRET_TOKEN ? { secret_token: ENV.TELEGRAM_SECRET_TOKEN } : {}),
            })
            .then(res => res.json())
            .catch(e => errorToString(e)),
        commands: {},
    };
    for (const [scope, data] of Object.entries(commandsBindScope())) {
        result.commands[scope] = await api
            .setMyCommands(data)
            .then(res => res.json())
            .catch(e => errorToString(e));
    }
    // 把聊天菜单按钮绑定为管理后台 Mini App,点击输入框旁的菜单即可打开
    result.menuButton = await api
        .setChatMenuButton({
            menu_button: {
                type: 'web_app',
                text: 'Settings',
                web_app: { url: `${base}/admin` },
            },
        })
        .then(res => res.json())
        .catch(e => errorToString(e));
    return result;
}

/** `init.bind`:绑定结果(供 /init 页面与首页按钮调用)。 */
async function bindWebHook(domain: string): Promise<unknown> {
    const tokenMissing = !ENV.TELEGRAM_TOKEN;
    const result = await bindWebhook(domain);
    const ok = !!(result as any)?.webhook?.ok;
    return {
        domain,
        tokenMissing,
        outcome: tokenMissing ? 'no-token' : ok ? 'ok' : 'error',
        result,
    };
}

async function telegramWebhook(request: Request, token: string, ctx?: ExecutionContextLike): Promise<Response> {
    try {
        // 配置了 secret_token 时校验请求头,拒绝伪造的更新
        if (ENV.TELEGRAM_SECRET_TOKEN) {
            const provided = request.headers.get('X-Telegram-Bot-Api-Secret-Token');
            if (provided !== ENV.TELEGRAM_SECRET_TOKEN) {
                return new Response('Forbidden', { status: 403 });
            }
        }
        const body = (await request.json()) as Telegram.Update;
        // 队列绑定在场时只入队、立即回 200:真正的处理在 queue consumer
        // 里跑(单 invocation 墙钟 15 分钟),彻底绕开 waitUntil 响应后
        // 30 秒的存活上限——长回答已多次死在该上限上(2026-12-04 五起
        // 实测)。入队本身走内部服务额度,不占外部 subrequest。入队失败
        // (队列异常)时回退下面的 waitUntil/同步路径,不丢消息。
        const queue = ENV.UPDATES_QUEUE;
        if (queue) {
            try {
                const queued: UpdateQueueMessageBody = { kind: 'update', token, update: body };
                await queue.send(queued);
                return new Response('OK', { status: 200 });
            } catch (e) {
                console.error(
                    `[webhook] enqueue update failed, falling back to inline handling: ${formatError(e)}`,
                );
            }
        }
        if (ctx) {
            // 先回 200、处理放后台:Telegram 对 webhook 响应有等待上限,
            // 此前处理完才回 200,长回答(流式+搜索+投递重试)超过约
            // 60 秒就被平台 canceled,处理成果与响应一起作废(2026-12-04
            // 14:07 实测)。回了 200 后 Telegram 不再因处理慢而取消/重发,
            // 后台执行由 waitUntil 保活。后台没有响应通道,失败只能靠
            // 日志留痕:handleUpdate 内部已把中间件异常收敛为 500 响应,
            // 这里把其内容打出来;真正抛出的异常单独记一条。
            const background = (async () => {
                const resp = await handleUpdate(token, body);
                if (resp && resp.status >= 400) {
                    const detail = await resp.text().catch(() => '');
                    console.error(`[webhook] background update handling failed with status ${resp.status}: ${detail}`);
                }
            })().catch(e => {
                console.error(`[webhook] background update handling threw: ${formatError(e)}`);
            });
            ctx.waitUntil(background);
            return new Response('OK', { status: 200 });
        }
        // 无 ctx 的宿主(测试/本地/Node):回退为同步处理完再回 200
        return makeResponse200(await handleUpdate(token, body));
    } catch (e) {
        console.error(e);
        return new Response(errorToString(e), { status: 200 });
    }
}

/** 用 API_GUARD 处理 Telegram 回调 */
async function telegramSafeHook(request: Request, token: string, ctx?: ExecutionContextLike): Promise<Response> {
    try {
        if (ENV.API_GUARD === undefined || ENV.API_GUARD === null) {
            return telegramWebhook(request, token, ctx);
        }
        console.log('API_GUARD is enabled');
        const url = new URL(request.url);
        url.pathname = url.pathname.replace('/safehook', '/webhook');
        const newRequest = new Request(url, request);
        return makeResponse200(await ENV.API_GUARD.fetch(newRequest));
    } catch (e) {
        console.error(e);
        return new Response(errorToString(e), { status: 200 });
    }
}

/**
 * 处理一条队列消息,返回是否需要队列重投:
 * - update:在新启用的 subrequest 预算内走与 webhook 完全相同的
 *   handleUpdate 处理链(命令/聊天/去重/熔断全部复用)。handleUpdate 把
 *   中间件异常收敛为 500 响应——视为本跳处理失败、交队列按 max_retries
 *   重投;去重标记只在处理成功后落(见 handler 的 onMessageHandled),
 *   重投不会被旧标记吞掉。真正抛出的异常同样重投。
 * - delivery-continuation:按 KV 游标续投递;状态已不存在(已完成清理)
 *   时静默 ack,保持幂等。
 * - 未知消息体:记日志后 ack 丢弃,避免毒消息无限重投。
 */
async function handleQueueMessage(body: unknown): Promise<boolean> {
    const message = body as UpdateQueueMessageBody | null;
    if (message?.kind === 'update') {
        beginSubrequestBudget();
        try {
            const resp = await handleUpdate(message.token, message.update);
            if (resp && resp.status >= 400) {
                const detail = await resp.text().catch(() => '');
                console.error(`[queue] update handling failed with status ${resp.status}: ${detail}`);
                return resp.status >= 500;
            }
            return false;
        } finally {
            endSubrequestBudget();
        }
    }
    if (message?.kind === 'delivery-continuation') {
        beginSubrequestBudget();
        try {
            await resumeDeliveryContinuation(message.id);
            return false;
        } finally {
            endSubrequestBudget();
        }
    }
    console.error(`[queue] unknown message body, dropping: ${JSON.stringify(body)?.slice(0, 200)}`);
    return false;
}

/** 首页数据:由前端 home/main.ts 通过 pages.info 拉取渲染。 */
function pageInfo(domain: string): Record<string, unknown> {
    const base = ENV.publicBaseUrl?.replace(/\/+$/, '');
    return {
        domain,
        version: ENV.BUILD_VERSION,
        timestamp: ENV.BUILD_TIMESTAMP,
        adminUrl: base ? `${base}/admin` : '/admin',
        initUrl: '/init',
        interpolateUrl: base ? `${base}/interpolate` : '/interpolate',
        hasToken: !!ENV.TELEGRAM_TOKEN,
        commands: commandsDocument(),
        docsUrl: DOCS_URL,
        repoUrl: REPO_URL,
        issuesUrl: ISSUES_URL,
    };
}

/** 解析 /telegram/{token}/{webhook|safehook},避免引入路由框架。 */
function matchTelegramHook(pathname: string): { token: string; safe: boolean } | null {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length !== 3 || parts[0] !== 'telegram') {
        return null;
    }
    if (parts[2] !== 'webhook' && parts[2] !== 'safehook') {
        return null;
    }
    return { token: decodeURIComponent(parts[1]), safe: parts[2] === 'safehook' };
}

/**
 * 创建跨平台应用:静态页面走简单路径,所有数据接口聚合到单个 JSON-RPC 端点。
 * 宿主平台只需在 onRequest 里注入 env,即可运行在 Cloudflare Workers / Vercel / Node(Bun/Deno) 上。
 */
export function createApp(options: AppOptions = {}): App {
    const pageHtml = options.adminHtml || PAGE_HTML;
    const rpcMethods: RpcMethods = {
        'pages.info': (_params, ctx) => pageInfo(new URL(ctx.request.url).host),
        // 绑定 webhook 会写 KV 并把 webhook 指向探测到的域名,必须限制为管理员,
        // 否则未鉴权调用者可借伪造 Host 劫持更新(见 /init 页面说明)。
        'init.bind': async (_params, ctx) => {
            await requireAuth(ctx.request);
            return bindWebHook(new URL(ctx.request.url).host);
        },
        ...createAdminMethods(),
    };
    const rpc = createRpcHandler(rpcMethods);

    async function setup(env: unknown): Promise<void> {
        await options.onRequest?.(env);
        // 载入 KV 全局配置,再同步给传输层框架
        await ENV.loadConfig();
        configureTelegram({
            apiDomain: ENV.CONFIG.settings.telegramApiDomain,
            defaultParseMode: ENV.CONFIG.settings.defaultParseMode,
            renderMessage: ENV.CUSTOM_MESSAGE_RENDER,
        });
    }

    return {
        async fetch(request: Request, env?: unknown, ctx?: ExecutionContextLike): Promise<Response> {
            await setup(env);
            const { pathname } = new URL(request.url);

            if (request.method === 'GET') {
                // 同一份单页 HTML 服务所有页面,前端按 pathname 挂载对应 Web Component
                if (PAGE_PATHS.has(pathname.replace(/\/+$/, '') || '/')) {
                    return html(pageHtml);
                }
            }

            if (request.method === 'POST') {
                if (pathname === RPC_PATH) {
                    return rpc(request, env);
                }
                const hook = matchTelegramHook(pathname);
                if (hook) {
                    return hook.safe
                        ? telegramSafeHook(request, hook.token, ctx)
                        : telegramWebhook(request, hook.token, ctx);
                }
            }

            return new Response('Not Found', { status: 404 });
        },

        async queue(batch: QueueBatchLike, env?: unknown): Promise<void> {
            await setup(env);
            // 配置为 max_batch_size = 1,逐条处理即可;逐条 ack/retry,
            // 单条失败不连累同批其他消息
            for (const message of batch.messages) {
                let needRetry = false;
                try {
                    needRetry = await handleQueueMessage(message.body);
                } catch (e) {
                    console.error(`[queue] message handling threw, scheduling retry: ${formatError(e)}`);
                    needRetry = true;
                }
                if (needRetry) {
                    message.retry();
                } else {
                    message.ack();
                }
            }
        },
    };
}
