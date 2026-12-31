/**
 * US AQI from PM2.5 using the **2024 US EPA** PM2.5 breakpoints
 * (effective 2024-05-06; EPA AQS code table & PM NAAQS AQI fact sheet).
 *
 * Keep in sync with `serving/web/src/aqi.ts`.
 *
 * Important honesty notes:
 * - EPA defines these concentration breakpoints on a 24-hour PM2.5 average
 *   (and uses NowCast weighting for near-real-time reporting). Applying them to
 *   a 1-hour PM2.5 value gives a responsive, easy-to-understand index, NOT an
 *   official EPA NowCast or AirNow value.
 * - Per EPA convention, PM2.5 concentration is truncated (rounded down) to
 *   0.1 µg/m³ before interpolation.
 * - Above 325.4 µg/m³ we cap the displayed AQI at 500 ("Hazardous").
 * - Category keys are snake_case to match `ml/features.py:aqi_category_from_us_aqi`
 *   and `predicted_aqi_category` in Postgres and `AQI_META` in the React UI.
 */

export type AqiCategoryKey =
  | 'good'
  | 'moderate'
  | 'unhealthy_for_sensitive_groups'
  | 'unhealthy'
  | 'very_unhealthy'
  | 'hazardous'
  | 'unknown';

export interface AqiBreakpoint {
  cLow: number;
  cHigh: number;
  aLow: number;
  aHigh: number;
  category: AqiCategoryKey;
  label: string;
  color: string;
}

export const PM25_2024_BREAKPOINTS: readonly AqiBreakpoint[] = [
  { cLow: 0.0, cHigh: 9.0, aLow: 0, aHigh: 50, category: 'good', label: 'Good', color: '#22c55e' },
  { cLow: 9.1, cHigh: 35.4, aLow: 51, aHigh: 100, category: 'moderate', label: 'Moderate', color: '#facc15' },
  { cLow: 35.5, cHigh: 55.4, aLow: 101, aHigh: 150, category: 'unhealthy_for_sensitive_groups', label: 'Unhealthy for sensitive groups', color: '#fb923c' },
  { cLow: 55.5, cHigh: 125.4, aLow: 151, aHigh: 200, category: 'unhealthy', label: 'Unhealthy', color: '#ef4444' },
  { cLow: 125.5, cHigh: 225.4, aLow: 201, aHigh: 300, category: 'very_unhealthy', label: 'Very unhealthy', color: '#a855f7' },
  { cLow: 225.5, cHigh: 325.4, aLow: 301, aHigh: 500, category: 'hazardous', label: 'Hazardous', color: '#7f1d1d' },
];

export function truncatePm25(pm25: number): number {
  return Math.floor((pm25 + 1e-9) * 10) / 10;
}

export function usAqiFromPm25(pm25: number | null | undefined): { aqi: number; category: AqiCategoryKey } | null {
  if (pm25 === null || pm25 === undefined || !Number.isFinite(pm25) || pm25 < 0) return null;
  const c = truncatePm25(pm25);
  const b = PM25_2024_BREAKPOINTS.find((x) => c <= x.cHigh);
  if (!b) return { aqi: 500, category: 'hazardous' };
  const raw = ((b.aHigh - b.aLow) / (b.cHigh - b.cLow)) * (c - b.cLow) + b.aLow;
  const aqi = Math.min(500, Math.max(0, Math.round(raw)));
  return { aqi, category: b.category };
}

/** Mirror ml/features.py:aqi_category_from_us_aqi exactly (snake_case). */
export function aqiCategoryFromAqi(aqi: number | null | undefined): AqiCategoryKey {
  if (aqi === null || aqi === undefined || !Number.isFinite(aqi) || aqi < 0) return 'unknown';
  if (aqi <= 50) return 'good';
  if (aqi <= 100) return 'moderate';
  if (aqi <= 150) return 'unhealthy_for_sensitive_groups';
  if (aqi <= 200) return 'unhealthy';
  if (aqi <= 300) return 'very_unhealthy';
  return 'hazardous';
}
