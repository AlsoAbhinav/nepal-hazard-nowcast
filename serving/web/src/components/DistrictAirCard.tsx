import { useMemo, useRef, useState } from 'react';
import { CircleMarker, MapContainer, Popup, TileLayer, Tooltip } from 'react-leaflet';
import type { LoadSource, NepalAirPayload, NepalAirPoint } from '../types';
import { aqiBandClass, aqiMeta, fmtNpt, fmtNum, fmtUtc, matchesDistrict, PROVINCES } from '../utils';
import { MapFocus } from './MapFocus';

const AQI_LEGEND = [
  { label: 'Good (0–50)', color: '#22c55e' },
  { label: 'Moderate (51–100)', color: '#facc15' },
  { label: 'Sensitive groups (101–150)', color: '#fb923c' },
  { label: 'Unhealthy (151–200)', color: '#ef4444' },
  { label: 'Very unhealthy (201–300)', color: '#a855f7' },
  { label: 'Hazardous (301–500)', color: '#7f1d1d' },
];

export function DistrictAirCard({
  payload,
  source,
  loading,
  error,
  onRetry,
}: {
  payload: NepalAirPayload | null;
  source: LoadSource;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  const [query, setQuery] = useState('');
  const [province, setProvince] = useState<string>('All');
  const [selectedId, setSelectedId] = useState('kathmandu');
  const detailRef = useRef<HTMLDivElement | null>(null);

  const allPoints = payload?.points ?? [];
  const filtered = useMemo(() => {
    return allPoints
      .filter((p) => (province === 'All' || p.province === province) && matchesDistrict(p, query))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allPoints, province, query]);

  // Selection changes ONLY on explicit user click (map marker, chip, or table row).
  const selected: NepalAirPoint | null =
    allPoints.find((p) => p.id === selectedId) ?? allPoints[0] ?? null;

  const unitFor = (key: string) => payload?.units?.[key] ?? 'µg/m³';
  const selectPoint = (id: string, scrollToDetail = false) => {
    setSelectedId(id);
    if (scrollToDetail) requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
  };

  return (
    <section className="card" aria-labelledby="nationwide-air-heading">
      <div className="section-head">
        <div>
          <p className="card-label">Nationwide · All 77 districts</p>
          <h2 id="nationwide-air-heading">Current air quality by district</h2>
          <p className="muted">
            Pick a district on the map, in the quick list, or from the full table. Values are{' '}
            <strong>Open-Meteo gridded estimates</strong> at each district HQ reference point (not a physical sensor in every town).
          </p>
        </div>
        <span className={`badge ${source === 'live' ? 'badge-live' : 'badge-demo'}`}>
          {source === 'live' ? 'Live API' : source === 'demo' ? 'Saved demo snapshot' : loading ? 'Loading…' : 'Unavailable'}
        </span>
      </div>

      {loading && !payload && <div className="empty-chart">Loading 77-district air-quality data…</div>}
      {error && <div className="banner warn" role="status">{error} <button type="button" className="btn small-btn secondary" onClick={onRetry}>Retry live</button></div>}

      {payload && (
        <>
          <p className="muted small">
            Snapshot fetched: <strong>{fmtNpt(payload.generated_at_utc)}</strong> ({fmtUtc(payload.generated_at_utc)})
          </p>

          <div className="search-row">
            <label className="sr-only" htmlFor="district-air-search">Search districts or towns</label>
            <input
              id="district-air-search"
              className="search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search district or HQ town (e.g. Dhulikhel, Pokhara, Sunsari)…"
            />
            <span className="muted small">Showing <strong>{filtered.length}</strong> of {allPoints.length}</span>
          </div>

          <div className="chip-row" role="group" aria-label="Filter by province">
            {['All', ...PROVINCES].map((prov) => {
              const count = prov === 'All' ? allPoints.length : allPoints.filter((p) => p.province === prov).length;
              return (
                <button
                  key={prov}
                  type="button"
                  className={province === prov ? 'chip-btn active' : 'chip-btn'}
                  aria-pressed={province === prov}
                  onClick={() => setProvince(prov)}
                >
                  {prov} <span className="muted small">({count})</span>
                </button>
              );
            })}
          </div>

          {filtered.length > 0 && (
            <div className="chip-row" aria-label="Quick district selection">
              {filtered.slice(0, 14).map((p) => {
                const m = aqiMeta(p.aqi_category);
                const active = selected?.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={active ? 'chip-btn active' : 'chip-btn'}
                    aria-pressed={active}
                    onClick={() => selectPoint(p.id)}
                    title={`Select ${p.label}`}
                  >
                    <span>{p.name}</span>
                    <span className="band-pill" style={{ background: m.color, color: m.text }}>
                      {p.us_aqi_pm25 ?? 'N/A'}
                    </span>
                  </button>
                );
              })}
              {filtered.length > 14 && <span className="muted small" style={{ alignSelf: 'center' }}>+{filtered.length - 14} more in the full table below</span>}
            </div>
          )}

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
                    const m = aqiMeta(p.aqi_category);
                    const isSel = selected?.id === p.id;
                    return (
                      <CircleMarker
                        key={p.id}
                        center={[p.lat, p.lon]}
                        radius={isSel ? 12 : 7}
                        pathOptions={{
                          color: isSel ? '#0f172a' : m.color,
                          weight: isSel ? 3 : 1.5,
                          fillColor: m.color,
                          fillOpacity: isSel ? 0.95 : 0.82,
                        }}
                        eventHandlers={{ click: () => setSelectedId(p.id) }}
                      >
                        <Tooltip direction="top" offset={[0, -6]} opacity={1}>
                          <strong>{p.label}</strong><br />
                          PM2.5: {fmtNum(p.pm2_5)} µg/m³ · AQI {p.us_aqi_pm25 ?? 'N/A'} ({m.label})
                        </Tooltip>
                        <Popup>
                          <strong>{p.label}</strong> ({p.province})<br />
                          PM2.5: {fmtNum(p.pm2_5)} {unitFor('pm2_5')}<br />
                          US AQI from PM2.5 (2024 EPA): {p.us_aqi_pm25 ?? 'N/A'} ({m.label})<br />
                          PM10: {fmtNum(p.pm10)} | O₃: {fmtNum(p.ozone)} | NO₂: {fmtNum(p.nitrogen_dioxide)}<br />
                          SO₂: {fmtNum(p.sulphur_dioxide)} | CO: {fmtNum(p.carbon_monoxide, 0)} {unitFor('carbon_monoxide')}<br />
                          Observed: {fmtNpt(p.observed_at_utc)} ({fmtUtc(p.observed_at_utc)})<br />
                          <span style={{ fontSize: 12, color: '#64748b' }}>Open-Meteo gridded estimate at HQ reference point (not a sensor)</span>
                        </Popup>
                      </CircleMarker>
                    );
                  })}
                </MapContainer>
              </div>
              <div className="legend">
                {AQI_LEGEND.map((l) => <span key={l.label}><i style={{ background: l.color }} />{l.label}</span>)}
              </div>
            </div>

            <div className="place-detail" aria-live="polite" ref={detailRef}>
              {selected ? (
                <>
                  <div className="place-title">
                    <div>
                      <p className="card-label" style={{ marginBottom: 4 }}>Selected district</p>
                      <h3>{selected.label}</h3>
                      <p className="muted small" style={{ marginTop: 4 }}>
                        {selected.province} Province · HQ: {selected.hq} · {selected.lat.toFixed(4)}, {selected.lon.toFixed(4)}
                      </p>
                    </div>
                    <span className="badge" style={{ background: aqiMeta(selected.aqi_category).color, color: aqiMeta(selected.aqi_category).text }}>
                      {aqiMeta(selected.aqi_category).label}
                    </span>
                  </div>

                  {!filtered.some((p) => p.id === selected.id) && (
                    <p className="notice" style={{ marginTop: 10 }}>This district is hidden by your current filter. Clear the filter to see it in the table.</p>
                  )}

                  <div className={`aqi-anim ${aqiBandClass(selected.aqi_category)}`}>
                    <div className="aqi-anim-ring" aria-hidden="true" />
                    <div className="aqi-anim-core">
                      <span>{selected.us_aqi_pm25 ?? '—'}</span>
                      <small>US AQI</small>
                    </div>
                  </div>
                  <p className="muted small" style={{ textAlign: 'center', marginTop: 0 }}>
                    Calculated from current PM2.5 (2024 EPA breakpoints)
                  </p>

                  <div className="place-grid">
                    <div className="metric"><span>PM2.5</span><strong>{fmtNum(selected.pm2_5)}</strong><small>{unitFor('pm2_5')}</small></div>
                    <div className="metric"><span>PM10</span><strong>{fmtNum(selected.pm10)}</strong><small>{unitFor('pm10')}</small></div>
                    <div className="metric"><span>Ozone (O₃)</span><strong>{fmtNum(selected.ozone)}</strong><small>{unitFor('ozone')}</small></div>
                    <div className="metric"><span>NO₂</span><strong>{fmtNum(selected.nitrogen_dioxide)}</strong><small>{unitFor('nitrogen_dioxide')}</small></div>
                    <div className="metric"><span>SO₂</span><strong>{fmtNum(selected.sulphur_dioxide)}</strong><small>{unitFor('sulphur_dioxide')}</small></div>
                    <div className="metric"><span>CO</span><strong>{fmtNum(selected.carbon_monoxide, 0)}</strong><small>{unitFor('carbon_monoxide')}</small></div>
                  </div>

                  <p className="advice">{aqiMeta(selected.aqi_category).advice}</p>

                  <details className="detail-block">
                    <summary>More details (raw source value &amp; timestamps)</summary>
                    <div className="status-list" style={{ marginTop: 8 }}>
                      <div className="status-row"><span>Open-Meteo source US AQI (24h-smoothed)</span><strong>{selected.us_aqi ?? 'N/A'}</strong></div>
                      <div className="status-row"><span>Observed hour (NPT)</span><strong>{fmtNpt(selected.observed_at_utc)}</strong></div>
                      <div className="status-row"><span>Observed hour (UTC)</span><strong>{fmtUtc(selected.observed_at_utc)}</strong></div>
                      <div className="status-row"><span>Snapshot fetched (NPT)</span><strong>{fmtNpt(payload.generated_at_utc)}</strong></div>
                    </div>
                    <p className="muted small" style={{ marginTop: 8 }}>
                      The source <code>us_aqi</code> value is kept visible for transparency. We use the 2024 EPA PM2.5 breakpoints for the main AQI badge because the raw source value can lag hour-to-hour PM2.5 changes.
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
                    <th>District</th><th>HQ town</th><th>Province</th><th>PM2.5 (µg/m³)</th>
                    <th>US AQI (PM2.5)</th><th>Category</th><th>Observed (NPT)</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((p) => {
                    const m = aqiMeta(p.aqi_category);
                    return (
                      <tr
                        key={p.id}
                        className={selected?.id === p.id ? 'row-active clickable' : 'clickable'}
                        tabIndex={0}
                        onClick={() => selectPoint(p.id, true)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectPoint(p.id, true); } }}
                      >
                        <td><strong>{p.name}</strong></td>
                        <td>{p.hq}</td>
                        <td>{p.province}</td>
                        <td>{fmtNum(p.pm2_5)}</td>
                        <td><span className="band-pill" style={{ background: m.color, color: m.text }}>{p.us_aqi_pm25 ?? 'N/A'}</span></td>
                        <td>{m.label}</td>
                        <td>{fmtNpt(p.observed_at_utc)}</td>
                      </tr>
                    );
                  })}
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
