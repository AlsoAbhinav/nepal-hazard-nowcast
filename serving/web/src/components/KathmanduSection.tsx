import { useMemo, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip } from 'react-leaflet';
import { usAqiFromPm25 } from '../aqi';
import type { AirMetric, LoadSource, RangeKey, Snapshot } from '../types';
import { aqiMeta, fmtNpt, fmtNum, fmtUtc, niceFeature, pm25Color, toNum } from '../utils';
import { AirChart } from './Charts';

export function KathmanduSection({
  snapshot,
  source,
  loading,
  error,
  onRetry,
}: {
  snapshot: Snapshot | null;
  source: LoadSource;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const [range, setRange] = useState<RangeKey>('48h');
  const [metric, setMetric] = useState<AirMetric>('pm25');

  const history = useMemo(() => {
    if (!snapshot) return [];
    const hours = range === '24h' ? 24 : range === '48h' ? 48 : 168;
    return snapshot.history.slice(-hours);
  }, [snapshot, range]);

  const latestActualRow = useMemo(() => {
    if (!snapshot) return null;
    for (let i = snapshot.history.length - 1; i >= 0; i--) {
      if (toNum(snapshot.history[i].actual_pm25) !== null) return snapshot.history[i];
    }
    return null;
  }, [snapshot]);

  if (!snapshot) {
    return (
      <section className="card">
        <p className="card-label">Kathmandu ML next-hour forecast (1 grid point)</p>
        <h2>Kathmandu PM2.5 forecast</h2>
        {loading ? (
          <p className="muted">Loading Kathmandu model snapshot…</p>
        ) : (
          <div className="notice">
            {error ?? 'Kathmandu ML snapshot is not available right now.'} The 77-district Open-Meteo cards above still work independently.{' '}
            <button type="button" className="btn small-btn secondary" onClick={onRetry}>Retry</button>
          </div>
        )}
      </section>
    );
  }

  const latest = snapshot.latest;
  const model = snapshot.model;
  const predPm = toNum(latest.predicted_pm25);
  const predAqi = usAqiFromPm25(predPm);
  const predMeta = aqiMeta(predAqi?.category ?? 'unknown');
  const rawPredAqi = toNum(latest.predicted_us_aqi);
  const rawPredCat = aqiMeta(latest.predicted_aqi_category);

  const obs = snapshot.latest_observation;
  const obsPm = toNum(obs?.pm2_5) ?? toNum(latestActualRow?.actual_pm25);
  const obsTime = obs?.pm2_5 != null ? obs.observed_at_utc : (latestActualRow?.target_at_utc ?? latest.observed_at_utc);
  const obsAqi = usAqiFromPm25(obsPm);
  const obsMeta = aqiMeta(obsAqi?.category ?? 'unknown');
  const mae = toNum(model.test_mae_pm25);
  const baseMae = toNum(model.baseline_mae_pm25);

  return (
    <>
      <div className="section-divider">
        <h2>Kathmandu ML next-hour forecast &amp; monitoring context (1 grid point)</h2>
        <p className="muted">
          Below this line is our trained machine-learning model for <strong>one Kathmandu Open-Meteo grid point</strong>{' '}
          (<code>{latest.location_key}</code>). It does not produce the 77-district values above.
        </p>
      </div>

      <section className="hero-grid">
        <div className="card hero">
          <div className="section-head">
            <div>
              <p className="card-label">Current air at Kathmandu ML point + next-hour ML forecast</p>
              <h2>Kathmandu PM2.5 (1 point)</h2>
            </div>
            <span className={`badge ${source === 'live' ? 'badge-live' : 'badge-demo'}`}>
              {source === 'live' ? 'Live API' : 'Saved demo snapshot'}
            </span>
          </div>

          <div className="grid-2" style={{ marginTop: 10 }}>
            <div className="place-detail">
              <p className="card-label">Measured estimate now (Open-Meteo)</p>
              <div className="big-number">{fmtNum(obsPm)}<span className="unit">µg/m³</span></div>
              <p className="muted small">Latest available PM2.5 in the warehouse ({fmtNpt(obsTime)} · {fmtUtc(obsTime)})</p>
              <div className="aqi-badge" style={{ background: obsMeta.color, color: obsMeta.text, marginTop: 10, maxWidth: 200 }}>
                <div className="aqi-score">{obsAqi?.aqi ?? 'N/A'}</div>
                <div className="aqi-label">US AQI from PM2.5</div>
                <div className="aqi-cat">{obsMeta.label}</div>
              </div>
            </div>

            <div className="place-detail">
              <p className="card-label">Next hour (ML PM2.5 model)</p>
              <div className="big-number">{fmtNum(predPm)}<span className="unit">µg/m³</span></div>
              <p className="muted small">ML forecast for {fmtNpt(latest.target_at_utc)} ({fmtUtc(latest.target_at_utc)})</p>
              <div className="aqi-badge" style={{ background: predMeta.color, color: predMeta.text, marginTop: 10, maxWidth: 200 }}>
                <div className="aqi-score">{predAqi?.aqi ?? 'N/A'}</div>
                <div className="aqi-label">US AQI from PM2.5</div>
                <div className="aqi-cat">{predMeta.label}</div>
              </div>
            </div>
          </div>

          <p className="advice" style={{ marginTop: 12 }}>
            <strong>Forecast guidance ({predMeta.label}):</strong> {predMeta.advice}
          </p>

          <div className="notice soft">
            <strong>Raw Open-Meteo AQI values kept visible:</strong> predicted target-series US AQI{' '}
            <code>predicted_us_aqi = {fmtNum(rawPredAqi, 1)}</code> ({rawPredCat.label}, snake_case <code>{latest.predicted_aqi_category}</code>).
            This tracks Open-Meteo’s ~24-hour-smoothed <code>us_aqi</code> series, which is why it stays near 150–160 even when
            predicted PM2.5 drops below 30 µg/m³. See the explanation under the chart and in the <strong>Learn</strong> tab.
          </div>

          <div className="time-grid">
            <div><span className="k">Forecast target hour</span><strong>{fmtNpt(latest.target_at_utc)}</strong><small>{fmtUtc(latest.target_at_utc)}</small></div>
            <div><span className="k">Feature input hour</span><strong>{fmtNpt(latest.observed_at_utc)}</strong><small>{fmtUtc(latest.observed_at_utc)}</small></div>
            <div><span className="k">Persistence baseline</span><strong>{fmtNum(toNum(latest.baseline_pm25))} µg/m³</strong><small>Last feature-hour PM2.5</small></div>
          </div>
        </div>

        <div className="card">
          <p className="card-label">What this model does</p>
          <h3>How to read the Kathmandu ML forecast</h3>
          <ul className="plain-list">
            <li><strong>Predicted PM2.5</strong> is the model’s estimate of PM2.5 for the target hour after the feature hour it received.</li>
            <li><strong>Measured estimate</strong> is the latest PM2.5 row stored in our warehouse from Open-Meteo. The feed and our pipeline run on schedules, so it can lag behind the clock.</li>
            <li><strong>US AQI badges here</strong> are computed from PM2.5 using 2024 EPA breakpoints (0.1 µg/m³ truncation), not from the smoothed <code>us_aqi</code> series.</li>
            <li><strong>Scope:</strong> trained and scored only for Kathmandu (<code>27.7172, 85.324</code>). Nationwide current values on this page are Open-Meteo grid estimates, not ML forecasts.</li>
          </ul>
          <div className="meta-box">
            <div><span>Model</span><strong>{model.model_name}</strong></div>
            <div><span>Holdout MAE (test)</span><strong>{fmtNum(mae, 2)} µg/m³</strong></div>
            <div><span>Persistence MAE</span><strong>{fmtNum(baseMae, 2)} µg/m³</strong></div>
            <div><span>Beats persistence?</span><strong>{mae !== null && baseMae !== null ? (mae < baseMae ? `Yes (${fmtNum(baseMae, 2)} → ${fmtNum(mae, 2)})` : 'No') : 'N/A'}</strong></div>
            <div><span>Model run ID</span><strong className="mono">{model.run_id.slice(0, 12)}…</strong></div>
          </div>
        </div>
      </section>

      <section className="card">
        <div className="section-head">
          <div>
            <p className="card-label">Kathmandu point · up to 7 days</p>
            <h2>Measured vs forecast chart</h2>
            <p className="muted">Green = measured. Orange dashed = ML forecast for the same hour. Hover points for values.</p>
          </div>
          <div className="controls">
            <div className="segmented" role="group" aria-label="Chart time range">
              {(['24h', '48h', '7d'] as RangeKey[]).map((r) => (
                <button key={r} type="button" className={range === r ? 'seg active' : 'seg'} aria-pressed={range === r} onClick={() => setRange(r)}>
                  {r === '7d' ? '7 days' : r}
                </button>
              ))}
            </div>
            <div className="segmented" role="group" aria-label="Chart metric">
              <button type="button" className={metric === 'pm25' ? 'seg active' : 'seg'} aria-pressed={metric === 'pm25'} onClick={() => setMetric('pm25')}>PM2.5</button>
              <button type="button" className={metric === 'aqi' ? 'seg active' : 'seg'} aria-pressed={metric === 'aqi'} onClick={() => setMetric('aqi')}>AQI (from PM2.5)</button>
            </div>
          </div>
        </div>

        <AirChart rows={history} metric={metric} />
        <div className="legend">
          <span><i style={{ background: '#0f766e' }} aria-hidden="true" />{metric === 'pm25' ? 'Measured PM2.5' : 'AQI from measured PM2.5'}</span>
          <span><i style={{ background: '#ea580c' }} aria-hidden="true" />{metric === 'pm25' ? 'ML forecast PM2.5' : 'AQI from ML forecast PM2.5'}</span>
        </div>

        <details className="detail-block">
          <summary>Chart details</summary>
          <div className="stats-row">
            <div className="stat"><span>Hours shown</span><strong>{history.length}</strong></div>
            <div className="stat"><span>Latest measured PM2.5</span><strong>{fmtNum(obsPm)} µg/m³</strong></div>
            <div className="stat"><span>Next-hour forecast</span><strong>{fmtNum(predPm)} µg/m³</strong></div>
            <div className="stat"><span>Forecast target (NPT)</span><strong>{fmtNpt(latest.target_at_utc)}</strong></div>
          </div>
          <p className="muted small" style={{ marginTop: 10 }}>
            The AQI view is calculated from PM2.5 using 2024 EPA breakpoints on both lines so measured vs forecast are comparable. The raw smoothed Open-Meteo AQI target is still shown in “More details” above.
          </p>
        </details>
      </section>

      <details className="table-details">
        <summary>More model details (locations, timestamps, inputs)</summary>
        <div className="grid-2" style={{ marginTop: 14 }}>
          <div className="card" style={{ boxShadow: 'none' }}>
            <p className="card-label">Model context map</p>
            <h3>Kathmandu point &amp; context locations</h3>
            <p className="muted small">Grey dots are warehouse context locations only. The ML forecast is produced for the highlighted Kathmandu point.</p>
            <div className="map-wrap" style={{ marginTop: 10 }}>
              <MapContainer center={[27.7172, 85.324]} zoom={8} scrollWheelZoom={false} className="map">
                <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
                {snapshot.locations.map((loc) => {
                  const isModel = loc.location_key === latest.location_key;
                  const value = isModel ? predPm : null;
                  return (
                    <CircleMarker
                      key={loc.location_key}
                      center={[loc.latitude, loc.longitude]}
                      radius={isModel ? 11 : 6}
                      pathOptions={{ color: isModel ? '#0f172a' : '#64748b', weight: isModel ? 2 : 1, fillColor: value !== null ? pm25Color(value) : '#94a3b8', fillOpacity: 0.85 }}
                    >
                      <Popup>
                        <strong>{loc.location_source === 'open_meteo' ? 'Kathmandu ML point' : 'Context location'}</strong><br />
                        {isModel && value !== null ? `Forecast PM2.5: ${fmtNum(value)} µg/m³` : 'Context metadata only (no ML forecast).'}
                      </Popup>
                    </CircleMarker>
                  );
                })}
              </MapContainer>
            </div>
          </div>

          <div className="card" style={{ boxShadow: 'none' }}>
            <p className="card-label">Timestamps &amp; quality</p>
            <h3>Freshness and model metrics</h3>
            <div className="status-list">
              <div className="status-row"><span>Latest PM2.5 estimate (NPT)</span><strong>{fmtNpt(obsTime)}</strong></div>
              <div className="status-row"><span>Snapshot generated (NPT)</span><strong>{fmtNpt(snapshot.generated_at_utc)}</strong></div>
              <div className="status-row"><span>Model trained (UTC)</span><strong>{fmtUtc(model.trained_at_utc)}</strong></div>
              <div className="status-row"><span>Test R²</span><strong>{fmtNum(toNum(model.test_r2_pm25), 3)}</strong></div>
              <div className="status-row"><span>Train / test rows</span><strong>{model.train_rows} / {model.test_rows}</strong></div>
            </div>
            {error ? <div className="notice">{error}</div> : null}
            <p className="muted small" style={{ marginTop: 10 }}><strong>Top model inputs:</strong> {(model.top_features ?? []).slice(0, 8).map((f) => niceFeature(f)).join(', ') || 'N/A'}.</p>
          </div>
        </div>
      </details>
    </>
  );
}
