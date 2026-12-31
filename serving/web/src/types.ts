import type { AqiCategoryKey } from './aqi';

export interface NowcastRow {
  location_key: string;
  observed_at_utc: string;
  target_at_utc: string;
  actual_pm25: number | string | null;
  actual_us_aqi?: number | string | null;
  predicted_pm25: number | string;
  predicted_us_aqi: number | string;
  predicted_aqi_category: string;
  baseline_pm25: number | string | null;
  model_name: string;
  run_id: string;
}

export interface ModelRun {
  model_name: string;
  run_id: string;
  trained_at_utc: string;
  train_rows: number | string;
  test_rows: number | string;
  test_mae_pm25: number | string;
  test_rmse_pm25: number | string;
  test_r2_pm25: number | string | null;
  baseline_mae_pm25: number | string;
  top_features: string[];
}

export interface LocationRow {
  location_key: string;
  location_source: string;
  latitude: number;
  longitude: number;
  elevation_m: number | null;
}

export interface LatestObservation {
  observed_at_utc?: string;
  pm2_5?: number | string | null;
  pm10?: number | string | null;
  carbon_monoxide?: number | string | null;
  nitrogen_dioxide?: number | string | null;
  ozone?: number | string | null;
  sulphur_dioxide?: number | string | null;
  us_aqi?: number | string | null;
}

export interface FloodSite {
  site_key: string;
  district: string;
  observed_date: string;
  target_date: string;
  latitude: number;
  longitude: number;
  elevation_m: number | null;
  rain_today_mm: number;
  rain_sum_7d_mm: number | null;
  soil_moisture_surface: number | null;
  prob_heavy_rain: number;
  expected_rain_mm: number;
  risk_band: string;
}

export interface FloodRun {
  run_id?: string;
  trained_at_utc?: string;
  threshold_mm: number;
  train_start: string;
  train_end: string;
  test_start: string;
  test_end: string;
  train_rows: number;
  test_rows: number;
  test_base_rate: number;
  cls_model_name: string;
  test_roc_auc: number;
  test_pr_auc: number;
  test_brier: number;
  baseline_pr_auc: number;
  brier_skill_score: number;
  reg_model_name: string;
  test_rain_mae: number;
  baseline_rain_mae: number;
  top_features: string[];
  metrics?: {
    classification?: {
      models?: Record<string, { precision_at_05?: number; recall_at_05?: number }>;
    };
    selection_rule?: { classification?: string; regression?: string };
  };
}

export interface FloodTimelinePoint {
  target_date: string;
  mean_prob: number | string;
  max_prob: number | string;
  sites_high_plus: number | string;
}

export interface FloodSection {
  run: FloodRun;
  sites: FloodSite[];
  timeline: FloodTimelinePoint[];
}

export interface Snapshot {
  generated_at_utc: string;
  model: ModelRun;
  latest: NowcastRow;
  history: NowcastRow[];
  locations: LocationRow[];
  flood?: FloodSection | null;
  latest_observation?: LatestObservation;
  coverage?: Record<string, unknown>;
}

export interface DistrictBase {
  id: string;
  name: string;
  hq: string;
  label: string;
  aliases: string[];
  province: string;
  lat: number;
  lon: number;
  type: string;
}

export interface NepalAirPoint extends DistrictBase {
  observed_at_utc: string | null;
  pm2_5: number | null;
  pm10: number | null;
  nitrogen_dioxide: number | null;
  ozone: number | null;
  sulphur_dioxide: number | null;
  carbon_monoxide: number | null;
  us_aqi: number | null;
  us_aqi_pm25: number | null;
  aqi_category: AqiCategoryKey | string;
  source: string;
}

export interface NepalAirPayload {
  generated_at_utc: string;
  source: string;
  note: string;
  units?: Record<string, string>;
  points: NepalAirPoint[];
}

export interface NepalRainPoint extends DistrictBase {
  date: string;
  rain_today_mm: number | null;
  rain_prob_today_pct: number | null;
  rain_tomorrow_mm: number | null;
  rain_prob_tomorrow_pct: number | null;
  rain_past_7d_mm: number | null;
  rain_day_after_tomorrow_mm?: number | null;
  rain_prob_day_after_tomorrow_pct?: number | null;
  source: string;
}

export interface NepalRainPayload {
  generated_at_utc: string;
  date_npt: string;
  source: string;
  note: string;
  units?: { precipitation: string; probability: string };
  points: NepalRainPoint[];
}

export type Mode = 'air' | 'rain' | 'learn' | 'about';
export type RangeKey = '24h' | '48h' | '7d';
export type AirMetric = 'pm25' | 'aqi';
export type LoadSource = 'live' | 'demo' | null;
