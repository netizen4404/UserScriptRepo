import { randomInt, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequest, HF_SHAPE, MODELS, costPerImage, dimensions, falRequests, fullPrompt, normalize } from './models.js';
import { ProviderError } from './fal.js';
import { sizeParameters } from './hf.js';
import { FAL_VISION, instruction, readEstimate, readSettings, replyLimit, tokenCost } from './read.js';

const MAX_BYTES = 80 * 1024 * 1024;

// Trust the bytes, not the provider's content type.
export function imageType(b) {
  if (b.length > 12) {
    if (b.readUInt32BE(0) === 0x89504e47) return ['png', 'image/png'];
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return ['jpg', 'image/jpeg'];
    if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return ['webp', 'image/webp'];
  }
  return null;
}

export const month = () => new Date().toISOString().slice(0, 7);

export function jobRunner({ db, dataDir, fal, hf, vision, keys, allowHttp }) {
  const budget = () => ({
    month: month(),
    spent: db.prepare('SELECT COALESCE(SUM(usd), 0) AS t FROM spend WHERE month = ?').get(month()).t,
    limit: db.setting('monthly_limit', 20),
  });

  // Each tool's plan says what a run costs and builds its API calls.
  async function plan(body) {
    if (body?.tool === 'photo-to-text') return planRead(body);
    const p = await planPhoto(body);
    return {
      ...p, tool: 'text-to-photo',
      check: () => { if (!p.settings.prompt) throw new BadRequest('Write a prompt first.'); },
      finish: () => {
        const settings = { ...p.settings, seed: p.settings.seed ?? randomInt(2147483000) };
        const requests = p.source === 'fal' ? falRequests(p.shape, settings) : hfPhotoRequests(p, settings);
        for (const r of requests) r.usd = p.usd * r.count / settings.count;
        return { settings, requests };
      },
    };
  }

  async function planRead(body) {
    const source = body.source === 'hf' ? 'hf' : 'fal';
    const settings = readSettings(body);
    const model = await vision.find(source, body.model);
    const usd = readEstimate(settings, model);
    return {
      tool: 'photo-to-text', source, model: model.id, name: model.name, settings, usd, basis: 'most',
      uploadId: String(body.upload ?? ''),
      async check() {
        if (settings.mode === 'question' && !settings.question) throw new BadRequest('Type your question first.');
        if (!db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(this.uploadId)) throw new BadRequest('Add a photo first.');
        if (source === 'hf') await hf.assertAllowed(model.id);
      },
      finish: () => ({ settings, requests: [{
        usd, rate: { input: model.input, output: model.output },
        input: { model: model.id, provider: model.provider, effort: model.effort, prompt: instruction(settings), maxTokens: replyLimit(settings, model) },
      }] }),
    };
  }

  function hfPhotoRequests(p, settings) {
    const dims = dimensions(settings.aspect, HF_SHAPE.resolutions[settings.resolution]);
    return Array.from({ length: settings.count }, (_, i) => {
      const parameters = { ...sizeParameters(settings.provider, settings.aspect, dims), seed: settings.seed + i };
      if (settings.guidance !== undefined) parameters.guidance_scale = settings.guidance;
      if (settings.negative) parameters.negative_prompt = settings.negative;
      return { count: 1, input: { model: p.model, provider: settings.provider, prompt: fullPrompt(settings), parameters } };
    });
  }

  async function planPhoto(body) {
    if (body?.source === 'hf') {
      const settings = normalize(HF_SHAPE, body);
      const m = await hf.model(String(body.model ?? ''));
      const provider = body.provider || m.providers[0];
      if (!m.providers.includes(provider)) throw new BadRequest('That hosting service is not running this model right now.');
      const usd = db.setting('hf_image_cost', 0.1);
      return { source: 'hf', model: m.id, name: m.id, settings: { ...settings, provider }, usd: usd * settings.count, basis: 'assumed' };
    }
    const m = MODELS.find(x => x.id === body?.model);
    if (!m) throw new BadRequest('Pick a model first.');
    const settings = normalize(m, body);
    const { usd, source } = costPerImage(m, settings, (await fal.livePrices())[m.id]);
    return { source: 'fal', model: m.id, name: m.name, settings, usd: usd * settings.count, basis: source, shape: m };
  }

  async function download(url) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && !allowHttp) throw new ProviderError('The result had an unsafe address.', true);
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(120_000) });
        if (!res.ok) throw new Error(String(res.status));
        if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('too large');
        return Buffer.from(await res.arrayBuffer());
      } catch {
        if (attempt === 2) throw new ProviderError('The picture was made but could not be downloaded.', true);
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  async function store(jobId, bytes, seed) {
    const type = imageType(bytes);
    if (!type || bytes.length > MAX_BYTES) throw new ProviderError('The model returned something that is not a picture.', true);
    const id = randomUUID();
    const file = `${id}.${type[0]}`;
    await writeFile(join(dataDir, 'media', file), bytes);
    try {
      db.prepare('INSERT INTO assets (id, job_id, created, file, mime, seed) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, jobId, Date.now(), file, type[1], seed ?? null);
    } catch (e) {
      await rm(join(dataDir, 'media', file), { force: true });
      throw e;
    }
  }

  async function readPhoto(job, req, save) {
    const dataUrl = async () => {
      const u = db.prepare('SELECT file, mime FROM uploads WHERE id = ?').get(job.upload_id);
      return `data:${u.mime};base64,${(await readFile(join(dataDir, 'media', u.file))).toString('base64')}`;
    };
    let text;
    if (job.source === 'hf') {
      const r = await hf.read({ ...req.input, image: await dataUrl() });
      text = r.text;
      if (r.usage?.prompt_tokens >= 0 && r.usage?.completion_tokens >= 0)
        req.actual = tokenCost(req.rate, r.usage.prompt_tokens, r.usage.completion_tokens);
    } else {
      if (!req.statusUrl) {
        const { model, prompt, maxTokens } = req.input;
        Object.assign(req, await fal.submit(FAL_VISION, { model, prompt, max_tokens: maxTokens, image_urls: [await dataUrl()] }));
        save();
      }
      const out = await fal.result(req);
      text = out.output;
      if (out.usage?.cost >= 0) req.actual = out.usage.cost;
    }
    // Some models put their working-out in the reply.
    text = String(text ?? '').replace(/^\s*<think>[\s\S]*?(<\/think>|$)/, '').trim();
    if (!text) throw new ProviderError('The model sent back no text. Try another model.', true);
    db.prepare('UPDATE jobs SET output = ? WHERE id = ?').run(text, job.id);
    return 0;
  }

  // Runs one API call. Returns how many pictures the model's filter withheld.
  async function runRequest(job, req, save) {
    if (job.tool === 'photo-to-text') return readPhoto(job, req, save);
    if (job.source === 'hf') {
      const { bytes, out } = await hf.generate(req.input);
      if (out) return saveFalResult(job, out, req.input.parameters.seed);
      await store(job.id, bytes, req.input.parameters.seed);
      return 0;
    }
    if (!req.statusUrl) {
      Object.assign(req, await fal.submit(job.model, req.input));
      save();
    }
    return saveFalResult(job, await fal.result(req), req.input.seed);
  }

  async function saveFalResult(job, out, seed) {
    let withheld = 0;
    for (const [i, img] of (out.images ?? []).entries()) {
      if (out.has_nsfw_concepts?.[i]) { withheld++; continue; }
      await store(job.id, await download(img.url), out.seed ?? seed);
    }
    if (!out.images?.length) throw new ProviderError(out.description ? `No picture came back: ${out.description.slice(0, 300)}` : 'No picture came back.', true);
    return withheld;
  }

  async function run(job) {
    const save = () => db.prepare('UPDATE jobs SET requests = ? WHERE id = ?').run(JSON.stringify(job.requests), job.id);
    const notes = new Set();
    let correction = 0, withheld = 0;
    await Promise.all(job.requests.map(async req => {
      if (req.done) return;
      try {
        withheld += await runRequest(job, req, save);
      } catch (e) {
        if (!(e instanceof ProviderError)) console.error(e);
        notes.add(e instanceof ProviderError ? e.message : 'Something went wrong in the app.');
        if (e.charged === false) req.actual = 0;
      }
      if (req.actual !== undefined) correction += req.actual - req.usd;
      req.done = true;
      save();
    }));
    if (withheld) notes.add(`${withheld} picture${withheld > 1 ? 's were' : ' was'} withheld by the model's safety filter.`);
    if (correction) db.prepare('UPDATE spend SET usd = MAX(0, usd + ?) WHERE job_id = ?').run(correction, job.id);
    const made = db.prepare('SELECT output IS NOT NULL OR EXISTS (SELECT 1 FROM assets WHERE job_id = jobs.id) AS n FROM jobs WHERE id = ?').get(job.id).n;
    db.prepare('UPDATE jobs SET status = ?, note = ? WHERE id = ?').run(made ? 'done' : 'failed', [...notes].join(' '), job.id);
  }

  return {
    budget, plan,

    async addUpload(bytes) {
      const type = Buffer.isBuffer(bytes) && imageType(bytes);
      if (!type) throw new BadRequest('That file is not a JPEG, PNG or WebP picture.');
      const id = randomUUID(), file = `${id}.${type[0]}`;
      await writeFile(join(dataDir, 'media', file), bytes);
      db.prepare('INSERT INTO uploads VALUES (?, ?, ?, ?)').run(id, Date.now(), file, type[1]);
      return id;
    },

    async start(body) {
      const id = String(body?.id ?? '');
      if (!/^[0-9a-f-]{36}$/.test(id)) throw new BadRequest('Missing run id.');
      const known = () => db.prepare('SELECT 1 FROM jobs WHERE id = ?').get(id);
      if (known()) return id; // a retried tap, not a second run
      const p = await plan(body);
      await p.check();
      if (!keys[p.source]) throw new BadRequest(`${p.source === 'hf' ? 'HF_TOKEN' : 'FAL_KEY'} is not set on the server.`);
      if (!(p.usd <= Number(body.approvedUsd) + 1e-9)) throw new BadRequest('The price changed. Check the new estimate and run again.', 409);

      const { settings, requests } = p.finish();

      // No awaits from here to the insert, so two runs can't both pass the check.
      if (known()) return id;
      const b = budget();
      if (b.spent + p.usd > b.limit + 1e-9)
        throw new BadRequest(`This run would pass your $${b.limit.toFixed(2)} monthly limit.`, 402);
      const job = { id, tool: p.tool, source: p.source, model: p.model, upload_id: p.uploadId, requests };
      db.exec('BEGIN');
      try {
        db.prepare('INSERT INTO spend VALUES (?, ?, ?)').run(id, b.month, p.usd);
        db.prepare('INSERT INTO jobs (id, created, tool, source, model, model_name, status, settings, requests, upload_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, Date.now(), p.tool, p.source, p.model, p.name, 'running', JSON.stringify(settings), JSON.stringify(requests), p.uploadId ?? null);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      run(job).catch(console.error);
      return id;
    },

    // Picks fal runs back up after a restart. Anything whose fate is unknown is
    // marked failed and stays counted, rather than sent (and paid for) twice.
    resume() {
      // Photos that were added but never used.
      for (const u of db.prepare('SELECT id, file FROM uploads WHERE created < ? AND id NOT IN (SELECT upload_id FROM jobs WHERE upload_id IS NOT NULL)').all(Date.now() - 86400_000)) {
        db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id);
        rm(join(dataDir, 'media', u.file), { force: true }).catch(console.error);
      }
      for (const row of db.prepare("SELECT * FROM jobs WHERE status = 'running'").all()) {
        const requests = JSON.parse(row.requests);
        if (requests.every(r => r.done || r.statusUrl)) run({ ...row, requests }).catch(console.error);
        else db.prepare("UPDATE jobs SET status = 'failed', note = ? WHERE id = ?")
          .run('The server restarted during this run. It may still have been charged.', row.id);
      }
    },

    async remove(id) {
      const job = db.prepare('SELECT status, upload_id FROM jobs WHERE id = ?').get(id);
      if (!job) return;
      if (job.status === 'running') throw new BadRequest('Wait for this run to finish first.', 409);
      const files = db.prepare('SELECT file FROM assets WHERE job_id = ?').all(id);
      db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
      if (job.upload_id && !db.prepare('SELECT 1 FROM jobs WHERE upload_id = ?').get(job.upload_id)) {
        files.push(...db.prepare('SELECT file FROM uploads WHERE id = ?').all(job.upload_id));
        db.prepare('DELETE FROM uploads WHERE id = ?').run(job.upload_id);
      }
      await Promise.all(files.map(f => rm(join(dataDir, 'media', f.file), { force: true })));
    },
  };
}
