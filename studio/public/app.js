const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in n ? n[k] = v : n.setAttribute(k, v);
  n.append(...kids);
  return n;
};
const usd = v => `$${v > 0 && v < 0.1 ? v.toFixed(3) : v.toFixed(2)}`;

let state;
let choice = { source: 'fal', model: null, hf: null };
let style = '';
let tool = 'text-to-photo';
let reader = null; // the chosen vision model
let readers = null; // both services' vision models
let photo = null; // id of the uploaded photo
let quote = null;
let quoteRun = 0;
let currentJob = null;

let toastTimer;
function toast(text) {
  // An open dialog covers the page, so the message has to sit inside it.
  ($('sheet').open ? $('sheet') : document.body).append($('toast'));
  $('toast').textContent = text;
  $('toast').classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('on'), 5000);
}

async function api(path, method = 'GET', body) {
  let res;
  try {
    res = await fetch(path, {
      method, headers: { 'X-Studio': '1', ...(body && { 'Content-Type': body instanceof Blob ? body.type : 'application/json' }) },
      body: body instanceof Blob ? body : body && JSON.stringify(body),
    });
  } catch { throw new Error("Can't reach the server. Check your connection."); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') showLogin();
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
  return data;
}
const guarded = fn => async (...args) => { try { return await fn(...args); } catch (e) { toast(e.message); } };

// ---------- sign in ----------
function showLogin() {
  $('main').hidden = true; $('login').hidden = false;
  if ($('sheet').open) $('sheet').close();
}
$('login').addEventListener('submit', async e => {
  e.preventDefault();
  $('login-error').textContent = '';
  try {
    await api('/api/login', 'POST', { password: $('password').value });
    $('password').value = '';
    await enter();
  } catch (err) { $('login-error').textContent = err.message; }
});
$('logout').onclick = guarded(async () => { await api('/api/logout', 'POST'); location.reload(); });

// ---------- form ----------
const falModel = () => state.models.find(m => m.id === choice.model);
const shape = () => (choice.source === 'hf' ? state.hfShape : falModel());

function select(name, label, values, value) {
  const s = el('select', { name, id: `c-${name}` }, ...values.map(v => el('option', { value: v }, String(v))));
  if (values.map(String).includes(String(value))) s.value = value;
  return el('div', { className: 'field' }, el('label', { htmlFor: s.id }, label), s);
}

function values() {
  const v = {};
  for (const c of $('controls').querySelectorAll('[name]')) v[c.name] = c.value;
  return v;
}

function renderTool() {
  for (const b of $('tools').children) b.setAttribute('aria-pressed', b.dataset.tool === tool);
  for (const n of document.querySelectorAll('[data-for]')) n.hidden = n.dataset.for !== tool;
  $('run').textContent = tool === 'photo-to-text' ? 'Read photo' : 'Generate';
  if (tool === 'text-to-photo') return renderControls();
  $('question-field').hidden = $('mode').value !== 'question';
  $('photo-preview').hidden = !photo;
  if (photo) $('photo-preview').src = `/media/${photo}`;
  $('photo-label').textContent = photo ? 'Change photo' : 'Add a photo';
  $('model-name').textContent = reader?.name ?? 'Loading…';
  $('model-note').textContent = reader ? readerNote(reader) : '';
  keyNotice(reader?.source);
  updateQuote();
}
const readerNote = m => `${m.source === 'hf' ? `Hugging Face, ${m.provider}` : 'fal.ai'} · $${+m.input.toFixed(3)} in, $${+m.output.toFixed(3)} out per million tokens`;
for (const b of $('tools').children) b.onclick = guarded(async () => {
  tool = b.dataset.tool; renderTool();
  if (tool === 'photo-to-text' && !reader) await loadReaders();
});
async function loadReaders() {
  const r = await api('/api/read/models');
  readers = { fal: r.fal.map(m => ({ ...m, source: 'fal' })), hf: r.hf.map(m => ({ ...m, source: 'hf' })) };
  const list = state.keys.fal || !state.keys.hf ? readers.fal : readers.hf;
  // Start on a small, cheap, well-known model rather than whichever is newest.
  reader ??= list.find(m => /flash|haiku|-mini\b/i.test(m.id)) ?? list[0] ?? null;
  if (tool === 'photo-to-text') renderTool();
}
$('mode').onchange = renderTool;

// Shrinks the photo in the browser. That also turns iPhone HEIC files into JPEG
// and drops hidden details such as where the photo was taken.
async function addPhoto(blob) {
  let bitmap;
  try { bitmap = await createImageBitmap(blob); }
  catch { throw new Error("This browser can't open that file. Try a JPEG or PNG."); }
  const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
  const canvas = el('canvas', { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) });
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const jpeg = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.9));
  photo = (await api('/api/uploads', 'POST', jpeg)).id;
  renderTool();
}
$('photo-file').onchange = guarded(async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await addPhoto(file);
});
const readThis = async id => {
  const res = await fetch(`/media/${id}`);
  if (!res.ok) throw new Error('That picture could not be opened.');
  tool = 'photo-to-text';
  await addPhoto(await res.blob());
  if (!reader) await loadReaders();
  show('create'); scrollTo(0, 0);
};
$('photo-from-history').onclick = guarded(async () => {
  const { jobs } = await api('/api/jobs?pictures=1');
  const pics = jobs.flatMap(j => j.assets);
  sheet('Pick a picture', pics.length ? el('div', { className: 'pics' }, ...pics.map(a => el('button', {
    type: 'button', 'aria-label': 'Use this picture', onclick: guarded(async () => { await readThis(a.id); $('sheet').close(); }),
  }, el('img', { src: `/media/${a.id}`, alt: '', loading: 'lazy' })))) : el('p', {}, "You haven't made any pictures yet."));
});

function keyNotice(source) {
  $('key-notice').hidden = !source || state.keys[source];
  $('key-notice').textContent = `Add ${source === 'hf' ? 'HF_TOKEN' : 'FAL_KEY'} to the server's .env file and restart it to use this model.`;
}

function renderControls(keep = values()) {
  const m = shape();
  const guidanceDefault = m.guidance?.optional ? '' : m.guidance?.default;
  const parts = [select('aspect', 'Aspect ratio', m.aspects, keep.aspect ?? '1:1')];
  const res = Object.keys(m.resolutions ?? m.tiers ?? {});
  if (res.length > 1) parts.push(select('resolution', 'Resolution', res, keep.resolution));
  parts.push(select('count', 'Variations', Array.from({ length: m.maxImages }, (_, i) => i + 1), keep.count ?? 1));
  for (const o of m.options ?? []) parts.push(select(o.key, o.label, o.values, keep[o.key] ?? o.default));
  if (choice.source === 'hf') parts.push(select('provider', 'Hosted by', choice.hf.providers, keep.provider));
  parts.push(el('div', { className: 'field' }, el('label', { htmlFor: 'c-seed' }, 'Seed'),
    el('input', { id: 'c-seed', name: 'seed', type: 'number', min: 0, max: 2147483000, step: 1, inputMode: 'numeric', placeholder: 'Random', value: keep.seed ?? '' })));
  if (m.guidance) {
    const g = m.guidance;
    const input = el('input', { id: 'c-guidance', name: 'guidance', type: 'number', min: g.min, max: g.max, step: g.step, inputMode: 'decimal', placeholder: 'Model default' });
    const kept = keep.guidance;
    input.value = kept !== undefined && kept !== '' && +kept >= g.min && +kept <= g.max ? kept : guidanceDefault;
    parts.push(el('div', { className: 'field' }, el('label', { htmlFor: 'c-guidance' }, 'Prompt strength'), input));
  }
  if (m.negative) parts.push(el('div', { className: 'field wide' }, el('label', { htmlFor: 'c-negative' }, 'Leave out'),
    el('input', { id: 'c-negative', name: 'negative', maxLength: 500, placeholder: 'Things you don\'t want in the picture', value: keep.negative ?? '' })));
  $('controls').replaceChildren(...parts);
  $('model-name').textContent = choice.source === 'hf' ? choice.hf.id : m.name;
  $('model-note').textContent = choice.source === 'hf' ? 'Hugging Face' : m.note;
  keyNotice(choice.source);
  updateQuote();
}

function renderStyles() {
  const all = [{ name: 'None', text: '' }, ...state.styles];
  if (!all.some(s => s.text === style)) all.push({ name: 'From history', text: style });
  $('styles').replaceChildren(...all.map(s => el('button', {
    type: 'button', 'aria-pressed': s.text === style, onclick: () => { style = s.text; renderStyles(); },
  }, s.name)));
}

const payload = () => (tool === 'photo-to-text' ? {
  tool, source: reader?.source, model: reader?.id, mode: $('mode').value, question: $('question').value, upload: photo,
} : {
  tool,
  ...values(), source: choice.source, model: choice.source === 'hf' ? choice.hf.id : choice.model,
  prompt: $('prompt').value, style,
});

const BASIS = { live: 'current fal.ai price', list: 'from the price list, may be out of date', assumed: 'assumed cost', most: 'real cost is recorded after the run' };
let quoteTimer;
function updateQuote() {
  quote = null; $('run').disabled = true;
  if (tool === 'photo-to-text' && !reader) return;
  $('estimate').replaceChildren(el('strong', {}, 'Estimating…'), el('small', {}, budgetText()));
  clearTimeout(quoteTimer);
  const run = ++quoteRun;
  quoteTimer = setTimeout(async () => {
    try {
      const { prompt, ...rest } = payload();
      const q = await api('/api/quote', 'POST', rest);
      if (run !== quoteRun) return;
      quote = q; state.budget = q.budget;
      renderEstimate();
    } catch (e) {
      if (run === quoteRun) $('estimate').replaceChildren(el('strong', {}, 'No estimate'), el('small', {}, e.message));
    }
  }, 250);
}
const budgetText = () => `${usd(state.budget.spent)} of ${usd(state.budget.limit)} used this month`;
function renderEstimate() {
  if (!quote) return;
  const over = quote.budget.spent + quote.usd > quote.budget.limit + 1e-9;
  $('estimate').replaceChildren(
    el('strong', {}, `${quote.basis === 'most' ? 'Up to about' : 'About'} ${usd(quote.usd)}`), el('small', {}, BASIS[quote.basis]),
    el('small', {}, over ? 'This would pass your monthly limit.' : budgetText()));
  $('run').disabled = over || !state.keys[tool === 'photo-to-text' ? reader.source : choice.source];
}
$('controls').addEventListener('input', updateQuote);

let pendingId = null;
$('create').addEventListener('submit', async e => {
  e.preventDefault();
  if (tool === 'photo-to-text') {
    if (!photo) return toast('Add a photo first.');
    if ($('mode').value === 'question' && !$('question').value.trim()) { $('question').focus(); return toast('Type your question first.'); }
  } else if (!$('prompt').value.trim()) { $('prompt').focus(); return toast('Write a prompt first.'); }
  if (!quote || $('run').disabled) return;
  $('run').disabled = true;
  // Reused if the connection drops, so tapping again can't pay twice.
  pendingId ??= newId();
  try {
    const job = await api('/api/jobs', 'POST', { ...payload(), id: pendingId, approvedUsd: quote.usd });
    pendingId = null;
    follow(job);
    updateQuote();
  } catch (err) {
    toast(err.message);
    if (err.status) pendingId = null;
    err.status === 409 ? updateQuote() : renderEstimate();
  }
});
// crypto.randomUUID is missing on plain http, which home Wi-Fi use relies on.
function newId() {
  const h = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  return h.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}

async function follow(job) {
  currentJob = job.id;
  const show = j => $('current').replaceChildren(jobCard(j));
  show(job);
  $('current').scrollIntoView({ behavior: 'smooth', block: 'center' });
  while (job.status === 'running' && currentJob === job.id) {
    await new Promise(r => setTimeout(r, 2000));
    try {
      const r = await api(`/api/jobs/${job.id}`);
      job = r.job; state.budget = r.budget;
    } catch (e) { if (e.status) return; }
  }
  if (currentJob === job.id) { show(job); if (quote) quote.budget = state.budget; renderEstimate(); }
}

// ---------- pictures ----------
function jobCard(job) {
  const reading = job.tool === 'photo-to-text';
  const title = reading ? job.settings.question || state.modes.find(m => m.id === job.settings.mode)?.label : job.settings.prompt;
  const card = el('article', { className: 'job' },
    el('p', { className: 'prompt' }, title),
    el('small', {}, `${job.modelName} · ${new Date(job.created).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · ${usd(job.usd)}`));
  if (job.status === 'running') card.append(el('div', { className: 'working' }), el('p', {}, `${reading ? 'Reading your photo' : 'Making your picture'}. You can close the app; it will be in History.`));
  if (reading) card.append(el('img', { className: 'source', src: `/media/${job.upload}`, alt: 'The photo that was read', loading: 'lazy' }));
  if (job.output) card.append(el('div', { className: 'output', tabIndex: 0 }, job.output),
    el('div', { className: 'row' },
      el('button', { type: 'button', onclick: () => copy(job.output) }, 'Copy text'),
      el('button', { type: 'button', onclick: () => {
        tool = 'text-to-photo'; $('prompt').value = job.output.slice(0, 5000); renderTool(); show('create'); scrollTo(0, 0);
      } }, 'Use as prompt')));
  if (job.assets.length) card.append(el('div', { className: 'pics' }, ...job.assets.map(a =>
    el('button', { type: 'button', className: a.favorite ? 'fav' : '', 'aria-label': 'Open picture', onclick: e => openPicture(job, a, e.currentTarget) },
      el('img', { src: `/media/${a.id}`, alt: job.settings.prompt.slice(0, 120), loading: 'lazy' })))));
  if (job.note) card.append(el('p', { className: job.status === 'failed' ? 'error' : 'hint' }, job.note));
  if (job.status !== 'running') card.append(el('div', { className: 'row' },
    el('button', { type: 'button', className: 'quiet', onclick: guarded(() => reuse(job)) }, 'Use these settings'),
    el('button', { type: 'button', className: 'quiet', onclick: guarded(async () => {
      if (!confirm(job.assets.length ? 'Delete this run and its pictures?' : reading ? 'Delete this run, its text and its photo?' : 'Delete this run?')) return;
      await api(`/api/jobs/${job.id}`, 'DELETE');
      if (photo && photo === job.upload) { photo = null; if (tool === 'photo-to-text') renderTool(); }
      card.remove();
    }) }, 'Delete')));
  return card;
}

async function copy(text) {
  // The clipboard API is missing on plain http, which home Wi-Fi use relies on.
  if (navigator.clipboard) await navigator.clipboard.writeText(text).catch(() => {});
  else {
    const t = el('textarea', { value: text, className: 'visually-hidden' });
    document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  toast('Copied.');
}

function sheet(title, ...body) {
  $('sheet-title').textContent = title;
  $('sheet-body').replaceChildren(...body);
  if (!$('sheet').open) $('sheet').showModal();
  $('sheet').scrollTop = 0;
}
$('close-sheet').onclick = () => $('sheet').close();
$('sheet').addEventListener('click', e => { if (e.target === $('sheet')) $('sheet').close(); });

function openPicture(job, a, thumb) {
  const fav = el('button', { type: 'button' });
  const label = () => { fav.textContent = a.favorite ? '★ Favorite' : '☆ Add to favorites'; fav.setAttribute('aria-pressed', !!a.favorite); };
  label();
  fav.onclick = guarded(async () => {
    await api(`/api/assets/${a.id}/favorite`, 'PUT', { on: !a.favorite });
    a.favorite = a.favorite ? 0 : 1; label(); thumb.classList.toggle('fav', !!a.favorite);
  });
  const s = job.settings;
  const rows = [['Prompt', s.prompt], ['Style', s.style], ['Leave out', s.negative], ['Model', job.modelName], ['Aspect ratio', s.aspect],
    ['Resolution', s.resolution], ['Prompt strength', s.guidance], ['Seed', a.seed]].filter(r => r[1] !== undefined && r[1] !== null && r[1] !== '');
  sheet('Picture',
    el('img', { className: 'big', src: `/media/${a.id}`, alt: s.prompt.slice(0, 120) }),
    el('div', { className: 'row' }, el('a', { className: 'button', href: `/media/${a.id}?download=1`, download: '' }, 'Download'), fav,
      el('button', { type: 'button', onclick: guarded(async () => { await reuse(job, a.seed); $('sheet').close(); }) }, 'Use these settings'),
      el('button', { type: 'button', onclick: guarded(async () => { await readThis(a.id); $('sheet').close(); }) }, 'Read this picture')),
    el('dl', {}, ...rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, String(v))])));
}

async function reuse(job, seed) {
  if (job.tool === 'photo-to-text') {
    if (!readers) await loadReaders();
    const m = readers[job.source].find(x => x.id === job.model);
    if (!m) throw new Error('That model is not available right now.');
    reader = m; tool = job.tool; photo = job.upload;
    $('mode').value = job.settings.mode; $('question').value = job.settings.question ?? '';
    renderTool(); show('create'); scrollTo(0, 0);
    return;
  }
  tool = 'text-to-photo';
  if (job.source === 'hf') choice = { source: 'hf', model: null, hf: { id: job.model, providers: [job.settings.provider] } };
  else if (state.models.some(m => m.id === job.model)) choice = { source: 'fal', model: job.model, hf: null };
  else throw new Error('That model is no longer in the app.');
  $('prompt').value = job.settings.prompt;
  style = job.settings.style;
  renderStyles();
  renderTool();
  renderControls({ ...job.settings, seed: seed ?? job.settings.seed });
  show('create');
  scrollTo(0, 0);
}

// ---------- models ----------
const modelOption = (name, note, on, pick) => el('button', {
  type: 'button', className: 'option', 'aria-pressed': on, onclick: () => { pick(); $('sheet').close(); renderTool(); },
}, el('span', {}, name), el('small', {}, note));

function openReaders() {
  if (!readers) return;
  const search = el('input', { type: 'search', placeholder: 'Search models', 'aria-label': 'Search models' });
  const list = el('div');
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const group = (title, models) => {
      const found = models.filter(m => `${m.id} ${m.name}`.toLowerCase().includes(q));
      return found.length ? [el('h3', {}, title), ...found.map(m => modelOption(m.name, readerNote(m), reader === m, () => { reader = m; }))] : [];
    };
    const parts = [...group('fal.ai', readers.fal), ...group('Hugging Face', readers.hf)];
    list.replaceChildren(...(parts.length ? parts : [el('p', { className: 'hint' }, 'No models found.')]));
  };
  search.oninput = draw; draw();
  sheet('Choose a model', search, list);
}

$('open-models').onclick = () => {
  if (tool === 'photo-to-text') return openReaders();
  const search = el('input', { type: 'search', placeholder: 'Search Hugging Face models', 'aria-label': 'Search Hugging Face models' });
  const list = el('div');
  const more = el('button', { type: 'button', className: 'option', hidden: true }, 'Show more');
  let cursor = null, run = 0, timer;
  const load = async reset => {
    const mine = ++run;
    if (reset) cursor = null;
    more.disabled = true;
    try {
      const r = await api(`/api/hf/models?${new URLSearchParams({ q: search.value, cursor: cursor ?? '' })}`);
      if (mine !== run) return;
      if (reset) list.replaceChildren();
      list.append(...r.models.map(m => option(m.id, `${m.likes.toLocaleString()} likes · ${m.providers.join(', ')}`,
        choice.hf?.id === m.id, () => { choice = { source: 'hf', model: null, hf: m }; })));
      cursor = r.cursor; more.hidden = !cursor;
      if (!list.children.length) list.replaceChildren(el('p', { className: 'hint' }, 'No models found.'));
    } catch (e) { if (mine === run) toast(e.message); }
    if (mine === run) more.disabled = false;
  };
  const option = modelOption;
  search.oninput = () => { clearTimeout(timer); timer = setTimeout(() => load(true), 350); };
  more.onclick = () => load(false);
  sheet('Choose a model', el('h3', {}, 'fal.ai'),
    ...state.models.map(m => option(m.name, m.note, choice.model === m.id, () => { choice = { source: 'fal', model: m.id, hf: null }; })),
    el('h3', {}, 'Hugging Face'), search, list, more);
  load(true);
};

// ---------- saved prompts and styles ----------
async function refresh() { state = await api('/api/state'); }
$('save-prompt').onclick = guarded(async () => {
  await api('/api/prompts', 'POST', { text: $('prompt').value });
  await refresh(); toast('Prompt saved.');
});
$('open-prompts').onclick = () => {
  const list = el('ul', { className: 'list' }, ...state.prompts.map(p => {
    const li = el('li', {}, el('span', {}, p.text),
      el('button', { type: 'button', onclick: () => { $('prompt').value = p.text; $('sheet').close(); } }, 'Use'),
      el('button', { type: 'button', onclick: guarded(async () => { await api(`/api/prompts/${p.id}`, 'DELETE'); li.remove(); await refresh(); }) }, 'Delete'));
    return li;
  }));
  sheet('Saved prompts', state.prompts.length ? list : el('p', {}, 'Nothing saved yet. Write a prompt and tap "Save prompt".'));
};
$('add-style').addEventListener('submit', e => {
  e.preventDefault();
  guarded(async () => {
    await api('/api/styles', 'POST', { name: $('style-name').value, text: $('style-text').value });
    e.target.reset(); await refresh(); renderStyles(); renderSettings();
  })();
});

// ---------- history ----------
let oldest = null;
const loadHistory = guarded(async reset => {
  if (reset) { oldest = null; $('history').replaceChildren(); }
  const q = new URLSearchParams();
  if (oldest) q.set('before', oldest);
  if ($('only-favorites').checked) q.set('favorites', '1');
  const r = await api(`/api/jobs?${q}`);
  $('history').append(...r.jobs.map(jobCard));
  if (r.jobs.length) oldest = r.jobs.at(-1).created;
  $('more').hidden = !r.more;
  if (!$('history').children.length) $('history').append(el('p', { className: 'hint' },
    $('only-favorites').checked ? 'No favorites yet. Open a picture to add one.' : 'Your pictures and texts will appear here.'));
});
$('more').onclick = () => loadHistory(false);
$('only-favorites').onchange = () => loadHistory(true);

// ---------- settings ----------
function renderSettings() {
  $('spent').textContent = `${budgetText()}, by the app's own estimates. Your provider's bill is the final word.`;
  $('limit').value = state.budget.limit;
  $('hf-cost').value = state.hfImageCost;
  $('connections').textContent = `fal.ai: ${state.keys.fal ? 'key set' : 'no key'}. Hugging Face: ${state.keys.hf ? 'token set' : 'no token'}. Keys are set on the server.`;
  const mine = state.styles.filter(s => s.id);
  $('my-styles').replaceChildren(...mine.map(s => el('li', {}, el('span', {}, `${s.name}: ${s.text}`),
    el('button', { type: 'button', onclick: guarded(async () => { await api(`/api/styles/${s.id}`, 'DELETE'); await refresh(); if (style === s.text) style = ''; renderStyles(); renderSettings(); }) }, 'Delete'))));
}
$('settings').addEventListener('submit', e => {
  e.preventDefault();
  guarded(async () => {
    await api('/api/settings', 'PUT', { limit: $('limit').valueAsNumber, hfImageCost: $('hf-cost').valueAsNumber });
    await refresh(); renderSettings(); updateQuote(); toast('Saved.');
  })();
});

function show(tab) {
  for (const b of document.querySelectorAll('nav button')) b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
  for (const t of ['create', 'history', 'settings']) $(`tab-${t}`).hidden = t !== tab;
}
for (const b of document.querySelectorAll('nav button')) b.onclick = guarded(async () => {
  show(b.dataset.tab);
  if (b.dataset.tab === 'history') await loadHistory(true);
  if (b.dataset.tab === 'settings') { await refresh(); renderSettings(); }
});

async function enter() {
  await refresh();
  choice.model ??= state.models[0].id;
  $('login').hidden = true; $('main').hidden = false;
  $('mode').replaceChildren(...state.modes.map(m => el('option', { value: m.id }, m.label)));
  renderStyles(); renderTool(); show('create');
}
enter().catch(e => { if (e.status !== 401) { showLogin(); $('login-error').textContent = e.message; } });
