import { describe, expect, it, vi } from 'vitest';
import { consumeTextStream } from './stream';

const noopStream = async () => {};

describe('consumeTextStream inactivity watchdog', () => {
    it('returns the accumulated text and reports the stall when the stream hangs', async () => {
        async function* hanging(): AsyncGenerator<string> {
            yield '已生成的内容'.repeat(10);
            // 上游连接还开着但再也不吐字(聚合供应商/代理层悬挂)
            await new Promise(() => {});
            yield '永远不到达';
        }
        const onInactivityTimeout = vi.fn();
        const started = Date.now();
        const text = await consumeTextStream(hanging(), noopStream, 0, {
            inactivityTimeoutMs: 50,
            onInactivityTimeout,
        });
        expect(text).toBe('已生成的内容'.repeat(10));
        expect(onInactivityTimeout).toHaveBeenCalledTimes(1);
        // 看门狗在超时量级内返回,而不是无限等下去
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it('does not fire the watchdog for a stream that completes normally', async () => {
        async function* normal(): AsyncGenerator<string> {
            yield '第一段内容'.repeat(10);
            yield '第二段内容'.repeat(10);
        }
        const onInactivityTimeout = vi.fn();
        const text = await consumeTextStream(normal(), noopStream, 0, {
            inactivityTimeoutMs: 50,
            onInactivityTimeout,
        });
        expect(text).toBe(`${'第一段内容'.repeat(10)}${'第二段内容'.repeat(10)}`);
        expect(onInactivityTimeout).not.toHaveBeenCalled();
    });

    it('keeps the previous error semantics for a stream that throws mid-way', async () => {
        async function* broken(): AsyncGenerator<string> {
            yield '出错前的内容'.repeat(10);
            throw new Error('upstream boom');
        }
        const onInactivityTimeout = vi.fn();
        const text = await consumeTextStream(broken(), noopStream, 0, {
            inactivityTimeoutMs: 50,
            onInactivityTimeout,
        });
        expect(text).toContain('出错前的内容');
        expect(text).toContain('Error: upstream boom');
        expect(onInactivityTimeout).not.toHaveBeenCalled();
    });

    it('treats AbortError as a silent partial return (total-timeout path)', async () => {
        async function* aborted(): AsyncGenerator<string> {
            yield '中断前的内容'.repeat(10);
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            throw error;
        }
        const text = await consumeTextStream(aborted(), noopStream, 0, { inactivityTimeoutMs: 50 });
        expect(text).toBe('中断前的内容'.repeat(10));
    });
});
