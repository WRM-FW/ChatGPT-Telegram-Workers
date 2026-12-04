import type { ChatAgent } from './types';
import { describe, expect, it, vi } from 'vitest';
import { ENV, normalizeConfig } from '@chatgpt-telegram-workers/config';
import { requestCompletionsFromLLM } from './chat';

const fakeAgent: ChatAgent = {
    name: 'fake',
    label: 'Fake',
    model: 'm',
    modelList: async () => ['m'],
    chat: async () => '助手回答',
};

function fakeKV(put: (key: string, value: string) => Promise<void>) {
    return {
        get: async () => null,
        put,
        delete: async () => {},
    } as any;
}

describe('requestCompletionsFromLLM history persistence', () => {
    it('returns the answer promptly even when the history KV put hangs forever', async () => {
        // KV put 永不 settle(连接悬挂):旧行为是 await 它,答案被堵死在
        // 投递之前;写回移出关键路径后,put 挂起不得影响答案返回
        const put = vi.fn((_key: string, _value: string) => new Promise<void>(() => {}));
        ENV.merge({ DATABASE: fakeKV(put) });
        const started = Date.now();
        const text = await requestCompletionsFromLLM(
            { role: 'user', content: '你好' },
            'history:test',
            normalizeConfig({}),
            fakeAgent,
            null,
            null,
        );
        expect(text).toBe('助手回答');
        expect(Date.now() - started).toBeLessThan(2000);
        // 写回确实被启动了(只是没被 await),内容含本轮问答
        expect(put).toHaveBeenCalledTimes(1);
        const written = JSON.parse(put.mock.calls[0][1]);
        expect(written.at(-1)).toEqual({ role: 'assistant', content: '助手回答' });
    });

    it('still persists history when the put settles normally', async () => {
        let written: string | null = null;
        const put = vi.fn(async (_key: string, value: string) => {
            written = value;
        });
        ENV.merge({ DATABASE: fakeKV(put) });
        const text = await requestCompletionsFromLLM(
            { role: 'user', content: '你好' },
            'history:test',
            normalizeConfig({}),
            fakeAgent,
            null,
            null,
        );
        expect(text).toBe('助手回答');
        // 写回是并发启动的,给它一个宏任务周期落盘
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(put).toHaveBeenCalledTimes(1);
        expect(JSON.parse(written!)).toEqual([
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '助手回答' },
        ]);
    });
});
