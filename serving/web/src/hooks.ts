import { useCallback, useEffect, useState } from 'react';
import type { LoadSource } from './types';
import { API_BASE } from './utils';

export interface ResourceState<T> {
  data: T | null;
  source: LoadSource;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/**
 * Fetch a live API endpoint first; if it fails or returns an invalid shape,
 * fall back to a bundled demo JSON snapshot saved from a real API response.
 * Both modes keep their real timestamps and are labeled in the UI.
 */
export function useResource<T>(
  livePath: string,
  demoFile: string,
  isValid: (v: unknown) => v is T,
): ResourceState<T> {
  const [data, setData] = useState<T | null>(null);
  const [source, setSource] = useState<LoadSource>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    async function run() {
      setLoading(true);
      setError(null);
      try {
        const r = await fetch(`${API_BASE}${livePath}`, {
          headers: { accept: 'application/json' },
        });
        if (!r.ok) throw new Error(`API ${r.status}`);
        const json: unknown = await r.json();
        if (!isValid(json)) throw new Error('unexpected API response shape');
        if (!cancelled) {
          setData(json);
          setSource('live');
          setLoading(false);
        }
        return;
      } catch {
        // Fall through to bundled demo snapshot.
      }
      try {
        const demo = await fetch(demoFile, { headers: { accept: 'application/json' } });
        if (!demo.ok) throw new Error(`demo ${demo.status}`);
        const json: unknown = await demo.json();
        if (!isValid(json)) throw new Error('unexpected demo response shape');
        if (!cancelled) {
          setData(json);
          setSource('demo');
          setError('Live API is not reachable right now. Showing a saved demo snapshot with its original timestamps.');
          setLoading(false);
        }
      } catch (e) {
        if (!cancelled) {
          setData(null);
          setSource(null);
          setError(e instanceof Error ? `Could not load data: ${e.message}` : 'Could not load data.');
          setLoading(false);
        }
      }
    }
    void run();
    return () => {
      cancelled = true;
    };
  }, [livePath, demoFile, isValid, tick]);

  return { data, source, loading, error, reload };
}
