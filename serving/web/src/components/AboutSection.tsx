import type { Snapshot } from '../types';
import { fmtDay, fmtNpt, fmtNum, fmtUtc, toNum } from '../utils';

export function AboutSection({
  snapshot,
  airTime,
  rainDate,
}: {
  snapshot: Snapshot | null;
  airTime: string | null | undefined;
  rainDate: string | null | undefined;
}) {
  const model = snapshot?.model;
  const flood = snapshot?.flood;
  const cov = (snapshot?.coverage ?? {}) as Record<string, number | string | undefined>;

  return (
    <div className="stack">
      <section className="card">
        <p className="card-label">How to read Nepal Safety Watch</p>
        <h2>Three different products, three different scopes — never mixed</h2>
        <p className="muted">
          A common way dashboards mislead people is by mixing a sensor reading, a weather-model grid value, and a machine-learning
          forecast under one label. This site keeps them in separate boxes with their own timestamps.
        </p>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr><th>Product</th><th>Coverage</th><th>Data source &amp; method</th><th>Is it an ML forecast?</th><th>Key limitation</th></tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>77-district current air quality</strong></td>
                <td>All {cov.district_hq_air_points ?? 77} districts at HQ town reference coordinates</td>
                <td>Open-Meteo Air Quality API (gridded, model-assimilated CAMS estimates)</td>
                <td>No — direct Open-Meteo grid values; only the AQI color is computed by us from PM2.5</td>
                <td style={{ whiteSpace: 'normal', minWidth: 220 }}>Not a physical air sensor in every town. Terrain, street canyons, and local smoke plumes vary within a district.</td>
              </tr>
              <tr>
                <td><strong>77-district rainfall today / tomorrow / 7-day</strong></td>
                <td>All {cov.district_hq_rain_points ?? 77} districts at HQ town reference coordinates</td>
                <td>Open-Meteo Forecast API (gridded weather model precipitation &amp; probability)</td>
                <td>No — Open-Meteo gridded rain estimate &amp; probability</td>
                <td style={{ whiteSpace: 'normal', minWidth: 220 }}>Not rain-gauge readings. Rain can differ strongly between HQ town and higher hills/villages of the same district.</td>
              </tr>
              <tr>
                <td><strong>Kathmandu PM2.5 next-hour forecast</strong></td>
                <td>1 grid point: <code>open_meteo:27.7172:85.324</code></td>
                <td>Our LightGBM model trained on historical Open-Meteo hourly PM2.5 &amp; weather features</td>
                <td><strong>Yes</strong> — next-hour PM2.5 point forecast</td>
                <td style={{ whiteSpace: 'normal', minWidth: 220 }}>Only 1 point in Kathmandu Valley; pipeline runs on a schedule so the latest feature hour can lag real time.</td>
              </tr>
              <tr>
                <td><strong>Heavy-rain trigger probabilities</strong></td>
                <td>10 fixed ML reference sites (<code>MONSOON_SITES</code>)</td>
                <td>Our logistic-regression classifier (selected by PR-AUC) on Open-Meteo ERA5-Land daily archive features</td>
                <td><strong>Yes</strong> — P(next archive day rain ≥ {fmtNum(flood ? toNum(flood.run.threshold_mm) ?? 25 : 25, 0)} mm)</td>
                <td style={{ whiteSpace: 'normal', minWidth: 220 }}>Daily totals miss short intense bursts; ERA5-Land archive lags real time by days (target date can already be past); rainfall-trigger probability ≠ observed landslide.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <ul className="plain-list">
          <li><strong>77 HQ air points:</strong> Open-Meteo grid</li>
          <li><strong>77 HQ rain points:</strong> Open-Meteo grid</li>
          <li><strong>1 Kathmandu ML PM2.5 point:</strong> next-hour forecast</li>
          <li><strong>10 ML heavy-rain sites:</strong> 25 mm/day trigger model</li>
          <li><strong>OpenAQ context locations in warehouse:</strong> {cov.openaq_locations ?? 'see DB'}</li>
        </ul>
      </section>

      <section className="grid-2">
        <div className="card">
          <h3>Freshness &amp; timestamps you are seeing right now</h3>
          <div className="status-list">
            <div className="status-row"><span>77-HQ air snapshot fetched (NPT)</span><strong>{fmtNpt(airTime)}</strong></div>
            <div className="status-row"><span>77-HQ air snapshot fetched (UTC)</span><strong>{fmtUtc(airTime)}</strong></div>
            <div className="status-row"><span>77-HQ rain date (NPT calendar day)</span><strong>{rainDate ?? 'N/A'}</strong></div>
            <div className="status-row"><span>Kathmandu ML snapshot generated (NPT)</span><strong>{fmtNpt(snapshot?.generated_at_utc)}</strong></div>
            <div className="status-row"><span>Kathmandu ML snapshot generated (UTC)</span><strong>{fmtUtc(snapshot?.generated_at_utc)}</strong></div>
          </div>
          <p className="muted small" style={{ marginTop: 10 }}>
            NPT = Nepal Time (UTC+05:45, no daylight saving). Open-Meteo hourly air timestamps are returned in UTC and converted to NPT for display;
            daily rain dates use the <code>Asia/Kathmandu</code> calendar day so “today” means Nepal’s today, not UTC’s date.
          </p>
        </div>

        <div className="card">
          <h3>Model cards (real numbers from the latest runs)</h3>
          {model ? (
            <div className="meta-box" style={{ marginTop: 4 }}>
              <div><span>PM2.5 run ID</span><strong className="mono">{model.run_id}</strong></div>
              <div><span>Trained at (UTC)</span><strong>{fmtUtc(model.trained_at_utc)}</strong></div>
              <div><span>Train / test rows (time-ordered split)</span><strong>{model.train_rows} / {model.test_rows}</strong></div>
              <div><span>Test PM2.5 MAE / RMSE</span><strong>{fmtNum(toNum(model.test_mae_pm25), 3)} / {fmtNum(toNum(model.test_rmse_pm25), 3)} µg/m³</strong></div>
              <div><span>Persistence baseline MAE</span><strong>{fmtNum(toNum(model.baseline_mae_pm25), 3)} µg/m³</strong></div>
              <div><span>Test R²</span><strong>{fmtNum(toNum(model.test_r2_pm25), 3)}</strong></div>
            </div>
          ) : <p className="muted">PM2.5 model metadata not loaded.</p>}
          {flood ? (
            <div className="meta-box">
              <div><span>Heavy-rain run ID</span><strong className="mono">{flood.run.run_id ?? 'N/A'}</strong></div>
              <div><span>Train → test window</span><strong>{fmtDay(flood.run.train_start)} → {fmtDay(flood.run.train_end)} / {fmtDay(flood.run.test_start)} → {fmtDay(flood.run.test_end)}</strong></div>
              <div><span>Selected classifier (max PR-AUC)</span><strong>{flood.run.cls_model_name}</strong></div>
              <div><span>PR-AUC vs base rate</span><strong>{fmtNum(toNum(flood.run.test_pr_auc), 3)} vs {fmtNum(toNum(flood.run.test_base_rate), 3)}</strong></div>
            </div>
          ) : <p className="muted">Heavy-rain model metadata not loaded.</p>}
        </div>
      </section>

      <section className="card">
        <h3>Guardrails &amp; disclaimer</h3>
        <ul className="plain-list">
          <li><strong>Not an official warning service:</strong> Nepal Safety Watch is an independent data/ML transparency project. It is <strong>not</strong> affiliated with, endorsed by, or a replacement for the Department of Hydrology and Meteorology (DHM), Department of Forests and Soil Conservation (DFO), National Disaster Risk Reduction and Management Authority (NDRRMA), or any Nepal government body.</li>
          <li><strong>Official warnings come first:</strong> for floods, landslides, and severe weather alerts follow{' '}<a href="https://www.dhm.gov.np/" target="_blank" rel="noreferrer">DHM Nepal</a>,{' '}<a href="https://bipadportal.gov.np" target="_blank" rel="noreferrer">Bipad Portal</a>, and{' '}<a href="https://ndrrma.gov.np" target="_blank" rel="noreferrer">NDRRMA</a>.</li>
          <li><strong>Health context is general education:</strong> AQI categories, prevention tips, and cigarette-equivalent math are general public information, not medical advice. Consult a qualified clinician for personal health decisions.</li>
          <li><strong>Live vs Saved demo:</strong> when the API is reachable, badges say <em>Live API</em> and Redis caches responses for 10 minutes (single-flight requests, 12s upstream timeout). When this site is hosted statically with no backend (for example GitHub Pages), it automatically loads bundled <code>demo-*.json</code> files saved from real API responses and labels them <em>Saved demo snapshot</em> with their original timestamps.</li>
        </ul>
      </section>
    </div>
  );
}
