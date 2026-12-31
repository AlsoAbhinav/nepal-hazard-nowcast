import type { DistrictBase } from './types';

export const API_BASE = (
  (import.meta as unknown as { env?: { VITE_API_BASE?: string } }).env?.VITE_API_BASE ?? ''
).replace(/\/+$/, '');

export const PROVINCES = [
  'Koshi',
  'Madhesh',
  'Bagmati',
  'Gandaki',
  'Lumbini',
  'Karnali',
  'Sudurpashchim',
] as const;

// All `text` colors pass WCAG AA (>= 4.5:1 contrast) on their paired `color`
// background. Map markers use `color`; badges/pills pair `background: color` with
// `color: text`.
export const AQI_META: Record<string, { label: string; color: string; text: string; advice: string }> = {
  good: {
    label: 'Good',
    color: '#22c55e',
    text: '#0f172a',
    advice: 'Air is clean by this index. Good time for outdoor walks, errands, and exercise.',
  },
  moderate: {
    label: 'Moderate',
    color: '#facc15',
    text: '#422006',
    advice: 'Fine for most people. Very sensitive people should notice how they feel during long outdoor activity.',
  },
  unhealthy_for_sensitive_groups: {
    label: 'Unhealthy for sensitive groups',
    color: '#fb923c',
    text: '#431407',
    advice: 'Children, older adults, pregnant people, and anyone with asthma, heart, or lung conditions should shorten or lighten outdoor activity.',
  },
  unhealthy: {
    label: 'Unhealthy',
    color: '#ef4444',
    text: '#1a0505',
    advice: 'Everyone should reduce long or heavy outdoor activity. An N95/KN95 mask helps on smoky or dusty routes.',
  },
  very_unhealthy: {
    label: 'Very unhealthy',
    color: '#a855f7',
    text: '#1a052e',
    advice: 'Avoid outdoor exercise. Keep windows closed if outdoor air is dirtier than indoor air, and use air filtration if available.',
  },
  hazardous: {
    label: 'Hazardous',
    color: '#7f1d1d',
    text: '#ffffff',
    advice: 'Very poor air. Stay indoors as much as possible, avoid outdoor exertion, and follow local public-health guidance.',
  },
  unknown: {
    label: 'No data',
    color: '#94a3b8',
    text: '#0f172a',
    advice: 'No current PM2.5 value was available at this reference point when the feed was fetched.',
  },
};

export function aqiMeta(key: string | null | undefined) {
  return AQI_META[key ?? 'unknown'] ?? AQI_META.unknown;
}

export function aqiBandClass(key: string | null | undefined): string {
  switch (key) {
    case 'good':
      return 'band-good';
    case 'moderate':
      return 'band-moderate';
    case 'unhealthy_for_sensitive_groups':
      return 'band-usg';
    case 'unhealthy':
      return 'band-unhealthy';
    case 'very_unhealthy':
      return 'band-very';
    case 'hazardous':
      return 'band-hazard';
    default:
      return 'band-unknown';
  }
}

export const BAND_META: Record<string, { label: string; color: string; text: string; meaning: string }> = {
  low: { label: 'Low', color: '#22c55e', text: '#0f172a', meaning: 'Rain is unlikely to cross the heavy-rain line in this model.' },
  moderate: { label: 'Watch', color: '#f59e0b', text: '#451a03', meaning: 'Some chance of heavy rain. Keep an eye on local DHM updates and road conditions.' },
  high: { label: 'High', color: '#f97316', text: '#431407', meaning: 'Higher chance of heavy rain. Be careful near rivers, streams, and steep slopes.' },
  extreme: { label: 'Very high', color: '#ef4444', text: '#1a0505', meaning: 'Heavy rain looks likely in this model. Avoid risky travel near landslide-prone slopes.' },
};

const FEATURE_LABELS: Record<string, string> = {
  pm2_5: 'Current PM2.5', pm10: 'Current PM10', hour_sin: 'Time of day', hour_cos: 'Time of day (cycle)',
  sulphur_dioxide: 'Sulfur dioxide', pm2_5_roll_mean_24h: 'PM2.5 average (24h)', pm2_5_diff_1h: 'PM2.5 change (1h)',
  us_aqi: 'Current source US AQI', temperature_2m_c: 'Temperature', pm2_5_lag_24h: 'PM2.5 yesterday',
  rain_sum_mm: 'Rain today', rain_sum_3d: 'Rain last 3 days', day_cos: 'Season/day cycle', day_sin: 'Season/day cycle',
  wet_hours: 'Wet hours', temp_mean_c: 'Average temperature', longitude: 'East-west location',
  rain_lag_1d: 'Rain 1 day ago', soil_moisture_subsurface_mean: 'Deep soil moisture', temp_diff_1d: 'Temperature change',
};

export function niceFeature(name: string): string {
  return FEATURE_LABELS[name] ?? name.replaceAll('_', ' ');
}

export function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function fmtNum(v: unknown, digits = 1): string {
  const n = toNum(v);
  return n === null ? 'N/A' : n.toFixed(digits);
}

export function fmtUtc(iso: string | null | undefined): string {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function fmtNpt(iso: string | null | undefined): string {
  if (!iso) return 'N/A';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kathmandu', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(d) + ' NPT';
}

export function fmtDay(value: string | null | undefined): string {
  return value ? String(value).slice(0, 10) : 'N/A';
}

export function ageLabel(iso: string | null | undefined): { text: string; tone: 'good' | 'warn' | 'bad' } {
  if (!iso) return { text: 'unknown', tone: 'bad' };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { text: 'unknown', tone: 'bad' };
  const mins = Math.round((Date.now() - d.getTime()) / 60000);
  if (mins < 0) return { text: 'in the future (check clock)', tone: 'warn' };
  if (mins < 90) return { text: `${mins} min ago`, tone: 'good' };
  const hrs = Math.round(mins / 60);
  if (hrs < 26) return { text: `${hrs} hr ago`, tone: 'warn' };
  return { text: `${Math.round(hrs / 24)} days ago`, tone: 'bad' };
}

export function pct(v: unknown): string {
  const n = toNum(v);
  return n === null ? 'N/A' : `${(n * 100).toFixed(1)}%`;
}

export function pm25Color(v: number): string {
  if (v <= 9) return '#22c55e';
  if (v <= 35.4) return '#eab308';
  if (v <= 55.4) return '#fb923c';
  if (v <= 125.4) return '#ef4444';
  if (v <= 225.4) return '#a855f7';
  return '#7f1d1d';
}

/** Sequential blue scale for daily precipitation totals (mm). */
export function rainMmColor(mm: number | null | undefined): string {
  if (mm === null || mm === undefined || !Number.isFinite(mm)) return '#94a3b8';
  if (mm < 0.1) return '#e0f2fe';
  if (mm < 2.5) return '#7dd3fc';
  if (mm < 10) return '#38bdf8';
  if (mm < 25) return '#0284c7';
  if (mm < 50) return '#1d4ed8';
  return '#312e81';
}

/** Sequential teal/purple scale for precipitation probability (%). */
export function rainProbColor(probPct: number | null | undefined): string {
  if (probPct === null || probPct === undefined || !Number.isFinite(probPct)) return '#94a3b8';
  if (probPct < 10) return '#f0fdfa';
  if (probPct < 25) return '#99f6e4';
  if (probPct < 50) return '#2dd4bf';
  if (probPct < 75) return '#0d9488';
  return '#115e59';
}

export const RAIN_MM_LEGEND = [
  { label: '0 (<0.1 mm)', color: '#e0f2fe' },
  { label: '0.1–2.4 mm', color: '#7dd3fc' },
  { label: '2.5–9.9 mm', color: '#38bdf8' },
  { label: '10–24.9 mm', color: '#0284c7' },
  { label: '25–49.9 mm', color: '#1d4ed8' },
  { label: '50+ mm', color: '#312e81' },
];

export const RAIN_PROB_LEGEND = [
  { label: '0–9%', color: '#f0fdfa' },
  { label: '10–24%', color: '#99f6e4' },
  { label: '25–49%', color: '#2dd4bf' },
  { label: '50–74%', color: '#0d9488' },
  { label: '75–100%', color: '#115e59' },
];

/** Case-insensitive match across district name, HQ town, label, province, id, and aliases. */
export function matchesDistrict(p: DistrictBase, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const terms = q.split(/\s+/).filter(Boolean);
  const hay = [p.name, p.hq, p.label, p.province, p.id, ...(p.aliases ?? [])]
    .join(' ')
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}
