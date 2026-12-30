import { MODELS } from './models.js';

// `charged` says whether the run may have cost money: false only when fal
// clearly turned the request down.
export class ProviderError extends Error {
  constructor(message, charged) { super(message); this.charged = charged; }
}

function describe(body, status) {
  const detail = body?.detail ?? body?.error ?? body?.message;
  const text = Array.isArray(detail) ? detail.map(d => d.msg).filter(Boolean).join(' ') : detail;
  if (status === 401 || status === 403) return `fal.ai refused the request: ${text || 'check FAL_KEY and your account balance'}`;
  return text ? `fal.ai: ${String(text).slice(0, 300)}` : `fal.ai returned an error (${status}).`;
}

export function falClient({ key, queueUrl, apiUrl, pollMs }) {
  const headers = { Authorization: `Key ${key}`, 'Content-Type': 'application/json' };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let prices = { at: 0, map: {} };

  // The key goes only to the queue host, whatever URL a response contains.
  const queueCall = async url => {
    if (new URL(url).origin !== new URL(queueUrl).origin) throw new ProviderError('fal.ai sent an unexpected address.', true);
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000), redirect: 'error' });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  return {
    async livePrices() {
      if (!key || Date.now() - prices.at < 3600_000) return prices.map;
      try {
        const ids = MODELS.map(m => m.id).join(',');
        const res = await fetch(`${apiUrl}/v1/models/pricing?endpoint_id=${encodeURIComponent(ids)}`,
          { headers, signal: AbortSignal.timeout(6000) });
        if (!res.ok) throw new Error(`pricing ${res.status}`);
        const map = {};
        for (const p of (await res.json()).prices ?? []) {
          const per = /megapixel/i.test(p.unit) ? 'megapixel' : /image/i.test(p.unit) ? 'image' : null;
          if (per && p.unit_price > 0 && (p.currency ?? 'USD') === 'USD') map[p.endpoint_id] = { per, usd: p.unit_price };
        }
        prices = { at: Date.now(), map };
      } catch {
        // Fall back to list prices, and try again in a minute.
        prices = { at: Date.now() - 3540_000, map: prices.map };
      }
      return prices.map;
    },

    async submit(model, input) {
      let res;
      try {
        res = await fetch(`${queueUrl}/${model}`,
          { method: 'POST', headers, body: JSON.stringify(input), signal: AbortSignal.timeout(30000) });
      } catch {
        throw new ProviderError('Lost contact with fal.ai while sending. The run may still have been charged.', true);
      }
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new ProviderError(describe(body, res.status), res.status >= 500);
      return { statusUrl: body.status_url, responseUrl: body.response_url };
    },

    async result({ statusUrl, responseUrl }) {
      const deadline = Date.now() + 15 * 60_000;
      while (Date.now() < deadline) {
        const s = await queueCall(statusUrl).catch(e => { if (e instanceof ProviderError) throw e; return null; });
        if (s?.body?.status === 'COMPLETED') {
          for (let attempt = 0; ; attempt++) {
            const r = await queueCall(responseUrl).catch(e => { if (e instanceof ProviderError) throw e; return null; });
            if (r?.status === 200) return r.body;
            if (r && r.status < 500) throw new ProviderError(describe(r.body, r.status), r.status !== 422);
            if (attempt === 3) throw new ProviderError(r ? describe(r.body, r.status) : 'Could not fetch the result from fal.ai.', true);
            await sleep(pollMs * 2);
          }
        }
        if (s && [401, 403, 404].includes(s.status)) throw new ProviderError(describe(s.body, s.status), true);
        await sleep(pollMs);
      }
      throw new ProviderError('fal.ai took longer than 15 minutes, so the app stopped waiting.', true);
    },
  };
}
