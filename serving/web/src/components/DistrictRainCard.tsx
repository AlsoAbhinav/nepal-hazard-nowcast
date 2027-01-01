import { useMemo, useRef, useState } from 'react';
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
  const detailRef = useRef<HTMLDivElement | null>(null);

  const allPoints = payload?.points ?? [];
  const filtered = useMemo(() => {
    return allPoints
      .filter((p) => (province === 'All' || p.province === province) && matchesDistrict(p, query))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allPoints, province, query]);

  // Selection changes ONLY on explicit click (marker or table row).
  const selected: NepalRainPoint | null =
    allPoints.find((p) => p.id === selectedId) ?? allPoints[0] ?? null;

  const colorFor = (p: NepalRainPoint) =>
    mapMetric === 'today_mm' ? rainMmColor(p.rain_today_mm) : rainProbColor(p.rain_prob_today_pct);
  const selectPoint = (id: string, scrollToDetail = false) => {
    setSelectedId(id);
    if (scrollToDetail) requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  };

  return (
    <section className="card" aria-labelledby="nationwide-rain-heading">
      <div className="section-head">
        <div>
          <p className="card-label">Nationwide · All 77 districts</p>
          <h2 id="nationwide-rain-heading">Rainfall and rain chance by district</h2>
          <p className="muted">
            Daily rain totals and rain probability from Open-Meteo’s gridded model at each district HQ reference point.
            <strong> Not a rain gauge</strong> and separate from the 10-site ML heavy-rain model below.
          </p>
        </div>
        <span className={`badge ${source === 'live' ? 'badge-live' : 'badge-demo'}`}>
          {source === 'live' ? 'Live API' : source === 'demo' ? 'Saved demo snapshot' : loading ? 'Loading…' : 'Unavailable'}
        </span>
      </div>

      {loading && !payload && <div className="empty-chart">Loading 77-district rainfall data…</div>}
      {error && <div className="banner warn" role="status">{error} <button type="button" className="btn small-btn secondary" onClick={onRetry}>Retry live</button></div>}

      {payload && (
        <>
          <p className="muted small">
            Nepal date: <strong>{fmtDay(payload.date_npt)}</strong> (NPT) · Fetched: <strong>{fmtNpt(payload.generated_at_utc)}</strong> ({fmtUtc(payload.generated_at_utc)})
          </p>

          <div className="search-row">
            <label className="sr-only" htmlFor="district-rain-search">Search districts or towns for rain</label>
            <input
              id="district-rain-search"
              className="search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search district or HQ town (e.g. Parasi, Darchula, Taplejung)…"
            />
            <div className="segmented" role="group" aria-label="Map color mode">
              <button type="button" className={mapMetric === 'today_mm' ? 'seg active' : 'seg'} aria-pressed={mapMetric === 'today_mm'} onClick={() => setMapMetric('today_mm')}>Rain (mm)</button>
              <button type="button" className={mapMetric === 'prob_today' ? 'seg active' : 'seg'} aria-pressed={mapMetric === 'prob_today'} onClick={() => setMapMetric('prob_today')}>Rain chance (%)</button>
            </div>
            <span className="muted small">Showing <strong>{filtered.length}</strong> of {allPoints.length}</span>
          </div>

          <div className="chip-row" role="group" aria-label="Filter rain by province">
            {['All', ...PROVINCES].map((prov) => {
              const count = prov === 'All' ? allPoints.length : allPoints.filter((p) => p.province === prov).length;
              return (
                <button key={prov} type="button" className={province === prov ? 'chip-btn active' : 'chip-btn'} aria-pressed={province === prov} onClick={() => setProvince(prov)}>
                  {prov} <span className="muted small">({count})</span>
                </button>
              );
            })}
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
                        eventHandlers={{ click: () => selectPoint(p.id) }}
                      >
                        <Tooltip direction="top" offset={[0, -6]} opacity={1}>
                          <strong>{p.label}</strong><br />
                          Today: {fmtNum(p.rain_today_mm)} mm ({p.rain_prob_today_pct ?? 'N/A'}% chance)<br />
                          Tomorrow: {fmtNum(p.rain_tomorrow_mm)} mm
                        </Tooltip>
                        <Popup>
                          <strong>{p.label}</strong> ({p.province})<br />
                          Today: {fmtNum(p.rain_today_mm)} mm · {p.rain_prob_today_pct ?? 'N/A'}% chance<br />
                          Tomorrow: {fmtNum(p.rain_tomorrow_mm)} mm · {p.rain_prob_tomorrow_pct ?? 'N/A'}% chance<br />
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
              <p className="muted small" style={{ marginTop: 8 }}>
                Tip: click a dot or row to select a district. Filters/search do not move the map.
              </p>
            </div>

            <div className="place-detail" aria-live="polite" ref={detailRef}>
              {selected ? (
                <>
                  <div className="place-title">
                    <div>
                      <p className="card-label" style={{ marginBottom: 4 }}>Selected district</p>
                      <h3>{selected.label}</h3>
                      <p className="muted small" style={{ marginTop: 4 }}>
                        {selected.province} Province · {selected.date} (NPT) · {selected.lat.toFixed(4)}, {selected.lon.toFixed(4)}
                      </p>
                    </div>
                    <span className="badge" style={{ background: colorFor(selected), color: (mapMetric === 'today_mm' && (selected.rain_today_mm ?? 0) >= 10) || (mapMetric === 'prob_today' && (selected.rain_prob_today_pct ?? 0) >= 50) ? '#ffffff' : '#0f172a' }}>
                      {mapMetric === 'today_mm' ? `${fmtNum(selected.rain_today_mm)} mm today` : `${selected.rain_prob_today_pct ?? 'N/A'}% chance`}
                    </span>
                  </div>
                  {!filtered.some((p) => p.id === selected.id) && (
                    <p className="notice" style={{ marginTop: 10 }}>This district is hidden by your current filter. Clear the filter to see it in the table.</p>
                  )}

                  <div className="place-grid">
                    <div className="metric"><span>Rain today</span><strong>{fmtNum(selected.rain_today_mm)}</strong><small>mm</small></div>
                    <div className="metric"><span>Rain chance today</span><strong>{selected.rain_prob_today_pct ?? 'N/A'}%</strong><small>max probability</small></div>
                    <div className="metric"><span>Past 7 days</span><strong>{fmtNum(selected.rain_past_7d_mm)}</strong><small>mm total</small></div>
                    <div className="metric"><span>Tomorrow</span><strong>{fmtNum(selected.rain_tomorrow_mm)}</strong><small>mm</small></div>
                    <div className="metric"><span>Tomorrow chance</span><strong>{selected.rain_prob_tomorrow_pct ?? 'N/A'}%</strong><small>max probability</small></div>
                    <div className="metric"><span>Day after</span><strong>{fmtNum(selected.rain_day_after_tomorrow_mm)}</strong><small>mm ({selected.rain_prob_day_after_tomorrow_pct ?? 'N/A'}%)</small></div>
                  </div>

                  <p className="advice">
                    <strong>How to read this:</strong> mm = total rain expected over the Nepal day. % = chance of measurable rain. A small total can still mean a brief shower.
                  </p>

                  <details className="detail-block">
                    <summary>More details</summary>
                    <p className="muted small" style={{ marginTop: 8 }}>
                      Values come from Open-Meteo’s gridded forecast at HQ coordinates, not physical rain gauges.
                      For floods/landslides and travel decisions, check <a href="https://www.dhm.gov.np/" target="_blank" rel="noreferrer">DHM</a>, <a href="https://bipadportal.gov.np" target="_blank" rel="noreferrer">Bipad Portal</a>, and local authorities.
                      The ML heavy-rain trigger threshold used below is <strong>25 mm/day</strong>.
                    </p>
                  </details>
                </>
              ) : (
                <p className="muted">No districts match your search. Clear the search or choose “All”.</p>
              )}
            </div>
          </div>

          <details className="table-details">
            <summary>Show full district table ({filtered.length})</summary>
            <span className="muted-hint">Click a row to select that district on the map.</span>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>District</th><th>Province</th><th>Rain today (mm)</th>
                    <th>Chance today</th><th>Tomorrow (mm)</th><th>Tomorrow chance</th><th>Past 7d (mm)</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((p) => (
                    <tr
                      key={p.id}
                      className={selected?.id === p.id ? 'row-active clickable' : 'clickable'}
                      tabIndex={0}
                      onClick={() => selectPoint(p.id, true)}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectPoint(p.id, true); } }}
                    >
                      <td><strong>{p.name}</strong><div className="muted small">{p.hq}</div></td>
                      <td>{p.province}</td>
                      <td><span className="swatch" style={{ background: rainMmColor(p.rain_today_mm), marginRight: 6, width: 12, height: 12, verticalAlign: 'middle' }} />{fmtNum(p.rain_today_mm)}</td>
                      <td>{p.rain_prob_today_pct ?? 'N/A'}%</td>
                      <td>{fmtNum(p.rain_tomorrow_mm)}</td>
                      <td>{p.rain_prob_tomorrow_pct ?? 'N/A'}%</td>
                      <td>{fmtNum(p.rain_past_7d_mm)}</td>
                    </tr>
                  ))}
                  {filtered.length === 0 && (
                    <tr><td colSpan={7}>No districts matched “{query}”{province !== 'All' ? ` in ${province}` : ''}.</td></tr>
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
