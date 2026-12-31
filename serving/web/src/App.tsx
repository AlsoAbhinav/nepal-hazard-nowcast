import { useEffect, useState } from 'react';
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
  model_name: string;
  trained_at_utc: string;
  train_rows: number;
  test_rows: number;
  test_mae_pm25: number;
  test_rmse_pm25: number;
  test_r2_pm25: number | null;
  baseline_mae_pm25: number;
  top_features: string[];
}

interface LocationRow {
  location_key: string;
  location_source: string;
  latitude: number;
  longitude: number;
  elevation_m: number | null;
}

interface FloodSite {
  site_key: string;
  district: string;
  observed_date: string;
  target_date: string;
  latitude: number;
  longitude: number;
  elevation_m: number | null;
  rain_today_mm: number;
  rain_sum_7d_mm: number | null;
  soil_moisture_surface: number | null;
  prob_heavy_rain: number;
  expected_rain_mm: number;
  risk_band: string;
}

interface FloodRun {
  threshold_mm: number;
  train_start: string;
  train_end: string;
  test_start: string;
  test_end: string;
  train_rows: number;
  test_rows: number;
  test_base_rate: number;
  cls_model_name: string;
  test_roc_auc: number;
  test_pr_auc: number;
  test_brier: number;
  baseline_pr_auc: number;
  brier_skill_score: number;
  reg_model_name: string;
  test_rain_mae: number;
  baseline_rain_mae: number;
  top_features: string[];
}

interface FloodTimelinePoint {
  target_date: string;
  mean_prob: number | string;
  max_prob: number | string;
  sites_high_plus: number | string;
}

interface FloodSection {
  run: FloodRun;
  sites: FloodSite[];
  timeline: FloodTimelinePoint[];
}

interface Snapshot {
  generated_at_utc: string;
  model: ModelRun;
  latest: NowcastRow;
  history: NowcastRow[];
  locations: LocationRow[];
  flood?: FloodSection | null;
}

const AQI_COLORS: Record<string, string> = {
  good: '#22c55e',
  moderate: '#eab308',
  unhealthy_for_sensitive_groups: '#f97316',
  unhealthy: '#ef4444',
  very_unhealthy: '#a855f7',
  hazardous: '#7f1d1d',
  unknown: '#9ca3af',
};

const BAND_COLORS: Record<string, string> = {
  low: '#22c55e',
  moderate: '#eab308',
  high: '#f97316',
  extreme: '#ef4444',
};

function fmtHour(iso: string): string {
  return iso.replace('T', ' ').slice(0, 16) + ' UTC';
}

function fmtDay(value: string | null | undefined): string {
  return value ? value.slice(0, 10) : 'n/a';
}

function MapViewSync({ center, zoom }: { center: [number, number]; zoom: number }) {
  const map = useMap();
  const [lat, lng] = center;
  useEffect(() => {
    map.setView([lat, lng], zoom);
  }, [map, lat, lng, zoom]);
  return null;
}

function SeriesChart({ rows }: { rows: NowcastRow[] }) {
  const width = 420;
  const height = 120;
  const pad = 12;
  const values = rows.flatMap((r) =>
    [r.actual_pm25, r.predicted_pm25].filter((v): v is number => v !== null),
  );
  const max = Math.max(10, ...values) * 1.1;
  const x = (i: number) => pad + (i / Math.max(1, rows.length - 1)) * (width - 2 * pad);
  const y = (v: number) => height - pad - (v / max) * (height - 2 * pad);
  const path = (key: 'actual_pm25' | 'predicted_pm25') =>
    rows
      .map((r, i) => (r[key] === null ? '' : `${i === 0 || r[key] === null ? 'M' : 'L'}${x(i)},${y(r[key] as number)}`))
      .filter(Boolean)
      .join(' ');

  return (
    <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="PM2.5 actual vs predicted">
      <line x1={pad} y1={height - pad} x2={width - pad} y2={height - pad} stroke="#334155" />
      <path d={path('actual_pm25')} fill="none" stroke="#38bdf8" strokeWidth="2" />
      <path d={path('predicted_pm25')} fill="none" stroke="#fb923c" strokeWidth="2" strokeDasharray="4 3" />
      <text x={pad} y={pad + 8} fill="#94a3b8" fontSize="10">max {max.toFixed(0)} ug/m3</text>
    </svg>
  );
}

function TimelineChart({ points }: { points: FloodTimelinePoint[] }) {
  const width = 440;
  const height = 120;
  const pad = 12;
  const x = (i: number) => pad + (i / Math.max(1, points.length - 1)) * (width - 2 * pad);
  const y = (v: number) => height - pad - (v / 1) * (height - 2 * pad);
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(Number(p.mean_prob)).toFixed(1)}`).join(' ');
  const last = points[points.length - 1];
  const first = points[0];
  return (
    <div>
      <svg className="chart" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Mean heavy-rain probability timeline">
        <line x1={pad} y1={y(0.2)} x2={width - pad} y2={y(0.2)} stroke="#334155" strokeDasharray="3 3" />
        <path d={path} fill="none" stroke="#38bdf8" strokeWidth="2" />
        <text x={pad} y={pad + 8} fill="#94a3b8" fontSize="10">mean P(rain &gt;= threshold) across 10 sites (0–1)</text>
      </svg>
      <p className="muted">{fmtDay(first?.target_date)} → {fmtDay(last?.target_date)} · dashed line = 0.20 moderate band</p>
    </div>
  );
}

export default function App() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'air' | 'flood'>('air');

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const res = await fetch('/api/nowcast');
        if (!res.ok) throw new Error(`API ${res.status}`);
        const json = (await res.json()) as Snapshot;
        if (active) {
          setData(json);
          setError(null);
        }
      } catch (err) {
        if (active) setError((err as Error).message);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 60_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const latest = data?.latest;
  const model = data?.model;
  const color = AQI_COLORS[latest?.predicted_aqi_category ?? 'unknown'] ?? '#9ca3af';
  const flood = data?.flood ?? null;
  const sortedSites = flood ? [...flood.sites].sort((a, b) => b.prob_heavy_rain - a.prob_heavy_rain) : [];
  const topSite = sortedSites[0];

  return (
    <div className="layout">
      <header className="topbar">
        <div>
          <h1>Nepal Hazard Nowcast</h1>
          <span className="subtitle">
            {mode === 'air'
              ? 'Kathmandu Valley · 1-hour PM2.5 nowcast · real Open-Meteo / OpenAQ data'
              : '10 Nepal monsoon districts · next-day heavy-rain trigger (flood/landslide driver) · Open-Meteo ERA5-Land'}
          </span>
        </div>
        <div className="mode-switch">
          <button className={mode === 'air' ? 'active' : ''} onClick={() => setMode('air')}>
            Air quality (PM2.5)
          </button>
          <button
            className={mode === 'flood' ? 'active' : ''}
            disabled={!flood}
            title={flood ? 'Switch to flood/landslide rainfall-trigger view' : 'Run `python -m ml.train_flood` first'}
            onClick={() => setMode('flood')}
          >
            Flood / rainfall risk {flood ? '' : '(not trained)'}
          </button>
          <a
            className="brief-link"
            href="/api/brief.pdf"
            target="_blank"
            rel="noreferrer"
            title="Download PDF daily brief generated from current snapshot and warehouse freshness stats"
          >
            Daily brief PDF
          </a>
        </div>
      </header>
      <main className={mode === 'flood' ? 'flood-main' : ''}>
        {mode === 'air' ? (
          <section className="panel">
            {error && <p className="error">API error: {error}. Is the NestJS API running?</p>}
            {!data && !error && <p>Loading snapshot…</p>}
            {latest && model && (
              <>
                <div className="badge" style={{ background: color }}>
                  {latest.predicted_aqi_category.replaceAll('_', ' ').toUpperCase()}
                </div>
                <div className="big-number">{latest.predicted_pm25.toFixed(1)} <small>ug/m3 PM2.5</small></div>
                <p className="muted">Predicted US AQI {latest.predicted_us_aqi.toFixed(0)} for {fmtHour(latest.target_at_utc)}</p>
                <p className="muted">Last actual: {latest.actual_pm25 === null ? 'pending' : `${latest.actual_pm25.toFixed(1)} ug/m3`}</p>

                <h2>Holdout performance (chronological)</h2>
                <table>
                  <tbody>
                    <tr><td>Model MAE</td><td>{model.test_mae_pm25.toFixed(2)} ug/m3</td></tr>
                    <tr><td>Persistence MAE</td><td>{model.baseline_mae_pm25.toFixed(2)} ug/m3</td></tr>
                    <tr><td>RMSE / R2</td><td>{model.test_rmse_pm25.toFixed(2)} / {model.test_r2_pm25?.toFixed(3)}</td></tr>
                    <tr><td>Train / test rows</td><td>{model.train_rows} / {model.test_rows}</td></tr>
                  </tbody>
                </table>

                <h2>Top SHAP drivers</h2>
                <ol className="features">
                  {(model.top_features ?? []).slice(0, 6).map((f) => <li key={f}>{f}</li>)}
                </ol>

                <h2>Last 48 hours: actual vs predicted</h2>
                <SeriesChart rows={data.history} />
                <div className="legend">
                  <span><i style={{ background: '#38bdf8' }} /> actual PM2.5</span>
                  <span><i style={{ background: '#fb923c' }} /> predicted</span>
                </div>
                <p className="muted">Snapshot {fmtHour(data.generated_at_utc)} · run {model.model_name}</p>
              </>
            )}
          </section>
        ) : (
          <section className="panel">
            {flood && (
              <>
                {topSite && (
                  <>
                    <div className="badge" style={{ background: BAND_COLORS[topSite.risk_band] ?? '#9ca3af' }}>
                      HIGHEST MODEL BAND: {topSite.risk_band.toUpperCase()}
                    </div>
                    <div className="big-number">{(topSite.prob_heavy_rain * 100).toFixed(1)}% <small>heavy-rain prob</small></div>
                    <p className="muted">
                      {topSite.district} · forecast for {fmtDay(topSite.target_date)} (from {fmtDay(topSite.observed_date)} conditions)
                    </p>
                    <p className="muted">
                      Expected rain {topSite.expected_rain_mm.toFixed(1)} mm · threshold {flood.run.threshold_mm} mm/24h
                    </p>
                  </>
                )}
                <p className="notice">
                  Rainfall-trigger probability from ERA5-Land archive and ML — a flood/landslide <em>driver</em>, NOT official DFO warnings and NOT direct landslide-occurrence labels.
                  Latest available archive dates are winter (dry); use the timeline to see monsoon variation.
                </p>

                <h2>Holdout metrics (monsoon 2026, chronological)</h2>
                <table>
                  <tbody>
                    <tr><td>Classifier (selected by PR-AUC)</td><td>{flood.run.cls_model_name}</td></tr>
                    <tr><td>PR-AUC vs prior baseline</td><td>{flood.run.test_pr_auc.toFixed(3)} vs {flood.run.baseline_pr_auc.toFixed(3)}</td></tr>
                    <tr><td>ROC-AUC</td><td>{flood.run.test_roc_auc.toFixed(3)}</td></tr>
                    <tr><td>Brier / skill vs train prior</td><td>{flood.run.test_brier.toFixed(3)} / +{flood.run.brier_skill_score.toFixed(2)}</td></tr>
                    <tr><td>24h rain MAE ({flood.run.reg_model_name})</td><td>{flood.run.test_rain_mae.toFixed(2)} mm</td></tr>
                    <tr><td>Persistence MAE</td><td>{flood.run.baseline_rain_mae.toFixed(2)} mm</td></tr>
                    <tr><td>Train / test rows</td><td>{flood.run.train_rows} / {flood.run.test_rows}</td></tr>
                  </tbody>
                </table>

                <h2>Sites for latest archive date (highest probability)</h2>
                <table>
                  <thead>
                    <tr className="muted"><td>Site</td><td>P(&gt;={flood.run.threshold_mm}mm)</td><td>Exp mm</td><td>Band</td></tr>
                  </thead>
                  <tbody>
                    {sortedSites.map((s) => (
                      <tr key={s.site_key}>
                        <td>{s.district}</td>
                        <td>{(s.prob_heavy_rain * 100).toFixed(1)}%</td>
                        <td>{s.expected_rain_mm.toFixed(1)}</td>
                        <td><span className="dot" style={{ background: BAND_COLORS[s.risk_band] ?? '#9ca3af' }} />{s.risk_band}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="legend bands">
                  {(['low', 'moderate', 'high', 'extreme'] as const).map((b) => (
                    <span key={b}><i style={{ background: BAND_COLORS[b], height: 8, width: 8, borderRadius: 4 }} />{b}</span>
                  ))}
                </div>

                <h2>Last ~150 days: mean heavy-rain probability</h2>
                {flood.timeline?.length ? <TimelineChart points={flood.timeline} /> : null}

                <h2>LGBM reference drivers (SHAP)</h2>
                <ol className="features">
                  {(flood.run.top_features ?? []).slice(0, 6).map((f) => <li key={f}>{f}</li>)}
                </ol>
              </>
            )}
          </section>
        )}
        <section className="map-wrap">
          <MapContainer center={[27.7172, 85.324]} zoom={11} scrollWheelZoom className="map">
            <MapViewSync
              center={mode === 'air' ? [27.7172, 85.324] : [27.55, 85.35]}
              zoom={mode === 'air' ? 11 : 7}
            />
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />
            {mode === 'air' &&
              (data?.locations ?? []).map((loc) => {
                const isNowcast = loc.location_key === latest?.location_key;
                const c = isNowcast ? color : '#64748b';
                return (
                  <CircleMarker
                    key={loc.location_key}
                    center={[loc.latitude, loc.longitude]}
                    radius={isNowcast ? 10 : 4}
                    pathOptions={{ color: '#0f172a', fillColor: c, fillOpacity: isNowcast ? 0.9 : 0.55 }}
                  >
                    <Tooltip direction="top">{loc.location_key}</Tooltip>
                    <Popup>
                      <strong>{loc.location_key}</strong><br />
                      {loc.location_source} · elevation {loc.elevation_m ?? 'n/a'} m<br />
                      {isNowcast && latest
                        ? `Next-hour PM2.5: ${latest.predicted_pm25.toFixed(1)} ug/m3 (${latest.predicted_aqi_category})`
                        : 'Location dimension (no nowcast target)'}
                    </Popup>
                  </CircleMarker>
                );
              })}
            {mode === 'flood' &&
              (flood?.sites ?? []).map((s) => (
                <CircleMarker
                  key={s.site_key}
                  center={[s.latitude, s.longitude]}
                  radius={7 + 14 * s.prob_heavy_rain}
                  pathOptions={{
                    color: '#0f172a',
                    fillColor: BAND_COLORS[s.risk_band] ?? '#9ca3af',
                    fillOpacity: 0.85,
                  }}
                >
                  <Tooltip direction="top">{s.district} · {(s.prob_heavy_rain * 100).toFixed(1)}%</Tooltip>
                  <Popup>
                    <strong>{s.district}</strong> ({s.site_key})<br />
                    Target day (UTC): {fmtDay(s.target_date)}<br />
                    P(rain ≥ {flood?.run.threshold_mm} mm): {(s.prob_heavy_rain * 100).toFixed(1)}% · {s.risk_band}<br />
                    Expected rain: {s.expected_rain_mm.toFixed(1)} mm<br />
                    Rain on {fmtDay(s.observed_date)}: {s.rain_today_mm.toFixed(1)} mm<br />
                    7-day antecedent rain: {(s.rain_sum_7d_mm ?? 0).toFixed(1)} mm<br />
                    Elevation (grid): {s.elevation_m ?? 'n/a'} m
                  </Popup>
                </CircleMarker>
              ))}
          </MapContainer>
        </section>
      </main>
    </div>
  );
}
