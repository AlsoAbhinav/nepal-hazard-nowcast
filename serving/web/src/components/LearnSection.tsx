import { useState } from 'react';
import { PM25_2024_BREAKPOINTS } from '../aqi';
import { AQI_META } from '../utils';

const POLLUTANT_CARDS = [
  {
    title: 'PM2.5 — fine particles',
    what: 'Microscopic solid and liquid droplets 2.5 micrometers (µm) wide or smaller — about 30 times thinner than a human hair.',
    sources: 'Vehicle exhaust (especially diesel), brick kilns, open waste burning, biomass cooking smoke, wildfires, and secondary particles formed in the air from other gases.',
    health: 'Small enough to travel deep into the lungs and cross into the bloodstream. Linked to asthma attacks, reduced lung function, heart attacks, strokes, and premature death.',
    action: 'On Unhealthy or worse days, shorten outdoor exercise, wear a well-fitting N95/KN95 mask, and keep indoor air clean.',
  },
  {
    title: 'PM10 — coarse dust',
    what: 'Particles 10 µm or smaller (including PM2.5). Coarse fraction (2.5–10 µm) is mostly dust and soil material.',
    sources: 'Unpaved road dust, construction and demolition sites, brick and cement handling, dry winds lifting soil, and vehicle tire/brake wear.',
    health: 'Mostly trapped higher in the nose, throat, and airways. Irritates eyes, nose, and throat and can worsen asthma, bronchitis, and breathing discomfort.',
    action: 'Avoid dusty construction zones and unpaved shortcuts when very dusty; sprinkle water on dusty yards/construction areas (do not overuse scarce drinking water) and clean dust with a damp cloth rather than dry sweeping.',
  },
  {
    title: 'Ozone (O₃) — ground-level',
    what: 'A gas formed when sunlight and heat react with nitrogen oxides (NOx) and volatile organic compounds (VOCs). "Bad" near the ground, unlike protective ozone high in the stratosphere.',
    sources: 'Strong afternoon sunlight acting on traffic and industrial emissions. Peaks in sunny afternoons, often higher on ridges than in shaded streets.',
    health: 'Irritates and inflames airways like a "sunburn on the lungs" — coughing, wheezing, chest tightness, and reduced lung capacity.',
    action: 'On sunny high-ozone afternoons, shift hard outdoor workouts to morning hours and reduce exertion if breathing feels tight.',
  },
  {
    title: 'Nitrogen dioxide (NO₂)',
    what: 'A reddish-brown irritant gas produced when fuel burns at high temperature.',
    sources: 'Petrol and diesel vehicles (especially buses, trucks, and traffic jams), diesel generators, and gas/diesel machinery.',
    health: 'Inflames the lining of the lungs and reduces resistance to lung infections. Children, people with asthma, and outdoor workers are more affected.',
    action: 'Stand back from idling buses and truck exhaust, do not sit in traffic jams with windows open, and never run a generator inside a room or garage.',
  },
  {
    title: 'Sulphur dioxide (SO₂)',
    what: 'A sharp-smelling gas released when sulphur-containing fuels are burned.',
    sources: 'Coal, lignite, or high-sulphur fuels in brick kilns and some industries, plus some diesel and heavy fuel oil combustion.',
    health: 'Can cause coughing, throat irritation, and breathing difficulty; especially harmful for people with asthma.',
    action: 'Avoid lingering near smoky kilns or industrial exhaust plumes; sensitive people should limit time outdoors when SO₂ is elevated.',
  },
  {
    title: 'Carbon monoxide (CO)',
    what: 'A colorless, odorless gas produced by incomplete combustion of fuels. You cannot see or smell it.',
    sources: 'Vehicle exhaust in congested streets, petrol/diesel generators, charcoal or wood fires, and any fuel burning in poorly ventilated rooms.',
    health: 'Binds to hemoglobin in blood instead of oxygen, reducing oxygen delivery to the heart and brain. High indoor levels are dangerous and can be fatal.',
    action: 'Never use charcoal stoves, generators, or unvented heaters inside closed rooms. Keep kitchens ventilated while cooking with solid fuels.',
  },
];

export function LearnSection({ initialPm25 = 35 }: { initialPm25?: number }) {
  const [cigPm, setCigPm] = useState<number>(Math.round(initialPm25));

  return (
    <main className="stack">
      <section className="card">
        <p className="card-label">Plain-language guide</p>
        <h2>Pollutants, particle sizes, AQI, and health — without the jargon</h2>
        <p className="muted">
          Everything on this dashboard uses six measured/estimated pollutants and a 0–500 index called US AQI.
          Here is what each one is, why it matters in Nepal, and what actually helps reduce exposure. This is general
          education, not medical advice.
        </p>

        <div className="learn-grid">
          {POLLUTANT_CARDS.map((c) => (
            <article key={c.title} className="learn-card">
              <h3>{c.title}</h3>
              <p><strong>What it is:</strong> {c.what}</p>
              <p><strong>Where it comes from in Nepal:</strong> {c.sources}</p>
              <p><strong>Why it matters:</strong> {c.health}</p>
              <p><strong>What helps:</strong> {c.action}</p>
            </article>
          ))}
          <article className="learn-card">
            <h3>What is US AQI (0–500)?</h3>
            <p><strong>What it is:</strong> AQI is a <em>yardstick</em>, not a concentration. It converts pollutant concentration (like PM2.5 in µg/m³) into a number from 0 to 500 so you can compare days easily.</p>
            <p><strong>Colors:</strong> Green (0–50) is Good; Yellow (51–100) Moderate; Orange (101–150) Unhealthy for Sensitive Groups; Red (151–200) Unhealthy; Purple (201–300) Very Unhealthy; Maroon/dark red (301–500) Hazardous.</p>
            <p><strong>µg/m³ vs AQI:</strong> <code>µg/m³</code> means micrograms of pollutant per cubic meter of air. Doubling AQI does not mean doubling µg/m³ — check the breakpoint table below.</p>
            <p><strong>How official AQI works:</strong> US EPA assigns an AQI for five major pollutants (PM, ozone, CO, SO₂, NO₂) and reports the highest ("dominant pollutant") AQI as the overall AQI. This app highlights PM2.5-based US AQI and also shows all six pollutant concentrations.</p>
          </article>
        </div>
      </section>

      <section className="card">
        <p className="card-label">Particle size</p>
        <h2>How small is 2.5 micrometers?</h2>
        <p className="muted">
          A micrometer (µm) is one thousandth of a millimeter. PM2.5 is named for particles <strong>2.5 µm or smaller</strong>.
          For comparison, an average human hair is roughly <strong>50–70 µm</strong> in diameter — so PM2.5 is invisible to the
          naked eye and passes right through ordinary cloth or a loose paper mask.
        </p>
        <figure className="figure">
          <img
            src="pm25-size.jpg"
            alt="US EPA size comparison chart showing PM2.5 fine particles at 2.5 micrometers compared with coarse particles, fine beach sand, and a human hair"
            width={400}
            height={300}
            loading="lazy"
          />
          <figcaption>
            Particle size comparison graphic (400×300 original, served locally from this project so it never breaks or tracks you).
            Image credit: <strong>U.S. Environmental Protection Agency (public domain)</strong>. Original hosted on Wikimedia Commons as{' '}
            <a href="https://commons.wikimedia.org/wiki/File:PM2.5_size.jpg" target="_blank" rel="noreferrer">File:PM2.5 size.jpg</a>.
            Further reading on particles:{' '}
            <a href="https://www.epa.gov/pm-pollution/particulate-matter-pm-basics" target="_blank" rel="noreferrer">US EPA — Particulate Matter (PM) Basics</a>.
          </figcaption>
        </figure>
      </section>

      <section className="card">
        <p className="card-label">2024 US EPA standard · Effective 2024-05-06</p>
        <h2>US AQI breakpoints for PM2.5 (and how we calculate ours)</h2>
        <p className="muted">
          The table below shows the US EPA breakpoints for PM2.5 that took effect on <strong>May 6, 2024</strong>. EPA tightened
          the Good/Moderate boundary from <code>12.0</code> to <code>9.0 µg/m³</code> (so air that used to be Green up to AQI 50 is
          now Yellow sooner) and lowered the upper PM2.5 concentrations for Unhealthy, Very Unhealthy, and Hazardous bands.
        </p>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr><th></th><th>Category</th><th>US AQI range</th><th>PM2.5 concentration (µg/m³)</th><th>What to do (general guidance)</th></tr>
            </thead>
            <tbody>
              {PM25_2024_BREAKPOINTS.map((b) => (
                <tr key={b.category}>
                  <td><span className="swatch" style={{ background: b.color }} /></td>
                  <td><span className="band-pill" style={{ background: b.color, color: AQI_META[b.category]?.text ?? '#0f172a' }}>{b.label}</span></td>
                  <td><strong>{b.aLow}–{b.aHigh}</strong></td>
                  <td><code>{b.cLow.toFixed(1)}–{b.cHigh.toFixed(1)}</code></td>
                  <td style={{ whiteSpace: 'normal', minWidth: 260 }}>{AQI_META[b.category]?.advice}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="grid-2" style={{ marginTop: 14 }}>
          <div className="learn-card">
            <h3>Exact formula used on this site</h3>
            <p>1. Take PM2.5 and truncate (round down) to 0.1 µg/m³, as EPA specifies. Example: <code>34.89</code> becomes <code>34.8</code>.</p>
            <p>2. Find the band containing that value and apply linear interpolation between <code>(C_low, AQI_low)</code> and <code>(C_high, AQI_high)</code>, rounding the result to the nearest whole number.</p>
            <p>3. Above <code>325.4 µg/m³</code> (where the 500 AQI point sits), this app caps the displayed AQI at <code>500</code> (Hazardous) rather than printing numbers above 500. (US AQS also lists 501+ codes above 325.5 µg/m³.) Negative or missing PM2.5 shows as N/A.</p>
            <p className="small muted">All 0.1-truncated breakpoint boundaries were cross-checked between the backend (<code>serving/api/src/aqi.ts</code>) and frontend (<code>serving/web/src/aqi.ts</code>).</p>
          </div>
          <div className="learn-card">
            <h3>Important: hourly estimate ≠ official NowCast</h3>
            <p>EPA defines PM2.5 breakpoints on <strong>24-hour averages</strong>. For real-time reporting, AirNow uses <strong>NowCast</strong>, a weighted average over roughly the last 12 hours that gives more weight to recent hours.</p>
            <p>To give you an AQI color that responds to current conditions, we apply the 2024 EPA concentration-to-AQI formula directly to <strong>current-hour PM2.5</strong> (labeled <em>"US AQI from PM2.5, 2024 EPA"</em>). It is transparent and responsive, <strong>not</strong> an official EPA NowCast value.</p>
            <p>We did not quote Nepal NAAQS numeric limits here because we could not verify them from an official gazette source. Instead we use the published US EPA 2024 table and the WHO 2021 air quality guideline below.</p>
          </div>
        </div>

        <div className="learn-card" style={{ marginTop: 14 }}>
          <h3>Why Open-Meteo’s <code>us_aqi</code> (and the raw <code>predicted_us_aqi</code>) look almost flat</h3>
          <p>
            Earlier versions of this dashboard showed a US AQI line that barely moved while PM2.5 changed a lot. Here is what we found when we checked the raw numbers:
          </p>
          <ul className="plain-list">
            <li><strong>Open-Meteo’s <code>us_aqi</code> behaves like a ~24-hour rolling mean of PM2.5 mapped to AQI</strong> — not a current-hour PM2.5 index and not EPA’s 12-hour weighted NowCast. In a check of 121 hours at Kathmandu, converting <code>us_aqi</code> back to concentration matched the 24-hour PM2.5 mean with MAE ≈ <strong>1.07 µg/m³</strong> and matched within 2 AQI points for 100% of hours.</li>
            <li><strong>A real example from our data (30–31 Dec 2026):</strong> Kathmandu hourly PM2.5 dropped from <strong>102.2 µg/m³</strong> (21:00 UTC Dec 30) to <strong>29.0 µg/m³</strong> (08:00 UTC Dec 31) — a 72% drop. Over those same hours, Open-Meteo’s raw <code>us_aqi</code> stayed around <strong>153–159</strong>, which made the line look nearly flat.</li>
            <li><strong>Why the model’s raw <code>predicted_us_aqi</code> was also flat:</strong> <code>ml/train.py</code> trains a second target <code>us_aqi_next</code> defined as <code>us_aqi.shift(-1)</code>. Because the input <code>us_aqi</code> is already a ~24-hour smoothed index, <code>us_aqi_next</code> barely changes hour to hour. Model selection in <code>ml/train.py</code> picks whichever candidate has the lowest holdout MAE:
              <ul>
                <li>In run <code>de40d889…</code> (27 Dec 2026), <strong>persistence</strong> won on that target (MAE <strong>0.438</strong> vs LightGBM <strong>0.467</strong>, ridge <strong>1.423</strong>) — which is what earlier docs described.</li>
                <li>In the latest run <code>a181a2df…</code> (31 Dec 2026), <strong>LightGBM</strong> won on that target (MAE <strong>0.360</strong> vs persistence <strong>0.444</strong>, ridge <strong>0.950</strong>; <code>selected.us_aqi_next = "lgbm"</code>).</li>
              </ul>
              Either way, a model predicting a near-constant target outputs a nearly constant float (for example <code>predicted_us_aqi = 157.3</code> when <code>predicted_pm25 = 29.5 µg/m³</code>). That is the target’s behavior, not a broken chart.
            </li>
            <li><strong>What we show now:</strong> AQI badges and the AQI chart compute US AQI directly from PM2.5 (measured PM2.5 for the measured curve, forecast PM2.5 for the forecast curve) using the 2024 EPA table above — so the AQI view moves when PM2.5 moves. We still display the raw <code>us_aqi</code> and <code>predicted_us_aqi</code> side-by-side, clearly labeled as Open-Meteo source AQI / smoothed target, so nothing is hidden.</li>
          </ul>
        </div>

        <div className="notice soft">
          <strong>World Health Organization guideline (2021):</strong> WHO recommends keeping 24-hour average PM2.5 at or below{' '}
          <strong>15 µg/m³</strong> (and annual average at or below 5 µg/m³). That is a health-protection guideline, not the same
          thing as the US AQI color scale. Source:{' '}
          <a href="https://www.who.int/publications/i/item/9789240034228" target="_blank" rel="noreferrer">WHO global air quality guidelines (2021)</a>.
        </div>
      </section>

      <section className="card">
        <p className="card-label">Health context · Not medical advice</p>
        <h2>“How many cigarettes is this air like?” — rough cigarette-equivalent context</h2>
        <div className="grid-2">
          <div>
            <p className="muted">
              Researchers Richard and Elizabeth Muller at <strong>Berkeley Earth</strong> proposed a simple rule of thumb (2015 memo,{' '}
              <em>Air Pollution and Cigarette Equivalence</em>): breathing <strong>22 µg/m³ of PM2.5 over a 24-hour day</strong>{' '}
              corresponds to roughly the same population-level health impact as smoking <strong>1 cigarette per day</strong>.
              As a rule of thumb, you divide a <strong>24-hour average PM2.5 in µg/m³</strong> (never the AQI number!) by 22.
            </p>
            <div className="search-row">
              <label htmlFor="cig-pm-input" className="muted"><strong>24h avg PM2.5 (µg/m³):</strong></label>
              <input
                id="cig-pm-input"
                type="number"
                min={0}
                max={1000}
                step={1}
                value={Number.isFinite(cigPm) ? cigPm : ''}
                onChange={(e) => setCigPm(e.target.value === '' ? 0 : Math.max(0, Math.min(1000, Number(e.target.value))))}
                className="search"
                style={{ maxWidth: 140, flex: '0 0 auto' }}
              />
              <strong>
                ≈ {Number.isFinite(cigPm) ? (cigPm / 22).toFixed(2) : '0.00'} cigarette(s)/day equivalent
              </strong>
            </div>
            <p className="muted small">Initial value filled from current Kathmandu model-point PM2.5 (rounded). This box only computes PM2.5 ÷ 22 in your browser — nothing is sent anywhere.</p>
          </div>
          <div className="notice" style={{ marginTop: 0 }}>
            <strong>Read the caveats before quoting this:</strong>
            <ul className="plain-list">
              <li>It compares <strong>population-level long-term mortality risk</strong>, not how much tar, nicotine, or particle mass enters your lungs.</li>
              <li>It assumes a <strong>full 24-hour average</strong>, not a 5-minute peak on a dusty street (multiplying a 1-hour spike as if it lasted all day overstates exposure).</li>
              <li>Cigarette smoke contains many different toxic chemicals from tobacco combustion; outdoor air pollution is a different mixture.</li>
              <li>Unlike smoking, air pollution also reaches babies, non-smokers, and people who never chose to smoke.</li>
            </ul>
            <p className="small">Accessible summary of Berkeley Earth’s 22 µg/m³ rule: <a href="https://www.bbc.com/news/resources/idt-f0dd0cc0-1e47-417c-9b44-802c24e63c28" target="_blank" rel="noreferrer">BBC News interactive on air pollution</a> (cites Berkeley Earth).</p>
          </div>
        </div>
      </section>

      <section className="card">
        <p className="card-label">Nepal context</p>
        <h2>Where pollution comes from in Nepal — and what prevents it</h2>
        <div className="grid-2">
          <div className="learn-card">
            <h3>Main pollution sources</h3>
            <ul className="plain-list">
              <li><strong>Traffic and diesel exhaust:</strong> old diesel buses, trucks, and tempos, congested intersections, and poorly maintained engines release NO₂, CO, and fine soot (PM2.5).</li>
              <li><strong>Brick kilns and construction:</strong> coal/fuel-fired brick kilns in the Terai and valleys emit PM2.5, SO₂, and black carbon; construction, sand, and cement dust add PM10 and PM2.5.</li>
              <li><strong>Road and soil dust:</strong> unpaved roads, potholes, and loose construction spoil kicked up by vehicles.</li>
              <li><strong>Open waste burning:</strong> burning mixed household waste and plastics in streets, wards, or dumpsites produces toxic smoke and fine particles.</li>
              <li><strong>Cooking and heating smoke:</strong> firewood, animal dung, and charcoal burned in poorly ventilated kitchens affects household air (especially women and children near the stove) and outdoor air.</li>
              <li><strong>Geography and weather (why winter is worse):</strong> Kathmandu Valley’s bowl shape and winter <strong>temperature inversions</strong> trap cool polluted air near the ground with little wind mixing. In the Terai, regional haze and agricultural residue burning across the Indo-Gangetic plain add to local pollution.</li>
            </ul>
          </div>
          <div className="learn-card">
            <h3>What actually helps (personal to community)</h3>
            <ul className="plain-list">
              <li><strong>Protect yourself on bad days:</strong> a well-fitting <strong>N95 or KN95</strong> respirator filters fine particles much better than loose surgical or cloth masks. Press the nose clip tight and replace it when dirty, damp, or damaged.</li>
              <li><strong>Time and place your outdoor activity:</strong> move jogging and heavy work away from rush-hour roads, busy intersections, and kiln stacks. On Orange/Red/Purple days, shorten or move workouts indoors.</li>
              <li><strong>Keep home air cleaner:</strong> close windows when outdoor smoke/haze is worst; open them to air out when outdoor air is cleaner. A room air purifier with a <strong>HEPA filter</strong> (sized for the room, run continuously with doors/windows closed) lowers indoor PM2.5. Never run generators or charcoal indoors.</li>
              <li><strong>Clean cooking and heating:</strong> switching from biomass to electric induction or LPG reduces household smoke exposure; where biomass is used, ventilate and use improved stoves with chimneys.</li>
              <li><strong>Do not burn waste or plastics:</strong> separate household waste, compost food scraps where possible, and use proper collection instead of burning.</li>
              <li><strong>Community and policy actions:</strong> maintaining engines and cutting idling, expanding reliable public transport and electric mobility, dust control on unpaved roads and construction sites (covering soil, water sprinkling), cleaner brick-kiln technologies and emission standards, and enforcing anti-burning rules all reduce pollution at the source.</li>
            </ul>
          </div>
        </div>
        <p className="muted small" style={{ marginTop: 10 }}>
          Health effects reference: <a href="https://www.airnow.gov/aqi/aqi-basics" target="_blank" rel="noreferrer">AirNow — AQI Basics</a>{' '}
          and <a href="https://www.airnow.gov/publications/air-quality-and-your-health/partical-pollution-and-your-health" target="_blank" rel="noreferrer">AirNow — Particle Pollution and Your Health</a>.
        </p>
      </section>

      <section className="card">
        <p className="card-label">References</p>
        <h2>Verified source links</h2>
        <ul className="plain-list">
          <li><a href="https://www.epa.gov/system/files/documents/2024-02/pm-naaqs-air-quality-index-fact-sheet.pdf" target="_blank" rel="noreferrer">US EPA (2024) — Final Updates to the AQI for Particulate Matter (fact sheet PDF)</a> — effective May 6, 2024.</li>
          <li><a href="https://aqs.epa.gov/aqsweb/documents/codetables/aqi_breakpoints.html" target="_blank" rel="noreferrer">US EPA Air Quality System — AQI Breakpoints code table</a> — official concentration breakpoints for PM2.5 (24-hour).</li>
          <li><a href="https://www.epa.gov/pm-pollution/particulate-matter-pm-basics" target="_blank" rel="noreferrer">US EPA — Particulate Matter (PM) Basics</a> and <a href="https://www.airnow.gov/aqi/aqi-basics" target="_blank" rel="noreferrer">AirNow — AQI Basics</a>.</li>
          <li><a href="https://www.who.int/publications/i/item/9789240034228" target="_blank" rel="noreferrer">WHO Global Air Quality Guidelines (2021)</a> — 24h PM2.5 guideline of 15 µg/m³.</li>
          <li><a href="https://www.bbc.com/news/resources/idt-f0dd0cc0-1e47-417c-9b44-802c24e63c28" target="_blank" rel="noreferrer">BBC News — Air pollution explained</a> — explains Berkeley Earth’s ~22 µg/m³ (21.6 exact) ≈ 1 cigarette/day rule of thumb.</li>
          <li><a href="https://open-meteo.com/en/docs/air-quality-api" target="_blank" rel="noreferrer">Open-Meteo Air Quality API documentation</a> — gridded model-assimilated air-quality data source.</li>
          <li><a href="https://commons.wikimedia.org/wiki/File:PM2.5_size.jpg" target="_blank" rel="noreferrer">Wikimedia Commons — File:PM2.5 size.jpg</a> — public-domain US EPA size graphic mirrored locally at <code>public/pm25-size.jpg</code>.</li>
        </ul>
      </section>
    </main>
  );
}
