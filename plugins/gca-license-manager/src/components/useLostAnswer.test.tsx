import { act, renderHook } from '@testing-library/react';
import { useLostAnswer } from './useLostAnswer';

const failure = { code: 'NETWORK', message: 'lost' };

function start(stillToDo: () => Promise<boolean>) {
  const settled = jest.fn();
  const hook = renderHook(() => useLostAnswer({ stillToDo, settled }));
  return { hook, settled };
}

describe('useLostAnswer', () => {
  it('says nothing more of a call never made, once it reads', async () => {
    const { hook, settled } = start(async () => true);
    await act(() => hook.result.current.look(failure, false));
    expect(hook.result.current.lost).toBeUndefined();
    expect(settled).not.toHaveBeenCalled();
  });

  it.each([
    ['reads that there is nothing to do', async () => false],
    [
      'cannot read',
      async () => {
        throw new Error('down');
      },
    ],
  ])('tells the page once when its view is left and it %s', async (_, read) => {
    let answer!: () => void;
    const wait = new Promise<void>(resolve => {
      answer = resolve;
    });
    const { hook, settled } = start(async () => {
      await wait;
      return read();
    });
    act(() => {
      hook.result.current.look(failure);
    });
    hook.unmount();
    await act(async () => answer());
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('tells nothing for a dialog that was left by its own buttons', async () => {
    let answer!: () => void;
    const wait = new Promise<void>(resolve => {
      answer = resolve;
    });
    const { hook, settled } = start(async () => {
      await wait;
      return false;
    });
    act(() => {
      hook.result.current.look(failure);
    });
    act(() => hook.result.current.forget());
    hook.unmount();
    await act(async () => answer());
    expect(settled).not.toHaveBeenCalled();
  });

  it('closes a call never made once there is nothing to do', async () => {
    const { hook, settled } = start(async () => false);
    await act(() => hook.result.current.look(failure, false));
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('says nothing of a read that fails for a dialog left', async () => {
    let fail!: () => void;
    const wait = new Promise<void>((_, reject) => {
      fail = () => reject(new Error('down'));
    });
    const { hook } = start(async () => {
      await wait;
      return true;
    });
    act(() => {
      hook.result.current.look(failure);
    });
    act(() => hook.result.current.forget());
    await act(async () => fail());
    expect(hook.result.current.lost).toBeUndefined();
  });
});
