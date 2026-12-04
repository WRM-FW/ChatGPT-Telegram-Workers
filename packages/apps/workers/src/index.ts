import { createApp, ENV, type ExecutionContextLike, type QueueBatchLike } from '@chatgpt-telegram-workers/core';

/**
 * Cloudflare Workers 入口:最小依赖、自包含单文件。
 * 配置(含管理页)全部来自 @chatgpt-telegram-workers/core,本包无需任何第三方运行时依赖。
 * ExecutionContext 必须透传给 app:webhook 路由靠 ctx.waitUntil 把消息
 * 处理放到后台、先回 200,避免长处理被 Telegram 的 webhook 等待上限取消。
 * queue 是与 fetch 并列的 Queues consumer 入口:webhook 入队的 Telegram
 * 更新与投递续跑消息都在这里处理(单 invocation 墙钟 15 分钟),
 * 不再受 waitUntil 响应后 30 秒上限约束。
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
    queue(batch: QueueBatchLike, env: unknown): Promise<void> {
        return app.queue(batch, env);
    },
};
