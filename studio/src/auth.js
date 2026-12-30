import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const COOKIE = 'studio_session';
const DAYS_30 = 30 * 24 * 3600 * 1000;
const WINDOW = 15 * 60 * 1000;
const MAX_PER_IP = 5;
const MAX_TOTAL = 50;

export function auth(db, password) {
  const sha = v => createHash('sha256').update(v).digest();
  // Keyed with the password, so changing it invalidates every session.
  const hash = token => createHmac('sha256', password).update(token).digest('hex');
  let failures = [];

  const tokenOf = req => (req.headers.cookie ?? '').split(/;\s*/)
    .find(c => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const signedIn = req => {
    const token = tokenOf(req);
    return !!token && !!db.prepare('SELECT 1 FROM sessions WHERE hash = ? AND expires > ?').get(hash(token), Date.now());
  };
  const cookie = req => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' });

  return {
    signedIn,
    login(req, res) {
      const now = Date.now();
      failures = failures.filter(f => now - f.at < WINDOW);
      if (failures.length >= MAX_TOTAL || failures.filter(f => f.ip === req.ip).length >= MAX_PER_IP)
        return res.status(429).json({ error: 'Too many wrong passwords. Try again in 15 minutes.' });
      if (!timingSafeEqual(sha(String(req.body?.password ?? '')), sha(password))) {
        failures.push({ ip: req.ip, at: now });
        return res.status(401).json({ error: 'Wrong password.' });
      }
      const token = randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM sessions WHERE expires <= ?').run(now);
      db.prepare('INSERT INTO sessions VALUES (?, ?)').run(hash(token), now + DAYS_30);
      res.cookie(COOKIE, token, { ...cookie(req), maxAge: DAYS_30 }).json({ ok: true });
    },
    logout(req, res) {
      const token = tokenOf(req);
      if (token) db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash(token));
      res.clearCookie(COOKIE, cookie(req)).json({ ok: true });
    },
    required(req, res, next) {
      if (signedIn(req)) return next();
      res.status(401).json({ error: 'Please sign in.' });
    },
  };
}
