import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, ErrorText } from './format';

/**
 * Reads on mount, when `read` changes and on `reload`; the answer of an earlier read never replaces a later one.
 * `stale` from a `reload`, or from another `read`, until its answer: what `data` holds may not be true anymore, or
 * answers another question. A read that fails keeps what an earlier answer to the same question gave: with `error`,
 * `data` is to be shown, told as read earlier. The error stays until an answer to this question takes it away.
 */
export function useLoad<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [answered, setAnswered] = useState<() => Promise<T>>();
  const [error, setError] = useState<ErrorText>();
  const [stale, setStale] = useState(false);
  const latest = useRef(0);
  /** The question `data` answers. */
  const holds = useRef<() => Promise<T>>();
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const value = await read();
      if (mine === latest.current) {
        holds.current = read;
        setData(() => value);
        setAnswered(() => read);
        setError(undefined);
        setStale(false);
      }
    } catch (e) {
      if (mine === latest.current) {
        if (holds.current !== read) {
          holds.current = undefined;
          setData(undefined);
        }
        setAnswered(() => read);
        setError(errorText(e));
        setStale(false);
      }
    }
  }, [read]);
  useEffect(() => {
    load();
  }, [load]);
  const reload = useCallback(() => {
    setStale(true);
    return load();
  }, [load]);
  const other = answered !== undefined && answered !== read;
  return {
    data,
    // The failure of another question says nothing of this one.
    error: other ? undefined : error,
    stale: stale || other,
    reload,
  };
}
