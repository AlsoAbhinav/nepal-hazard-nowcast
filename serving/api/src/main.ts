import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

interface RateBucket { count: number; resetAt: number; }

function parseAllowedOrigins(): string[] {
  const raw = process.env.CORS_ORIGINS ?? '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // API is served same-origin behind nginx in Docker. CORS stays off unless
  // CORS_ORIGINS is explicitly set (comma-separated).
  const allowed = parseAllowedOrigins();
  app.enableCors({
    origin: allowed.length > 0 ? allowed : false,
    methods: ['GET', 'HEAD', 'OPTIONS'],
    credentials: false,
    maxAge: 600,
  });

  const http = app.getHttpAdapter().getInstance();
  http.disable('x-powered-by');
  if (process.env.TRUST_PROXY === '1') http.set('trust proxy', 1);

  // Lightweight per-IP rate limiting to protect Postgres and PDF generation.
  // Limits: 180 requests/min per IP globally; PDF generation 10/min per IP.
  const general = new Map<string, RateBucket>();
  const pdf = new Map<string, RateBucket>();
  const prune = (m: Map<string, RateBucket>, now: number) => {
    if (m.size < 5000) return;
    for (const [k, v] of m) if (v.resetAt <= now) m.delete(k);
  };
  setInterval(() => {
    const now = Date.now();
    prune(general, now);
    prune(pdf, now);
  }, 60000).unref();

  const makeLimiter = (store: Map<string, RateBucket>, limit: number, windowMs: number) =>
    (req: { ip?: string; socket?: { remoteAddress?: string } }, res: { setHeader: (k: string, v: string) => void; status: (c: number) => { json: (b: unknown) => void } }, next: () => void) => {
      const now = Date.now();
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const cur = store.get(ip);
      if (!cur || cur.resetAt <= now) {
        store.set(ip, { count: 1, resetAt: now + windowMs });
        next();
        return;
      }
      cur.count += 1;
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, limit - cur.count)));
      if (cur.count > limit) {
        res.setHeader('Retry-After', String(Math.ceil((cur.resetAt - now) / 1000)));
        res.status(429).json({ statusCode: 429, message: 'Too many requests. Please try again shortly.' });
        return;
      }
      next();
    };

  // Security headers run BEFORE rate limiters so 429/405 responses carry them too.
  // (nginx hides these six upstream security headers via proxy_hide_header and
  // emits its own canonical set; Cache-Control passes through from Nest only.)
  http.use((_req: unknown, res: { setHeader: (k: string, v: string) => void }, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  http.use('/api/', makeLimiter(general, 180, 60000));
  http.use('/api/brief.pdf', makeLimiter(pdf, 10, 60000));

  app.use('/api', (req: { method: string }, res: { status: (c: number) => { json: (b: unknown) => void } }, next: () => void) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      res.status(405).json({ statusCode: 405, message: 'Method not allowed. This API is read-only.' });
      return;
    }
    next();
  });

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  console.log(`[nepal-safety-watch-api] listening on http://localhost:${port}`);
}

void bootstrap();
