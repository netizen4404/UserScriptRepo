import express from 'express';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auth } from './auth.js';
import { openDb } from './db.js';
import { falClient } from './fal.js';
import { hfClient } from './hf.js';
import { jobRunner } from './jobs.js';
import { MODES, visionCatalog } from './read.js';
import { BadRequest, HF_SHAPE, MODELS, STYLES } from './models.js';

export function createApp({
  password, dataDir, falKey, hfToken, trustProxy = false,
  queueUrl = 'https://queue.fal.run', apiUrl = 'https://api.fal.ai', pollMs = 1500, hfFetch, catalogFetch,
}) {
  if (!password || password.length < 12) throw new Error('Set APP_PASSWORD to at least 12 characters.');
  const root = resolve(dataDir);
  const db = openDb(root);
  const keys = { fal: !!falKey, hf: !!hfToken };
  const hf = hfClient({ token: hfToken, fetch: hfFetch });
  const vision = visionCatalog(catalogFetch ?? hfFetch);
  const jobs = jobRunner({
    db, dataDir: root, hf, vision, keys, allowHttp: queueUrl.startsWith('http:'),
    fal: falClient({ key: falKey, queueUrl, apiUrl, pollMs }),
  });
  const guard = auth(db, password);
  const app = express();
  if (trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow',
    });
    // Other sites can't set this header, so they can't act through your session.
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.get('X-Studio') !== '1')
      return res.status(403).json({ error: 'Blocked.' });
    next();
  });
  app.use(express.json({ limit: '64kb' }));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.post('/api/login', guard.login);
  app.post('/api/logout', guard.logout);
  app.use(['/api', '/media'], guard.required, (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const present = row => {
    const settings = JSON.parse(row.settings);
    return {
      id: row.id, tool: row.tool, output: row.output, upload: row.upload_id, created: row.created, source: row.source, model: row.model, modelName: row.model_name,
      status: row.status, note: row.note, settings,
      usd: db.prepare('SELECT usd FROM spend WHERE job_id = ?').get(row.id)?.usd ?? 0,
      assets: db.prepare('SELECT id, seed, favorite FROM assets WHERE job_id = ? ORDER BY created, rowid').all(row.id),
    };
  };

  app.get('/api/state', (req, res) => res.json({
    keys, budget: jobs.budget(), hfImageCost: db.setting('hf_image_cost', 0.1),
    models: MODELS.map(({ price, safety, ...m }) => m), hfShape: HF_SHAPE, modes: MODES.map(({ id, label }) => ({ id, label })),
    styles: [...STYLES.map(([name, text]) => ({ name, text })), ...db.prepare('SELECT id, name, text FROM styles ORDER BY name').all()],
    prompts: db.prepare('SELECT id, text FROM prompts ORDER BY created DESC').all(),
  }));
  app.get('/api/hf/models', async (req, res) => res.json(
    await hf.search(String(req.query.q ?? '').slice(0, 100), String(req.query.cursor ?? '').slice(0, 2000))));

  app.get('/api/read/models', async (req, res) => res.json(await vision.all()));
  app.post('/api/uploads', express.raw({ type: () => true, limit: '12mb' }), async (req, res) =>
    res.json({ id: await jobs.addUpload(req.body) }));

  app.post('/api/quote', async (req, res) => {
    const { usd, basis } = await jobs.plan(req.body);
    res.json({ usd, basis, budget: jobs.budget() });
  });
  app.post('/api/jobs', async (req, res) => {
    const id = await jobs.start(req.body);
    res.status(202).json(present(db.prepare('SELECT * FROM jobs WHERE id = ?').get(id)));
  });
  app.get('/api/jobs', (req, res) => {
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    const only = req.query.favorites ? 'AND EXISTS (SELECT 1 FROM assets a WHERE a.job_id = jobs.id AND a.favorite = 1)' : '';
    const pics = req.query.pictures ? 'AND EXISTS (SELECT 1 FROM assets a WHERE a.job_id = jobs.id)' : '';
    const rows = db.prepare(`SELECT * FROM jobs WHERE created < ? ${only} ${pics} ORDER BY created DESC LIMIT 20`).all(before);
    res.json({ jobs: rows.map(present), more: rows.length === 20 });
  });
  app.get('/api/jobs/:id', (req, res) => {
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
    if (!row) throw new BadRequest('Not found.', 404);
    res.json({ job: present(row), budget: jobs.budget() });
  });
  app.delete('/api/jobs/:id', async (req, res) => { await jobs.remove(req.params.id); res.json({ ok: true }); });

  app.put('/api/assets/:id/favorite', (req, res) => {
    db.prepare('UPDATE assets SET favorite = ? WHERE id = ?').run(req.body?.on ? 1 : 0, req.params.id);
    res.json({ ok: true });
  });
  app.get('/media/:id', (req, res) => {
    const a = db.prepare('SELECT file, mime FROM assets WHERE id = ? UNION ALL SELECT file, mime FROM uploads WHERE id = ?').get(req.params.id, req.params.id);
    if (!a) throw new BadRequest('Not found.', 404);
    res.set('Cache-Control', 'private, max-age=3600').type(a.mime);
    if (req.query.download) res.attachment(`studio-${a.file}`);
    res.sendFile(a.file, { root: join(root, 'media'), cacheControl: false });
  });

  const words = (v, max, label) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s || s.length > max) throw new BadRequest(`${label} must be 1 to ${max} characters.`);
    return s;
  };
  app.post('/api/prompts', (req, res) => {
    db.prepare('INSERT INTO prompts (text, created) VALUES (?, ?)').run(words(req.body?.text, 5000, 'Prompt'), Date.now());
    res.json({ ok: true });
  });
  app.delete('/api/prompts/:id', (req, res) => { db.prepare('DELETE FROM prompts WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
  app.post('/api/styles', (req, res) => {
    db.prepare('INSERT INTO styles (name, text) VALUES (?, ?)').run(words(req.body?.name, 40, 'Name'), words(req.body?.text, 500, 'Description'));
    res.json({ ok: true });
  });
  app.delete('/api/styles/:id', (req, res) => { db.prepare('DELETE FROM styles WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
  app.put('/api/settings', (req, res) => {
    const amount = (v, max, label) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > max) throw new BadRequest(`${label} must be from 0 to ${max}.`);
      return v;
    };
    const limit = amount(req.body?.limit, 10000, 'Monthly limit');
    const cost = amount(req.body?.hfImageCost, 100, 'Hugging Face cost');
    db.saveSetting('monthly_limit', limit);
    db.saveSetting('hf_image_cost', cost);
    res.json({ ok: true });
  });

  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status ?? 500;
    if (status >= 500 && !(err instanceof BadRequest)) console.error(err);
    res.status(status).json({ error: err instanceof BadRequest ? err.message : status < 500 ? 'Bad request.' : 'Something went wrong in the app.' });
  });

  jobs.resume();
  return { app, db };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const e = process.env;
  try {
    const { app } = createApp({
      password: e.APP_PASSWORD, dataDir: e.DATA_DIR || './data',
      falKey: e.FAL_KEY, hfToken: e.HF_TOKEN, trustProxy: e.TRUST_PROXY === '1',
    });
    const port = Number(e.PORT) || 3000;
    app.listen(port, err => {
      if (err) throw err;
      console.log(`Studio is running on http://localhost:${port}`);
    });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
