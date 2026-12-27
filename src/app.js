import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import logger from './utils/logger.js';
import { CONTENT_SECURITY_POLICY } from './utils/content-security-policy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();

// v1.19.12: trust the reverse proxy's (nginx / caddy) X-Forwarded-For header
// Without this, express-rate-limit counts by socket IP, treats all requests as the
// same client, and false-positives.
// "1" means trust only the nearest 1 proxy layer (example.com's nginx). Multi-layer CDN
// environments need adjusting.
// Addresses the ERR_ERL_UNEXPECTED_X_FORWARDED_FOR warning in the v1.19.11 prod container log
app.set('trust proxy', 1);

// security and basic middleware
// v1.31.2: on. See src/utils/content-security-policy.js.
app.use(helmet({ contentSecurityPolicy: CONTENT_SECURITY_POLICY }));
// CORS: only allow the origin specified by the CORS_ORIGIN env var; if unset, block cross-origin
app.use(cors({ origin: process.env.CORS_ORIGIN || false }));
// JSON body limit 10MB to fit a scanner 500-event batch (a single event can be ~2KB)
app.use(express.json({ limit: '10mb' }));

// Rate limiting
//
// v1.26.58: the API ceiling is configurable because the end-to-end suite drives
// one browser through every page of the console in under a minute and crosses
// 200 requests somewhere around the thirtieth spec — which shows up as an
// unrelated-looking login failure in whichever spec happens to be running then.
// Absent or unparseable leaves the shipped default exactly where it was, so no
// deployment changes behaviour by upgrading.
const apiRateLimitMax = Number.parseInt(process.env.API_RATE_LIMIT_MAX ?? '', 10);
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number.isInteger(apiRateLimitMax) && apiRateLimitMax > 0 ? apiRateLimitMax : 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '請求太頻繁，請稍後再試' },
});
// v1.26.60: configurable for the same reason as the API ceiling above. The end-to-end
// suite logs in on nearly every spec, well past ten in fifteen minutes, and until now it
// never hit this because the console's own login was not behind it — see below.
const authRateLimitMax = Number.parseInt(process.env.AUTH_RATE_LIMIT_MAX ?? '', 10);
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number.isInteger(authRateLimitMax) && authRateLimitMax > 0 ? authRateLimitMax : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '登入嘗試太頻繁，請 15 分鐘後再試' },
});
// v1.26.60: the console's login gains the brute-force limiter, and /api/admin/login is
// deleted. Those are the same change seen from two sides. The retired console's login was
// behind this limiter from the beginning; the console that replaced it never was, so
// every login moved to an unthrottled endpoint and nobody noticed — `/api` alone allows
// 200 a minute, which is a throughput ceiling, not a password-guessing one.
app.use('/api/me/login', authLimiter);
// v1.26.63: same limiter, same reason — /api/me/first-password verifies a password and is
// unauthenticated by necessity, because login now refuses to issue a key while the
// account is still on the temporary one.
app.use('/api/me/first-password', authLimiter);
// A password check like login, so the same budget of 10 per 15 minutes, but only wrong
// passwords count: a team re-confirming all morning from one office IP must not lock
// itself out of logging in.
app.use('/api/me/confirm-password', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number.isInteger(authRateLimitMax) && authRateLimitMax > 0 ? authRateLimitMax : 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '密碼輸入錯誤太多次，請 15 分鐘後再試' },
}));
app.use('/api/admin/setup', authLimiter);
// v1.19.8 code-review I-1: align with /api/admin/setup to avoid being hit by mistake
// (during first_run this won't block a user's trial-and-error, because the limit is
// 10 times per 15 minutes, enough to try password formats; once an admin exists the
// endpoint auto-returns 403, and the rate limit is just a backstop against stray hits)
app.use('/api/setup/init', authLimiter);
// Zero-touch install: the three public scripts, the release archive and the first-load query.
// Mounted ahead of apiLimiter so that downloading the archive does not count against the
// 200 requests a minute of /api; these paths carry their own, lower ceiling instead.
const installLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '請求太頻繁，請稍後再試' },
  // first-load has its own per-account limit below: an office where several colleagues install
  // at once shares one address, and each install's watcher asks four times a minute.
  skip: (req) => req.originalUrl.startsWith('/api/install/first-load'),
});
app.use(['/install.sh', '/install.ps1', '/install-manual.md', '/api/install'], installLimiter);
const firstLoadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  // The key is the account's own key (the route requires it), so colleagues behind one
  // address do not share a budget. A request without one is refused by auth anyway.
  keyGenerator: (req) => req.headers.authorization || 'no-key',
  message: { error: '請求太頻繁，請稍後再試' },
});
// A ceiling per address as well, high enough for a busy office, so made-up keys cannot buy a
// fresh budget (and an auth lookup) on every request.
const firstLoadAddressLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '請求太頻繁，請稍後再試' },
});
app.use('/api/install/first-load', firstLoadAddressLimiter, firstLoadLimiter);
app.use(createInstallRouter({
  query, auth, logger,
  nodeArchive: createNodeArchiveService({
    fetch: globalThis.fetch,
    cacheDir: process.env.INSTALL_CACHE_DIR || join(tmpdir(), 'ownmind-install'),
    now: Date.now,
    logger,
  }),
}));
app.use('/api', apiLimiter);

// v1.19.8: first-run redirect middleware
// users table empty → /admin/* auto-redirects to /setup (first-install guide)
// users table non-empty → /setup auto-redirects to /admin/login (avoid users wandering into the closed wizard)
// must be mounted before the /admin static handler to intercept GET /admin/login
import { firstRunRedirect } from './middleware/first-run-redirect.js';
app.use(firstRunRedirect);

// v1.26.46: the legacy /admin console was served, or retired, by manifest.
// v1.26.59 retired it; v1.26.60 removed the branch that served it. Everything under
// /admin now 301s to the console, relatively, so the /ownmind reverse-proxy prefix
// survives. See src/middleware/legacy-admin-mount.js.
import { installLegacyAdminMount } from './middleware/legacy-admin-mount.js';
installLegacyAdminMount(app);

// v1.20: the new unified backend (coexists with the old /admin and /me; a single entry with three-role routing)
// SPA fallback uses middleware (Express 5's path-to-regexp no longer accepts the old /dashboard/* wildcard)
// Flow: express.static tries to find the file first; only on miss does the fallback return index.html for react-router to take over
import { createSpaShellHandler } from './utils/spa-shell.js';
import { relativeRedirectTarget } from './utils/relative-redirect.js';
import { redirectBareMountPath } from './middleware/bare-mount-redirect.js';
// v1.26.44: the fallback rewrites the shell's <base href> for the requested depth.
// Serving the shell verbatim made every route deeper than one segment render blank,
// because a relative base resolves against the document's own address and the asset
// requests then 404ed. See src/utils/spa-shell.js.
// v1.26.57: must come BEFORE the static mount. express.static's built-in redirect
// answers a bare `/dashboard` with an absolute `Location: /dashboard/`, which drops the
// /ownmind prefix nginx strips and lands the browser on an unrelated site. See
// src/middleware/bare-mount-redirect.js.
redirectBareMountPath(app, '/dashboard');
app.use('/dashboard', express.static(join(__dirname, 'public', 'dashboard')));
app.use('/dashboard', createSpaShellHandler(
  join(__dirname, 'public', 'dashboard', 'index.html')));

// v1.19.8: setup wizard static page (serves src/public/setup.html)
// serves setup.html directly under the / path, no separate folder needed
app.get('/setup', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'setup.html'));
});
// v1.31.2: the wizard's script, out of the page so the content security policy allows it.
// Both addresses: the wizard is also served at /setup/, where a relative src resolves here.
app.get(['/setup.js', '/setup/setup.js'], (req, res) => {
  res.type('application/javascript; charset=utf-8');
  res.sendFile(join(__dirname, 'public', 'setup.js'));
});

// v1.26.48: /me is retired. Everything under it 301s to the console usage page.
// The legacy static UI moved to legacy/me-v1.19/ and is no longer served.
// See openspec/changes/archive/v1.26.48-flip-root-retire-me/spec.md Requirement 2.
//
// `app.use('/me', ...)` catches `/me`, `/me/`, and every path below. The number of
// `../` steps to climb back to the root depends on the request depth, so the
// Location is computed per-request by relativeRedirectTarget — the same helper the
// legacy-admin-mount uses for the analogous /admin retirement.
app.use('/me', (req, res) => {
  // v1.32.6: the console's first screen is 總覽 now, not the usage page.
  res.redirect(301, relativeRedirectTarget(req.originalUrl, 'dashboard/home'));
});

// request logging
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info(`${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms`);
  });
  next();
});

// mount routes
import memoryRoutes from './routes/memory.js';
import { createMemoryConsolidationRouter } from './routes/memory-consolidation.js';
import sessionRoutes from './routes/session.js';
import { createSessionLessonsRouter } from './routes/session-lessons.js';
import { createActivityTouchRouter } from './routes/activity-touch.js';
import { createTasksRouter } from './routes/tasks.js';
import { createReleaseRouter } from './routes/release.js';
import { createPublicCheckRouter } from './routes/public-check.js';
import { createInstallRouter } from './routes/install.js'; // zero-touch install
import { createNodeArchiveService } from './services/node-archive.js';
import handoffRoutes from './routes/handoff.js';
import adminRoutes from './routes/admin.js';
import secretRoutes from './routes/secret.js';
import exportRoutes from './routes/export.js';
import activityRoutes from './routes/activity.js';
import usageRoutes from './routes/usage/index.js';
import broadcastRoutes from './routes/broadcast.js';
import adminWorkLogRoutes from './routes/admin-work-log.js';
import adminIronRuleUpgradeRoutes from './routes/admin-iron-rule-upgrade.js';
import meRoutes from './routes/me.js';
import { createNarrativeRouter } from './routes/me-narrative.js';
import { createOverviewRouter } from './routes/me-overview.js';
import { createDebugRouter } from './routes/debug.js';
import setupRoutes from './routes/setup.js';
import adminPasswordResetRoutes from './routes/admin-password-reset.js';
import adminApiKeyRoutes from './routes/admin-api-key.js';
import accountStatusRoutes from './routes/admin-account-status.js';
import confirmPasswordRoutes from './routes/me-confirm-password.js';
import apiKeyRotateRoutes from './routes/api-key-rotate.js';
import bugReportsRoutes from './routes/bug-reports.js';
import { createVersionRouter } from './routes/version.js';
import { createChangelogRouter } from './routes/changelog.js';
import complianceRoutes from './routes/compliance.js';
import { query } from './utils/db.js';
import { decrypt } from './utils/crypto.js';
import auth from './middleware/auth.js';
import adminAuth from './middleware/adminAuth.js';
import { errorResponse } from './utils/error-response.js';

// v1.19.8: setup wizard API endpoints (public, no auth needed)
// must be mounted before /api/admin to avoid /api/admin swallowing them
app.use('/api/setup', setupRoutes);

// v1.19.9: admin emergency reset of another user's password (must be mounted before /api/admin)
// the path is /api/admin/users/:id/reset-password
app.use('/api/admin/users', adminPasswordResetRoutes);

// One user's full API key, for yourself or someone below you (the list carries only a
// prefix). Mounted before /api/admin for the same reason as the reset above.
app.use('/api/admin/users', adminApiKeyRoutes);

// Turn an account off or back on without deleting it. Mounted before /api/admin for the
// same reason as the two above.
app.use('/api/admin/users', accountStatusRoutes);

// Re-type the password instead of logging in again. Ahead of the me router, whose
// router-level auth would otherwise answer first.
app.use('/api/me/confirm-password', confirmPasswordRoutes);

// Replace an API key: /api/me/rotate-key (your own) and /api/admin/users/:id/rotate-key
// (someone below you). Ahead of the admin and me routers, whose router-level auth would
// otherwise answer first.
app.use('/api', apiKeyRotateRoutes);

// v1.33.0: before /api/memory, so /api/memory/consolidation/* is answered here and never
// arrives at the memory router as an id.
app.use('/api/memory/consolidation', createMemoryConsolidationRouter({ query, auth, logger }));
app.use('/api/memory', memoryRoutes);
app.use('/api/compliance', complianceRoutes);
// v1.31.0: before /api/session, so /api/session/lessons is answered here and never
// falls into the session router's own paths.
app.use('/api/session/lessons', createSessionLessonsRouter({ query, auth, logger }));
app.use('/api/session', sessionRoutes);
app.use('/api/handoff', handoffRoutes);
// sub-paths must be mounted before /api/admin, otherwise adminRoutes swallows them
app.use('/api/admin/work-log', adminWorkLogRoutes);
app.use('/api/admin/iron-rules', adminIronRuleUpgradeRoutes);  // v1.18.0 upgrade assistant
app.use('/api/admin', adminRoutes);
app.use('/api/secret', secretRoutes);
app.use('/api/export', exportRoutes);
// v1.31.2: before /api/activity, so /api/activity/touch is answered here.
app.use('/api/activity/touch', createActivityTouchRouter({ query, auth, adminAuth, logger }));
app.use('/api/activity', activityRoutes);
app.use('/api/tasks', createTasksRouter({ query, auth, logger })); // v1.31.3
app.use('/api/release', createReleaseRouter({ query, auth, logger })); // v1.31.5
// v1.33.26: what may not go into the public repository, as salted digests, for whoever pushes there.
app.use('/api/public-check', createPublicCheckRouter({
  query, auth, decrypt, logger, canonicalUrl: () => process.env.CANONICAL_URL,
}));
app.use('/api/usage', usageRoutes);
app.use('/api/broadcast', broadcastRoutes);
// sub-paths must be mounted before /api/me, otherwise meRoutes receives the request first and 404s
app.use('/api/me/narrative', createNarrativeRouter({ query, auth }));
// v1.32.2: 總覽 — composes the numbers the console already has into one request.
app.use('/api/me/overview', createOverviewRouter({ query, auth }));
app.use('/api/me', meRoutes);
app.use('/api/bug-reports', bugReportsRoutes);
app.use('/api/debug', createDebugRouter({ query, auth }));
app.use('/api/version', createVersionRouter({ auth }));
app.use('/api/changelog', createChangelogRouter({ auth }));

// v1.26.48: root points at the console. Relative Location so the same emitted
// value serves both a plain `/` deployment and the /ownmind reverse-proxy setup.
// firstRunRedirect (mounted earlier) intercepts this route when the users table
// is empty and sends the visitor to the setup wizard instead.
// See openspec/changes/archive/v1.26.48-flip-root-retire-me/spec.md Requirement 1.
app.get('/', (req, res) => {
  res.redirect(relativeRedirectTarget(req.originalUrl, 'dashboard/'));
});

// health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Public bootstrap scripts — served without auth so fresh machines can
// `curl -fsSL https://example.com/ownmind/bootstrap.sh | bash` before they
// have an API key. See docs/superpowers/plans/2026-04-23-universal-bootstrap.md.
//
// Read once at boot instead of per-request sendFile: (a) avoids needing the
// `dotfiles: 'allow'` option when tests run inside hidden worktree paths;
// (b) served content is guaranteed to match the deployed commit (no hot-reload
// drift); (c) zero disk I/O per request.
import { readFileSync } from 'fs';
// v1.17.10 reporter Bob: bootstrap.ps1 keeps a UTF-8 BOM on disk to support `powershell -File`
// (PS 5.1 needs the BOM to read Chinese correctly), but the `iwr | iex` path treats the leading U+FEFF as a cmdlet
// call and emits a warning. On serve, strip the leading BOM so iex runs quietly.
function stripBom(s) {
  return s.length > 0 && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
const bootstrapSh = stripBom(readFileSync(join(__dirname, '..', 'scripts', 'bootstrap.sh'), 'utf8'));
const bootstrapPs1 = stripBom(readFileSync(join(__dirname, '..', 'scripts', 'bootstrap.ps1'), 'utf8'));
app.get('/bootstrap.sh', (req, res) => {
  res.type('text/x-shellscript; charset=utf-8').send(bootstrapSh);
});
app.get('/bootstrap.ps1', (req, res) => {
  res.type('text/plain; charset=utf-8').send(bootstrapPs1);
});

// error-handling middleware
app.use((err, req, res, next) => {
  logger.error('Uncaught error', { error: err.message, stack: err.stack });
  const { status, body } = errorResponse(err);
  res.status(status).json(body);
});

export default app;
