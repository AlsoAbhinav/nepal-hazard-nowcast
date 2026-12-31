import PDFDocument from 'pdfkit';
import { usAqiFromPm25 } from './aqi';

export interface BriefWarehouseStats {
  aqMaxObservedDate: string | null;
  aqLastIngestedAt: string | null;
  aqDailyRows: number | null;
  monsoonMaxRainDate: string | null;
  monsoonLastIngestedAt: string | null;
  monsoonDailyRows: number | null;
  quarantinedRows: number | null;
  pm25LastScoredAt: string | null;
}

export interface BriefInput {
  generatedAtUtc: string;
  cacheSource: 'redis' | 'postgres';
  snapshot: Record<string, unknown>;
  warehouse: BriefWarehouseStats | null;
}

type Doc = InstanceType<typeof PDFDocument>;

const PAGE_LEFT = 42;
const PAGE_RIGHT = 553;
const CONTENT_WIDTH = PAGE_RIGHT - PAGE_LEFT; // 511
const BOTTOM_LIMIT = 790;

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asArr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.map(asObj) : [];
}

function toNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmtNum(v: unknown, digits = 2): string {
  const n = toNum(v);
  return n === null ? 'n/a' : n.toFixed(digits);
}

function fmtInt(v: unknown): string {
  const n = toNum(v);
  return n === null ? 'n/a' : String(Math.round(n));
}

function fmtProb(v: unknown): string {
  const n = toNum(v);
  return n === null ? 'n/a' : `${(n * 100).toFixed(1)}%`;
}

function fmtStr(v: unknown): string {
  if (typeof v !== 'string' || v.trim() === '') return 'n/a';
  return v.replace(/_/g, ' ');
}

function fmtDate(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return v.toISOString().slice(0, 10);
  }
  if (typeof v !== 'string' || !v) return 'n/a';
  return v.slice(0, 10);
}

function fmtNpt(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'n/a';
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kathmandu', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }).format(d) + ' NPT';
}

function fmtTs(v: unknown): string {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
  }
  if (typeof v === 'string' && v.trim()) {
    const parsed = new Date(v);
    if (!Number.isNaN(parsed.getTime())) {
      return `${parsed.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
    }
    return v;
  }
  return 'n/a';
}

function ensureSpace(doc: Doc, needed: number): void {
  if (doc.y + needed > BOTTOM_LIMIT) {
    doc.addPage();
    doc.x = PAGE_LEFT;
    doc.y = 44;
  }
}

function sectionTitle(doc: Doc, title: string): void {
  ensureSpace(doc, 34);
  doc.moveDown(0.5);
  doc.font('Helvetica-Bold').fontSize(11.5).fillColor('#0f172a').text(title, PAGE_LEFT, doc.y, {
    width: CONTENT_WIDTH,
  });
  const y = doc.y + 2;
  doc.moveTo(PAGE_LEFT, y).lineTo(PAGE_RIGHT, y).lineWidth(1).strokeColor('#0284c7').stroke();
  doc.y = y + 6;
  doc.x = PAGE_LEFT;
}

function noteBox(doc: Doc, text: string, fill = '#fffbeb', accent = '#d97706'): void {
  doc.font('Helvetica').fontSize(8);
  const h = doc.heightOfString(text, { width: CONTENT_WIDTH - 18 }) + 12;
  ensureSpace(doc, h + 6);
  const y = doc.y;
  doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, h).fill(fill);
  doc.rect(PAGE_LEFT, y, 3, h).fill(accent);
  doc.fillColor('#1e293b').text(text, PAGE_LEFT + 9, y + 6, {
    width: CONTENT_WIDTH - 18,
    lineGap: 1.5,
  });
  doc.y = y + h + 6;
  doc.x = PAGE_LEFT;
}

function drawTable(doc: Doc, headers: string[], rows: string[][], widths: number[]): void {
  const fontSize = 8;

  const renderHeader = () => {
    doc.font('Helvetica-Bold').fontSize(fontSize);
    const h = Math.max(
      18,
      ...headers.map((hText, i) => doc.heightOfString(hText, { width: widths[i] - 10 }) + 8),
    );
    const y = doc.y;
    doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, h).fill('#e2e8f0');
    let x = PAGE_LEFT;
    headers.forEach((hText, i) => {
      doc.fillColor('#0f172a').text(hText, x + 5, y + 4, { width: widths[i] - 10 });
      x += widths[i];
    });
    doc.y = y + h;
    doc.x = PAGE_LEFT;
  };

  renderHeader();

  rows.forEach((cells, rowIdx) => {
    doc.font('Helvetica').fontSize(fontSize);
    const h = Math.max(
      17,
      ...cells.map((c, i) =>
        Math.min(58, doc.heightOfString(c, { width: widths[i] - 10, lineGap: 1 }) + 8),
      ),
    );
    if (doc.y + h > BOTTOM_LIMIT) {
      doc.addPage();
      doc.x = PAGE_LEFT;
      doc.y = 44;
      renderHeader();
      doc.font('Helvetica').fontSize(fontSize);
    }
    const y = doc.y;
    doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, h).fill(rowIdx % 2 === 0 ? '#ffffff' : '#f8fafc');
    let x = PAGE_LEFT;
    cells.forEach((c, i) => {
      doc.fillColor('#1e293b').text(c, x + 5, y + 4, {
        width: widths[i] - 10,
        height: h - 6,
        lineGap: 1,
        ellipsis: true,
      });
      x += widths[i];
    });
    doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, h).lineWidth(0.4).strokeColor('#cbd5e1').stroke();
    doc.y = y + h;
    doc.x = PAGE_LEFT;
  });
  doc.y += 4;
  doc.x = PAGE_LEFT;
}

export function buildDailyBriefPdf(input: BriefInput): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 40, bottom: 44, left: PAGE_LEFT, right: PAGE_LEFT },
      bufferPages: true,
      info: {
        Title: 'Nepal Safety Watch - Daily Brief',
        Author: 'Nepal Safety Watch',
        Subject: 'Kathmandu PM2.5 nowcast and Nepal monsoon heavy-rain trigger summary',
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(Buffer.from(c)));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err: Error) => reject(err));

    const snapshot = asObj(input.snapshot);
    const latest = asObj(snapshot.latest);
    const model = asObj(snapshot.model);
    const flood = snapshot.flood ? asObj(snapshot.flood) : null;
    const floodRun = flood ? asObj(flood.run) : {};
    const floodSites = flood ? asArr(flood.sites) : [];
    const w = input.warehouse;

    // Header banner
    doc.rect(0, 0, doc.page.width, 86).fill('#0f172a');
    doc.font('Helvetica-Bold').fontSize(17).fillColor('#ffffff').text('Nepal Safety Watch - Daily Brief', PAGE_LEFT, 20, {
      width: CONTENT_WIDTH,
      lineBreak: false,
    });
    doc.font('Helvetica').fontSize(8.5).fillColor('#cbd5e1').text(
      `Generated: ${fmtTs(input.generatedAtUtc)} (${fmtNpt(input.generatedAtUtc)})`,
      PAGE_LEFT,
      47,
      { width: CONTENT_WIDTH, lineBreak: false },
    );
    doc.text(
      `Snapshot: ${fmtTs(snapshot.generated_at_utc)} (${fmtNpt(snapshot.generated_at_utc)})`,
      PAGE_LEFT,
      62,
      { width: CONTENT_WIDTH, lineBreak: false },
    );
    doc.text(
      `Source: ${input.cacheSource.toUpperCase()} (Redis-first with Postgres fallback)`,
      PAGE_LEFT,
      75,
      { width: CONTENT_WIDTH, lineBreak: false },
    );
    doc.y = 100;
    doc.x = PAGE_LEFT;

    noteBox(
      doc,
      'Scope: automated model outputs from the local gated pipeline, not official hazard warnings or medical advice. ' +
        'Rainfall-trigger probabilities estimate P(next UTC day rain >= threshold) from ERA5-Land archive rainfall, ' +
        'not observed landslide occurrences and not Nepal DFO/DHM/NDRRMA warnings. Air-quality estimates use Open-Meteo gridded ' +
        'model-assimilated air quality (not a calibrated ground reference station). Timestamps show NPT (UTC+05:45) and UTC.',
    );

    // 1. Freshness / warehouse state
    sectionTitle(doc, '1. Warehouse freshness and quarantine (queried live from Postgres)');
    const warehouseRows: string[][] = w
      ? [
          [
            'Air-quality gold daily summary',
            `latest date ${fmtDate(w.aqMaxObservedDate)} (${fmtInt(w.aqDailyRows)} rows); last ingested ${fmtTs(w.aqLastIngestedAt)}`,
          ],
          [
            'Monsoon rainfall gold daily',
            `latest rain_date ${fmtDate(w.monsoonMaxRainDate)} (${fmtInt(w.monsoonDailyRows)} rows); last ingested ${fmtTs(w.monsoonLastIngestedAt)}`,
          ],
          ['PM2.5 scores last written', fmtTs(w.pm25LastScoredAt)],
          [
            'Quarantined records',
            `${fmtInt(w.quarantinedRows)} row(s) in quality.quarantine_rows (excluded from gold; bronze retained)`,
          ],
        ]
      : [['Warehouse freshness query', 'unavailable (snapshot still rendered from cache / model tables)']];
    drawTable(doc, ['Check item', 'Observed value'], warehouseRows, [168, CONTENT_WIDTH - 168]);

    // 2. Air quality
    sectionTitle(doc, '2. Kathmandu Valley air-quality nowcast (1 ML point; nationwide 77-HQ grid on dashboard)');
    const aqiCat = fmtStr(latest.predicted_aqi_category);
    const predDerived = usAqiFromPm25(toNum(latest.predicted_pm25));
    const latestObs = asObj(snapshot.latest_observation);
    const obsPm = toNum(latestObs.pm2_5);
    const obsDerived = usAqiFromPm25(obsPm);
    drawTable(
      doc,
      ['Field', 'Value'],
      [
        ['Forecast target hour', `${fmtNpt(latest.target_at_utc)} (${fmtTs(latest.target_at_utc)})`],
        ['Feature hour (inputs from)', `${fmtNpt(latest.observed_at_utc)} (${fmtTs(latest.observed_at_utc)})`],
        [
          'Latest measured PM2.5 (gold)',
          obsPm === null
            ? 'not available in snapshot'
            : `${fmtNum(obsPm, 1)} ug/m3 at ${fmtTs(latestObs.observed_at_utc)} (EPA AQI from PM2.5: ${obsDerived?.aqi ?? 'n/a'})`,
        ],
        ['Predicted PM2.5 (next hour)', `${fmtNum(latest.predicted_pm25, 2)} ug/m3`],
        [
          'US AQI from predicted PM2.5 (2024 EPA)',
          predDerived ? `${predDerived.aqi} (${predDerived.category.replace(/_/g, ' ')})` : 'n/a',
        ],
        [
          'Predicted source US AQI (smoothed target)',
          `${fmtNum(latest.predicted_us_aqi, 1)} (${aqiCat})`,
        ],
        ['Persistence baseline (last PM2.5)', `${fmtNum(latest.baseline_pm25, 2)} ug/m3`],
        [
          'Actual PM2.5 for target hour',
          toNum(latest.actual_pm25) === null ? 'not observed yet at forecast time (source lags behind real time)' : `${fmtNum(latest.actual_pm25, 2)} ug/m3`,
        ],
        ['Model / run ID', `${fmtStr(model.model_name)} (${fmtStr(model.run_id)})`],
        ['Model trained at', fmtTs(model.trained_at_utc)],
        [
          'Holdout MAE vs persistence MAE',
          `${fmtNum(model.test_mae_pm25, 2)} vs ${fmtNum(model.baseline_mae_pm25, 2)} ug/m3`,
        ],
        ['Holdout RMSE / R2', `${fmtNum(model.test_rmse_pm25, 2)} / ${fmtNum(model.test_r2_pm25, 3)}`],
        ['Train / test rows', `${fmtInt(model.train_rows)} / ${fmtInt(model.test_rows)}`],
        [
          'Top SHAP drivers',
          (Array.isArray(model.top_features) ? model.top_features : [])
            .slice(0, 5)
            .map((f) => String(f))
            .join(', ') || 'n/a',
        ],
      ],
      [185, CONTENT_WIDTH - 185],
    );
    noteBox(
      doc,
      'Reference context: WHO 2021 24-hour PM2.5 guideline is 15 ug/m3. Derived AQI applies the 2024 US EPA PM2.5 breakpoints ' +
        '(Good 0.0-9.0, Moderate 9.1-35.4, USG 35.5-55.4, Unhealthy 55.5-125.4, Very Unhealthy 125.5-225.4, Hazardous 225.5-325.4 ug/m3) ' +
        'to 1-hour PM2.5 (truncated to 0.1, capped at 500) - responsive and transparent, NOT official EPA NowCast. ' +
        'Open-Meteo source us_aqi behaves like a ~24h rolling PM2.5 mean mapped to AQI, so it and the us_aqi_next target series ' +
        'move very little hour to hour; both raw source values are kept visible above.',
      '#f1f5f9',
      '#0284c7',
    );

    // 3. Monsoon rainfall trigger
    sectionTitle(doc, '3. Monsoon heavy-rain trigger (10 Nepal district reference points)');
    if (!flood) {
      noteBox(
        doc,
        'Rainfall-trigger model has not published scores yet (ml.fct_flood_risk / ml.flood_model_runs empty). ' +
          'Run `python -m ml.train_flood` (or the Airflow train_flood task) after monsoon dbt models are built.',
        '#f1f5f9',
        '#0284c7',
      );
    } else {
      drawTable(
        doc,
        ['Model field', 'Value'],
        [
          ['Threshold (UTC day rain_sum_mm)', `${fmtNum(floodRun.threshold_mm, 1)} mm`],
          ['Classifier / regressor', `${fmtStr(floodRun.cls_model_name)} / ${fmtStr(floodRun.reg_model_name)}`],
          ['Holdout window (feature date .. target date)', `${fmtDate(floodRun.test_start)} to ${fmtDate(floodRun.test_end)}`],
          ['Holdout PR-AUC vs prior base rate', `${fmtNum(floodRun.test_pr_auc, 3)} vs ${fmtNum(floodRun.baseline_pr_auc, 3)}`],
          ['Holdout Brier / skill vs prior', `${fmtNum(floodRun.test_brier, 3)} / ${fmtNum(floodRun.brier_skill_score, 3)}`],
          [
            `24h rain MAE (${fmtStr(floodRun.reg_model_name)}) vs persistence`,
            `${fmtNum(floodRun.test_rain_mae, 2)} vs ${fmtNum(floodRun.baseline_rain_mae, 2)} mm`,
          ],
          ['Train / test rows', `${fmtInt(floodRun.train_rows)} / ${fmtInt(floodRun.test_rows)}`],
          ['Model trained at', fmtTs(floodRun.trained_at_utc)],
        ],
        [215, CONTENT_WIDTH - 215],
      );

      const threshold = fmtNum(floodRun.threshold_mm, 0);
      const sorted = [...floodSites].sort(
        (a, b) => (toNum(b.prob_heavy_rain) ?? 0) - (toNum(a.prob_heavy_rain) ?? 0),
      );
      drawTable(
        doc,
        ['District', 'Target date', `P(>=${threshold}mm)`, 'Exp mm', 'Rain t mm', 'Soil moist', 'Band'],
        sorted.map((s) => [
          fmtStr(s.district),
          fmtDate(s.target_date),
          fmtProb(s.prob_heavy_rain),
          fmtNum(s.expected_rain_mm, 1),
          fmtNum(s.rain_today_mm, 1),
          fmtNum(s.soil_moisture_surface, 3),
          fmtStr(s.risk_band),
        ]),
        [86, 74, 74, 58, 64, 76, 79],
      );
      noteBox(
        doc,
        'Risk bands are thresholds on model probability only: low < 0.20, moderate 0.20-0.49, high 0.50-0.79, ' +
          'extreme >= 0.80. Sites are distinct district reference points from the latest archived feature date; ' +
          'check target_date above because archive data lags real time (ERA5-Land archive delay).',
        '#fef2f2',
        '#ef4444',
      );
    }

    // Page footers on every page. Zero bottom margin while drawing so pdfkit's
    // LineWrapper does not treat y=816 as overflow and append extra pages.
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      doc.font('Helvetica').fontSize(7).fillColor('#64748b').text(
        `Nepal Safety Watch - free public-data project - ${fmtNpt(input.generatedAtUtc)} - Page ${i + 1} of ${range.count}`,
        PAGE_LEFT,
        816,
        { width: CONTENT_WIDTH, align: 'center', lineBreak: false },
      );
    }

    doc.end();
  });
}
