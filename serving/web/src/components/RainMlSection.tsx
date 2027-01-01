import { useMemo, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip } from 'react-leaflet';
import type { FloodSection } from '../types';
import { BAND_META, fmtDay, fmtNum, pct, toNum } from '../utils';
import { FloodTimelineChart } from './Charts';
import { MapFocus } from './MapFocus';

function bandMeta(key: string) {
  return BAND_META[key] ?? BAND_META.low;
}

export function RainMlSection({ flood }: { flood: FloodSection | null | undefined }) {
  const sites = flood?.sites ?? [];
  const [selectedSite, setSelectedSite] = useState<string | null>(null);

  const activeSite = useMemo(() => {
    if (!sites.length) return null;
    return sites.find((s) => s.site_key === selectedSite) ?? sites[0];
  }, [sites, selectedSite]);

  const threshold = toNum(flood?.run?.threshold_mm) ?? 25;

  if (!flood || !sites.length) {
    return (
      <section className="card">
        <p className="card-label">Separate product · ML heavy-rain trigger model</p>
        <h2>10 reference sites — heavy-rain trigger risk</h2>
        <p className="muted">ML heavy-rain trigger model data is not loaded in this snapshot. The 77-district rainfall estimates above are unaffected.</p>
      </section>
    );
  }

  const probs = sites.map((s) => toNum(s.prob_heavy_rain) ?? 0);
  const rainMax = Math.max(...probs, 0);
  const rainHigh = sites.filter((s) => s.risk_band === 'high' || s.risk_band === 'extreme').length;
  const rainAvg = probs.reduce((a, b) => a + b, 0) / probs.length;

  const run = flood.run;
  const metrics = run.metrics ?? {};
  const clsMetrics = metrics.classification?.models?.[run.cls_model_name];

  return (
    <>
      <div className="section-divider">
        <p className="card-label">Separate product · 10 reference sites only</p>
        <h2>ML heavy-rain trigger model</h2>
        <p className="muted">
          This model estimates <strong>P(next UTC-day rain ≥ {threshold} mm)</strong> for <strong>10 fixed reference sites</strong> using ERA5-Land archive features.
          It does <strong>not</strong> cover all 77 districts and does <strong>not</strong> confirm landslides.
        </p>
      </div>

      <section className="hero-grid">
        <div className="card hero">
          <p className="card-label">10-site ML model summary</p>
          <div className="hero-main">
            <div>
              <div className="big-number">{pct(rainMax)}<span className="unit">max chance</span></div>
              <div className="muted">Highest model chance of rain ≥ {threshold} mm on the next scored archive day.</div>
            </div>
            <div className="aqi-badge" style={{ background: rainMax >= 0.5 ? '#ef4444' : rainMax >= 0.2 ? '#f59e0b' : '#22c55e', color: rainMax >= 0.5 ? '#1a0505' : rainMax >= 0.2 ? '#451a03' : '#0f172a' }}>
              <div className="aqi-score">{rainHigh}</div>
              <div className="aqi-label">sites</div>
              <div className="aqi-cat">High / Very high</div>
            </div>
          </div>
          <p className="advice"><strong>Important:</strong> rainfall-trigger probability is not an observed landslide and not an official DHM/NDRRMA warning.</p>
          <div className="time-grid">
            <div><span className="k">Target date (UTC day)</span><strong>{fmtDay(activeSite?.target_date)}</strong><small>After archive day {fmtDay(activeSite?.observed_date)}</small></div>
            <div><span className="k">Average chance (10 sites)</span><strong>{pct(rainAvg)}</strong><small>Across all ML sites</small></div>
            <div><span className="k">PR-AUC vs base rate</span><strong>{fmtNum(toNum(run.test_pr_auc), 3)} / {fmtNum(toNum(run.baseline_pr_auc), 3)}</strong><small>Base rate {pct(run.test_base_rate)}</small></div>
          </div>
          <p className="muted small" style={{ marginTop: 10 }}>
            <strong>Archive delay:</strong> ERA5-Land lags by several days, so the model target date can be behind today's real calendar. For live rain use the 77-district section above.
          </p>
        </div>

        <div className="card">
          <p className="card-label">Read before trusting</p>
          <h3>Model limits</h3>
          <ul className="plain-list">
            <li><strong>Threshold:</strong> {threshold} mm/day (ERA5-Land daily total, not a rain gauge).</li>
            <li><strong>Useful signal, limited recall:</strong> PR-AUC {fmtNum(toNum(run.test_pr_auc), 3)} vs base rate {pct(run.test_base_rate)}. At 0.5 cutoff: precision {pct(clsMetrics?.precision_at_05)}, recall {pct(clsMetrics?.recall_at_05)}.</li>
            <li><strong>Rain amount model:</strong> MAE {fmtNum(toNum(run.test_rain_mae), 2)} mm vs persistence {fmtNum(toNum(run.baseline_rain_mae), 2)} mm ({run.reg_model_name}).</li>
          </ul>
          <details className="detail-block">
            <summary>Technical model details</summary>
            <div className="meta-box">
              <div><span>Classifier</span><strong>{run.cls_model_name}</strong></div>
              <div><span>ROC-AUC / Brier</span><strong>{fmtNum(toNum(run.test_roc_auc), 3)} / {fmtNum(toNum(run.test_brier), 3)}</strong></div>
              <div><span>Test window / rows</span><strong>{fmtDay(run.test_start)} → {fmtDay(run.test_end)} ({run.test_rows})</strong></div>
            </div>
          </details>
        </div>
      </section>

      <section className="grid-2">
        <div className="card">
          <div className="section-head">
            <div>
              <p className="card-label">10-site ML map</p>
              <h2>Heavy-rain trigger map</h2>
              <p className="muted">Click a dot to select that reference site. Dot size scales with model probability. Pan/zoom freely.</p>
            </div>
          </div>
          <div className="map-wrap">
            <MapContainer center={[28.3, 84.1]} zoom={7} scrollWheelZoom className="map">
              <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
              {activeSite ? (
                <MapFocus
                  lat={Number(activeSite.latitude)}
                  lon={Number(activeSite.longitude)}
                  focusKey={activeSite.site_key}
                  minZoom={7}
                />
              ) : null}
              {sites.map((s) => {
                const meta = bandMeta(s.risk_band);
                const prob = toNum(s.prob_heavy_rain) ?? 0;
                const isSel = activeSite?.site_key === s.site_key;
                return (
                  <CircleMarker
                    key={s.site_key}
                    center={[Number(s.latitude), Number(s.longitude)]}
                    radius={8 + prob * 18}
                    eventHandlers={{ click: () => setSelectedSite(s.site_key) }}
                    pathOptions={{
                      color: isSel ? '#0f172a' : meta.color,
                      weight: isSel ? 3 : 1.5,
                      fillColor: meta.color,
                      fillOpacity: 0.8,
                    }}
                  >
                    <Tooltip direction="top" offset={[0, -4]} opacity={1}>
                      <span>{s.district}: {pct(prob)} ({meta.label})</span>
                    </Tooltip>
                    <Popup>
                      <strong>{s.district}</strong> (ML reference site)<br />
                      Chance of rain ≥ {threshold} mm: {pct(prob)}<br />
                      Expected rain: {fmtNum(toNum(s.expected_rain_mm))} mm<br />
                      Band: {meta.label}<br />
                      Rain on feature day: {fmtNum(toNum(s.rain_today_mm))} mm<br />
                      Prior 7-day rain: {fmtNum(toNum(s.rain_sum_7d_mm))} mm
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
              <p className="card-label">Selected ML reference site</p>
              <h2>{activeSite ? activeSite.district : 'No site selected'}</h2>
              <p className="muted">
                {activeSite ? `Forecast for UTC date ${fmtDay(activeSite.target_date)} using archive features up to ${fmtDay(activeSite.observed_date)}.` : ''}
              </p>
            </div>
          </div>
          {activeSite && (() => {
            const meta = bandMeta(activeSite.risk_band);
            return (
              <>
                <div className="risk-box" style={{ borderColor: meta.color }}>
                  <div className="risk-box-top">
                    <span className="risk-badge" style={{ background: meta.color, color: meta.text }}>{meta.label}</span>
                    <strong>{pct(activeSite.prob_heavy_rain)} chance of rain ≥ {threshold} mm</strong>
                  </div>
                  <p>{meta.meaning}</p>
                </div>
                <div className="stats-row">
                  <div className="stat"><span>Expected rain</span><strong>{fmtNum(toNum(activeSite.expected_rain_mm))} mm</strong></div>
                  <div className="stat"><span>Feature-day rain</span><strong>{fmtNum(toNum(activeSite.rain_today_mm))} mm</strong></div>
                  <div className="stat"><span>Prior 7-day rain</span><strong>{fmtNum(toNum(activeSite.rain_sum_7d_mm))} mm</strong></div>
                  <div className="stat"><span>Soil moisture (surface)</span><strong>{activeSite.soil_moisture_surface != null ? Number(activeSite.soil_moisture_surface).toFixed(3) : 'N/A'}</strong></div>
                </div>
                <div className="notice">
                  <strong>Plain language:</strong> “Chance of heavy rain” here means the model-estimated probability that{' '}
                  <strong>next UTC day’s</strong> precipitation passes <strong>{threshold} mm/day</strong>. A low or moderate score never
                  guarantees a slope is safe — slope failures also depend on soil saturation, local geology, road cuts, and short intense bursts
                  that daily totals miss. Official alerts come from DHM / NDRRMA / local authorities.
                </div>
              </>
            );
          })()}
        </div>
      </section>

      <details className="table-details">
        <summary>Show ML trend and 10-site table</summary>
        <span className="muted-hint">Extra detail for the 10 reference sites.</span>
        <div className="stack" style={{ marginTop: 14 }}>
          <section className="card" style={{ boxShadow: 'none' }}>
            <div className="section-head">
              <div>
                <p className="card-label">Trend (last scored dates)</p>
                <h3>Probability trend</h3>
                <p className="muted small">Blue = mean across 10 sites. Red dashed = highest site probability.</p>
              </div>
            </div>
            <FloodTimelineChart points={flood.timeline ?? []} />
          </section>

          <section className="card" style={{ boxShadow: 'none' }}>
            <div className="section-head">
              <div>
                <p className="card-label">All 10 ML sites</p>
                <h3>Model output table</h3>
                <p className="muted small">Click a row to focus the map.</p>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr><th>Site</th><th>Band</th><th>Chance ≥ {threshold} mm</th><th>Expected rain</th><th>7d rain</th><th>Target (UTC)</th></tr>
                </thead>
                <tbody>
                  {[...sites].sort((a, b) => (toNum(b.prob_heavy_rain) ?? 0) - (toNum(a.prob_heavy_rain) ?? 0)).map((s) => {
                    const meta = bandMeta(s.risk_band);
                    return (
                      <tr
                        key={s.site_key}
                        className={activeSite?.site_key === s.site_key ? 'row-active clickable' : 'clickable'}
                        tabIndex={0}
                        onClick={() => setSelectedSite(s.site_key)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedSite(s.site_key); } }}
                      >
                        <td><strong>{s.district}</strong></td>
                        <td><span className="band-pill" style={{ background: meta.color, color: meta.text }}>{meta.label}</span></td>
                        <td>{pct(s.prob_heavy_rain)}</td>
                        <td>{fmtNum(toNum(s.expected_rain_mm))} mm</td>
                        <td>{fmtNum(toNum(s.rain_sum_7d_mm))} mm</td>
                        <td>{fmtDay(s.target_date)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </details>
    </>
  );
}
