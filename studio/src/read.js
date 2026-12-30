// Photo to text: the ways to read a photo, and which vision models can do it.
import { BadRequest } from './models.js';

export const FAL_VISION = 'openrouter/router/vision';
const OPENROUTER = 'https://openrouter.ai/api/v1/models?input_modalities=image';
const HF_ROUTER = 'https://router.huggingface.co/v1/models';

export const MODES = [
  { id: 'describe', label: 'Describe it', maxTokens: 1500,
    ask: 'Describe this photo clearly and in useful detail: the subject, setting, light, colors and mood. Plain text, no headings.' },
  { id: 'ocr', label: 'Copy the text in it', maxTokens: 4000,
    ask: 'Copy out all the text visible in this photo exactly as written, keeping its line breaks and order. Write [unclear] where you cannot read something. Reply with only the text. If there is none, reply: No text found.' },
  { id: 'prompt', label: 'Write a prompt from it', maxTokens: 1000,
    ask: 'Write one prompt that would lead an image generator to make a picture like this. Cover subject, composition, setting, light, colors, lens or medium, and style. Reply with only the prompt, in one paragraph.' },
  { id: 'question', label: 'Ask a question', maxTokens: 2000, ask: null },
];

// Models count a photo's size differently, so the estimate allows plenty.
// Actual use replaces it when the run ends.
const PHOTO_TOKENS = 6000;
const THINKING_TOKENS = 3000;

// Used only when OpenRouter's list can't be fetched. USD per million tokens.
const FALLBACK = [{ id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', input: 0.3, output: 2.5 }];
const FIRST = ['google/', 'anthropic/', 'openai/'];

export function readSettings(body) {
  const mode = MODES.find(m => m.id === (body.mode ?? 'describe'));
  if (!mode) throw new BadRequest('Pick what you want from the photo.');
  const question = mode.id === 'question' && typeof body.question === 'string' ? body.question.trim() : '';
  if (question.length > 2000) throw new BadRequest('The question is too long (2000 characters at most).');
  return { mode: mode.id, ...(mode.id === 'question' && { question }) };
}

const modeOf = s => MODES.find(m => m.id === s.mode);
export const instruction = s => modeOf(s).ask ?? s.question;
export const replyLimit = (s, model) => modeOf(s).maxTokens + (model.thinks ? THINKING_TOKENS : 0);
export const tokenCost = (model, input, output) => (input * model.input + output * model.output) / 1e6;
export const readEstimate = (s, model) =>
  tokenCost(model, PHOTO_TOKENS + 200 + Math.ceil(instruction(s).length / 2), replyLimit(s, model)) + (model.request ?? 0);

export function parseOpenRouter(body) {
  return (body.data ?? []).filter(m => !m.id.includes(':') && m.architecture?.input_modalities?.includes('image')
      && (m.architecture.output_modalities ?? ['text']).join() === 'text')
    .map(m => ({
      id: m.id, name: m.name ?? m.id, created: m.created ?? 0,
      input: Number(m.pricing?.prompt) * 1e6, output: Number(m.pricing?.completion) * 1e6,
      request: (Number(m.pricing?.request) || 0) + (Number(m.pricing?.image) || 0),
      thinks: (m.supported_parameters ?? []).includes('reasoning'),
    }))
    // Automatic routers have no fixed price (shown as -1), so they can't be estimated.
    .filter(m => m.input >= 0 && m.output >= 0)
    .sort((a, b) => rank(a) - rank(b) || b.created - a.created)
    .map(({ created, ...m }) => m);
}
const rank = m => { const i = FIRST.findIndex(p => m.id.startsWith(p)); return i < 0 ? FIRST.length : i; };

export function parseHfRouter(body) {
  return (body.data ?? []).filter(m => m.architecture?.input_modalities?.includes('image')).flatMap(m => {
    const p = (m.providers ?? [])
      .filter(x => x.status === 'live' && (x.is_free || (x.pricing?.input >= 0 && x.pricing?.output >= 0)))
      .map(x => ({ provider: x.provider, input: x.pricing?.input ?? 0, output: x.pricing?.output ?? 0 }))
      .sort((a, b) => a.input + a.output - b.input - b.output)[0];
    if (!p) return [];
    const efforts = m.reasoning?.supported_efforts ?? [];
    const effort = ['none', 'minimal', 'low'].find(e => efforts.includes(e));
    return [{ id: m.id, name: m.id, ...p, effort, thinks: !!m.reasoning && effort !== 'none' }];
  });
}

export function visionCatalog(fetchImpl = fetch) {
  const cached = (url, parse, fallback) => {
    let at = 0, list = fallback;
    return async () => {
      if (Date.now() - at < 3600_000) return list;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(String(res.status));
        const next = parse(await res.json());
        if (!next.length) throw new Error('empty list');
        list = next; at = Date.now();
      } catch (e) {
        console.error(`Could not refresh vision models from ${new URL(url).host}: ${e.message}`);
        at = Date.now() - 3540_000; // try again in a minute
      }
      return list;
    };
  };
  const lists = { fal: cached(OPENROUTER, parseOpenRouter, FALLBACK), hf: cached(HF_ROUTER, parseHfRouter, []) };
  return {
    async all() { const [fal, hf] = await Promise.all([lists.fal(), lists.hf()]); return { fal, hf }; },
    async find(source, id) {
      const m = (await lists[source === 'hf' ? 'hf' : 'fal']()).find(x => x.id === id);
      if (!m) throw new BadRequest('That model is not available right now. Pick another.');
      return m;
    },
  };
}
