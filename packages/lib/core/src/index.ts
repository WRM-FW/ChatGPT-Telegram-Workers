import { ENV } from '@chatgpt-telegram-workers/config';
import { type App, createApp, type ExecutionContextLike, type QueueBatchLike } from './app';

export * from './app';
export * from './bot';
export * from './rpc';
// 兼容旧导出面:core 曾包含 agent/config/i18n,继续对外透出
export * from '@chatgpt-telegram-workers/agent';
export * from '@chatgpt-telegram-workers/config';
export * from '@chatgpt-telegram-workers/i18n';

let defaultApp: App | null = null;

function getDefaultApp(): App {
    if (!defaultApp) {
        defaultApp = createApp({ onRequest: e => ENV.merge((e as Record<string, any>) ?? {}) });
    }
    return defaultApp;
}

/**
 * Cloudflare Workers 兼容入口:从 Workers 的 env 参数合并配置。
 * 其它平台(仅需 web 逻辑时)可直接用 createApp() 自定义 onRequest。
 */
export const Workers = {
    async fetch(request: Request, env: any, ctx?: ExecutionContextLike): Promise<Response> {
        return getDefaultApp().fetch(request, env, ctx);
    },
    async queue(batch: QueueBatchLike, env: any): Promise<void> {
        return getDefaultApp().queue(batch, env);
    },
};
