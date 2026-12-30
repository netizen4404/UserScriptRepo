import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MODELS, dimensions, falRequests, normalize } from '../src/models.js';
import { createApp } from '../src/server.js';
import { mockFal, png } from './mock.js';

const PASSWORD = 'correct horse battery';

async function setup(t, { mode = {}, dir, ...options } = {}) {
  const fal = await mockFal(mode);
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), 'studio-'));
  const { app, db } = createApp({ password: PASSWORD, dataDir, falKey: 'secret-key', queueUrl: fal.url, apiUrl: fal.url, pollMs: 5, ...options });
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  let open = true;
  const close = () => { if (open) { open = false; server.closeAllConnections(); server.close(); fal.close(); } };
  t.after(() => { close(); rmSync(dataDir, { recursive: true, force: true }); });
  const base = `http://localhost:${server.address().port}`;
  let cookie = '';
  const call = async (path, method = 'GET', body, headers = { 'X-Studio': '1' }) => {
    const res = await fetch(base + path, { method, headers: { ...headers, cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, headers: res.headers, body: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  const login = () => call('/api/login', 'POST', { password: PASSWORD });
  const upload = async bytes => (await fetch(`${base}/api/uploads`, { method: 'POST', headers: { 'X-Studio': '1', cookie, 'Content-Type': 'image/png' }, body: bytes })).json();
  const run = async (settings, id = randomUUID()) => {
    const q = await call('/api/quote', 'POST', settings);
    const r = await call('/api/jobs', 'POST', { prompt: 'a boat', ...settings, id, approvedUsd: q.body.usd });
    if (r.status !== 202) return r;
    for (let i = 0; i < 400; i++) {
      const s = await call(`/api/jobs/${id}`);
      if (s.body.job.status !== 'running') return s;
      await new Promise(x => setTimeout(x, 10));
    }
    throw new Error('job never finished');
  };
  return { fal, db, dataDir, upload, call, login, run, close };
}
const catalogFetch = async url => (String(url).includes('openrouter') ? Response.json({ data: [
  { id: 'google/gemini-x-flash', name: 'Gemini', created: 1, architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: '0.0000003', completion: '0.0000025' } },
  { id: 'openrouter/auto', architecture: { input_modalities: ['image'], output_modalities: ['text'] }, pricing: { prompt: '-1', completion: '-1' } },
  { id: 'a/blind', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, pricing: { prompt: '0', completion: '0' } }] })
  : Response.json({ data: [{ id: 'q/eye', architecture: { input_modalities: ['image', 'text'] }, reasoning: { supported_efforts: ['high', 'none'] },
    providers: [{ provider: 'dear', status: 'live', pricing: { input: 5, output: 5 } }, { provider: 'cheap', status: 'live', pricing: { input: 1, output: 2 } }] }] }));
const schnell = { model: 'fal-ai/flux/schnell' };

test('refuses a short password', () => assert.throws(() => createApp({ password: 'short', dataDir: tmpdir() }), /12 characters/));

test('everything is behind the password, and guessing is limited', async t => {
  const { call, login } = await setup(t);
  for (const p of ['/api/state', '/api/jobs', '/media/x', '/api/hf/models']) assert.equal((await call(p)).status, 401);
  assert.equal((await call('/api/login', 'POST', { password: PASSWORD }, {})).status, 403);
  for (let i = 0; i < 5; i++) assert.equal((await call('/api/login', 'POST', { password: 'x' })).status, 401);
  assert.equal((await login()).status, 429);
});

test('makes, serves, favorites and deletes pictures, and never leaks the key', async t => {
  const { fal, call, login, run, dataDir } = await setup(t);
  assert.match((await login()).headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.ok(!JSON.stringify((await call('/api/state')).body).includes('secret-key'));
  const { body } = await run({ ...schnell, count: 3, aspect: '16:9', seed: 7, style: 'ink' });
  assert.equal(body.job.status, 'done');
  assert.equal(body.job.assets.length, 3);
  assert.ok(Math.abs(body.budget.spent - 0.012) < 1e-9); // the live price, not the list price
  const sent = fal.submitted[0];
  assert.equal(sent.auth, 'Key secret-key');
  assert.equal(sent.input.seed, 7);
  assert.match(sent.input.prompt, /a boat\n\nStyle: ink/);
  assert.ok(!JSON.stringify(body).includes(fal.url));
  const id = body.job.assets[0].id;
  assert.deepEqual((await call(`/media/${id}`)).body.subarray(1, 4).toString(), 'PNG');
  assert.match((await call(`/media/${id}?download=1`)).headers.get('content-disposition'), /attachment/);
  await call(`/api/assets/${id}/favorite`, 'PUT', { on: true });
  assert.equal((await call('/api/jobs?favorites=1')).body.jobs.length, 1);
  await call(`/api/jobs/${body.job.id}`, 'DELETE');
  assert.equal(readdirSync(join(dataDir, 'media')).length, 0);
  assert.ok((await call('/api/state')).body.budget.spent > 0); // deleting doesn't refund
});

test('enforces the monthly limit, even for simultaneous runs', async t => {
  const { fal, call, login } = await setup(t, { mode: { noPrices: true } });
  await login();
  await call('/api/settings', 'PUT', { limit: 0.1, hfImageCost: 0.1 });
  const rs = await Promise.all([1, 2, 3].map(() => call('/api/jobs', 'POST', { model: 'fal-ai/ideogram/v3', prompt: 'x', id: randomUUID(), approvedUsd: 1 })));
  assert.deepEqual(rs.map(r => r.status).sort(), [202, 402, 402]);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(fal.submitted.length, 1);
});

test('a repeated tap runs once, and a price rise needs a new approval', async t => {
  const { fal, call, login, run } = await setup(t);
  await login();
  const id = randomUUID();
  await run(schnell, id); await run(schnell, id);
  assert.equal(fal.submitted.length, 1);
  assert.equal((await call('/api/jobs', 'POST', { ...schnell, prompt: 'x', id: randomUUID(), approvedUsd: 0.001 })).status, 409);
});

test('rejected runs are not counted; uncertain ones are', async t => {
  const { fal, login, run } = await setup(t);
  await login();
  fal.mode.reject = 403;
  let r = await run(schnell);
  assert.equal(r.body.job.status, 'failed'); assert.equal(r.body.budget.spent, 0);
  fal.mode.reject = 0; fal.mode.invalid = true;
  r = await run(schnell);
  assert.match(r.body.job.note, /Bad size/); assert.equal(r.body.budget.spent, 0);
  fal.mode.invalid = false; fal.mode.reject = 500;
  r = await run(schnell);
  assert.ok(r.body.budget.spent > 0);
});

test('pictures withheld by the model filter are reported, not saved', async t => {
  const { login, run } = await setup(t, { mode: { flagFirst: true } });
  await login();
  const { body } = await run({ ...schnell, count: 2 });
  assert.equal(body.job.assets.length, 1);
  assert.match(body.job.note, /1 picture was withheld/);
});

test('settings a model lacks are refused', async t => {
  const { call, login } = await setup(t);
  await login();
  for (const bad of [{ aspect: '9:21' }, { count: 9 }, { seed: 1.5 }, { resolution: '4K' }, { guidance: 99 }])
    assert.equal((await call('/api/quote', 'POST', { ...schnell, ...bad })).status, 400, JSON.stringify(bad));
});

test('every model builds a valid request with the safety check untouched or on', () => {
  for (const m of MODELS) for (const aspect of m.aspects) for (const resolution of Object.keys(m.resolutions ?? m.tiers ?? { '': 1 })) {
    const s = { ...normalize(m, { prompt: 'x', aspect, resolution, count: 2 }), seed: 1 };
    const reqs = falRequests(m, s);
    assert.equal(reqs.reduce((n, r) => n + r.count, 0), 2);
    for (const { input } of reqs) {
      assert.notEqual(input.enable_safety_checker, false);
      assert.equal('safety_tolerance' in input, false);
    }
    if (m.resolutions) {
      const { width, height } = dimensions(aspect, m.resolutions[resolution]);
      if (m.id.includes('seedream')) assert.ok(width * height >= 2560 * 1440 && width * height <= 4096 * 4096);
      else assert.ok(Math.min(width, height) >= 512 && Math.max(width, height) <= 2048, `${m.id} ${width}x${height}`);
    }
  }
});

test('an interrupted run is picked up after a restart without paying again', async t => {
  const first = await setup(t, { mode: { stall: true } });
  await first.login();
  const id = randomUUID();
  await first.call('/api/jobs', 'POST', { ...schnell, prompt: 'x', id, approvedUsd: 1 });
  await new Promise(r => setTimeout(r, 100));
  const row = first.db.prepare('SELECT requests FROM jobs WHERE id = ?').get(id);
  assert.match(row.requests, /statusUrl/);
  first.fal.mode.stall = false; // a second app on the same data now finds it finished
  const { app, db } = createApp({ password: PASSWORD, dataDir: first.dataDir, falKey: 'k', queueUrl: first.fal.url, apiUrl: first.fal.url, pollMs: 5 });
  assert.ok(app);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id = ?').get(id).status, 'done');
  assert.equal(first.fal.submitted.length, 1);
});

test('Hugging Face: lists, runs with separate seeds, hides flagged models', async t => {
  const mapping = [{ provider: 'fal-ai', providerId: 'fal-ai/flux/dev', status: 'live', task: 'text-to-image' }];
  const calls = [];
  const hfFetch = async (url, init) => {
    url = String(url);
    if (url.startsWith('https://huggingface.co/api/models?')) return Response.json([
      { id: 'a/good', tags: [], inferenceProviderMapping: mapping }, { id: 'a/flagged', tags: ['not-for-all-audiences'], inferenceProviderMapping: mapping }],
    { headers: { link: '<https://huggingface.co/api/models?cursor=abc>; rel="next"' } });
    if (url.startsWith('https://huggingface.co/api/models/')) return Response.json(
      { id: url.includes('flagged') ? 'a/flagged' : 'a/good', tags: url.includes('flagged') ? ['not-for-all-audiences'] : [], pipeline_tag: 'text-to-image', inferenceProviderMapping: { 'fal-ai': mapping[0] } });
    if (url.startsWith('https://router.huggingface.co/')) {
      if (init.method === 'POST') { calls.push(JSON.parse(init.body)); return Response.json({ request_id: '1', status: 'IN_QUEUE', response_url: 'https://queue.fal.run/fal-ai/flux/requests/1' }); }
      if (url.includes('/status')) return Response.json({ status: 'COMPLETED' });
      return Response.json({ images: [{ url: 'https://cdn.example/x.png' }], has_nsfw_concepts: [false] });
    }
    return new Response(png(), { headers: { 'Content-Type': 'image/png' } });
  };
  // The library polls, and the app downloads the picture, with the global fetch.
  const real = globalThis.fetch;
  globalThis.fetch = (u, i) => (String(u).startsWith('https://') ? hfFetch(u, i) : real(u, i));
  t.after(() => { globalThis.fetch = real; });
  const { call, login, run } = await setup(t, { hfToken: 'hf_x', hfFetch });
  await login();
  const list = (await call('/api/hf/models')).body;
  assert.deepEqual(list.models.map(m => m.id), ['a/good']); assert.equal(list.cursor, 'abc');
  assert.equal((await call('/api/quote', 'POST', { source: 'hf', model: 'a/flagged' })).status, 400);
  const { body } = await run({ source: 'hf', model: 'a/good', count: 2, seed: 5, aspect: '16:9' });
  assert.equal(body.job.status, 'done', body.job.note);
  assert.deepEqual(calls.map(c => c.seed).sort(), [5, 6]);
  assert.deepEqual(calls[0].image_size, { width: 1360, height: 768 });
  assert.ok(Math.abs(body.budget.spent - 0.2) < 1e-9);
});

test('photo to text on fal: sends the photo, records the real cost, cleans up', async t => {
  const { fal, call, login, run, upload, dataDir } = await setup(t, { catalogFetch });
  await login();
  assert.deepEqual((await call('/api/read/models')).body.fal.map(m => m.id), ['google/gemini-x-flash']);
  const read = { tool: 'photo-to-text', model: 'google/gemini-x-flash' };
  assert.match((await run({ ...read })).body.error, /Add a photo/);
  assert.match((await upload('<svg onload=alert(1)>')).error, /not a JPEG/);
  const { id } = await upload(png());
  assert.match((await run({ ...read, upload: id, mode: 'question' })).body.error, /question/);
  assert.equal(fal.submitted.length, 0);
  const { body } = await run({ ...read, upload: id, mode: 'question', question: 'What is it?' });
  assert.equal(body.job.output, 'A small boat.');
  assert.ok(Math.abs(body.budget.spent - 0.0005) < 1e-9);
  assert.equal(fal.submitted[0].path, '/openrouter/router/vision');
  assert.match(fal.submitted[0].input.image_urls[0], /^data:image\/png;base64,/);
  assert.equal(fal.submitted[0].input.prompt, 'What is it?');
  const second = await run({ ...read, upload: id });
  await call(`/api/jobs/${body.job.id}`, 'DELETE');
  assert.equal((await call(`/media/${id}`)).status, 200); // still used by the second run
  await call(`/api/jobs/${second.body.job.id}`, 'DELETE');
  assert.equal(readdirSync(join(dataDir, 'media')).length, 0);
  fal.mode.silent = true;
  const { id: other } = await upload(png());
  const empty = await run({ ...read, upload: other });
  assert.equal(empty.body.job.status, 'failed'); assert.match(empty.body.job.note, /no text/);
});

test('photo to text on Hugging Face: cheapest provider, no thinking, exact cost', async t => {
  let sent;
  const hfFetch = async (url, init) => {
    if (init?.method !== 'POST') return Response.json({ tags: [] });
    sent = JSON.parse(init.body);
    return Response.json({ choices: [{ message: { content: 'Hello' } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
  };
  const { login, run, upload } = await setup(t, { hfToken: 'hf_x', hfFetch, catalogFetch });
  await login();
  const { id } = await upload(png());
  const { body } = await run({ tool: 'photo-to-text', source: 'hf', model: 'q/eye', mode: 'ocr', upload: id });
  assert.equal(body.job.output, 'Hello', body.job.note);
  assert.equal(sent.model, 'q/eye:cheap'); assert.equal(sent.reasoning_effort, 'none');
  assert.ok(Math.abs(body.budget.spent - 0.002) < 1e-9);
});
