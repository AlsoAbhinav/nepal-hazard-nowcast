import { useEffect, useMemo, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip, useMap } from 'react-leaflet';

interface NowcastRow {
  location_key: string;
  observed_at_utc: string;
  target_at_utc: string;
  actual_pm25: number | null;
  predicted_pm25: number;
  predicted_us_aqi: number;
  predicted_aqi_category: string;
  baseline_pm25: number | null;
  model_name: string;
  run_id: string;
}
interface ModelRun {
  model_name: string; run_id: string; trained_at_utc: string; train_rows: number; test_rows: number;
  test_mae_pm25: number; test_rmse_pm25: number; test_r2_pm25: number | null;
  baseline_mae_pm25: number; top_features: string[];
}
interface LocationRow { location_key: string; location_source: string; latitude: number; longitude: number; elevation_m: number | null; }
interface FloodSite {
  site_key: string; district: string; observed_date: string; target_date: string;
  latitude: number; longitude: number; elevation_m: number | null;
  rain_today_mm: number; rain_sum_7d_mm: number | null; soil_moisture_surface: number | null;
  prob_heavy_rain: number; expected_rain_mm: number; risk_band: string;
}
interface FloodRun {
  threshold_mm: number; train_start: string; train_end: string; test_start: string; test_end: string;
  train_rows: number; test_rows: number; test_base_rate: number; cls_model_name: string;
  test_roc_auc: number; test_pr_auc: number; test_brier: number; baseline_pr_auc: number;
  brier_skill_score: number; reg_model_name: string; test_rain_mae: number; baseline_rain_mae: number; top_features: string[];
}
interface FloodTimelinePoint { target_date: string; mean_prob: number | string; max_prob: number | string; sites_high_plus: number | string; }
interface FloodSection { run: FloodRun; sites: FloodSite[]; timeline: FloodTimelinePoint[]; }
interface Snapshot {
  generated_at_utc: string; model: ModelRun; latest: NowcastRow; history: NowcastRow[]; locations: LocationRow[]; flood?: FloodSection | null;
}

type Mode = 'air' | 'rain' | 'about';
type RangeKey = '24h' | '48h' | '7d';
type AirMetric = 'pm25' | 'aqi';

const AQI_META: Record<string, { label: string; color: string; text: string; advice: string }> = {
  good: { label: 'Good', color: '#22c55e', text: '#14532d', advice: 'Air is clean. Great day for outdoor activities.' },
  moderate: { label: 'Moderate', color: '#facc15', text: '#713f12', advice: 'Okay for most people. Very sensitive people should take it easy outside.' },
  unhealthy_for_sensitive_groups: { label: 'Sensitive groups', color: '#fb923c', text: '#7c2d12', advice: 'Kids, older adults, and people with asthma should limit long outdoor activity.' },
  unhealthy: { label: 'Unhealthy', color: '#ef4444', text: '#7f1d1d', advice: 'Try to reduce time outside. A mask (N95) helps on dusty/smoky roads.' },
  very_unhealthy: { label: 'Very unhealthy', color: '#a855f7', text: '#581c87', advice: 'Avoid outdoor exercise. Keep windows closed if indoor air is cleaner.' },
  hazardous: { label: 'Hazardous', color: '#7f1d1d', text: '#fff1f2', advice: 'Emergency level. Everyone should avoid outdoor exposure.' },
  unknown: { label: 'Unknown', color: '#94a3b8', text: '#0f172a', advice: 'No reading available right now.' },
};
const BAND_META: Record<string, { label: string; color: string; meaning: string }> = {
  low: { label: 'Low', color: '#22c55e', meaning: 'Rain looks unlikely to cross the heavy-rain line.' },
  moderate: { label: 'Watch', color: '#f59e0b', meaning: 'Some chance of heavy rain. Keep an eye on local updates.' },
  high: { label: 'High', color: '#f97316', meaning: 'Higher chance of heavy rain. Be careful near rivers and slopes.' },
  extreme: { label: 'Very high', color: '#ef4444', meaning: 'Heavy rain is very likely in the model. Avoid risky travel near landslide-prone areas.' },
};
const FEATURE_LABELS: Record<string, string> = {
  pm2_5: 'Current PM2.5', pm10: 'Current PM10', hour_sin: 'Time of day', hour_cos: 'Time of day (cycle)',
  sulphur_dioxide: 'Sulfur dioxide', pm2_5_roll_mean_24h: 'PM2.5 average (24h)', pm2_5_diff_1h: 'PM2.5 change (1h)',
  us_aqi: 'Current US AQI', temperature_2m_c: 'Temperature', pm2_5_lag_24h: 'PM2.5 yesterday',
  rain_sum_mm: 'Rain today', rain_sum_3d: 'Rain last 3 days', day_cos: 'Season/day cycle', day_sin: 'Season/day cycle',
  wet_hours: 'Wet hours', temp_mean_c: 'Average temperature', longitude: 'East-west location',
  rain_lag_1d: 'Rain 1 day ago', soil_moisture_subsurface_mean: 'Deep soil moisture', temp_diff_1d: 'Temperature change',
};
function niceFeature(name: string): string { return FEATURE_LABELS[name] ?? name.replaceAll('_', ' '); }
function fmtUtc(iso: string | null | undefined): string {
  if (!iso) return 'N/A'; const d = new Date(iso); if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}
function fmtNpt(iso: string | null | undefined): string {
  if (!iso) return 'N/A'; const d = new Date(iso); if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kathmandu', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(d) + ' NPT';
}
function fmtNptDate(iso: string | null | undefined): string {
  if (!iso) return 'N/A'; const d = new Date(iso); if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function fmtDay(value: string | null | undefined): string { return value ? value.slice(0, 10) : 'N/A'; }
function ageLabel(iso: string | null | undefined): { text: string; tone: 'good' | 'warn' | 'bad' } {
  if (!iso) return { text: 'unknown', tone: 'bad' };
  const d = new Date(iso); if (Number.isNaN(d.getTime())) return { text: 'unknown', tone: 'bad' };
  const mins = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
  if (mins < 90) return { text: `${mins} min ago`, tone: 'good' };
  const hrs = Math.round(mins / 60);
  if (hrs < 26) return { text: `${hrs} hr ago`, tone: 'warn' };
  return { text: `${Math.round(hrs / 24)} days ago`, tone: 'bad' };
}
function pct(v: number): string { return `${(v * 100).toFixed(1)}%`; }
function clamp(n: number, a: number, b: number): number { return Math.max(a, Math.min(b, n)); }
function pm25Color(v: number): string {
  if (v <= 15) return '#22c55e'; if (v <= 35) return '#84cc16'; if (v <= 55) return '#facc15';
  if (v <= 90) return '#fb923c'; if (v <= 150) return '#ef4444'; return '#7f1d1d';
}
function MapViewSync({ center, zoom }: { center: [number, number]; zoom: number }) {
  const map = useMap(); const [lat, lng] = center;
  useEffect(() => { map.setView([lat, lng], zoom); }, [map, lat, lng, zoom]);
  return null;
}
function aqiForPm25(pm25: number): { score: number; category: string } {
  const bp = [
    { cLow: 0, cHigh: 9, aLow: 0, aHigh: 50, cat: 'good' },
    { cLow: 9.1, cHigh: 35.4, aLow: 51, aHigh: 100, cat: 'moderate' },
    { cLow: 35.5, cHigh: 55.4, aLow: 101, aHigh: 150, cat: 'unhealthy_for_sensitive_groups' },
    { cLow: 55.5, cHigh: 125.4, aLow: 151, aHigh: 200, cat: 'unhealthy' },
    { cLow: 125.5, cHigh: 225.4, aLow: 201, aHigh: 300, cat: 'very_unhealthy' },
    { cLow: 225.5, cHigh: 500.4, aLow: 301, aHigh: 500, cat: 'hazardous' },
  ];
  for (const b of bp) {
    if (pm25 <= b.cHigh) {
      const score = ((b.aHigh - b.aLow) / (b.cHigh - b.cLow)) * (pm25 - b.cLow) + b.aLow;
      return { score: Math.round(score), category: b.cat };
    }
  }
  return { score: 500, category: 'hazardous' };
}

const API_BASE = ((import.meta as unknown as { env?: { VITE_API_BASE?: string } }).env?.VITE_API_BASE ?? '').replace(/\/+$/, '');

function useSnapshot() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [source, setSource] = useState<'live' | 'demo'>('live');

  async function load() {
    setLoading(true);
    try {
      const r = await fetch(`${API_BASE}/api/nowcast`, { headers: { 'accept': 'application/json' } });
      if (!r.ok) throw new Error(`API ${r.status}`);
      setData((await r.json()) as Snapshot);
      setSource('live');
      setError(null);
    } catch (e) {
      try {
        const demo = await fetch('demo-snapshot.json', { headers: { 'accept': 'application/json' } });
        if (!demo.ok) throw e;
        setData((await demo.json()) as Snapshot);
        setSource('demo');
        setError('Live API is not reachable. Showing a saved demo snapshot.');
      } catch {
        setError(e instanceof Error ? e.message : 'Failed to load data');
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, []);
  return { data, error, loading, source, reload: load };
}

function AirChart({ rows, metric }: { rows: NowcastRow[]; metric: AirMetric }) {
  const W = 860; const H = 260; const pad = { l: 44, r: 16, t: 14, b: 34 };
  const series = rows.map((r) => {
    const x = new Date(r.target_at_utc).getTime();
    const actual = metric === 'pm25' ? r.actual_pm25 : (r.actual_pm25 == null ? null : aqiForPm25(r.actual_pm25).score);
    const pred = metric === 'pm25' ? r.predicted_pm25 : r.predicted_us_aqi;
    return { x, actual, pred, label: r.target_at_utc };
  }).filter((p) => Number.isFinite(p.x));
  if (series.length < 2) return <div className="empty-chart">Not enough data to draw a chart yet.</div>;
  const vals = series.flatMap((p) => [p.actual, p.pred]).filter((v): v is number => v != null && Number.isFinite(v));
  const minY = Math.min(...vals);
  const maxY = Math.max(...vals);
  const span = maxY - minY || 1;
  const yMin = Math.max(0, Math.floor(minY - span * 0.15));
  const yMax = Math.ceil(maxY + span * 0.15);
  const xMin = series[0].x; const xMax = series[series.length - 1].x; const xSpan = xMax - xMin || 1;
  const sx = (x: number) => pad.l + ((x - xMin) / xSpan) * (W - pad.l - pad.r);
  const sy = (y: number) => H - pad.b - ((y - yMin) / (yMax - yMin || 1)) * (H - pad.t - pad.b);
  const path = (key: 'actual' | 'pred') => series
    .filter((p) => p[key] != null)
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${sx(p.x).toFixed(1)} ${sy(p[key] as number).toFixed(1)}`)
    .join(' ');
  const yTicks = 4;
  const ticks = Array.from({ length: yTicks + 1 }, (_, i) => yMin + ((yMax - yMin) * i) / yTicks);
  const first = series[0].label; const mid = series[Math.floor(series.length / 2)].label; const last = series[series.length - 1].label;
  const label = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kathmandu', month: 'short', day: 'numeric', hour: 'numeric', hour12: true }).format(new Date(iso));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Air quality history chart">
      <rect x="0" y="0" width={W} height={H} rx="10" fill="#f8fafc" />
      {ticks.map((t) => (
        <g key={t}>
          <line x1={pad.l} x2={W - pad.r} y1={sy(t)} y2={sy(t)} stroke="#e2e8f0" strokeDasharray="4 4" />
          <text x={pad.l - 8} y={sy(t) + 4} textAnchor="end" fontSize="11" fill="#64748b">{Math.round(t)}</text>
        </g>
      ))}
      <path d={path('actual')} fill="none" stroke="#0f766e" strokeWidth="2.4" />
      <path d={path('pred')} fill="none" stroke="#ea580c" strokeWidth="2.2" strokeDasharray="6 4" />
      {series.filter((p) => p.actual != null).map((p) => <circle key={`a-${p.x}`} cx={sx(p.x)} cy={sy(p.actual as number)} r="2.3" fill="#0f766e" />)}
      {series.filter((p) => p.pred != null).map((p) => <circle key={`p-${p.x}`} cx={sx(p.x)} cy={sy(p.pred as number)} r="2.3" fill="#ea580c" />)}
      <text x={pad.l} y={H - 8} fontSize="11" fill="#64748b">{label(first)}</text>
      <text x={W / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="#64748b">{label(mid)}</text>
      <text x={W - pad.r} y={H - 8} textAnchor="end" fontSize="11" fill="#64748b">{label(last)}</text>
    </svg>
  );
}

function FloodTimelineChart({ points }: { points: FloodTimelinePoint[] }) {
  const W = 860; const H = 220; const pad = { l: 44, r: 16, t: 14, b: 34 };
  const data = points.map((p) => ({ x: new Date(p.target_date).getTime(), mean: Number(p.mean_prob), max: Number(p.max_prob), label: p.target_date }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.mean) && Number.isFinite(p.max))
    .sort((a, b) => a.x - b.x).slice(-30);
  if (data.length < 2) return <div className="empty-chart">Not enough rain-risk history to chart yet.</div>;
  const xMin = data[0].x; const xMax = data[data.length - 1].x; const xSpan = xMax - xMin || 1;
  const yMax = Math.max(0.2, Math.ceil(Math.max(...data.map((d) => d.max)) * 10) / 10);
  const sx = (x: number) => pad.l + ((x - xMin) / xSpan) * (W - pad.l - pad.r);
  const sy = (y: number) => H - pad.b - (y / yMax) * (H - pad.t - pad.b);
  const path = (key: 'mean' | 'max') => data.map((p, i) => `${i === 0 ? 'M' : 'L'} ${sx(p.x).toFixed(1)} ${sy(p[key]).toFixed(1)}`).join(' ');
  const ticks = [0, yMax / 2, yMax];
  const label = (iso: string) => new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric' }).format(new Date(iso));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Rain risk timeline chart">
      <rect x="0" y="0" width={W} height={H} rx="10" fill="#f8fafc" />
      {ticks.map((t) => (
        <g key={t}>
          <line x1={pad.l} x2={W - pad.r} y1={sy(t)} y2={sy(t)} stroke="#e2e8f0" strokeDasharray="4 4" />
          <text x={pad.l - 8} y={sy(t) + 4} textAnchor="end" fontSize="11" fill="#64748b">{pct(t)}</text>
        </g>
      ))}
      <path d={path('max')} fill="none" stroke="#dc2626" strokeWidth="2" strokeDasharray="5 4" />
      <path d={path('mean')} fill="none" stroke="#2563eb" strokeWidth="2.4" />
      {data.map((p) => <circle key={`m-${p.x}`} cx={sx(p.x)} cy={sy(p.mean)} r="2.4" fill="#2563eb" />)}
      <text x={pad.l} y={H - 8} fontSize="11" fill="#64748b">{label(data[0].label)}</text>
      <text x={W - pad.r} y={H - 8} textAnchor="end" fontSize="11" fill="#64748b">{label(data[data.length - 1].label)}</text>
    </svg>
  );
}
export default function App() {
  const { data, error, loading, source, reload } = useSnapshot();
  const initialMode = (() => {
    if (typeof window === 'undefined') return 'air' as Mode;
    const q = new URLSearchParams(window.location.search).get('tab');
    return q === 'rain' || q === 'about' ? (q as Mode) : 'air';
  })();
  const [mode, setModeState] = useState<Mode>(initialMode);
  const setMode = (m: Mode) => {
    setModeState(m);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (m === 'air') url.searchParams.delete('tab');
      else url.searchParams.set('tab', m);
      window.history.replaceState(null, '', url.toString());
    }
  };
  const [range, setRange] = useState<RangeKey>('48h');
  const [metric, setMetric] = useState<AirMetric>('pm25');
  const [selectedSite, setSelectedSite] = useState<string | null>(null);

  const history = useMemo(() => {
    if (!data) return [];
    const hours = range === '24h' ? 24 : range === '48h' ? 48 : 168;
    return data.history.slice(-hours);
  }, [data, range]);

  const latestActualRow = useMemo(() => {
    if (!data) return null;
    for (let i = data.history.length - 1; i >= 0; i--) {
      if (data.history[i].actual_pm25 != null) return data.history[i];
    }
    return null;
  }, [data]);

  const flood = data?.flood ?? null;
  const sites = flood?.sites ?? [];
  const activeSite = useMemo(() => {
    if (!sites.length) return null;
    return sites.find((s) => s.site_key === selectedSite) ?? sites[0];
  }, [sites, selectedSite]);

  useEffect(() => {
    if (!selectedSite && sites.length) setSelectedSite(sites[0].site_key);
  }, [selectedSite, sites]);

  if (loading) return <div className="page"><div className="loading card">Loading Nepal Safety Watch…</div></div>;
  if (error && !data) return <div className="page"><div className="loading card error">Could not load data: {error}</div></div>;
  if (!data) return null;

  const latest = data.latest;
  const model = data.model;
  const actualAge = ageLabel(latestActualRow?.target_at_utc ?? latest.observed_at_utc);
  const forecastAge = ageLabel(latest.target_at_utc);
  const snapshotAge = ageLabel(data.generated_at_utc);
  const aqi = AQI_META[latest.predicted_aqi_category] ?? AQI_META.unknown;
  const actualAqi = latestActualRow?.actual_pm25 != null ? aqiForPm25(latestActualRow.actual_pm25) : null;
  const actualAqiMeta = actualAqi ? (AQI_META[actualAqi.category] ?? AQI_META.unknown) : null;
  const rainMax = flood ? Math.max(...sites.map((s) => s.prob_heavy_rain), 0) : 0;
  const rainHigh = sites.filter((s) => s.risk_band === 'high' || s.risk_band === 'extreme').length;
  const rainAvg = sites.length ? sites.reduce((a, s) => a + s.prob_heavy_rain, 0) / sites.length : 0;

  return (
    <div className="page">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">NS</div>
          <div>
            <p className="eyebrow">Nepal public-data project</p>
            <h1>Nepal Safety Watch</h1>
            <p className="sub">Simple air-quality and rainfall risk updates for Nepal. Built from public data, not an official warning system.</p>
          </div>
        </div>
        <div className="topbar-actions">
          {source === 'live' ? (
            <a className="btn secondary" href={`${API_BASE}/api/brief.pdf`} target="_blank" rel="noreferrer">Download PDF brief</a>
          ) : (
            <a className="btn secondary" href="https://github.com/AlsoAbhinav/nepal-hazard-nowcast" target="_blank" rel="noreferrer">View source on GitHub</a>
          )}
          <button className="btn" onClick={() => void reload()}>Refresh</button>
        </div>
      </header>

      {error && <div className="banner warn">{error}</div>}

      <div className="status-strip">
        <div className={`pill ${actualAge.tone}`}><span className="dot" />Latest measurement: {actualAge.text}</div>
        <div className={`pill ${snapshotAge.tone}`}><span className="dot" />Dashboard updated: {snapshotAge.text}</div>
        <div className="pill neutral"><span className="dot" />Source: {source === 'live' ? 'Live API' : 'Saved demo snapshot'}</div>
        <div className="pill neutral"><span className="dot" />Times shown in Nepal time + UTC</div>
      </div>

      <nav className="tabs" aria-label="Sections">
        <button className={mode === 'air' ? 'tab active' : 'tab'} onClick={() => setMode('air')}>Air quality</button>
        <button className={mode === 'rain' ? 'tab active' : 'tab'} onClick={() => setMode('rain')}>Rain & landslide risk</button>
        <button className={mode === 'about' ? 'tab active' : 'tab'} onClick={() => setMode('about')}>How to read this</button>
      </nav>

      {mode === 'air' && (
        <main className="stack">
          <section className="hero-grid">
            <div className="card hero">
              <p className="card-label">Kathmandu air quality (model estimate)</p>
              <div className="hero-main">
                <div>
                  <div className="big-number">{latest.predicted_pm25.toFixed(1)}<span className="unit">µg/m³</span></div>
                  <div className="muted">PM2.5 forecast for the next hour</div>
                </div>
                <div className="aqi-badge" style={{ background: aqi.color, color: aqi.text }}>
                  <div className="aqi-score">{Math.round(latest.predicted_us_aqi)}</div>
                  <div className="aqi-label">US AQI</div>
                  <div className="aqi-cat">{aqi.label}</div>
                </div>
              </div>
              <p className="advice">{aqi.advice}</p>
              <div className="time-grid">
                <div><span className="k">Forecast for</span><strong>{fmtNpt(latest.target_at_utc)}</strong><small>{fmtUtc(latest.target_at_utc)}</small></div>
                <div><span className="k">Latest measurement used</span><strong>{fmtNpt(latest.observed_at_utc)}</strong><small>{fmtUtc(latest.observed_at_utc)}</small></div>
                <div><span className="k">Latest real measurement</span><strong>{latestActualRow?.actual_pm25 != null ? `${latestActualRow.actual_pm25.toFixed(1)} µg/m³` : 'Not available yet'}</strong><small>{latestActualRow ? `${fmtNpt(latestActualRow.target_at_utc)} · ${actualAqiMeta?.label ?? ''}` : 'Waiting for source update'}</small></div>
              </div>
            </div>

            <div className="card">
              <p className="card-label">What this means</p>
              <ul className="plain-list">
                <li><strong>Forecast</strong> is the model's estimate for the next hour after the latest measurement it received.</li>
                <li><strong>Real measurement</strong> is the latest value available from the data source (Open-Meteo air-quality feed). It can lag behind the clock.</li>
                <li><strong>Why it may look behind:</strong> the source updates on its own schedule and our pipeline runs on a schedule. The time labels show exactly what time the data is for.</li>
                <li><strong>Not an official warning.</strong> For health emergencies or official advice, follow Nepal government/public health guidance.</li>
              </ul>
              <div className="meta-box">
                <div><span>Model</span><strong>LightGBM (PM2.5)</strong></div>
                <div><span>Model error (MAE)</span><strong>{model.test_mae_pm25.toFixed(2)} µg/m³</strong></div>
                <div><span>Beats simple baseline?</span><strong>{model.test_mae_pm25 < model.baseline_mae_pm25 ? `Yes (${model.baseline_mae_pm25.toFixed(2)} → ${model.test_mae_pm25.toFixed(2)})` : 'Check details'}</strong></div>
              </div>
            </div>
          </section>

          <section className="card">
            <div className="section-head">
              <div>
                <p className="card-label">History</p>
                <h2>How air quality changed</h2>
                <p className="muted">Green = real measurement. Orange = model forecast. Values are in {metric === 'pm25' ? 'PM2.5 (µg/m³)' : 'US AQI'}. Times on the chart are Nepal time.</p>
              </div>
              <div className="controls">
                <div className="segmented" role="group" aria-label="Range">
                  {(['24h','48h','7d'] as RangeKey[]).map((r) => (
                    <button key={r} className={range === r ? 'seg active' : 'seg'} onClick={() => setRange(r)}>{r === '7d' ? '7 days' : r}</button>
                  ))}
                </div>
                <div className="segmented" role="group" aria-label="Metric">
                  <button className={metric === 'pm25' ? 'seg active' : 'seg'} onClick={() => setMetric('pm25')}>PM2.5</button>
                  <button className={metric === 'aqi' ? 'seg active' : 'seg'} onClick={() => setMetric('aqi')}>US AQI</button>
                </div>
              </div>
            </div>
            <AirChart rows={history} metric={metric} />
            <div className="legend">
              <span><i style={{ background: '#0f766e' }} />Real measurement</span>
              <span><i style={{ background: '#ea580c' }} />Model forecast</span>
            </div>
            <div className="stats-row">
              <div className="stat"><span>Points shown</span><strong>{history.length}</strong></div>
              <div className="stat"><span>Latest real PM2.5</span><strong>{latestActualRow && latestActualRow.actual_pm25 != null ? latestActualRow.actual_pm25.toFixed(1) + ' µg/m³' : 'N/A'}</strong></div>
              <div className="stat"><span>Forecast PM2.5</span><strong>{latest.predicted_pm25.toFixed(1)} µg/m³</strong></div>
              <div className="stat"><span>Forecast time (Nepal)</span><strong>{fmtNpt(latest.target_at_utc)}</strong></div>
            </div>
          </section>

          <section className="grid-2">
            <div className="card">
              <div className="section-head">
                <div>
                  <p className="card-label">Places</p>
                  <h2>Monitoring locations</h2>
                  <p className="muted">Dots show locations from the data sources. The Kathmandu model point is colored by forecast PM2.5.</p>
                </div>
              </div>
              <div className="map-wrap">
                <MapContainer center={[27.7172, 85.324]} zoom={8} scrollWheelZoom={false} className="map">
                  <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                  <MapViewSync center={[27.7172, 85.324]} zoom={8} />
                  {data.locations.map((loc) => {
                    const isModel = loc.location_key === latest.location_key;
                    const value = isModel ? latest.predicted_pm25 : null;
                    return (
                      <CircleMarker key={loc.location_key} center={[loc.latitude, loc.longitude]} radius={isModel ? 11 : 6}
                        pathOptions={{ color: isModel ? '#0f172a' : '#64748b', weight: isModel ? 2 : 1, fillColor: value != null ? pm25Color(value) : '#94a3b8', fillOpacity: 0.85 }}>
                        <Tooltip direction="top" offset={[0, -4]} opacity={1}>
                          <span>{loc.location_source === 'open_meteo' ? 'Model location' : 'OpenAQ station'}{value != null ? ' / PM2.5 ' + value.toFixed(1) : ''}</span>
                        </Tooltip>
                        <Popup>
                          <strong>{loc.location_source === 'open_meteo' ? 'Kathmandu model point' : 'OpenAQ location'}</strong><br />
                          Source: {loc.location_source}<br />
                          Lat/Lon: {loc.latitude.toFixed(4)}, {loc.longitude.toFixed(4)}<br />
                          {loc.elevation_m != null ? <>Elevation: {loc.elevation_m.toFixed(0)} m<br /></> : null}
                          {isModel ? <>Forecast PM2.5: {latest.predicted_pm25.toFixed(1)} µg/m³ ({aqi.label})</> : 'Context location. PM2.5 forecast is shown for the Kathmandu model point.'}
                        </Popup>
                      </CircleMarker>
                    );
                  })}
                </MapContainer>
              </div>
            </div>

            <div className="card">
              <div className="section-head">
                <div>
                  <p className="card-label">Trust & freshness</p>
                  <h2>Data status</h2>
                  <p className="muted">This makes the time issue visible instead of hiding it.</p>
                </div>
              </div>
              <div className="status-list">
                <div className="status-row"><span>Latest real measurement time</span><strong>{fmtNpt(latestActualRow?.target_at_utc ?? latest.observed_at_utc)}</strong></div>
                <div className="status-row"><span>Latest real measurement (UTC)</span><strong>{fmtUtc(latestActualRow?.target_at_utc ?? latest.observed_at_utc)}</strong></div>
                <div className="status-row"><span>Forecast made for</span><strong>{fmtNpt(latest.target_at_utc)}</strong></div>
                <div className="status-row"><span>Dashboard snapshot generated</span><strong>{fmtNpt(data.generated_at_utc)}</strong></div>
                <div className="status-row"><span>Model trained at</span><strong>{fmtNpt(model.trained_at_utc)}</strong></div>
                <div className="status-row"><span>Measurement age</span><strong className={'tone-' + actualAge.tone}>{actualAge.text}</strong></div>
              </div>
              <div className="notice">
                <strong>Why it can look behind real time:</strong> the air-quality source (Open-Meteo) updates on its own schedule, and this project collects it periodically. The app shows the real timestamp of the data - it does not pretend to be live.
              </div>
              <div className="notice soft">
                <strong>Model quality (honest):</strong> tested MAE {model.test_mae_pm25.toFixed(2)} µg/m³ vs simple baseline {model.baseline_mae_pm25.toFixed(2)} µg/m³ ({model.train_rows} train / {model.test_rows} test rows). Better than baseline, but still a model estimate.
              </div>
            </div>
          </section>
        </main>
      )}


      {mode === 'rain' && (
        <main className="stack">
          <section className="hero-grid">
            <div className="card hero">
              <p className="card-label">Rainfall risk (model estimate, 10 districts)</p>
              <div className="hero-main">
                <div>
                  <div className="big-number">{pct(rainMax)}<span className="unit">max chance</span></div>
                  <div className="muted">Highest chance of heavy rain tomorrow across monitored districts</div>
                </div>
                <div className="aqi-badge" style={{ background: rainMax >= 0.5 ? '#ef4444' : rainMax >= 0.2 ? '#f59e0b' : '#22c55e', color: rainMax >= 0.2 ? '#451a03' : '#14532d' }}>
                  <div className="aqi-score">{rainHigh}</div>
                  <div className="aqi-label">districts</div>
                  <div className="aqi-cat">High / Very high</div>
                </div>
              </div>
              <p className="advice">This is a <strong>rainfall-trigger risk signal</strong> from weather/soil data. It is <strong>not</strong> an observed landslide and not an official Nepal warning.</p>
              <div className="time-grid">
                <div><span className="k">Forecast date</span><strong>{flood?.sites?.[0]?.target_date ?? 'N/A'}</strong><small>Based on observed weather up to {flood?.sites?.[0]?.observed_date ?? 'N/A'}</small></div>
                <div><span className="k">Average chance (all sites)</span><strong>{pct(rainAvg)}</strong><small>Across {sites.length} monitored districts</small></div>
                <div><span className="k">Model quality</span><strong>{flood ? 'PR-AUC ' + flood.run.test_pr_auc.toFixed(3) : 'N/A'}</strong><small>{flood ? 'Better than baseline ' + flood.run.baseline_pr_auc.toFixed(3) : ''}</small></div>
              </div>
            </div>

            <div className="card">
              <p className="card-label">How to use this safely</p>
              <ul className="plain-list">
                <li><strong>Low</strong> means the model does not see strong heavy-rain signal. It does not guarantee safety.</li>
                <li><strong>Watch / High / Very high</strong> means weather conditions look similar to past heavy-rain days. Check local conditions before travel.</li>
                <li>Use this together with official sources (DHM / local authorities), especially during monsoon.</li>
                <li>The model uses public Open-Meteo weather archive signals (rain, soil moisture, temperature). It has no real-time landslide sensor feed.</li>
              </ul>
              {flood && (
                <div className="meta-box">
                  <div><span>Rain threshold</span><strong>{flood.run.threshold_mm} mm/day</strong></div>
                  <div><span>Test period</span><strong>{fmtDay(flood.run.test_start)} to {fmtDay(flood.run.test_end)}</strong></div>
                  <div><span>Rain amount error</span><strong>{flood.run.test_rain_mae.toFixed(2)} mm MAE</strong></div>
                </div>
              )}
            </div>
          </section>

          <section className="grid-2">
            <div className="card">
              <div className="section-head">
                <div>
                  <p className="card-label">Map</p>
                  <h2>District risk map</h2>
                  <p className="muted">Click a district dot to see details. Bigger/brighter = higher model probability.</p>
                </div>
              </div>
              <div className="map-wrap">
                <MapContainer center={[27.7, 85.3]} zoom={7} scrollWheelZoom={false} className="map">
                  <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                  <MapViewSync center={[activeSite?.latitude ?? 27.7, activeSite?.longitude ?? 85.3]} zoom={activeSite ? 8 : 7} />
                  {sites.map((s) => {
                    const meta = BAND_META[s.risk_band] ?? BAND_META.low;
                    return (
                      <CircleMarker key={s.site_key} center={[s.latitude, s.longitude]} radius={8 + s.prob_heavy_rain * 18}
                        eventHandlers={{ click: () => setSelectedSite(s.site_key) }}
                        pathOptions={{ color: selectedSite === s.site_key ? '#0f172a' : meta.color, weight: selectedSite === s.site_key ? 3 : 1.5, fillColor: meta.color, fillOpacity: 0.78 }}>
                        <Tooltip direction="top" offset={[0, -4]} opacity={1}>
                          <span>{s.district}: {pct(s.prob_heavy_rain)} ({meta.label})</span>
                        </Tooltip>
                        <Popup>
                          <strong>{s.district}</strong><br />
                          Chance of heavy rain: {pct(s.prob_heavy_rain)}<br />
                          Expected rain: {s.expected_rain_mm.toFixed(1)} mm<br />
                          Risk level: {meta.label}<br />
                          Rain today: {s.rain_today_mm.toFixed(1)} mm<br />
                          7-day rain: {s.rain_sum_7d_mm?.toFixed(1) ?? 'N/A'} mm
                        </Popup>
                      </CircleMarker>
                    );
                  })}
                </MapContainer>
              </div>
              <div className="legend">
                {Object.entries(BAND_META).map(([k, v]) => <span key={k}><i style={{ background: v.color }} />{v.label}</span>)}
              </div>
            </div>

            <div className="card">
              <div className="section-head">
                <div>
                  <p className="card-label">Selected district</p>
                  <h2>{activeSite ? activeSite.district : 'No district selected'}</h2>
                  <p className="muted">{activeSite ? 'Forecast for ' + activeSite.target_date + ' (based on data up to ' + activeSite.observed_date + ').' : 'No flood data available.'}</p>
                </div>
              </div>
              {activeSite && (
                <>
                  <div className="risk-box" style={{ borderColor: (BAND_META[activeSite.risk_band] ?? BAND_META.low).color }}>
                    <div className="risk-box-top">
                      <span className="risk-badge" style={{ background: (BAND_META[activeSite.risk_band] ?? BAND_META.low).color }}>{(BAND_META[activeSite.risk_band] ?? BAND_META.low).label}</span>
                      <strong>{pct(activeSite.prob_heavy_rain)} chance of heavy rain</strong>
                    </div>
                    <p>{(BAND_META[activeSite.risk_band] ?? BAND_META.low).meaning}</p>
                  </div>
                  <div className="stats-row">
                    <div className="stat"><span>Expected rain</span><strong>{activeSite.expected_rain_mm.toFixed(1)} mm</strong></div>
                    <div className="stat"><span>Rain today</span><strong>{activeSite.rain_today_mm.toFixed(1)} mm</strong></div>
                    <div className="stat"><span>7-day rain</span><strong>{activeSite.rain_sum_7d_mm?.toFixed(1) ?? 'N/A'} mm</strong></div>
                    <div className="stat"><span>Surface soil moisture</span><strong>{activeSite.soil_moisture_surface?.toFixed(3) ?? 'N/A'}</strong></div>
                  </div>
                  <div className="notice soft">
                    <strong>Plain language:</strong> "Chance of heavy rain" means the model estimates how likely rain is to pass the heavy-rain line ({flood?.run.threshold_mm ?? 50} mm/day). It does <strong>not</strong> mean a landslide has happened.
                  </div>
                </>
              )}
            </div>
          </section>

          <section className="card">
            <div className="section-head">
              <div>
                <p className="card-label">Trend</p>
                <h2>Recent risk trend (all monitored districts)</h2>
                <p className="muted">Blue = average probability. Red dashed = highest district probability on that day.</p>
              </div>
            </div>
            <FloodTimelineChart points={flood?.timeline ?? []} />
          </section>

          <section className="card">
            <div className="section-head">
              <div>
                <p className="card-label">District table</p>
                <h2>All monitored districts</h2>
                <p className="muted">Sorted by highest risk first. Click a row to focus the map.</p>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead><tr><th>District</th><th>Risk</th><th>Heavy-rain chance</th><th>Expected rain</th><th>Rain today</th><th>7-day rain</th></tr></thead>
                <tbody>
                  {[...sites].sort((a,b)=>b.prob_heavy_rain-a.prob_heavy_rain).map((s) => {
                    const meta = BAND_META[s.risk_band] ?? BAND_META.low;
                    return (
                      <tr key={s.site_key} className={selectedSite === s.site_key ? 'row-active' : ''} onClick={() => setSelectedSite(s.site_key)} style={{cursor:'pointer'}}>
                        <td><strong>{s.district}</strong></td>
                        <td><span className="band-pill" style={{ background: meta.color }}>{meta.label}</span></td>
                        <td>{pct(s.prob_heavy_rain)}</td>
                        <td>{s.expected_rain_mm.toFixed(1)} mm</td>
                        <td>{s.rain_today_mm.toFixed(1)} mm</td>
                        <td>{s.rain_sum_7d_mm?.toFixed(1) ?? 'N/A'} mm</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </main>
      )}


      {mode === 'about' && (
        <main className="stack">
          <section className="card">
            <p className="card-label">About this project</p>
            <h2>What Nepal Safety Watch is</h2>
            <p className="muted">A free, public-data dashboard that turns open weather/air-quality data into easy-to-read charts for Nepal. It is designed for learning, transparency, and local usefulness - not for official emergency decisions.</p>
            <div className="about-grid">
              <div className="about-card">
                <h3>What data we use</h3>
                <ul className="plain-list">
                  <li><strong>Open-Meteo air quality</strong> (PM2.5, PM10, gases, AQI). This is a gridded/model dataset, not a certified Nepal reference station.</li>
                  <li><strong>Open-Meteo weather archive</strong> (rain, temperature, soil moisture) for rainfall-risk signals.</li>
                  <li><strong>OpenAQ metadata</strong> for location context where available.</li>
                </ul>
              </div>
              <div className="about-card">
                <h3>What the numbers mean</h3>
                <ul className="plain-list">
                  <li><strong>PM2.5</strong>: tiny particles in air. Higher = worse for lungs/heart.</li>
                  <li><strong>US AQI</strong>: a 0-500 scale for health risk. Colors match the standard categories.</li>
                  <li><strong>Heavy-rain chance</strong>: model probability that daily rain passes the threshold ({flood?.run.threshold_mm ?? 50} mm). A risk signal, not a landslide observation.</li>
                </ul>
              </div>
              <div className="about-card">
                <h3>Why "behind real time" can happen</h3>
                <ul className="plain-list">
                  <li>The source data has its own update delay.</li>
                  <li>The pipeline collects and rebuilds on a schedule (and may be run manually).</li>
                  <li>We show the real timestamps so you can judge freshness yourself.</li>
                </ul>
              </div>
              <div className="about-card">
                <h3>Important limits</h3>
                <ul className="plain-list">
                  <li>Not official government warnings or medical advice.</li>
                  <li>Air values are model/grid estimates and may differ from local sensors.</li>
                  <li>Rainfall-risk uses historical weather patterns; it cannot see actual slope failures.</li>
                  <li>Use official DHM/NDRRMA/local authority channels for emergencies.</li>
                </ul>
              </div>
            </div>
          </section>

          <section className="card">
            <p className="card-label">Model transparency</p>
            <h2>What the models learned from</h2>
            <div className="grid-2">
              <div>
                <h3>Air model (Kathmandu PM2.5)</h3>
                <div className="meta-box">
                  <div><span>Model</span><strong>{model.model_name}</strong></div>
                  <div><span>Test MAE</span><strong>{model.test_mae_pm25.toFixed(2)} µg/m³</strong></div>
                  <div><span>Baseline MAE</span><strong>{model.baseline_mae_pm25.toFixed(2)} µg/m³</strong></div>
                  <div><span>Train / test rows</span><strong>{model.train_rows} / {model.test_rows}</strong></div>
                </div>
                <p className="muted" style={{marginTop:10}}>Top signals the model uses:</p>
                <div className="chips">{(model.top_features ?? []).slice(0, 8).map((f) => <span key={f} className="chip">{niceFeature(f)}</span>)}</div>
              </div>
              <div>
                <h3>Rain risk model (districts)</h3>
                {flood ? (
                  <>
                    <div className="meta-box">
                      <div><span>Classifier</span><strong>{flood.run.cls_model_name}</strong></div>
                      <div><span>PR-AUC / baseline</span><strong>{flood.run.test_pr_auc.toFixed(3)} / {flood.run.baseline_pr_auc.toFixed(3)}</strong></div>
                      <div><span>Rain MAE</span><strong>{flood.run.test_rain_mae.toFixed(2)} mm</strong></div>
                      <div><span>Test rows / base rate</span><strong>{flood.run.test_rows} / {pct(flood.run.test_base_rate)}</strong></div>
                    </div>
                    <p className="muted" style={{marginTop:10}}>Top signals the model uses:</p>
                    <div className="chips">{(flood.run.top_features ?? []).slice(0, 8).map((f) => <span key={f} className="chip">{niceFeature(f)}</span>)}</div>
                  </>
                ) : <p className="muted">No flood model data loaded.</p>}
              </div>
            </div>
          </section>
        </main>
      )}

      <footer className="footer">
        <div>
          <strong>Nepal Safety Watch</strong> · Public data, open code. Not an official warning system.
          <div className="footer-muted">Data sources: Open-Meteo (air quality, weather archive), OpenAQ. Map © OpenStreetMap contributors.</div>
        </div>
        <div className="footer-right">
          <span>Snapshot: {fmtNpt(data.generated_at_utc)}</span>
          <span>Model: {model.run_id.slice(0, 8)}</span>
        </div>
      </footer>
    </div>
  );
}

