/**
 * Ten wrong current passwords, then the account waits out the fifteen minutes.
 *
 * Changing a password asks for the current one, so the route answers whether a guess is right.
 * Logging in, setting a first password and confirming a password each had this limit
 * (src/app.js); the two routes that change one had only the 200 requests a minute every API
 * call shares. Both use this one instance, so a wrong answer on either counts on both.
 *
 * Counted per account, not per address: these routes know who is asking, colleagues in one
 * office share an address, and the account is what is being guessed at. It therefore has to sit
 * on the route, after auth, rather than in src/app.js in front of it.
 *
 * Only a wrong current password counts. A change that went through does not, and neither does a
 * new password that was refused for being too short.
 */
import rateLimit from 'express-rate-limit';

// The same setting the login limiter reads, so a test server raises all of them at once.
const configured = Number.parseInt(process.env.AUTH_RATE_LIMIT_MAX ?? '', 10);

export const passwordCheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number.isInteger(configured) && configured > 0 ? configured : 10,
  keyGenerator: (req) => `user:${req.user.id}`,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.locals.wrongCurrentPassword !== true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: '密碼輸入錯誤太多次，請 15 分鐘後再試' },
});

/**
 * The answer to a wrong current password, and what makes it count. One function, so a route
 * cannot give the answer and forget the count.
 *
 * 400, not 401: the console reads 401 as "your login ended" and throws the session away, for
 * what is only a typing mistake (v1.20.1, v1.31.1).
 */
export function wrongCurrentPassword(res) {
  res.locals.wrongCurrentPassword = true;
  return res.status(400).json({ error: '舊密碼錯誤' });
}
