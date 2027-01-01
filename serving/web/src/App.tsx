import { useCallback, useMemo, useState } from 'react';
import type { Mode, NepalAirPayload, NepalRainPayload, Snapshot } from './types';
import { ageLabel, fmtDay, fmtNpt, fmtUtc, toNum } from './utils';
import { useResource } from './hooks';
import { AboutSection } from './components/AboutSection';
import { DistrictAirCard } from './components/DistrictAirCard';
import { DistrictRainCard } from './components/DistrictRainCard';
import { KathmanduSection } from './components/KathmanduSection';
import { LearnSection } from './components/LearnSection';
import { RainMlSection } from './components/RainMlSection';

type AirView = 'districts' | 'forecast';
type RainView = 'districts' | 'model';

const API_BASE = ((import.meta as unknown as { env?: { VITE_API_BASE?: string } }).env?.VITE_API_BASE ?? '').replace(/\/+$/, '');

function initialMode(): Mode {
  const t = new URLSearchParams(window.location.search).get('tab');
  if (t === 'rain' || t === 'learn' || t === 'about') return t;
  return 'air';
}

const isSnapshot = (v: unknown): v is Snapshot =>
  Boolean(v && typeof v === 'object' && Array.isArray((v as Snapshot).history) && (v as Snapshot).latest && (v as Snapshot).model);
const isAirPayload = (v: unknown): v is NepalAirPayload =>
  Boolean(v && typeof v === 'object' && Array.isArray((v as NepalAirPayload).points));
const isRainPayload = (v: unknown): v is NepalRainPayload =>
  Boolean(v && typeof v === 'object' && Array.isArray((v as NepalRainPayload).points));

export default function App() {
  const [mode, setModeState] = useState<Mode>(initialMode);
  const [airView, setAirView] = useState<AirView>('districts');
  const [rainView, setRainView] = useState<RainView>('districts');
  const setMode = useCallback((next: Mode) => {
    setModeState(next);
    const url = new URL(window.location.href);
    if (next === 'air') url.searchParams.delete('tab');
    else url.searchParams.set('tab', next);
    window.history.replaceState({}, '', url.toString());
  }, []);

  // Validators are module-level constants so useEffect dependency arrays stay stable.
  const snap = useResource<Snapshot>('/api/nowcast', 'demo-snapshot.json', isSnapshot);
  const air = useResource<NepalAirPayload>('/api/air/nepal', 'demo-nepal-air.json', isAirPayload);
  const rain = useResource<NepalRainPayload>('/api/rain/nepal', 'demo-rain-nepal.json', isRainPayload);

  const refreshAll = useCallback(() => {
    snap.reload();
    air.reload();
    rain.reload();
  }, [snap.reload, air.reload, rain.reload]);

  const liveCount = [snap.source, air.source, rain.source].filter((s) => s === 'live').length;
  // PDF brief is generated on demand by NestJS. On a pure static host with no
  // reachable API, do not render a link that would 404.
  const pdfAvailable = API_BASE.length > 0 || snap.source === 'live';
  const overallTone = liveCount === 3 ? 'good' : liveCount > 0 ? 'warn' : snap.data || air.data ? 'warn' : 'neutral';
  const airAge = ageLabel(air.data?.generated_at_utc);
  const snapAge = ageLabel(snap.data?.generated_at_utc);

  const ktmPmForCig = useMemo(() => {
    if (!snap.data) return 35;
    const obs = toNum(snap.data.latest_observation?.pm2_5);
    if (obs !== null) return obs;
    for (let i = snap.data.history.length - 1; i >= 0; i--) {
      const v = toNum(snap.data.history[i].actual_pm25);
      if (v !== null) return v;
    }
    return toNum(snap.data.latest.predicted_pm25) ?? 35;
  }, [snap.data]);

  const tabs: Array<{ key: Mode; label: string; short: string; desc: string }> = [
    { key: 'air', label: 'Air quality', short: 'Air', desc: '77 districts + Kathmandu ML' },
    { key: 'rain', label: 'Rain & landslide risk', short: 'Rain', desc: '77 districts + 10 ML sites' },
    { key: 'learn', label: 'Learn pollutants & AQI', short: 'Learn', desc: 'Simple explanations' },
    { key: 'about', label: 'How to read this', short: 'Guide', desc: 'Sources, limits, freshness' },
  ];

  const active = tabs.find((t) => t.key === mode) ?? tabs[0];

  return (
    <div className="app">
      <a className="skip-link" href="#main-content">Skip to content</a>

      <header className="site-header">
        <div className="site-header-inner">
          <button type="button" className="brand-link" onClick={() => setMode('air')} aria-label="Nepal Safety Watch home">
            <span className="brand-mark" aria-hidden="true">NSW</span>
            <span className="brand-name">
              <strong>Nepal Safety Watch</strong>
              <span>Public air &amp; rain transparency</span>
            </span>
          </button>

          <nav className="main-nav" aria-label="Main sections">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                className={mode === t.key ? 'nav-link active' : 'nav-link'}
                aria-current={mode === t.key ? 'page' : undefined}
                onClick={() => setMode(t.key)}
              >
                <span className="nav-link-label">{t.label}</span>
                <span className="nav-link-sub">{t.desc}</span>
              </button>
            ))}
          </nav>

          <div className="header-actions">
            {pdfAvailable ? (
              <a className="btn secondary" href={`${API_BASE}/api/brief.pdf`} target="_blank" rel="noreferrer">
                PDF brief ↗
              </a>
            ) : (
              <span className="btn secondary disabled" aria-disabled="true" title="The PDF brief is generated by the live NestJS API. Run the Docker stack locally to download it.">
                PDF brief (needs live API)
              </span>
            )}
            <button type="button" className="btn primary" onClick={refreshAll} disabled={snap.loading || air.loading || rain.loading}>
              {snap.loading || air.loading || rain.loading ? 'Refreshing…' : 'Refresh data'}
            </button>
          </div>
        </div>
      </header>

      <div className="page">
        <section className="page-intro">
          <div>
            <p className="eyebrow">Nepal · Real public data · Not an official warning</p>
            <h1>{active.label}</h1>
            <p className="sub">
              {mode === 'air' && <>Check current air quality across all <strong>77 districts</strong> (Open-Meteo gridded estimates at district HQ points), then open the separate Kathmandu ML forecast when you want the next-hour model view.</>}
              {mode === 'rain' && <>Check rainfall and rain chance across all <strong>77 districts</strong>, then open the separate 10-site ML heavy-rain trigger model for its own context and limits.</>}
              {mode === 'learn' && <>Plain-language explanations of pollutants, AQI, particle size, and practical health context. No jargon, no scare tactics.</>}
              {mode === 'about' && <>Exactly what this dashboard shows, where the data comes from, and what it can and cannot tell you.</>}
            </p>
          </div>
          <div className="status-panel" aria-label="Data status summary">
            <div className={`status-pill ${overallTone}`}>
              <span className="dot" aria-hidden="true" />
              <span>{liveCount === 3 ? 'Live API connected (all 3 feeds)' : liveCount > 0 ? `Partial live API (${liveCount}/3 live)` : 'Demo / fallback mode (saved snapshots)'}</span>
            </div>
            <div className="status-meta">
              <span className={`status-item ${airAge.tone}`} title={`${fmtNpt(air.data?.generated_at_utc)} · ${fmtUtc(air.data?.generated_at_utc)}`}>
                <span className="dot" aria-hidden="true" />77-HQ air: {airAge.text}
              </span>
              <span className={`status-item ${snapAge.tone}`} title={`${fmtNpt(snap.data?.generated_at_utc)} · ${fmtUtc(snap.data?.generated_at_utc)}`}>
                <span className="dot" aria-hidden="true" />ML snapshot: {snapAge.text}
              </span>
              <span className="status-item neutral" title="Rain date in Nepal local calendar">
                <span className="dot" aria-hidden="true" />Rain date (NPT): {fmtDay(rain.data?.date_npt)}
              </span>
            </div>
          </div>
        </section>

      <div className="notice-bar" role="note">
        <strong>Not an official warning.</strong> Use this for public-data awareness only. For emergencies and official alerts follow{' '}
        <a href="https://www.dhm.gov.np/" target="_blank" rel="noreferrer">DHM</a>,{' '}
        <a href="https://bipadportal.gov.np" target="_blank" rel="noreferrer">Bipad Portal</a>, and{' '}
        <a href="https://ndrrma.gov.np" target="_blank" rel="noreferrer">NDRRMA</a>.
      </div>

      <main id="main-content" className="content" tabIndex={-1}>
        {mode === 'air' && (
          <div className="stack fade-in" key="air">
            <div className="subnav" aria-label="Air sections">
              <button type="button" className={airView === 'districts' ? 'subnav-btn active' : 'subnav-btn'} aria-pressed={airView === 'districts'} onClick={() => setAirView('districts')}>
                <span className="subnav-title">All districts</span>
                <span className="subnav-desc">Current air quality (77 districts)</span>
              </button>
              <button type="button" className={airView === 'forecast' ? 'subnav-btn active' : 'subnav-btn'} aria-pressed={airView === 'forecast'} onClick={() => setAirView('forecast')}>
                <span className="subnav-title">Kathmandu forecast</span>
                <span className="subnav-desc">Next-hour ML model (1 point)</span>
              </button>
            </div>
            {airView === 'districts' ? (
              <div className="fade-in" key="air-districts">
                <DistrictAirCard
                  payload={air.data}
                  source={air.source}
                  loading={air.loading}
                  error={air.error}
                  onRetry={air.reload}
                />
              </div>
            ) : (
              <div className="fade-in" key="air-forecast">
                <KathmanduSection
                  snapshot={snap.data}
                  source={snap.source}
                  loading={snap.loading}
                  error={snap.error}
                  onRetry={snap.reload}
                />
              </div>
            )}
          </div>
        )}

        {mode === 'rain' && (
          <div className="stack fade-in" key="rain">
            <div className="subnav" aria-label="Rain sections">
              <button type="button" className={rainView === 'districts' ? 'subnav-btn active' : 'subnav-btn'} aria-pressed={rainView === 'districts'} onClick={() => setRainView('districts')}>
                <span className="subnav-title">All districts</span>
                <span className="subnav-desc">Rainfall & chance (77 districts)</span>
              </button>
              <button type="button" className={rainView === 'model' ? 'subnav-btn active' : 'subnav-btn'} aria-pressed={rainView === 'model'} onClick={() => setRainView('model')}>
                <span className="subnav-title">Landslide trigger model</span>
                <span className="subnav-desc">10-site ML risk (separate)</span>
              </button>
            </div>
            {rainView === 'districts' ? (
              <div className="fade-in" key="rain-districts">
                <DistrictRainCard
                  payload={rain.data}
                  source={rain.source}
                  loading={rain.loading}
                  error={rain.error}
                  onRetry={rain.reload}
                />
              </div>
            ) : (
              <div className="fade-in" key="rain-model">
                <RainMlSection flood={snap.data?.flood} />
              </div>
            )}
          </div>
        )}

        {mode === 'learn' && <div className="fade-in" key="learn"><LearnSection key={Math.round(ktmPmForCig)} initialPm25={ktmPmForCig} /></div>}

        {mode === 'about' && (
          <div className="fade-in" key="about"><AboutSection snapshot={snap.data} airTime={air.data?.generated_at_utc} rainDate={rain.data?.date_npt} /></div>
        )}
      </main>

      <footer className="footer">
        <div>
          <strong>Nepal Safety Watch</strong> · Built from public data (Open-Meteo, OpenAQ context metadata, and our own trained models).
          <div className="footer-muted">
            PM2.5 AQI badges use 2024 US EPA breakpoints applied to PM2.5 (not official NowCast). Gridded values are not physical sensors in every town.
            Educational only — not medical or official disaster advice.
          </div>
          {snap.data?.generated_at_utc && (
            <div className="footer-muted">
              ML snapshot: {fmtNpt(snap.data.generated_at_utc)} ({fmtUtc(snap.data.generated_at_utc)}) · run {snap.data.model?.run_id?.slice(0, 12)}…
            </div>
          )}
        </div>
        <div className="footer-right">
          <a href="https://github.com/AlsoAbhinav/nepal-hazard-nowcast" target="_blank" rel="noreferrer">Source code ↗</a>
          <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo ↗</a>
        </div>
      </footer>
      </div>
    </div>
  );
}
