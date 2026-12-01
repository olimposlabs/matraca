import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiJson } from './api';
import { mentorError } from './mentor-shared';

const refreshIntervalMs = 5000;

export function useProgramResource<View>(path: string) {
  const [data, setData] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState(false);
  const reading = useRef<{ request: AbortController; result: Promise<boolean> } | null>(null);
  const writing = useRef(false);

  const cancelRead = useCallback(() => {
    reading.current?.request.abort();
    reading.current = null;
  }, []);
  const adopt = useCallback((view: View) => {
    setData(view);
    setError(null);
    setFresh(!document.hidden);
  }, []);
  const refresh = useCallback(async (hideSensitive = false) => {
    if (hideSensitive) setFresh(false);
    if (writing.current || document.hidden) return false;
    if (reading.current) return reading.current.result;
    const request = new AbortController();
    const result = apiJson<View>(path, { signal: request.signal })
      .then(view => {
        if (request.signal.aborted || document.hidden) return false;
        adopt(view);
        return true;
      })
      .catch(cause => {
        if (!request.signal.aborted) {
          if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) setData(null);
          setError(mentorError(cause));
          setFresh(false);
        }
        return false;
      })
      .finally(() => { if (reading.current?.request === request) reading.current = null; });
    reading.current = { request, result };
    return result;
  }, [adopt, path]);

  useEffect(() => {
    const foreground = () => { if (!document.hidden) void refresh(true); };
    const visibility = () => {
      if (document.hidden) {
        cancelRead();
        setFresh(false);
      } else foreground();
    };
    void refresh();
    window.addEventListener('focus', foreground);
    document.addEventListener('visibilitychange', visibility);
    const interval = window.setInterval(() => void refresh(), refreshIntervalMs);
    return () => {
      cancelRead();
      window.clearInterval(interval);
      window.removeEventListener('focus', foreground);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [cancelRead, refresh]);

  function beginWrite() {
    if (writing.current || !fresh || !data) return false;
    writing.current = true;
    cancelRead();
    return true;
  }
  function endWrite() {
    writing.current = false;
  }

  return { data, error, fresh, refresh, adopt, beginWrite, endWrite };
}

export type ProgramCommand = (action: string, expectedRevision: number, fields: object, notice: string) => Promise<boolean>;
