import { useMemo, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip } from 'react-leaflet';
import type { LoadSource, NepalRainPayload, NepalRainPoint } from '../types';
import {
  fmtDay, fmtNpt, fmtNum, fmtUtc, matchesDistrict, PROVINCES,
  RAIN_MM_LEGEND, rainMmColor, RAIN_PROB_LEGEND, rainProbColor,
} from '../utils';
import { MapFocus } from './MapFocus';

type RainMapMetric = 'today_mm' | 'prob_today';

export function DistrictRainCard({
  payload,
  source,
  loading,
  error,
  onRetry,
}: {
  payload: NepalRainPayload | null;
  source: LoadSource;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const [query, setQuery] = useState('');
  const [province, setProvince] = useState<string>('All');
  const [selectedId, setSelectedId] = useState('kathmandu');
  const [mapMetric, setMapMetric] = useState<RainMapMetric>('today_mm');

  const allPoints = payload?.points ?? [];
  const filtered = useMemo(() => {
    return allPoints
      .filter((p) => (province === 'All' || p.province === province) && matchesDistrict(p, query))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allPoints, province, query]);

  // Selection changes ONLY on explicit click (marker or table row), never by
  // typing in search or switching province filters.
  const selected: NepalRainPoint | null =
    allPoints.find((p) => p.id === selectedId) ?? allPoints[0] ?? null;

  const colorFor = (p: NepalRainPoint) =>
    mapMetric === 'today_mm' ? rainMmColor(p.rain_today_mm) : rainProbColor(p.rain_prob_today_pct);

  return (
    <section className="card" aria-labelledby="nationwide-rain-heading">
      <div className="section-head">
        <div>
          <p className="card-label">Nationwide · All 77 districts · Open-Meteo rainfall</p>
          <h2 id="nationwide-rain-heading">Rainfall estimates and rain probability for all 77 districts</h2>
          <p className="muted">
            Daily precipitation totals and maximum precipitation probability for each district headquarters reference point
            from Open-Meteo’s gridded weather model. <strong>These are not rain-gauge measurements</strong> and are separate
            from the 10-site ML heavy-rain trigger model further down this page.
          </p>
        </div>
        <span className={`badge ${source === 'live' ? 'badge-live' : 'badge-demo'}`}>
          {source === 'live' ? 'Live API' : source === 'demo' ? 'Saved demo snapshot' : loading ? 'Loading…' : 'Unavailable'}
        </span>
      </div>

      {loading && !payload && <div className="empty-chart">Loading 77-district rainfall grid…</div>}
      {error && <div className="banner warn">{error} <button type="button" className="btn small-btn secondary" onClick={onRetry}>Retry live</button></div>}

      {payload && (
        <>
          <p className="muted small">
            Date shown (Nepal time, UTC+05:45): <strong>{fmtDay(payload.date_npt)}</strong> · Fetched:{' '}
            <strong>{fmtNpt(payload.generated_at_utc)}</strong> ({fmtUtc(payload.generated_at_utc)})
          </p>

          <div className="search-row">
            <label className="sr-only" htmlFor="district-rain-search">Search districts or towns for rain</label>
            <input
              id="district-rain-search"
              className="search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search district or HQ town for rain (e.g. Parasi, Darchula, Taplejung)…"
            />
            <div className="segmented" role="group" aria-label="Map color metric">
              <button type="button" className={mapMetric === 'today_mm' ? 'seg active' : 'seg'} onClick={() => setMapMetric('today_mm')}>
                Rain today (mm)
              </button>
              <button type="button" className={mapMetric === 'prob_today' ? 'seg active' : 'seg'} onClick={() => setMapMetric('prob_today')}>
                Rain probability today (%)
              </button>
            </div>
            <span className="muted small"><strong>{filtered.length}</strong> of {allPoints.length} districts</span>
          </div>

          <div className="chip-row" role="group" aria-label="Filter rain by province">
            {['All', ...PROVINCES].map((prov) => (
              <button
                key={prov}
                type="button"
                className={province === prov ? 'chip-btn active' : 'chip-btn'}
                aria-pressed={province === prov}
                onClick={() => setProvince(prov)}
              >
                {prov}
              </button>
            ))}
          </div>

          <div className="map-layout">
            <div>
              <div className="map-box">
                <MapContainer center={[28.3, 84.1]} zoom={7} style={{ height: '100%', width: '100%' }} scrollWheelZoom>
                  <TileLayer
                    attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                    url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                  />
                  <MapFocus lat={selected?.lat ?? 28.3} lon={selected?.lon ?? 84.1} focusKey={selected?.id ?? 'none'} />
                  {allPoints.map((p) => {
                    const c = colorFor(p);
                    const isSel = selected?.id === p.id;
                    return (
                      <CircleMarker
                        key={p.id}
                        center={[p.lat, p.lon]}
                        radius={isSel ? 12 : 7}
                        pathOptions={{
                          color: isSel ? '#0f172a' : '#334155',
                          weight: isSel ? 3 : 0.8,
                          fillColor: c,
                          fillOpacity: 0.92,
                        }}
                        eventHandlers={{ click: () => setSelectedId(p.id) }}
                      >
                        <Tooltip direction="top" offset={[0, -6]} opacity={1}>
                          <strong>{p.label}</strong><br />
                          Today: {fmtNum(p.rain_today_mm)} mm ({p.rain_prob_today_pct ?? 'N/A'}% chance)<br />
                          Tomorrow: {fmtNum(p.rain_tomorrow_mm)} mm
                        </Tooltip>
                        <Popup>
                          <strong>{p.label}</strong> ({p.province})<br />
                          Date (NPT): {p.date}<br />
                          Today: {fmtNum(p.rain_today_mm)} mm · max rain probability {p.rain_prob_today_pct ?? 'N/A'}%<br />
                          Tomorrow: {fmtNum(p.rain_tomorrow_mm)} mm · max rain probability {p.rain_prob_tomorrow_pct ?? 'N/A'}%<br />
                          Past 7 days total: {fmtNum(p.rain_past_7d_mm)} mm<br />
                          <span style={{ fontSize: 12, color: '#64748b' }}>Open-Meteo gridded estimate (not a rain gauge)</span>
                        </Popup>
                      </CircleMarker>
                    );
                  })}
                </MapContainer>
              </div>
              <div className="legend">
                {(mapMetric === 'today_mm' ? RAIN_MM_LEGEND : RAIN_PROB_LEGEND).map((l) => (
                  <span key={l.label}><i style={{ background: l.color }} />{l.label}</span>
                ))}
              </div>
              {mapMetric === 'today_mm' && (
                <p className="muted small">
                  Reference: this project’s ML heavy-rain trigger threshold is <strong>25 mm/day</strong> (dark blue and darker above).
                  Nepal’s DHM issues its own official heavy-rain warnings using different thresholds and gauges.
                </p>
              )}
            </div>

            <div className="place-detail" aria-live="polite">
              {selected ? (
                <>
                  <div className="place-title">
                    <h3>{selected.label}</h3>
                    <span
                      className="badge"
                      style={{
                        background: colorFor(selected),
                        color: (mapMetric === 'today_mm' && (selected.rain_today_mm ?? 0) >= 10) ||
                          (mapMetric === 'prob_today' && (selected.rain_prob_today_pct ?? 0) >= 50)
                          ? '#ffffff'
                          : '#0f172a',
                      }}
                    >
                      {mapMetric === 'today_mm' ? `${fmtNum(selected.rain_today_mm)} mm today` : `${selected.rain_prob_today_pct ?? 'N/A'}% chance`}
                    </span>
                  </div>
                  <p className="muted small">
                    Province: {selected.province} · Date: {selected.date} (NPT) · HQ reference: {selected.lat.toFixed(4)}, {selected.lon.toFixed(4)}
                  </p>
                  {!filtered.some((p) => p.id === selected.id) && (
                    <p className="muted small">Note: this selected district is hidden by your current search/province filter. Clear the filter to see it in the table.</p>
                  )}

                  <div className="place-grid">
                    <div className="metric"><span>Rain today</span><strong>{fmtNum(selected.rain_today_mm)}</strong><small>mm (total)</small></div>
                    <div className="metric"><span>Rain chance today</span><strong>{selected.rain_prob_today_pct ?? 'N/A'}%</strong><small>max probability</small></div>
                    <div className="metric"><span>Past 7 days rain</span><strong>{fmtNum(selected.rain_past_7d_mm)}</strong><small>mm (7-day sum)</small></div>
                    <div className="metric"><span>Rain tomorrow</span><strong>{fmtNum(selected.rain_tomorrow_mm)}</strong><small>mm (total)</small></div>
                    <div className="metric"><span>Rain chance tomorrow</span><strong>{selected.rain_prob_tomorrow_pct ?? 'N/A'}%</strong><small>max probability</small></div>
                    <div className="metric"><span>Day after tomorrow</span><strong>{fmtNum(selected.rain_day_after_tomorrow_mm)}</strong><small>mm ({selected.rain_prob_day_after_tomorrow_pct ?? 'N/A'}% chance)</small></div>
                  </div>

                  <p className="advice">
                    What this means: <strong>rain total (mm)</strong> is how much rain is expected to accumulate during the whole
                    NPT day; <strong>probability (%)</strong> is the model’s chance of measurable rain occurring — even a low mm total can
                    have a high chance of a brief shower.
                  </p>
                  <p className="muted small">
                    Past 7 days and today/tomorrow here come from Open-Meteo’s gridded forecast/reanalysis model at HQ coordinates,
                    not from physical rain gauges. For flash floods, landslides, and river travel decisions always check{' '}
                    <strong>DHM Nepal</strong>, <strong>NDRRMA</strong>, and local authorities.
                  </p>
                </>
              ) : (
                <p className="muted">No districts match your search. Clear the search box or choose “All” provinces.</p>
              )}
            </div>
          </div>

          <details className="table-details" open>
            <summary><strong>All matching districts ({filtered.length}) — click a row to focus on the map</strong></summary>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>District</th><th>HQ town</th><th>Province</th><th>Rain today (mm)</th>
                    <th>Rain chance today</th><th>Rain tomorrow (mm)</th><th>Chance tomorrow</th><th>Past 7d rain (mm)</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((p) => (
                    <tr
                      key={p.id}
                      className={selected?.id === p.id ? 'row-active clickable' : 'clickable'}
                      tabIndex={0}
                      onClick={() => setSelectedId(p.id)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedId(p.id); } }}
                    >
                      <td><strong>{p.name}</strong></td>
                      <td>{p.hq}</td>
                      <td>{p.province}</td>
                      <td>
                        <span className="swatch" style={{ background: rainMmColor(p.rain_today_mm), marginRight: 6, width: 12, height: 12, verticalAlign: 'middle' }} />
                        {fmtNum(p.rain_today_mm)}
                      </td>
                      <td>{p.rain_prob_today_pct ?? 'N/A'}%</td>
                      <td>{fmtNum(p.rain_tomorrow_mm)}</td>
                      <td>{p.rain_prob_tomorrow_pct ?? 'N/A'}%</td>
                      <td>{fmtNum(p.rain_past_7d_mm)}</td>
                    </tr>
                  ))}
                  {filtered.length === 0 && (
                    <tr><td colSpan={8}>No districts matched “{query}”{province !== 'All' ? ` in ${province}` : ''}.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
