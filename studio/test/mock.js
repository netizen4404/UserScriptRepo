// A stand-in for fal.ai and the Hugging Face router, so tests never spend money.
import { createServer } from 'node:http';
import { deflateSync, crc32 } from 'node:zlib';

export function png(w = 64, h = 64, hue = [40, 120, 100]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
    for (let c = 0; c < 3; c++) raw[y * (w * 3 + 1) + 1 + x * 3 + c] = Math.min(255, hue[c] + (x + y) / (w + h) * 110);
  const chunk = (t, d) => {
    const body = Buffer.concat([Buffer.from(t), d]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(d.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13); head.writeUInt32BE(w); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export async function mockFal(mode = {}) {
  const submitted = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const base = `http://localhost:${server.address().port}`;
    if (req.url.startsWith('/v1/models/pricing')) return mode.noPrices ? json(500, {})
      : json(200, { prices: [{ endpoint_id: 'fal-ai/flux/schnell', unit_price: 0.004, unit: 'megapixels', currency: 'USD' }] });
    if (req.url.startsWith('/img')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(png(512, 512, [30 + req.url.length * 7 % 90, 110, 100])); }
    if (req.method === 'POST') {
      if (mode.reject) return json(mode.reject, { detail: 'Nope' });
      const id = submitted.push({ path: req.url, auth: req.headers.authorization, input: JSON.parse(raw) }) - 1;
      return json(200, { request_id: String(id), status_url: `${base}/r/${id}/status`, response_url: `${base}/r/${id}` });
    }
    const [, id, status] = /^\/r\/(\d+)(\/status)?/.exec(req.url) ?? [];
    if (status) return json(200, { status: mode.stall ? 'IN_PROGRESS' : 'COMPLETED' });
    const { input } = submitted[id];
    if (mode.invalid) return json(422, { detail: [{ msg: 'Bad size' }] });
    if (submitted[id].path === '/openrouter/router/vision') return json(200, mode.silent ? { output: '' } : { output: '<think>hm</think>A small boat.', usage: { cost: 0.0005 } });
    const n = input.num_images ?? 1;
    json(200, { seed: input.seed, images: Array.from({ length: n }, (_, i) => ({ url: `${base}/img/${id}-${'x'.repeat(i)}` })), has_nsfw_concepts: Array.from({ length: n }, (_, i) => !!mode.flagFirst && i === 0) });
  });
  await new Promise(r => server.listen(0, r));
  return { url: `http://localhost:${server.address().port}`, submitted, mode, close: () => { server.closeAllConnections(); server.close(); } };
}
