import { createApp, ENV, type ExecutionContextLike } from '@chatgpt-telegram-workers/core';

/**
 * Cloudflare Workers 入口:最小依赖、自包含单文件。
 * 配置(含管理页)全部来自 @chatgpt-telegram-workers/core,本包无需任何第三方运行时依赖。
 * ExecutionContext 必须透传给 app:webhook 路由靠 ctx.waitUntil 把消息
 * 处理放到后台、先回 200,避免长处理被 Telegram 的 webhook 等待上限取消。
 */
const app = createApp({
    onRequest: env => {
        ENV.merge((env as Record<string, any>) ?? {});
    },
});

export default {
    fetch(request: Request, env: unknown, ctx: ExecutionContextLike): Promise<Response> {
        return app.fetch(request, env, ctx);
    },
};
