import { textToImage } from '@huggingface/inference';
import { BadRequest } from './models.js';
import { ProviderError } from './fal.js';

const HUB = 'https://huggingface.co/api/models';
const EXPAND = ['inferenceProviderMapping', 'tags', 'pipeline_tag', 'likes', 'gated'];
const FLAG = 'not-for-all-audiences';

// How each hosting service wants to be told the picture size. The library
// passes parameters through unchanged, and services ignore names they don't know.
const SIZE = {
  'fal-ai': (_, d) => ({ image_size: d }),
  wavespeed: (_, d) => ({ size: `${d.width}*${d.height}` }),
  replicate: (aspect, d) => ({ aspect_ratio: aspect, ...d }),
  'hf-inference': (_, d) => d,
};
export const sizeParameters = (provider, aspect, dims) => SIZE[provider](aspect, dims);

function describe(m) {
  // The list endpoint returns an array here and the single-model one an object.
  const map = m.inferenceProviderMapping ?? [];
  const entries = Array.isArray(map) ? map : Object.entries(map).map(([provider, v]) => ({ provider, ...v }));
  return {
    id: m.id, likes: m.likes ?? 0, gated: !!m.gated,
    flagged: (m.tags ?? []).includes(FLAG),
    providers: entries.filter(e => e.status === 'live' && e.task === 'text-to-image' && Object.hasOwn(SIZE, e.provider)).map(e => e.provider),
  };
}

export function hfClient({ token, fetch: fetchImpl = fetch }) {
  const hub = async url => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
    if (res.status === 404 || res.status === 401) throw new BadRequest('That model was not found on Hugging Face.', 404);
    if (!res.ok) throw new BadRequest('Hugging Face is not answering right now.', 502);
    return res;
  };
  return {
    async search(query, cursor) {
      const q = new URLSearchParams({ inference_provider: 'all', pipeline_tag: 'text-to-image', limit: '30' });
      if (query) q.set('search', query);
      if (cursor) q.set('cursor', cursor);
      for (const e of EXPAND) q.append('expand[]', e);
      const res = await hub(`${HUB}?${q}`);
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
      const models = (await res.json()).map(describe).filter(m => !m.flagged && m.providers.length);
      return { models, cursor: next ? new URL(next).searchParams.get('cursor') : null };
    },

    async model(id) {
      if (!/^[\w.-]+\/[\w.-]+$/.test(id)) throw new BadRequest('That is not a Hugging Face model name.');
      const q = EXPAND.map(e => `expand[]=${e}`).join('&');
      const m = describe(await (await hub(`${HUB}/${id}?${q}`)).json());
      if (m.flagged) throw new BadRequest('That model is not available in this app.');
      if (!m.providers.length) throw new BadRequest('No hosting service is running that model right now.');
      return m;
    },

    async assertAllowed(id) {
      const res = await hub(`${HUB}/${id}?expand[]=tags`);
      if (((await res.json()).tags ?? []).includes(FLAG)) throw new BadRequest('That model is not available in this app.');
    },

    // Returns the text and the tokens used, so the run can be costed exactly.
    async read({ model, provider, effort, prompt, maxTokens, image }) {
      let res;
      try {
        res = await fetchImpl('https://router.huggingface.co/v1/chat/completions', {
          method: 'POST', signal: AbortSignal.timeout(5 * 60_000),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `${model}:${provider}`, max_tokens: maxTokens, ...(effort && { reasoning_effort: effort }),
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image } }] }],
          }),
        });
      } catch { throw new ProviderError('Lost contact with Hugging Face. The run may still have been charged.', true); }
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const detail = body?.error?.message ?? body?.error ?? body?.message ?? `error ${res.status}`;
        throw new ProviderError(`Hugging Face: ${String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300)}`, res.status >= 500);
      }
      return { text: body?.choices?.[0]?.message?.content ?? '', usage: body?.usage };
    },

    async generate({ model, provider, prompt, parameters }) {
      try {
        const args = { accessToken: token, model, provider, inputs: prompt, parameters };
        const options = { retry_on_error: false, fetch: fetchImpl, signal: AbortSignal.timeout(10 * 60_000) };
        // fal's full reply says whether its filter blanked the picture.
        if (provider === 'fal-ai') return { out: await textToImage(args, { ...options, outputType: 'json' }) };
        const blob = await textToImage(args, { ...options, outputType: 'blob' });
        return { bytes: Buffer.from(await blob.arrayBuffer()) };
      } catch (e) {
        const status = e.httpResponse?.status;
        const body = e.httpResponse?.body;
        const detail = typeof body === 'string' ? body : body?.error?.message ?? body?.error ?? body?.message ?? body?.detail;
        const text = typeof detail === 'string' ? detail : detail ? JSON.stringify(detail) : e.message;
        throw new ProviderError(`Hugging Face: ${text.slice(0, 300)}`, !(status >= 400 && status < 500 && e.httpRequest?.method === 'POST'));
      }
    },
  };
}
