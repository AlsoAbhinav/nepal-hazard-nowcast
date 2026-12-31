import { usAqiFromPm25 } from '../aqi';
import type { AirMetric, FloodTimelinePoint, NowcastRow } from '../types';
import { fmtDay, pct, toNum } from '../utils';

function gapAwarePath(
  series: Array<{ x: number; actual: number | null; pred: number | null }>,
  key: 'actual' | 'pred',
  sx: (x: number) => number,
  sy: (y: number) => number,
): string {
  let d = '';
  let penDown = false;
  for (const p of series) {
    const v = p[key];
    if (v === null || !Number.isFinite(v)) {
      penDown = false; // break the line across missing hours instead of bridging gaps
      continue;
    }
    d += `${penDown ? 'L' : 'M'} ${sx(p.x).toFixed(1)} ${sy(v).toFixed(1)} `;
    penDown = true;
  }
  return d.trim();
}

export function AirChart({ rows, metric }: { rows: NowcastRow[]; metric: AirMetric }) {
  const W = 860;
  const H = 260;
  const pad = { l: 46, r: 16, t: 14, b: 34 };

  const series = rows
    .map((r) => {
      const x = new Date(r.target_at_utc).getTime();
      const actualPm = toNum(r.actual_pm25);
      const predPm = toNum(r.predicted_pm25);
      const actual = metric === 'pm25' ? actualPm : usAqiFromPm25(actualPm)?.aqi ?? null;
      // For US AQI mode we derive both curves from PM2.5 with the same 2024 EPA formula
      // so measured vs forecast are compared like-for-like (not vs smoothed source us_aqi).
      const pred = metric === 'pm25' ? predPm : usAqiFromPm25(predPm)?.aqi ?? null;
      return { x, actual, pred, label: r.target_at_utc };
    })
    .filter((p) => Number.isFinite(p.x));

  if (series.length < 2) {
    return <div className="empty-chart">Not enough data to draw a chart for this range yet.</div>;
  }

  const vals = series.flatMap((p) => [p.actual, p.pred]).filter((v): v is number => v !== null && Number.isFinite(v));
  if (!vals.length) {
    return <div className="empty-chart">No non-null values in this range yet.</div>;
  }
  const minY = Math.min(...vals);
  const maxY = Math.max(...vals);
  const span = maxY - minY || 1;
  const yMin = Math.max(0, Math.floor(minY - span * 0.15));
  const yMax = Math.ceil(maxY + span * 0.15);
  const xMin = series[0].x;
  const xMax = series[series.length - 1].x;
  const xSpan = xMax - xMin || 1;
  const sx = (x: number) => pad.l + ((x - xMin) / xSpan) * (W - pad.l - pad.r);
  const sy = (y: number) => H - pad.b - ((y - yMin) / (yMax - yMin || 1)) * (H - pad.t - pad.b);
  const yTicks = 4;
  const ticks = Array.from({ length: yTicks + 1 }, (_, i) => yMin + ((yMax - yMin) * i) / yTicks);
  const label = (iso: string) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kathmandu', month: 'short', day: 'numeric', hour: 'numeric', hour12: true,
    }).format(new Date(iso));

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="chart"
      role="img"
      aria-label={metric === 'pm25' ? 'PM2.5 measured and forecast history chart' : 'US AQI derived from PM2.5 history chart'}
    >
      <rect x="0" y="0" width={W} height={H} rx="10" fill="#f8fafc" />
      {ticks.map((t) => (
        <g key={t}>
          <line x1={pad.l} x2={W - pad.r} y1={sy(t)} y2={sy(t)} stroke="#e2e8f0" strokeDasharray="4 4" />
          <text x={pad.l - 8} y={sy(t) + 4} textAnchor="end" fontSize="11" fill="#64748b">{Math.round(t)}</text>
        </g>
      ))}
      <path d={gapAwarePath(series, 'actual', sx, sy)} fill="none" stroke="#0f766e" strokeWidth="2.4" />
      <path d={gapAwarePath(series, 'pred', sx, sy)} fill="none" stroke="#ea580c" strokeWidth="2.2" strokeDasharray="6 4" />
      {series.filter((p) => p.actual !== null).map((p) => (
        <circle key={`a-${p.x}`} cx={sx(p.x)} cy={sy(p.actual as number)} r="2.3" fill="#0f766e">
          <title>{`${label(p.label)}: ${metric === 'pm25' ? (p.actual as number).toFixed(1) + ' µg/m³' : 'AQI ' + p.actual}`}</title>
        </circle>
      ))}
      {series.filter((p) => p.pred !== null).map((p) => (
        <circle key={`p-${p.x}`} cx={sx(p.x)} cy={sy(p.pred as number)} r="2.1" fill="#ea580c">
          <title>{`${label(p.label)}: ${metric === 'pm25' ? (p.pred as number).toFixed(1) + ' µg/m³' : 'AQI ' + p.pred}`}</title>
        </circle>
      ))}
      <text x={pad.l} y={H - 8} fontSize="11" fill="#64748b">{label(series[0].label)}</text>
      <text x={W / 2} y={H - 8} textAnchor="middle" fontSize="11" fill="#64748b">{label(series[Math.floor(series.length / 2)].label)}</text>
      <text x={W - pad.r} y={H - 8} textAnchor="end" fontSize="11" fill="#64748b">{label(series[series.length - 1].label)}</text>
    </svg>
  );
}

export function FloodTimelineChart({ points }: { points: FloodTimelinePoint[] }) {
  const W = 860;
  const H = 220;
  const pad = { l: 46, r: 16, t: 14, b: 34 };
  const data = points
    .map((p) => ({
      x: new Date(p.target_date).getTime(),
      mean: Number(p.mean_prob),
      max: Number(p.max_prob),
      label: String(p.target_date).slice(0, 10),
    }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.mean) && Number.isFinite(p.max))
    .sort((a, b) => a.x - b.x)
    .slice(-30);

  if (data.length < 2) {
    return <div className="empty-chart">Not enough rain-risk history to chart yet.</div>;
  }
  const xMin = data[0].x;
  const xMax = data[data.length - 1].x;
  const xSpan = xMax - xMin || 1;
  const yMax = Math.max(0.2, Math.ceil(Math.max(...data.map((d) => d.max)) * 10) / 10);
  const sx = (x: number) => pad.l + ((x - xMin) / xSpan) * (W - pad.l - pad.r);
  const sy = (y: number) => H - pad.b - (y / yMax) * (H - pad.t - pad.b);
  const path = (key: 'mean' | 'max') =>
    data.map((p, i) => `${i === 0 ? 'M' : 'L'} ${sx(p.x).toFixed(1)} ${sy(p[key]).toFixed(1)}`).join(' ');
  const label = (iso: string) => new Intl.DateTimeFormat('en-GB', { month: 'short', day: 'numeric' }).format(new Date(iso));

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Heavy-rain probability timeline for the 10 ML sites">
        <rect x="0" y="0" width={W} height={H} rx="10" fill="#f8fafc" />
        {[0, yMax / 2, yMax].map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={sy(t)} y2={sy(t)} stroke="#e2e8f0" strokeDasharray="4 4" />
            <text x={pad.l - 8} y={sy(t) + 4} textAnchor="end" fontSize="11" fill="#64748b">{pct(t)}</text>
          </g>
        ))}
        <path d={path('max')} fill="none" stroke="#dc2626" strokeWidth="2" strokeDasharray="5 4" />
        <path d={path('mean')} fill="none" stroke="#2563eb" strokeWidth="2.4" />
        {data.map((p) => <circle key={`m-${p.x}`} cx={sx(p.x)} cy={sy(p.mean)} r="2.4" fill="#2563eb" />)}
        <text x={pad.l} y={H - 8} fontSize="11" fill="#64748b">{label(data[0].label)}</text>
        <text x={W - pad.r} y={H - 8} textAnchor="end" fontSize="11" fill="#64748b">{label(data[data.length - 1].label)}</text>
      </svg>
      <p className="muted small">Latest plotted target date: {fmtDay(data[data.length - 1].label)} (UTC calendar day from ERA5-Land archive scoring — archive data lags real time).</p>
    </div>
  );
}
