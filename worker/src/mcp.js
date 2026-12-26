// Ready. Set. – Connector für Claude (MCP, Streamable HTTP, ohne Sitzungen)
// Adresse: https://<worker>/mcp/<MCP_TOKEN>  – das Token ist das Passwort, die Adresse bleibt geheim.
// Liest und schreibt dasselbe verschlüsselte Paket wie „Geräte koppeln“ in der App.
//
// Secrets (nur hier, nie in der App):
//   MCP_TOKEN            langer Zufallswert, Teil der Connector-Adresse
//   RS_SYNC_ID           Paket-Id aus dem Kopplungscode (abgeleitet, siehe unten)
//   RS_SYNC_KEY          AES-Schlüssel aus dem Kopplungscode, Base64
//   INTERVALS_API_KEY    optional: Intervals.icu → Settings → Developer Settings
// Id und Schlüssel werden aus dem Kopplungscode abgeleitet wie in der App (PBKDF2, 200 000 Runden).
// Workers erlauben höchstens 100 000 Runden, deshalb liegt das Ergebnis hier und nicht der Code selbst.

const APP_SRC = 'https://alxwll.github.io/readyset/index.html';
const KG_KINDS = /kg$/i;

export async function mcp(req, env) {
  if (req.method === 'GET') return new Response('Ready. Set. MCP – nur POST', { status: 405, headers: { Allow: 'POST' } });
  if (req.method !== 'POST') return new Response(null, { status: 405 });
  let msg;
  try { msg = await req.json(); } catch { return rpcOut({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const batch = Array.isArray(msg) ? msg : [msg];
  const out = [];
  for (const m of batch) {
    if (m.id === undefined || m.id === null) continue; // notifications
    out.push(await handle(m, env));
  }
  if (!out.length) return new Response(null, { status: 202 });
  return rpcOut(Array.isArray(msg) ? out : out[0]);
}
const rpcOut = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });

async function handle(m, env) {
  const ok = result => ({ jsonrpc: '2.0', id: m.id, result });
  try {
    if (m.method === 'initialize') return ok({
      protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'Ready. Set.', version: '1.0.0' },
      instructions: 'Ready. Set. ist Alex\' Fitness-App. Gewichte in kg je Übung, Bänder als Farbe. Gewichte nur nach oben ändern, außer Alex sagt ausdrücklich etwas anderes. Übungen werden über ihren Schlüssel (z. B. kbgoblet) angesprochen; list_exercises zeigt Schlüssel und Namen. Geplante Einheiten mit plan_session eintragen (Auftrag oder fertiges Workout passend zu Ziel, Equipment und Befinden, keine festen Lifter-Standardpläne); sie erscheinen in der Wochenleiste und am Tag statt des Workouts des Tages.',
    });
    if (m.method === 'ping') return ok({});
    if (m.method === 'tools/list') return ok({ tools: TOOLS.map(({ run, ...t }) => t) });
    if (m.method === 'tools/call') {
      const t = TOOLS.find(x => x.name === m.params.name);
      if (!t) return { jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unbekanntes Tool' } };
      try {
        const r = await t.run(m.params.arguments || {}, env);
        return ok({ content: [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }] });
      } catch (e) {
        return ok({ isError: true, content: [{ type: 'text', text: String(e && e.message || e) }] });
      }
    }
    return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
  } catch (e) {
    return { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e && e.message || e) } };
  }
}

/* ---------- Paket lesen und schreiben ---------- */
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const pipe = async (u8, t) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(t)).arrayBuffer());
async function key(env) {
  if (!env.RS_SYNC_ID || !env.RS_SYNC_KEY) throw new Error('RS_SYNC_ID / RS_SYNC_KEY fehlen als Secret im Worker.');
  return crypto.subtle.importKey('raw', unb64(env.RS_SYNC_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function load(env) {
  const raw = await env.RS.get(`s:${env.RS_SYNC_ID}`);
  if (!raw) throw new Error('Kein Ready. Set.-Paket gefunden. Ist „Geräte koppeln“ in der App aktiv?');
  const cur = JSON.parse(raw), [tag, b] = String(cur.blob).split('.'), u = unb64(b), k = await key(env);
  let data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12) }, k, u.slice(12)));
  if (tag === 'g1') data = await pipe(data, new DecompressionStream('gzip'));
  return { cur, d: JSON.parse(new TextDecoder().decode(data)) };
}
async function store(env, d, base) {
  const k = await key(env), iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await pipe(new TextEncoder().encode(JSON.stringify(d)), new CompressionStream('gzip'));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, data));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  const keyName = `s:${env.RS_SYNC_ID}`, now = JSON.parse(await env.RS.get(keyName) || 'null');
  if (now && now.rev !== base) return false; // inzwischen hat ein Gerät geschrieben
  await env.RS.put(keyName, JSON.stringify({ blob: 'g1.' + b64(out), rev: crypto.randomUUID(), t: Date.now() }), { expirationTtl: 60 * 60 * 24 * 400 });
  return true;
}
/* change → write, retried on a concurrent device write */
async function edit(env, fn) {
  for (let i = 0; i < 3; i++) {
    const { cur, d } = await load(env);
    const res = fn(d);
    if (res && res.noWrite) return res;
    const devs = d.devices || {}; devs.claude = { name: 'Claude', t: Date.now() }; d.devices = devs;
    if (await store(env, d, cur.rev)) return res;
  }
  throw new Error('Ready. Set. wurde gerade von einem Gerät geändert. Bitte noch einmal versuchen.');
}

/* ---------- Übungsnamen aus der App ---------- */
let NAMES = null, NAMES_T = 0;
async function names(env) {
  if (NAMES && Date.now() - NAMES_T < 6 * 3600e3) return NAMES;
  const m = {};
  try {
    const src = await (await fetch(env.APP_SRC || APP_SRC, { cf: { cacheTtl: 3600 } })).text();
    const base = {};
    for (const x of src.matchAll(/^\s*([a-zA-Z0-9_]+):(?:[A-Za-z]+\()?\{((?:(?:[a-z]+:[^,{}]*|\.\.\.[^,{}]*\)),)*?)name:'([^']*)'(.{0,400})/gm)) {
      const reg = (x[4].match(/region:'([a-z]+)'/) || [])[1] || '';
      m[x[1]] = { name: x[3], region: reg };
      if (/props:(?:\[[^\]]{0,80})?DB2/.test(x[2] + x[4])) m[x[1]].impl = 2;
      const c = x[2].match(/clone\(EX\.([a-zA-Z0-9_]+)\)/); if (c) base[x[1]] = c[1];
    }
    for (const [k, b] of Object.entries(base)) if (!m[k].region && m[b]) m[k].region = m[b].region; /* variants inherit the region */
    const sided = src.match(/const SIDED=new Set\(\[([^\]]*)\]/);
    if (sided) for (const k of sided[1].match(/[a-zA-Z0-9_]+/g) || []) if (m[k]) m[k].sided = true;
  } catch { /* names are a nicety */ }
  NAMES = m; NAMES_T = Date.now(); return m;
}
const nm = (N, k) => (N[k] && N[k].name) || k;

/* ---------- Log-Text wie für Intervals ---------- */
const GROUPS = [['Beine', ['lower']], ['Oberkörper', ['upper']], ['Core/Power', ['core', 'full', 'cardio', 'power']], ['Mobilität', ['mobility']]];
const fmtMin = ms => Math.round(ms / 60000) + ' Min.';
const de = n => String(n).replace('.', ',');
const berlinOffset = day => { const h = new Date(day + 'T12:00:00Z').toLocaleString('en-US', { timeZone: 'Europe/Berlin', hour: 'numeric', hour12: false }); return '+' + String(+h - 12).padStart(2, '0') + ':00'; };
const berlin = t => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(new Date(t));
function sessText(s, N, loadNow) {
  const head = ['Ready. Set.', s.name, s.level && s.level[0].toUpperCase() + s.level.slice(1), fmtMin(s.ms || 0), s.reps ? s.reps + ' Wdh.' : '',
    s.part != null ? `${s.part} % (vorzeitig beendet)` : '', s.skipped ? s.skipped + ' übersprungen' : '', s.rating ? 'Gefühl: ' + ({ easy: 'zu leicht', good: 'genau richtig', hard: 'zu schwer' }[s.rating] || s.rating) : '']
    .filter(Boolean).join(' · ');
  const reps = s.log || s.done || {}, ld = s.load || {};
  const item = k => { const w = ld[k] || (!s.load && loadNow && loadNow[k]) || ''; const r = reps[k];
    return [nm(N, k), w ? de(w) : '', r && r.length ? r.join('/') : ''].filter(Boolean).join(' '); };
  const lines = [head], used = new Set();
  for (const [label, regs] of GROUPS) {
    const ks = (s.ex || []).filter(k => regs.includes((N[k] || {}).region));
    ks.forEach(k => used.add(k));
    if (ks.length) lines.push(label + ': ' + ks.map(item).join(' · '));
  }
  const rest = (s.ex || []).filter(k => !used.has(k));
  if (rest.length) lines.push('Weitere: ' + rest.map(item).join(' · '));
  return lines.join('\n');
}

/* ---------- Kraftsätze für Intervals.icu ----------
   Intervals speichert seit Dez. 2026 Kraftsätze im Feld `strength` der Aktivität:
   {exercises:[{id, name, measure, per_side?, implements?, sets:[{reps?, seconds?, kg?, type?}]}]}.
   id ist ein Name aus der Übungsliste (wavio.co/exercises, z. B. „kettlebell-swing“); eine unbekannte id
   zeigt Intervals nur mit Namen an. kg gilt je Gerät (Kurzhantel), implements 2 = zwei Hanteln.
   Mehrere Quellen (Ready. Set., Lyfta) landen in derselben Einheit: was jede Quelle geschrieben hat,
   merkt sich der Worker in KV (str:<Aktivität>) und schreibt die Summe. */
const IDMAP = { dbrdl: 'dumbbell-romanian-deadlift', dbrow: 'bent-over-dumbbell-rows-two-arms', dbpress: 'shoulder-press-dumbbells',
  dbfloorpress: 'dumbbell-floor-press', dbthruster: 'dumbbell-thruster', dblunge: 'dumbbell-lunges-standing', kbswing: 'kettlebell-swing',
  kbgoblet: 'dumbbell-goblet-squat', kbrussiantwist: 'russian-twist', ballrussiantwist: 'russian-twist', kbhalo: 'kettlebell-halo',
  dbstepup: 'weighted-step-ups', bbrow: 'bent-over-rowing', bbpress: 'shoulder-press-barbell', bbthruster: 'thruster', bbhangclean: 'hang-clean',
  bbhipthrust: 'hip-thrust', dbbenchpress: 'benchpress-dumbbells', dbbulgarian: 'bulgarian-squat-with-dumbbells', dbpullover: 'pullover',
  dbskull: 'skullcrusher-dumbbells', wallball: 'wall-balls', bandlatpull: 'band-lat-pulldown', bandchestpress: 'band-chest-press', bandrow: 'band-bent-over-row',
  pushup: 'push-up', situp: 'sit-ups', burpee: 'burpees', lunge: 'lunges', reverselunge: 'reverse-lunges', bridge: 'glute-bridge', climber: 'mountain-climbers',
  dblateral: 'lateral-raises', boxjump: 'box-jumps', dips: 'dips', vup: 'v-up', deadbug: 'deadbug', birddog: 'bird-dog', superman: 'superman', pullup: 'pull-ups',
  chinup: 'chin-up', calfraise: 'double-leg-calf-raise' };
const slug = t => String(t).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'exercise';
function sessStrength(s, N, loadNow) {
  const reps = s.log || {}, ld = s.load || (!s.load && loadNow) || {}, out = [];
  for (const k of s.ex || []) {
    const r = reps[k]; if (!r || !r.length) continue; /* nur gezählte Sätze; Zeitübungen bleiben im Text */
    const w = ld[k], kg = w && KG_KINDS.test(String(w)) ? parseKg(w) : null, info = N[k] || {};
    const e = { id: IDMAP[k] || slug(nm(N, k)), name: nm(N, k), measure: kg ? 'weight_reps' : 'reps',
      sets: r.map(n => kg ? { reps: n, kg } : { reps: n }) };
    if (info.sided) e.per_side = true;
    if (kg && info.impl === 2) e.implements = 2;
    out.push(e);
  }
  return out;
}
const iAuth = env => { if (!env.INTERVALS_API_KEY) throw new Error('INTERVALS_API_KEY fehlt als Secret im Worker.'); return { Authorization: 'Basic ' + btoa('API_KEY:' + env.INTERVALS_API_KEY) }; };
const STR_TYPES = /Weight|Strength|Workout|Training/i;
async function dayActs(env, day) {
  const r = await fetch(`https://intervals.icu/api/v1/athlete/0/activities?oldest=${day}&newest=${day}`, { headers: iAuth(env) });
  if (!r.ok) throw new Error(`Intervals antwortet ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const a = await r.json(); return (Array.isArray(a) ? a : []).filter(x => STR_TYPES.test(x.type || ''));
}
/* the strength activity of a day; with a time (ms) the one whose start is closest */
async function pickAct(env, day, at) {
  const acts = await dayActs(env, day);
  if (!acts.length) return null;
  if (!at) return acts[0];
  return acts.slice().sort((x, y) => Math.abs(new Date(x.start_date || x.start_date_local).getTime() - at) - Math.abs(new Date(y.start_date || y.start_date_local).getTime() - at))[0];
}
async function createAct(env, day, name, minutes, at) {
  const t = at ? new Date(at) : new Date(day + 'T18:00:00');
  const local = at ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'medium' }).format(t).replace(' ', 'T') : day + 'T18:00:00';
  const r = await fetch('https://intervals.icu/api/v1/athlete/0/activities/manual', { method: 'POST', headers: { ...iAuth(env), 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'WeightTraining', name, start_date_local: local, moving_time: Math.round((minutes || 30) * 60), elapsed_time: Math.round((minutes || 30) * 60) }) });
  if (!r.ok) throw new Error(`Intervals (neue Einheit) antwortet ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
async function writeStrength(env, act, source, exercises, dry) {
  const kk = `str:${act.id}`, mem = JSON.parse(await env.RS.get(kk) || '{}');
  if (exercises.length) mem[source] = exercises; else delete mem[source];
  const order = ['readyset', ...Object.keys(mem).filter(x => x !== 'readyset').sort()];
  const all = order.flatMap(x => mem[x] || []);
  if (dry) return { activity: act.id, strength: { exercises: all } };
  const r = await fetch(`https://intervals.icu/api/v1/activity/${act.id}`, { method: 'PUT', headers: { ...iAuth(env), 'Content-Type': 'application/json' }, body: JSON.stringify({ strength: { exercises: all } }) });
  if (!r.ok) throw new Error(`Intervals (Kraftsätze) antwortet ${r.status}: ${(await r.text()).slice(0, 300)}`);
  await env.RS.put(kk, JSON.stringify(mem), { expirationTtl: 60 * 60 * 24 * 400 });
  const back = await r.json().catch(() => ({}));
  return { activity: act.id, exercises: all.length, sets: all.reduce((n, e) => n + e.sets.length, 0), kg_lifted: back.kg_lifted ?? null };
}

/* ---------- Werkzeuge ---------- */
const parseKg = v => { const n = parseFloat(String(v).replace(',', '.')); return isFinite(n) ? n : null; };
function resolveEx(N, q) {
  if (N[q]) return q;
  const s = String(q).toLowerCase().trim();
  const hit = Object.keys(N).filter(k => N[k].name.toLowerCase() === s);
  if (hit.length === 1) return hit[0];
  const part = Object.keys(N).filter(k => N[k].name.toLowerCase().includes(s));
  if (part.length === 1) return part[0];
  throw new Error(part.length ? `Mehrdeutig: ${part.slice(0, 8).map(k => `${k} (${N[k].name})`).join(', ')}` : `Übung „${q}“ nicht gefunden. list_exercises zeigt alle.`);
}

const TOOLS = [
  {
    name: 'get_weights', description: 'Aktuelle Gewichte (kg) und Bandfarben je Übung aus Ready. Set., dazu vorhandene Geräte und Bänder.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true },
    async run(_, env) {
      const [{ d }, N] = await Promise.all([load(env), names(env)]);
      const s = d.settings || {}, ld = s.load || {};
      return { weights: Object.entries(ld).map(([k, v]) => ({ key: k, name: nm(N, k), value: v })).sort((a, b) => a.name.localeCompare(b.name, 'de')),
        equipment: s.equip || [], bands: s.bands || null, level: s.level || null, updated: d.stamps && d.stamps.load ? new Date(d.stamps.load).toISOString() : null };
    },
  },
  {
    name: 'get_history', description: 'Letzte Trainings aus Ready. Set. mit Datum, Dauer und Protokoll (Wiederholungen je Satz, Gewichte).',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 }, since: { type: 'string', description: 'Datum JJJJ-MM-TT, optional' } } },
    annotations: { readOnlyHint: true },
    async run(a, env) {
      const [{ d }, N] = await Promise.all([load(env), names(env)]);
      let ss = (d.sessions || []).slice().sort((x, y) => y.at - x.at);
      if (a.since) ss = ss.filter(s => berlin(s.at) >= a.since);
      return ss.slice(0, a.limit || 10).map(s => ({ id: s.id, date: berlin(s.at), name: s.name, minutes: Math.round((s.ms || 0) / 60000), log: sessText(s, N, d.settings && d.settings.load) }));
    },
  },
  {
    name: 'list_exercises', description: 'Alle Übungen von Ready. Set. mit Schlüssel, Name und Körperbereich. Optional nach Text filtern.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } }, annotations: { readOnlyHint: true },
    async run(a, env) {
      const N = await names(env), q = (a.query || '').toLowerCase();
      return Object.entries(N).filter(([k, v]) => !q || k.includes(q) || v.name.toLowerCase().includes(q)).map(([k, v]) => ({ key: k, name: v.name, region: v.region }));
    },
  },
  {
    name: 'set_weight', description: 'Setzt das Gewicht (kg) oder die Bandfarbe einer Übung in Ready. Set. Senkt ein kg-Gewicht nur mit allow_decrease=true. Die App übernimmt es beim nächsten Abgleich.',
    inputSchema: { type: 'object', required: ['exercise', 'value'], properties: { exercise: { type: 'string', description: 'Schlüssel oder Name' }, value: { type: ['number', 'string'], description: 'kg als Zahl oder Bandfarbe' }, allow_decrease: { type: 'boolean', default: false } } },
    async run(a, env) {
      const N = await names(env), k = resolveEx(N, a.exercise);
      const kg = typeof a.value === 'number' || /^\s*[\d.,]+\s*(kg)?\s*$/i.test(String(a.value)) ? parseKg(a.value) : null;
      const next = kg != null ? `${kg} kg` : String(a.value).trim();
      return edit(env, d => {
        d.settings = d.settings || {}; d.stamps = d.stamps || {};
        const load = d.settings.load = d.settings.load || {}, prev = load[k];
        if (prev === next) return { noWrite: true, exercise: nm(N, k), unchanged: next };
        if (kg != null && prev && KG_KINDS.test(prev) && parseKg(prev) > kg && !a.allow_decrease)
          return { noWrite: true, exercise: nm(N, k), refused: `Nicht gesenkt: ${prev} bleibt (nur nach oben, außer allow_decrease).` };
        load[k] = next; d.stamps.load = Date.now();
        return { exercise: nm(N, k), key: k, before: prev || null, after: next };
      });
    },
  },
  {
    name: 'add_session', description: 'Trägt ein Training in den Ready. Set.-Verlauf ein (z. B. aus Lyfta oder ein Training ohne App). Zählt nicht für Bestzeit und Fitness-Score.',
    inputSchema: { type: 'object', required: ['name', 'date', 'minutes'], properties: {
      name: { type: 'string' }, date: { type: 'string', description: 'JJJJ-MM-TT oder ISO-Zeit' }, minutes: { type: 'number' },
      exercises: { type: 'array', items: { type: 'object', required: ['exercise'], properties: { exercise: { type: 'string' }, reps: { type: 'array', items: { type: 'number' } }, weight: { type: ['number', 'string'] } } } },
    } },
    async run(a, env) {
      const N = await names(env), at = new Date(/T/.test(a.date) ? a.date : a.date + 'T18:00:00+01:00').getTime();
      if (!isFinite(at)) throw new Error('Datum nicht lesbar.');
      const ex = [], log = {}, ld = {}; let reps = 0;
      for (const e of a.exercises || []) {
        let k; try { k = resolveEx(N, e.exercise); } catch { k = String(e.exercise); }
        ex.push(k); if (e.reps && e.reps.length) { log[k] = e.reps; reps += e.reps.reduce((x, y) => x + y, 0); }
        if (e.weight != null && e.weight !== '') ld[k] = typeof e.weight === 'number' ? `${e.weight} kg` : String(e.weight);
      }
      const s = { id: 'c' + at, w: 'claude', name: a.name, type: 'kraft', level: 'standard', ms: Math.round(a.minutes * 60000), at, reps, pb: false, skipped: 0, ex, imp: true, src: 'claude' };
      if (Object.keys(log).length) s.log = log; if (Object.keys(ld).length) s.load = ld;
      return edit(env, d => {
        d.sessions = d.sessions || [];
        if (d.sessions.some(x => x.id === s.id)) return { noWrite: true, exists: s.id };
        d.sessions.push(s); d.sessions.sort((x, y) => x.at - y.at);
        return { added: s.id, date: berlin(at), name: s.name };
      });
    },
  },
  {
    name: 'plan_session', description: 'Plant eine Einheit in Ready. Set. Sie erscheint in der Wochenleiste „Diese Woche“ und ersetzt am Tag das Workout des Tages. Entweder als Auftrag (focus, type, minutes, equipment; die App stellt das Workout am Tag zusammen) oder fertig mit exercises (Übungen, Sätze, Wdh. oder Sekunden, Gewicht). Keine festen Lifter-Standardpläne, lieber passend zu Ziel, Equipment und Befinden.',
    inputSchema: { type: 'object', required: ['date'], properties: {
      date: { type: 'string', description: 'JJJJ-MM-TT' },
      title: { type: 'string', description: 'Kurzer Name, z. B. „Gym · Oberkörper, Beine schonen“' },
      note: { type: 'string', description: 'Hinweis für Alex, ein Satz' },
      focus: { type: 'string', enum: ['upper', 'lower', 'full', 'core'] },
      type: { type: 'string', enum: ['kraft', 'hiit', 'ausdauer', 'stretch'] },
      minutes: { type: 'number', minimum: 5, maximum: 60, description: 'Hauptteil, HIIT höchstens 45' },
      equipment: { type: 'array', items: { type: 'string', enum: ['none', 'trx', 'band-short', 'band-long', 'bar', 'dumbbell', 'kettlebell', 'barbell', 'sandbag', 'ball', 'slamball', 'box', 'step', 'wbench', 'bosu', 'pad', 'gymball', 'roller', 'slider']  }, description: 'Nur für Aufträge; sonst nimmt die App Alex’ Geräte' },
      exercises: { type: 'array', description: 'Für ein fertiges Workout', items: { type: 'object', required: ['exercise'], properties: {
        exercise: { type: 'string', description: 'Schlüssel oder Name' }, sets: { type: 'integer', minimum: 1, maximum: 10 }, reps: { type: 'integer' }, seconds: { type: 'integer' },
        weight: { type: ['number', 'string'], description: 'kg oder Bandfarbe' }, rest: { type: 'integer', description: 'Pause in s nach jedem Satz' }, per_side: { type: 'boolean' }, tip: { type: 'string' } } } },
      warm_up: { type: 'string', enum: ['kurz', 'normal', 'lang'], description: 'Länge Aufwärmen (ca. 2 / 5 / 8 Min); lang z. B. bei schweren Beinen oder vor schwerem Krafttraining. Ohne Angabe gilt Alex’ Einstellung' },
      cool_down: { type: 'string', enum: ['kurz', 'normal', 'lang'], description: 'Länge Cool-down (ca. 2 / 4 / 6 Min)' },
      replace: { type: 'boolean', default: false, description: 'Andere offene Pläne an diesem Tag ersetzen' },
    } },
    async run(a, env) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) throw new Error('date bitte als JJJJ-MM-TT.');
      const N = await names(env), p = { id: 'p' + Date.now().toString(36), date: a.date, src: 'claude', t: Date.now() };
      if (a.title) p.title = String(a.title).slice(0, 40);
      if (a.note) p.note = String(a.note).slice(0, 240);
      if (a.focus) p.focus = a.focus; if (a.type) p.type = a.type;
      if (a.minutes) p.dur = Math.min(a.type === 'hiit' ? 45 : 60, Math.round(a.minutes));
      if (a.warm_up) p.warm = a.warm_up; if (a.cool_down) p.cool = a.cool_down;
      if (a.equipment && a.equipment.length) p.equip = a.equipment;
      if (a.exercises && a.exercises.length) {
        p.items = a.exercises.map(e => { const k = resolveEx(N, e.exercise), it = { ex: k, name: nm(N, k), sets: e.sets || 3 };
          if (e.seconds) it.sec = e.seconds; else it.reps = e.reps || 10;
          if (e.weight != null && e.weight !== '') it.weight = e.weight; if (e.rest != null) it.rest = e.rest; if (e.per_side) it.perSide = true; if (e.tip) it.tip = String(e.tip).slice(0, 120);
          return it; });
        if (!p.focus) { const r = p.items.map(i => (N[i.ex] || {}).region); p.focus = r.every(x => x === 'upper') ? 'upper' : r.every(x => x === 'lower') ? 'lower' : r.every(x => x === 'core') ? 'core' : 'full'; }
      }
      if (!p.items && !p.focus) throw new Error('Entweder exercises oder mindestens focus angeben.');
      return edit(env, d => {
        d.settings = d.settings || {}; d.stamps = d.stamps || {};
        const done = new Set((d.sessions || []).map(s => s.plan).filter(Boolean)), old = berlin(Date.now() - 30 * 864e5);
        let pl = (d.settings.plans || []).filter(x => x && x.date >= old);
        if (a.replace) pl = pl.filter(x => x.date !== p.date || done.has(x.id));
        pl.push(p); pl.sort((x, y) => x.date < y.date ? -1 : 1);
        d.settings.plans = pl; d.stamps.plans = Date.now();
        return { planned: p.id, date: p.date, title: p.title || null, kind: p.items ? 'workout' : 'auftrag', exercises: p.items ? p.items.map(i => i.name) : undefined };
      });
    },
  },
  {
    name: 'list_plans', description: 'Geplante Einheiten in Ready. Set. (ab heute, oder ab since), mit Status erledigt/offen.',
    inputSchema: { type: 'object', properties: { since: { type: 'string', description: 'JJJJ-MM-TT, optional' } } }, annotations: { readOnlyHint: true },
    async run(a, env) {
      const { d } = await load(env), from = a.since || berlin(Date.now());
      const done = new Map((d.sessions || []).filter(s => s.plan).map(s => [s.plan, s]));
      return ((d.settings && d.settings.plans) || []).filter(p => p && p.date >= from).map(p => ({ ...p, done: done.has(p.id) ? { date: berlin(done.get(p.id).at), minutes: Math.round((done.get(p.id).ms || 0) / 60000) } : false }));
    },
  },
  {
    name: 'delete_plan', description: 'Entfernt eine geplante Einheit (id aus list_plans).',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    async run(a, env) {
      return edit(env, d => {
        const pl = (d.settings && d.settings.plans) || [], hit = pl.find(p => p && p.id === a.id);
        if (!hit) return { noWrite: true, notFound: a.id };
        d.settings.plans = pl.filter(p => p !== hit); d.stamps = d.stamps || {}; d.stamps.plans = Date.now();
        return { deleted: a.id, date: hit.date, title: hit.title || null };
      });
    },
  },
  {
    name: 'intervals_log', description: 'Schreibt ein Ready. Set.-Training nach Intervals.icu in die Krafteinheit vom selben Tag (z. B. von der Uhr): das Protokoll als Text in die Beschreibung und die gezählten Sätze als echte Kraftsätze (Übung, Wdh., kg). Gibt es keine Krafteinheit und liegt der Tag zurück, wird eine angelegt. Ohne date: das letzte Training.',
    inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'JJJJ-MM-TT' }, dry_run: { type: 'boolean', default: false },
      strength: { type: 'boolean', default: true, description: 'Kraftsätze mitschreiben' }, create_if_missing: { type: 'boolean', default: true } } },
    async run(a, env) {
      const auth = iAuth(env);
      const [{ d }, N] = await Promise.all([load(env), names(env)]);
      const ss = (d.sessions || []).filter(s => !s.imp).sort((x, y) => y.at - x.at);
      const day = a.date || (ss[0] && berlin(ss[0].at));
      const todays = ss.filter(s => berlin(s.at) === day).sort((x, y) => x.at - y.at);
      if (!todays.length) return `Kein Ready. Set.-Training am ${day}.`;
      const loadNow = d.settings && d.settings.load;
      const text = todays.map(s => sessText(s, N, loadNow)).join('\n\n');
      const exercises = a.strength === false ? [] : todays.flatMap(s => sessStrength(s, N, loadNow));
      let act = await pickAct(env, day, todays[0].at), created = false;
      if (!act) {
        const past = day < berlin(Date.now());
        if (a.create_if_missing === false || !past) return `Keine Krafteinheit in Intervals am ${day}${past ? '' : ' (noch nicht hochgeladen?)'}. Protokoll:\n${text}`;
        const mins = todays.reduce((n, s) => n + (s.ms || 0), 0) / 60000;
        if (a.dry_run) return { wouldCreate: { day, name: todays.map(s => s.name).join(' + '), minutes: Math.round(mins) }, description: text, strength: { exercises } };
        act = await createAct(env, day, 'Ready. Set. · ' + todays.map(s => s.name).join(' + '), mins, todays[0].at); created = true;
      }
      const old = String(act.description || '');
      const mark = '— Ready. Set. —';
      const desc = (old.includes(mark) ? old.slice(0, old.indexOf(mark)).trimEnd() : old.trimEnd());
      const next = (desc ? desc + '\n\n' : '') + mark + '\n' + text;
      if (a.dry_run) return { activity: act.id, name: act.name, description: next, ...(await writeStrength(env, act, 'readyset', exercises, true)) };
      const r = await fetch(`https://intervals.icu/api/v1/activity/${act.id}`, { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ description: next }) });
      if (!r.ok) throw new Error(`Intervals antwortet ${r.status}: ${(await r.text()).slice(0, 200)}`);
      const st = a.strength === false ? null : await writeStrength(env, act, 'readyset', exercises, false);
      return { activity: act.id, name: act.name, created, written: true, strength: st, description: next };
    },
  },
  {
    name: 'intervals_strength', description: 'Schreibt Kraftsätze aus einer anderen Quelle (z. B. Lyfta) in die Krafteinheit vom selben Tag in Intervals.icu, neben die Sätze von Ready. Set. Ein erneuter Aufruf mit derselben Quelle ersetzt deren Sätze. Gibt es keine Krafteinheit und liegt der Tag zurück, wird eine angelegt (nie doppelt: erst die Uhr-Einheit suchen). id: Name aus der Intervals-Übungsliste in Kleinbuchstaben mit Bindestrichen, z. B. kettlebell-swing, dumbbell-floor-press, shoulder-press-dumbbells, bent-over-dumbbell-rows-two-arms, incline-chest-supported-dumbbell-row, dumbbell-goblet-squat, dumbbell-romanian-deadlift; unbekannt: weglassen, dann wird sie aus dem Namen gebildet. kg je Gerät, bei zwei Hanteln implements 2.',
    inputSchema: { type: 'object', required: ['date', 'source', 'exercises'], properties: {
      date: { type: 'string', description: 'JJJJ-MM-TT' }, time: { type: 'string', description: 'Startzeit HH:MM (Berlin), optional, wählt bei mehreren Einheiten die passende' },
      source: { type: 'string', description: 'Kurzname der Quelle, z. B. lyfta' }, title: { type: 'string', description: 'Name, falls eine Einheit angelegt wird' },
      minutes: { type: 'number', description: 'Dauer, falls eine Einheit angelegt wird' }, dry_run: { type: 'boolean', default: false },
      exercises: { type: 'array', items: { type: 'object', required: ['name', 'sets'], properties: {
        name: { type: 'string' }, id: { type: 'string' }, per_side: { type: 'boolean' }, implements: { type: 'integer', minimum: 1, maximum: 2 },
        sets: { type: 'array', items: { type: 'object', properties: { reps: { type: 'integer' }, kg: { type: 'number' }, seconds: { type: 'integer' }, warmup: { type: 'boolean' } } } } } } },
    } },
    async run(a, env) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(a.date || '')) throw new Error('date bitte als JJJJ-MM-TT.');
      const src = slug(a.source || 'extern');
      if (src === 'readyset') throw new Error('Ready. Set. schreibt über intervals_log.');
      const exercises = (a.exercises || []).map(e => {
        const sets = (e.sets || []).filter(x => x && (x.reps || x.seconds)).map(x => { const o = {};
          if (x.warmup) o.type = 'warmup'; if (x.reps) o.reps = Math.round(x.reps); if (x.seconds) o.seconds = Math.round(x.seconds); if (x.kg) o.kg = +x.kg; return o; });
        const hasKg = sets.some(x => x.kg), hasSec = sets.some(x => x.seconds), hasReps = sets.some(x => x.reps);
        const measure = hasSec && !hasReps ? (hasKg ? 'weight_time' : 'time') : (hasKg ? 'weight_reps' : 'reps');
        const o = { id: e.id ? slug(e.id) : slug(e.name), name: String(e.name).slice(0, 80), measure, sets };
        if (e.per_side) o.per_side = true; if (e.implements === 2 && hasKg) o.implements = 2;
        return o;
      }).filter(e => e.sets.length);
      const at = a.time && /^\d{1,2}:\d{2}$/.test(a.time) ? new Date(`${a.date}T${a.time.padStart(5, '0')}:00${berlinOffset(a.date)}`).getTime() : null;
      let act = await pickAct(env, a.date, at), created = false;
      if (!act) {
        if (a.date >= berlin(Date.now())) return `Keine Krafteinheit in Intervals am ${a.date} (Uhr-Einheit noch nicht hochgeladen?). Später noch einmal.`;
        if (a.dry_run) return { wouldCreate: { day: a.date, name: a.title || a.source }, strength: { exercises } };
        act = await createAct(env, a.date, a.title || a.source, a.minutes, at); created = true;
      }
      return { created, name: act.name, ...(await writeStrength(env, act, src, exercises, !!a.dry_run)) };
    },
  },
];
