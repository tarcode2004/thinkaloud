// API server: REST API under /api, probe bundle, and (in production) the built SPA.
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import './db.ts';
import { config } from './lib/config.ts';
import { paths } from './lib/paths.ts';
import { loadUser } from './lib/auth.ts';
import { errorMiddleware } from './lib/http.ts';
import { corsMiddleware, rateLimit, sameOriginGuard } from './lib/guards.ts';
import { authRouter } from './routes/auth.ts';
import { studiesRouter } from './routes/studies.ts';
import { participantRouter } from './routes/participant.ts';
import { aiRouter } from './routes/ai.ts';
import { moderatorRouter } from './routes/moderator.ts';
import { consentRouter } from './routes/consent.ts';
import { buildsRouter } from './builds/routes.ts';
import { analyticsRouter } from './analytics/routes.ts';
import { billingRouter, stripeWebhookHandler } from './billing/routes.ts';

/** The API + SPA Express app (no listening; see index.ts). */
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy); // never `true`: the client-supplied X-Forwarded-For would decide req.ip
  app.use(cookieParser());
  app.use('/api', corsMiddleware); // cross-origin front end (CORS_ORIGINS / PUBLIC_URL); no-op same-origin
  // Stripe webhook: needs the exact raw body for signature verification, so it is mounted before
  // the JSON parser, and before the CSRF origin guard (Stripe is not a browser; the signature is the auth).
  app.post('/api/billing/webhook', express.raw({ type: '*/*', limit: '1mb' }), stripeWebhookHandler);
  // Only the participant API carries large JSON (rrweb chunks, event batches). Everything else is small,
  // and parsing happens before authentication, so the rest of the API gets a much lower cap.
  // Cross-origin pagehide beacons are sent as text/plain (a CORS-safelisted type) but carry JSON.
  app.use('/api/p', express.json({ type: ['application/json', 'text/plain'], limit: '25mb' }));
  app.use(express.json({ limit: '2mb' }));
  app.use(loadUser);
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff'); // API responses are never meant to be sniffed into HTML
    next();
  });

  app.get('/api/health', (_req, res) => res.json({ ok: true, appHostUrl: config.appHostUrl, realtimeUrl: config.realtimePublicUrl, ai: Boolean(config.openaiKey) }));
  app.use('/api', sameOriginGuard);
  app.use(['/api/auth/login', '/api/auth/signup', '/api/auth/google'], rateLimit({ windowMs: 10 * 60_000, max: Number(process.env.AUTH_RATE_LIMIT || (config.isProd ? 30 : 1000)) }));
  app.use('/api/auth', authRouter);
  // Session starts are public (anyone with a link): cap them per IP so a script cannot flood a study
  // with sessions, each of which may mint voice tokens. Generous enough for a classroom behind one NAT.
  const sessionStarts = rateLimit({ windowMs: 10 * 60_000, max: Number(process.env.SESSION_RATE_LIMIT || (config.isProd ? 300 : 100_000)), message: 'Too many sessions were started from this network. Try again in a few minutes.' });
  app.post('/api/p/links/:token/sessions', sessionStarts);
  app.use('/api/p', participantRouter); // public participant API (session-secret auth)
  app.use('/api/m', moderatorRouter); // moderator console (the study's moderator link is the credential)
  // AI endpoints spend the server's model budget: cap them per signed-in user (sign-up is open).
  const aiCalls = rateLimit({ windowMs: 60 * 60_000, max: Number(process.env.AI_RATE_LIMIT || (config.isProd ? 120 : 100_000)), key: (req) => req.user?.id, message: 'You have used the AI helpers a lot in the last hour. Try again later.' });
  app.use('/api/ai', aiCalls);
  app.post(/^\/api\/studies\/[^/]+\/consent\/(check|rewrite)$/, aiCalls);
  app.post(/^\/api\/studies\/[^/]+\/synthesis$/, aiCalls);
  app.use('/api/ai', aiRouter);
  app.use('/api/billing', billingRouter); // SaaS billing (inert unless STRIPE_SECRET_KEY is set)
  app.use('/api', consentRouter);
  app.use('/api', studiesRouter);
  app.use('/api', buildsRouter);
  app.use('/api', analyticsRouter);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Unknown API route' }));

  // Probe bundle (also served by the app host, here for external-URL snippet installs).
  app.get('/probe.js', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(paths.probeBundle);
  });

  // Production: serve the built SPA.
  if (fs.existsSync(paths.webDist)) {
    app.use(express.static(paths.webDist, { index: false, maxAge: '1h' }));
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(paths.webDist, 'index.html')));
  }

  app.use(errorMiddleware);
  return app;
}
