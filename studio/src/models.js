// The curated fal.ai text-to-image models, and how each one's settings map to
// its API. Only fields listed here are ever sent. The providers' own safety
// checks are left on.

const SIZE_ASPECTS = ['1:1', '4:3', '3:2', '16:9', '3:4', '2:3', '9:16'];
const ULTRA_ASPECTS = ['1:1', '4:3', '3:2', '16:9', '21:9', '3:4', '2:3', '9:16', '9:21'];
const NANO_ASPECTS = ['auto', '1:1', '5:4', '4:3', '3:2', '16:9', '21:9', '4:5', '3:4', '2:3', '9:16'];

const guidance = (def, min = 1, max = 10) => ({ min, max, step: 0.5, default: def });

// price.per: 'megapixel' (rounded up) or 'image'. price.usd is the list price
// used when the live price can't be fetched. price.fixed marks tiered models
// whose single live price wouldn't describe every tier.
export const MODELS = [
  {
    id: 'fal-ai/flux/schnell', name: 'FLUX.1 schnell', note: 'Fastest and cheapest. Good for drafts.',
    aspects: SIZE_ASPECTS, resolutions: { '1 MP': 1 }, batch: true, maxImages: 4,
    guidance: guidance(3.5), safety: true, price: { per: 'megapixel', usd: 0.003 },
  },
  {
    id: 'fal-ai/flux-2', name: 'FLUX.2 dev', note: 'Strong all-rounder at low cost.',
    aspects: SIZE_ASPECTS, resolutions: { '1 MP': 1, '2 MP': 2 }, batch: true, maxImages: 4,
    guidance: guidance(2.5), safety: true, price: { per: 'megapixel', usd: 0.012 },
  },
  {
    id: 'fal-ai/flux-2-flex', name: 'FLUX.2 flex', note: 'Fine detail and readable text.',
    aspects: SIZE_ASPECTS, resolutions: { '1 MP': 1, '2 MP': 2 }, batch: false, maxImages: 4,
    guidance: guidance(3.5), safety: true, price: { per: 'megapixel', usd: 0.06 },
  },
  {
    id: 'fal-ai/flux-pro/v1.1-ultra', name: 'FLUX 1.1 pro ultra', note: 'High-resolution, photographic.',
    aspects: ULTRA_ASPECTS, aspectParam: true, batch: true, maxImages: 4, price: { per: 'image', usd: 0.06 },
  },
  {
    id: 'fal-ai/nano-banana-2', name: 'Nano Banana 2', note: 'Google. Follows complex prompts well.',
    aspects: NANO_ASPECTS, aspectParam: true, tiers: { '1K': 1, '2K': 1.5, '4K': 2 }, batch: true, maxImages: 4,
    price: { per: 'image', usd: 0.08 },
  },
  {
    id: 'fal-ai/nano-banana-pro', name: 'Nano Banana Pro', note: 'Google. Best quality, highest price.',
    aspects: NANO_ASPECTS, aspectParam: true, tiers: { '1K': 1, '2K': 1, '4K': 2 }, batch: true, maxImages: 4,
    price: { per: 'image', usd: 0.15 },
  },
  {
    id: 'fal-ai/bytedance/seedream/v4.5/text-to-image', name: 'Seedream 4.5', note: 'ByteDance. Large, polished images.',
    aspects: SIZE_ASPECTS, resolutions: { '2K': 4, '4K': 15.5 }, batch: true, maxImages: 4,
    safety: true, price: { per: 'image', usd: 0.04 },
  },
  {
    id: 'fal-ai/ideogram/v3', name: 'Ideogram 3', note: 'Posters, logos and lettering.',
    aspects: SIZE_ASPECTS, resolutions: { '1 MP': 1 }, batch: true, maxImages: 4, negative: true, safety: true,
    options: [
      { key: 'rendering_speed', label: 'Quality', values: ['TURBO', 'BALANCED', 'QUALITY'], default: 'BALANCED' },
      { key: 'style', label: 'Model style', values: ['AUTO', 'GENERAL', 'REALISTIC', 'DESIGN'], default: 'AUTO' },
    ],
    price: { per: 'image', usd: 0.06, fixed: true, byOption: { rendering_speed: { TURBO: 0.03, BALANCED: 0.06, QUALITY: 0.09 } } },
  },
  {
    id: 'fal-ai/qwen-image', name: 'Qwen Image', note: 'Good with text, including Chinese.',
    aspects: SIZE_ASPECTS, resolutions: { '1 MP': 1, '2 MP': 2 }, batch: true, maxImages: 4,
    guidance: guidance(2.5), negative: true, safety: true, price: { per: 'megapixel', usd: 0.02 },
  },
];

export const HF_SHAPE = {
  aspects: SIZE_ASPECTS, resolutions: { '1 MP': 1 }, maxImages: 4, guidance: { ...guidance(3.5, 0, 20), optional: true }, negative: true,
};

export const STYLES = [
  ['Photo', 'natural photograph, realistic light, 50mm lens'],
  ['Film still', 'cinematic film still, anamorphic lens, moody lighting'],
  ['Watercolor', 'loose watercolor painting on textured paper'],
  ['Oil painting', 'oil painting with visible brushwork'],
  ['Ink drawing', 'black ink drawing, fine linework, white background'],
  ['Anime', 'hand-drawn anime style, clean lines, soft cel shading'],
  ['3D render', 'polished 3D render, soft studio lighting'],
  ['Pixel art', '16-bit pixel art, limited palette'],
];

export class BadRequest extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function dimensions(aspect, megapixels) {
  const [a, b] = aspect.split(':').map(Number);
  const pixels = megapixels * 1024 * 1024;
  const snap = v => Math.floor((v + 0.001) / 16) * 16;
  return { width: snap(Math.sqrt(pixels * a / b)), height: snap(Math.sqrt(pixels * b / a)) };
}

function pick(value, allowed, label, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!allowed.includes(value)) throw new BadRequest(`This model doesn't support that ${label}.`);
  return value;
}

function number(value, label, min, max, integer) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n)))
    throw new BadRequest(`${label} must be ${integer ? 'a whole number ' : ''}from ${min} to ${max}.`);
  return n;
}

// Checks what the browser sent against what the model supports.
export function normalize(shape, raw) {
  const resolutions = Object.keys(shape.resolutions ?? shape.tiers ?? {});
  const text = (v, max, label) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s.length > max) throw new BadRequest(`${label} is too long (${max} characters at most).`);
    return s;
  };
  const s = {
    prompt: text(raw.prompt, 5000, 'The prompt'),
    style: text(raw.style, 500, 'The style'),
    aspect: pick(raw.aspect, shape.aspects, 'aspect ratio', shape.aspects[0]),
    count: number(raw.count, 'Variations', 1, shape.maxImages, true) ?? 1,
    seed: number(raw.seed, 'Seed', 0, 2147483000, true),
  };
  if (resolutions.length) s.resolution = pick(raw.resolution, resolutions, 'resolution', resolutions[0]);
  if (shape.guidance) s.guidance = number(raw.guidance, 'Prompt strength', shape.guidance.min, shape.guidance.max);
  if (shape.negative) s.negative = text(raw.negative, 500, 'The "leave out" text');
  for (const o of shape.options ?? []) s[o.key] = pick(raw[o.key], o.values, o.label.toLowerCase(), o.default);
  return s;
}

export const fullPrompt = s => (s.style ? `${s.prompt}\n\nStyle: ${s.style}` : s.prompt);

export function costPerImage(model, s, live) {
  let usd = model.price.usd;
  let source = 'list';
  if (!model.price.fixed && live && live.per === model.price.per) { usd = live.usd; source = 'live'; }
  for (const [key, table] of Object.entries(model.price.byOption ?? {})) usd = table[s[key]];
  if (model.tiers) usd *= model.tiers[s.resolution];
  if (model.price.per === 'megapixel') {
    const { width, height } = dimensions(s.aspect, model.resolutions[s.resolution]);
    usd *= Math.ceil(width * height / (1024 * 1024));
  }
  return { usd, source };
}

// One entry per API call. Models without num_images get one call per picture.
export function falRequests(model, s) {
  const input = { prompt: fullPrompt(s) };
  if (model.aspectParam) input.aspect_ratio = s.aspect;
  else input.image_size = dimensions(s.aspect, model.resolutions[s.resolution]);
  if (model.tiers) input.resolution = s.resolution;
  if (model.guidance && s.guidance !== undefined) input.guidance_scale = s.guidance;
  if (s.negative) input.negative_prompt = s.negative;
  for (const o of model.options ?? []) input[o.key] = s[o.key];
  if (model.safety) input.enable_safety_checker = true;
  if (model.batch) return [{ count: s.count, input: { ...input, num_images: s.count, seed: s.seed } }];
  return Array.from({ length: s.count }, (_, i) => ({ count: 1, input: { ...input, seed: s.seed + i } }));
}
