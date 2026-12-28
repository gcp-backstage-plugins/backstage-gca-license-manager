import { act, renderHook, waitFor } from '@testing-library/react';
import { useLoad } from './useLoad';

/** A read per call, answered by hand. */
function deferredReads() {
  const calls: Array<{
    resolve: (v: string) => void;
    reject: (e: Error) => void;
  }> = [];
  const read = () =>
    new Promise<string>((resolve, reject) => calls.push({ resolve, reject }));
  return { calls, read };
}

// Review of PR #114, finding 3: the answer of an earlier read never replaces a later one.
describe('useLoad, two reads answered in reverse order', () => {
  async function start() {
    const { calls, read } = deferredReads();
    const hook = renderHook(() => useLoad(read));
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => {
      hook.result.current.reload();
    });
    expect(calls).toHaveLength(2);
    return { calls, hook };
  }

  it('keeps the value of the later read', async () => {
    const { calls, hook } = await start();
    await act(async () => calls[1].resolve('new'));
    await act(async () => calls[0].resolve('old'));
    expect(hook.result.current.data).toBe('new');
  });

  it('ignores the late failure of the earlier read', async () => {
    const { calls, hook } = await start();
    await act(async () => calls[1].resolve('new'));
    await act(async () => calls[0].reject(new Error('late')));
    expect(hook.result.current.data).toBe('new');
    expect(hook.result.current.error).toBeUndefined();
  });

  it('keeps the failure of the later read over a late value', async () => {
    const { calls, hook } = await start();
    await act(async () => calls[1].reject(new Error('down')));
    await act(async () => calls[0].resolve('old'));
    expect(hook.result.current.data).toBeUndefined();
    expect(hook.result.current.error?.message).toBe('down');
  });

  it('shows as stale what an earlier question answered until the new one does', async () => {
    const first = deferredReads();
    const second = deferredReads();
    const hook = renderHook(({ read }) => useLoad(read), {
      initialProps: { read: first.read },
    });
    await act(async () => first.calls[0].resolve('all'));
    expect(hook.result.current.stale).toBe(false);
    hook.rerender({ read: second.read });
    expect(hook.result.current.stale).toBe(true);
    await act(async () => second.calls[0].resolve('filtered'));
    expect(hook.result.current).toMatchObject({
      data: 'filtered',
      stale: false,
    });
  });

  it('keeps what an earlier answer to the same question gave when a read fails', async () => {
    const { calls, read } = deferredReads();
    const hook = renderHook(() => useLoad(read));
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => calls[0].resolve('kept'));
    act(() => {
      hook.result.current.reload();
    });
    await act(async () => calls[1].reject(new Error('down')));
    expect(hook.result.current).toMatchObject({ data: 'kept', stale: false });
    expect(hook.result.current.error?.message).toBe('down');
    // Until an answer, the failure stays said, so that Retry stays under the finger.
    act(() => {
      hook.result.current.reload();
    });
    expect(hook.result.current.error?.message).toBe('down');
    await act(async () => calls[2].resolve('new'));
    expect(hook.result.current).toMatchObject({ data: 'new' });
    expect(hook.result.current.error).toBeUndefined();
  });

  it('keeps nothing, and says no failure, for another question', async () => {
    const first = deferredReads();
    const second = deferredReads();
    const hook = renderHook(({ read }) => useLoad(read), {
      initialProps: { read: first.read },
    });
    await act(async () => first.calls[0].reject(new Error('down')));
    hook.rerender({ read: second.read });
    expect(hook.result.current.error).toBeUndefined();
    await act(async () => second.calls[0].reject(new Error('again')));
    expect(hook.result.current.data).toBeUndefined();
  });
});
