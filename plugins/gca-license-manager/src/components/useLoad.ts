import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, ErrorText } from './format';

/**
 * Reads on mount, when `read` changes and on `reload`; the answer of an earlier read never replaces a later one.
 * `stale` from a `reload`, or from another `read`, until its answer: what `data` holds may not be true anymore, or
 * answers another question, and is not to be shown.
 */
export function useLoad<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [answered, setAnswered] = useState<() => Promise<T>>();
  const [error, setError] = useState<ErrorText>();
  const [stale, setStale] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setError(undefined);
    try {
      const value = await read();
      if (mine === latest.current) {
        setData(() => value);
        setAnswered(() => read);
        setStale(false);
      }
    } catch (e) {
      if (mine === latest.current) {
        setData(undefined);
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
  return {
    data,
    error,
    stale: stale || (answered !== undefined && answered !== read),
    reload,
  };
}
