import { useEffect, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip } from 'react-leaflet';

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

interface Snapshot {
  generated_at_utc: string;
  model: ModelRun;
  latest: NowcastRow;
  history: NowcastRow[];
  locations: LocationRow[];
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

function fmtHour(iso: string): string {
  return iso.replace('T', ' ').slice(0, 16) + ' UTC';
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

export default function App() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <div className="layout">
      <header>
        <h1>Nepal Hazard Nowcast</h1>
        <span className="subtitle">Kathmandu Valley · 1-hour PM2.5 nowcast · real Open-Meteo / OpenAQ data</span>
      </header>
      <main>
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
        <section className="map-wrap">
          <MapContainer center={[27.7172, 85.324]} zoom={11} scrollWheelZoom className="map">
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />
            {(data?.locations ?? []).map((loc) => {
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
          </MapContainer>
        </section>
      </main>
    </div>
  );
}
