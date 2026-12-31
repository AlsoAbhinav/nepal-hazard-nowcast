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
  const mapWrapRef = useRef<HTMLDivElement | null>(null);

  const allPoints = payload?.points ?? [];
  const filtered = useMemo(() => {
    return allPoints
      .filter((p) => (province === 'All' || p.province === province) && matchesDistrict(p, query))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [allPoints, province, query]);

  // Selection changes ONLY on explicit user click (map marker, chip, or table row).
  // Typing in search or changing province filters never silently changes selection
  // or moves the map.
  const selected: NepalAirPoint | null =
    allPoints.find((p) => p.id === selectedId) ?? allPoints[0] ?? null;

  const unitFor = (key: string) => payload?.units?.[key] ?? 'µg/m³';

  return (
    <section className="card" aria-labelledby="nationwide-air-heading">
      <div className="section-head">
        <div>
          <p className="card-label">Nationwide · All 77 districts</p>
          <h2 id="nationwide-air-heading">Current air quality at district headquarters</h2>
          <p className="muted">
            Search any district name, headquarters town, alias, or province. Every value below is an{' '}
            <strong>Open-Meteo gridded air-quality estimate</strong> at the district HQ reference coordinate —
            not a physical sensor in every town, and separate from the 1-point Kathmandu ML forecast.
          </p>
        </div>
        <div className="status-list" style={{ minWidth: 220 }}>
          <span className={`badge ${source === 'live' ? 'badge-live' : 'badge-demo'}`}>
            {source === 'live' ? 'Live API' : source === 'demo' ? 'Saved demo snapshot' : loading ? 'Loading…' : 'Unavailable'}
          </span>
        </div>
      </div>

      {loading && !payload && <div className="empty-chart">Loading 77-district air-quality grid…</div>}
      {error && <div className="banner warn">{error} <button type="button" className="btn small-btn secondary" onClick={onRetry}>Retry live</button></div>}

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
              placeholder="Search district or HQ town (e.g. Dhulikhel, Kavre, Sunsari, Pokhara)…"
            />
            <span className="muted small">Showing <strong>{filtered.length}</strong> of {allPoints.length} districts</span>
          </div>

          <div className="chip-row" role="group" aria-label="Filter by province">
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

          {filtered.length > 0 && (
            <div className="chip-row" aria-label="Matching districts (top 14)">
              {filtered.slice(0, 14).map((p) => {
                const m = aqiMeta(p.aqi_category);
                const active = selected?.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={active ? 'chip-btn active' : 'chip-btn'}
                    onClick={() => setSelectedId(p.id)}
                  >
                    <span>{p.label}</span>
                    <span className="band-pill" style={{ background: m.color, color: m.text }}>
                      {p.us_aqi_pm25 ?? 'N/A'}
                    </span>
                  </button>
                );
              })}
              {filtered.length > 14 && <span className="muted small">+{filtered.length - 14} more in table below</span>}
            </div>
          )}

          <div className="map-layout">
            <div>
              <div className="map-box" ref={mapWrapRef}>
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

            <div className="place-detail" aria-live="polite">
              {selected ? (
                <>
                  <div className="place-title">
                    <h3>{selected.label}</h3>
                    <span className="badge" style={{ background: aqiMeta(selected.aqi_category).color, color: aqiMeta(selected.aqi_category).text }}>
                      {aqiMeta(selected.aqi_category).label}
                    </span>
                  </div>
                  <p className="muted small">
                    District: <strong>{selected.name}</strong> · HQ town: <strong>{selected.hq}</strong> · Province: {selected.province}<br />
                    Reference coordinates: {selected.lat.toFixed(4)}, {selected.lon.toFixed(4)}
                  </p>
                  {!filtered.some((p) => p.id === selected.id) && (
                    <p className="muted small">Note: this selected district is hidden by your current search/province filter. Clear the filter to see it in the table.</p>
                  )}

                  <div className={`aqi-anim ${aqiBandClass(selected.aqi_category)}`}>
                    <div className="aqi-anim-ring" aria-hidden="true" />
                    <div className="aqi-anim-core">
                      <span>{selected.us_aqi_pm25 ?? '—'}</span>
                      <small>US AQI</small>
                    </div>
                  </div>
                  <p className="muted small" style={{ textAlign: 'center', marginTop: 0 }}>
                    US AQI from current-hour PM2.5 (2024 EPA breakpoints)
                  </p>

                  <div className="place-grid">
                    <div className="metric"><span>PM2.5</span><strong>{fmtNum(selected.pm2_5)}</strong><small>{unitFor('pm2_5')}</small></div>
                    <div className="metric"><span>PM10</span><strong>{fmtNum(selected.pm10)}</strong><small>{unitFor('pm10')}</small></div>
                    <div className="metric"><span>Ozone (O₃)</span><strong>{fmtNum(selected.ozone)}</strong><small>{unitFor('ozone')}</small></div>
                    <div className="metric"><span>Nitrogen dioxide</span><strong>{fmtNum(selected.nitrogen_dioxide)}</strong><small>{unitFor('nitrogen_dioxide')}</small></div>
                    <div className="metric"><span>Sulphur dioxide</span><strong>{fmtNum(selected.sulphur_dioxide)}</strong><small>{unitFor('sulphur_dioxide')}</small></div>
                    <div className="metric"><span>Carbon monoxide</span><strong>{fmtNum(selected.carbon_monoxide, 0)}</strong><small>{unitFor('carbon_monoxide')}</small></div>
                  </div>

                  <div className="notice soft small">
                    <strong>Also reported raw by Open-Meteo:</strong> source US AQI = <strong>{selected.us_aqi ?? 'N/A'}</strong>{' '}
                    (labeled “24h-smoothed” because Open-Meteo’s <code>us_aqi</code> behaves like a ~24-hour rolling PM2.5 mean
                    mapped to AQI, so it changes slowly and can differ sharply from the current hour). We show it transparently
                    above and use current-hour PM2.5 with 2024 EPA breakpoints for the color badge.
                  </div>

                  <p className="advice">{aqiMeta(selected.aqi_category).advice}</p>
                  <p className="muted small">
                    Value hour: <strong>{fmtNpt(selected.observed_at_utc)}</strong> ({fmtUtc(selected.observed_at_utc)})<br />
                    Fetched: {fmtNpt(payload.generated_at_utc)} ({fmtUtc(payload.generated_at_utc)}) · Source: Open-Meteo air-quality API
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
                    <th>District</th><th>HQ town</th><th>Province</th><th>PM2.5 (µg/m³)</th>
                    <th>US AQI (PM2.5, 2024 EPA)</th><th>Category</th><th>Source US AQI (24h-smoothed)</th><th>Observed (NPT)</th>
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
                        onClick={() => setSelectedId(p.id)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelectedId(p.id); } }}
                      >
                        <td><strong>{p.name}</strong></td>
                        <td>{p.hq}</td>
                        <td>{p.province}</td>
                        <td>{fmtNum(p.pm2_5)}</td>
                        <td><span className="band-pill" style={{ background: m.color, color: m.text }}>{p.us_aqi_pm25 ?? 'N/A'}</span></td>
                        <td>{m.label}</td>
                        <td>{p.us_aqi ?? 'N/A'}</td>
                        <td>{fmtNpt(p.observed_at_utc)}</td>
                      </tr>
                    );
                  })}
                  {filtered.length === 0 && (
                    <tr><td colSpan={8}>No districts matched “{query}”{province !== 'All' ? ` in ${province}` : ''}.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </details>
          <p className="muted small" style={{ marginTop: 8 }}>
            Note on scale: EPA’s official AQI uses 24-hour PM2.5 averages (with NowCast weighting for real-time reporting).
            Applying the 2024 EPA concentration table to 1-hour PM2.5 is a responsive transparency choice, not official EPA NowCast.
          </p>
        </>
      )}
    </section>
  );
}
