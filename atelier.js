// Atelier : modifier Tea Time depuis l'iPhone en discutant avec Claude.
// Les clés (Claude + GitHub) restent sur l'appareil, chiffrées avec un code.
// Claude modifie une copie de travail des fichiers ; rien n'est publié sans « Publier ».
import Anthropic from './vendor/anthropic-sdk.mjs';

const MODEL = 'claude-opus-5-5';
const EFFORT = 'high';
const MAX_STEPS = 40;               // appels à Claude maximum par message
// $ par million de tokens : entrée, sortie, écriture du cache (5 min), lecture du cache
const PRICES = {
  'claude-opus-5-5': [4, 20, 5, 0.2],
  'claude-opus-5': [5, 25, 6.25, 0.5],
  'claude-opus-4-8': [5, 25, 6.25, 0.5],
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1],
  'claude-sonnet-5': [2, 10, 2.5, 0.2],
};
const BIN_EXT = /\.(png|jpe?g|gif|webp|ico|avif|heic|pdf|zip|woff2?|ttf|otf|mp3|wav|ogg|m4a|mp4|webm)$/i;
const LS_VAULT = 'atelier-coffre';
const LS_COSTS = 'atelier-couts';
const LS_FAILS = 'atelier-echecs';
const COMMIT_PREFIX = 'Atelier : ';
const REVERT_PREFIX = 'Atelier ↩ Annulation : ';

const TOOLS = [
  { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' },
  {
    name: 'rechercher',
    description: "Cherche un texte ou une expression régulière JavaScript (insensible à la casse) dans les fichiers texte du dépôt et renvoie les lignes trouvées avec leur numéro. À utiliser avant d'ouvrir un gros fichier, pour savoir quelles lignes regarder.",
    input_schema: {
      type: 'object',
      properties: {
        motif: { type: 'string', description: 'Texte ou expression régulière à chercher.' },
        chemin: { type: 'string', description: 'Fichier ou dossier où chercher. Facultatif : tout le dépôt (sauf vendor/) par défaut.' },
      },
      required: ['motif'],
      additionalProperties: false,
    },
    eager_input_streaming: true,
  },
];

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let cfg = null;        // clés déverrouillées : { anthropic, github, owner, repo, branch }
let client = null;
let S = null;          // conversation en cours
let running = null;    // { stream, aborted }
let pendingImgs = [];  // captures jointes au prochain message (data URL JPEG)
let useFallbacks = true;
let runs = 0;          // nombre de tours terminés (pour les tests)

/* ================================================================
   Stockage
   ================================================================ */
const idb = {
  db: null,
  open() {
    if (!this.db) {
      this.db = new Promise((res, rej) => {
        const r = indexedDB.open('atelier', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return this.db;
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
    });
  },
  get(k) { return this.run('readonly', s => s.get(k)).catch(() => null); },
  set(k, v) { return this.run('readwrite', s => s.put(v, k)).catch(() => null); },
  del(k) { return this.run('readwrite', s => s.delete(k)).catch(() => null); },
};
const save = () => (S ? idb.set('session', S) : idb.del('session'));

/* ---------- Coffre chiffré par le code ---------- */
const toB64 = bytes => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function pinKey(pin, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function sealVault(pin, data) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await pinKey(pin, salt), new TextEncoder().encode(JSON.stringify(data)));
  localStorage.setItem(LS_VAULT, JSON.stringify({ v: 1, salt: toB64(salt), iv: toB64(iv), ct: toB64(new Uint8Array(ct)) }));
}
async function openVault(pin) {
  const v = JSON.parse(localStorage.getItem(LS_VAULT));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(v.iv) }, await pinKey(pin, fromB64(v.salt)), fromB64(v.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* ---------- Coûts ---------- */
const monthKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
function costs() { try { return JSON.parse(localStorage.getItem(LS_COSTS)) || {}; } catch (e) { return {}; } }
const monthCost = () => costs()[monthKey()] || 0;
function addCost(msg) {
  const u = msg.usage || {};
  const p = PRICES[msg.model] || PRICES[MODEL];
  const c = ((u.input_tokens || 0) * p[0] + (u.output_tokens || 0) * p[1]
    + (u.cache_creation_input_tokens || 0) * p[2] + (u.cache_read_input_tokens || 0) * p[3]) / 1e6;
  const all = costs();
  all[monthKey()] = (all[monthKey()] || 0) + c;
  localStorage.setItem(LS_COSTS, JSON.stringify(all));
  return c;
}
function money(n) {
  if (n > 0 && n < 0.005) return '< 0,01 $';
  return `${n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
}

/* ================================================================
   GitHub
   ================================================================ */
function guessRepo() {
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  const seg = location.pathname.split('/').filter(Boolean)[0];
  if (m && seg && !/\.html?$/i.test(seg)) return { owner: m[1], repo: seg };
  return { owner: 'libertadia05', repo: 'english' };
}
const encPath = p => p.split('/').map(encodeURIComponent).join('/');

async function ghFetch(conf, path, { method = 'GET', body, raw = false } = {}) {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${conf.owner}/${conf.repo}${path}`, {
      method,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${conf.github}`,
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    const err = new Error('GitHub injoignable : vérifie la connexion internet.');
    err.source = 'github';
    throw err;
  }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch (e) { /* rien */ }
    const err = new Error(msg || `erreur ${res.status}`);
    err.status = res.status;
    err.source = 'github';
    throw err;
  }
  if (raw) return res.text();
  return res.status === 204 ? null : res.json();
}
const gh = (path, opts) => ghFetch(cfg, path, opts);
const branchPath = () => encodeURIComponent(cfg.branch);

async function treeMap(treeSha) {
  const t = await gh(`/git/trees/${treeSha}?recursive=1`);
  const m = {};
  for (const e of t.tree) if (e.type === 'blob') m[e.path] = { sha: e.sha, mode: e.mode, size: e.size };
  return m;
}
async function headState() {
  const ref = await gh(`/git/ref/heads/${branchPath()}`);
  const commit = await gh(`/git/commits/${ref.object.sha}`);
  return { sha: ref.object.sha, treeSha: commit.tree.sha };
}

/* ================================================================
   Conversation et copie de travail
   ================================================================ */
async function startSession() {
  const head = await headState();
  const tree = await treeMap(head.treeSha);
  S = { v: 1, baseSha: head.sha, baseTree: tree, files: {}, messages: [], log: [], title: '', system: '', done: false };
  let readme = '';
  if (tree['README.md']) readme = (await fileEntry('README.md')).cur;
  S.system = buildSystem(tree, readme);
  await save();
}

function buildSystem(tree, readme) {
  const list = Object.keys(tree).sort().map(p => `- ${p} (${fmtSize(tree[p].size)})`).join('\n');
  return `Tu es le développeur de « Tea Time », une application web (PWA) qui apprend l'anglais aux francophones, du niveau A1 au B1. Elle est publiée sur GitHub Pages depuis le dépôt ${cfg.owner}/${cfg.repo} (branche ${cfg.branch}).

Ton interlocuteur est le propriétaire de l'app. Il t'écrit depuis son iPhone et n'est pas développeur : réponds en français simple, sans jargon et sans code (sauf s'il le demande).

## Comment tu travailles
- Tu lis et modifies les fichiers du dépôt avec l'outil str_replace_based_edit_tool, et tu trouves les bonnes lignes avec l'outil rechercher. Les chemins sont relatifs à la racine du dépôt (ex. « app.js », « icons/icon.svg »).
- Tes modifications restent en brouillon : il les relit, puis appuie sur « Publier ». Ne dis jamais que c'est publié ou en ligne.
- Sur les gros fichiers (app.js fait environ 1 600 lignes), cherche d'abord puis ouvre seulement les lignes utiles avec view_range.
- Fais des modifications ciblées avec str_replace. N'utilise create que pour un nouveau fichier ou un petit fichier ; ne réécris jamais app.js, styles.css ni un fichier data*.js en entier.
- Si la demande est ambiguë ou risquée, pose une seule question courte avant de modifier quoi que ce soit.
- Quand tu as fini, relis les zones modifiées pour vérifier la syntaxe (virgules, crochets, guillemets, accolades) : une erreur casse l'app pour tous les apprenants.
- Termine par un résumé de 2 à 5 puces : ce qui change pour la personne qui utilise l'app, sans détail technique.

## Règles du projet
- HTML, CSS et JavaScript sans dépendance ni étape de build. Pensé d'abord pour iPhone, en thème clair et sombre.
- Interface en français ; contenu pédagogique en anglais avec sa traduction française. Les formats du contenu sont décrits en tête de data.js.
- Garde le style existant : ton ludique, pas de vies, pas de pub, pas de notifications.
- La progression des apprenants est enregistrée dans localStorage (clé « teatime-v1 ») : reste compatible avec les données déjà enregistrées, sinon ils perdent leur progression.
- Si tu ajoutes un fichier chargé par l'app, ajoute-le dans index.html et dans la liste FILES de sw.js.
- Mets README.md à jour si une fonctionnalité visible change.
- Ne modifie pas atelier.html, atelier.js, atelier.webmanifest ni le dossier vendor/ (c'est l'outil avec lequel il te parle), sauf demande explicite.
- Les captures d'écran jointes viennent de son iPhone.

## Fichiers du dépôt
${list}

## README.md actuel
${readme || '(absent)'}`;
}

function fmtSize(n) {
  if (n == null) return '?';
  return n < 1024 ? `${n} o` : `${Math.round(n / 1024)} Ko`;
}

function normPath(p) {
  let s = String(p ?? '').trim().replace(/\\/g, '/');
  try { s = decodeURIComponent(s); } catch (e) { /* tel quel */ }
  s = s.replace(/^\/+/, '').replace(/^(\.\/)+/, '').replace(/^repo\//, '');
  const parts = s.split('/').filter(x => x && x !== '.');
  if (parts.some(x => x === '..')) throw new Error('Chemin interdit : reste dans le dépôt.');
  if (parts[0] === '.git') throw new Error('Le dossier .git est interdit.');
  return parts.join('/');
}
const isText = p => !BIN_EXT.test(p);
function allPaths() {
  const set = new Set(Object.keys(S.baseTree));
  for (const p of Object.keys(S.files)) set.add(p);
  return [...set].sort();
}
const isDir = p => allPaths().some(x => x.startsWith(`${p}/`));
const changedFiles = () => (S && !S.done ? Object.keys(S.files).filter(p => S.files[p].cur !== S.files[p].orig).sort() : []);

async function fileEntry(path, allowNew = false) {
  if (S.files[path]) return S.files[path];
  if (S.baseTree[path]) {
    if (!isText(path)) throw new Error(`${path} est un fichier binaire : impossible de le lire ou de le modifier ici.`);
    const text = await gh(`/contents/${encPath(path)}?ref=${S.baseSha}`, { raw: true });
    return (S.files[path] = { orig: text, cur: text });
  }
  if (isDir(path)) throw new Error(`${path} est un dossier.`);
  if (!allowNew) throw new Error(`Le fichier ${path} n'existe pas. Utilise la commande create pour le créer.`);
  return (S.files[path] = { orig: null, cur: '' });
}

/* ---------- Outils de Claude ---------- */
function toolLog(text) { addLog({ k: 'tool', text }); }

function snippet(text, start, len) {
  const lines = text.split('\n');
  const first = text.slice(0, start).split('\n').length;
  const last = text.slice(0, start + len).split('\n').length;
  const a = Math.max(1, first - 3), b = Math.min(lines.length, last + 3);
  return lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(6)}\t${l}`).join('\n');
}

function listing(dir) {
  const paths = allPaths().filter(p => !dir || p.startsWith(`${dir}/`));
  if (!paths.length) throw new Error(`Aucun fichier dans ${dir}.`);
  return paths.map(p => {
    const f = S.files[p];
    const size = f ? new Blob([f.cur]).size : S.baseTree[p].size;
    return `${p} (${fmtSize(size)})${f && f.cur !== f.orig ? ' [modifié]' : ''}`;
  }).join('\n');
}

async function editorTool(inp) {
  const path = normPath(inp.path);
  switch (inp.command) {
    case 'view': {
      if (!path || isDir(path)) { toolLog('📂 Liste des fichiers'); return listing(path); }
      const text = (await fileEntry(path)).cur;
      const lines = text.split('\n');
      let a = 1, b = lines.length;
      if (Array.isArray(inp.view_range) && inp.view_range.length === 2) {
        a = Math.max(1, Number(inp.view_range[0]) || 1);
        b = Number(inp.view_range[1]);
        if (!(b >= a) || b > lines.length) b = lines.length;
      }
      toolLog(`📖 ${path}${inp.view_range ? ` (lignes ${a}–${b})` : ''}`);
      if (!text) return '(fichier vide)';
      return lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(6)}\t${l}`).join('\n');
    }
    case 'create': {
      if (typeof inp.file_text !== 'string') throw new Error('file_text manquant.');
      if (!path || isDir(path)) throw new Error('Il faut un chemin de fichier.');
      if (!isText(path)) throw new Error('Seuls les fichiers texte peuvent être créés ici.');
      const f = await fileEntry(path, true);
      const isNew = f.orig === null;
      f.cur = inp.file_text;
      toolLog(`${isNew ? '🆕 Création' : '✏️ Réécriture'} de ${path}`);
      return isNew ? `Fichier ${path} créé.` : `Fichier ${path} remplacé.`;
    }
    case 'str_replace': {
      const f = await fileEntry(path);
      const old = inp.old_str;
      const neu = typeof inp.new_str === 'string' ? inp.new_str : '';
      if (typeof old !== 'string' || !old) throw new Error('old_str manquant.');
      const n = f.cur.split(old).length - 1;
      if (n === 0) throw new Error(`Aucune correspondance exacte pour old_str dans ${path}. Revois le texte avec view (espaces, guillemets, accents).`);
      if (n > 1) throw new Error(`${n} correspondances pour old_str dans ${path} : ajoute du contexte pour qu'elle soit unique.`);
      const i = f.cur.indexOf(old);
      f.cur = f.cur.slice(0, i) + neu + f.cur.slice(i + old.length);
      toolLog(`✏️ Modification de ${path}`);
      return `Modification faite. Extrait :\n${snippet(f.cur, i, neu.length)}`;
    }
    case 'insert': {
      const f = await fileEntry(path);
      const txt = typeof inp.insert_text === 'string' ? inp.insert_text : inp.new_str;
      if (typeof txt !== 'string') throw new Error('insert_text manquant.');
      const lines = f.cur.split('\n');
      const at = Number(inp.insert_line);
      if (!Number.isInteger(at) || at < 0 || at > lines.length) throw new Error(`insert_line doit être entre 0 et ${lines.length}.`);
      lines.splice(at, 0, ...txt.split('\n'));
      f.cur = lines.join('\n');
      toolLog(`✏️ Ajout dans ${path}`);
      return `Texte inséré après la ligne ${at}.`;
    }
    default:
      throw new Error(`Commande inconnue : ${inp.command}. Commandes possibles : view, create, str_replace, insert.`);
  }
}

async function searchTool(inp) {
  if (typeof inp.motif !== 'string' || !inp.motif) throw new Error('motif manquant.');
  let re;
  try { re = new RegExp(inp.motif, 'i'); } catch (e) { re = new RegExp(inp.motif.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
  const scope = inp.chemin ? normPath(inp.chemin) : '';
  const paths = allPaths().filter(p => isText(p)
    && (scope ? p === scope || p.startsWith(`${scope}/`) : !p.startsWith('vendor/')));
  toolLog(`🔎 Recherche « ${inp.motif} »${scope ? ` dans ${scope}` : ''}`);
  const texts = await Promise.all(paths.map(async p => [p, (await fileEntry(p)).cur]));
  const out = [];
  let total = 0;
  for (const [p, t] of texts) {
    t.split('\n').forEach((l, i) => {
      if (!re.test(l)) return;
      total++;
      if (out.length < 80) out.push(`${p}:${i + 1}: ${l.length > 220 ? `${l.slice(0, 220)}…` : l}`);
    });
  }
  if (!total) return 'Aucun résultat.';
  return out.join('\n') + (total > out.length ? `\n… et ${total - out.length} autres résultats : affine le motif.` : '');
}

async function runTool(tu) {
  try {
    const inp = tu.input && typeof tu.input === 'object' ? tu.input : {};
    let out;
    if (tu.name === 'str_replace_based_edit_tool') out = await editorTool(inp);
    else if (tu.name === 'rechercher') out = await searchTool(inp);
    else throw new Error(`Outil inconnu : ${tu.name}`);
    return { type: 'tool_result', tool_use_id: tu.id, content: out };
  } catch (e) {
    return { type: 'tool_result', tool_use_id: tu.id, content: `Erreur : ${e.message}`, is_error: true };
  }
}

/* ---------- Boucle avec Claude ---------- */
function callClaude(live) {
  const params = {
    model: MODEL,
    max_tokens: 64000,
    output_config: { effort: EFFORT },
    cache_control: { type: 'ephemeral' },
    system: S.system,
    tools: TOOLS,
    messages: S.messages,
  };
  if (useFallbacks) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  const stream = client.beta.messages.stream(params);
  running.stream = stream;
  stream.on('text', d => live.onText(d));
  return stream.finalMessage();
}

async function runLoop() {
  running = { stream: null, aborted: false };
  setRunning(true);
  let turnCost = 0;
  let retried = false;
  let steps = 0;
  try {
    while (true) {
      if (steps >= MAX_STEPS) {
        addNote('Claude a fait beaucoup d’étapes d’un coup. Écris « continue » pour qu’il poursuive.');
        break;
      }
      steps++;
      const live = startLive();
      let msg;
      try {
        msg = await callClaude(live);
      } catch (e) {
        live.remove();
        if (running.aborted) throw e;
        if (useFallbacks && e instanceof Anthropic.BadRequestError && /fallback/i.test(e.message)) {
          useFallbacks = false; steps--; continue;
        }
        // Coupure réseau ou réponse illisible : on relance une fois la même demande.
        if (!retried && !(e instanceof Anthropic.APIError)) { retried = true; steps--; continue; }
        throw e;
      }
      retried = false;
      turnCost += addCost(msg);
      const toolUses = msg.content.filter(b => b.type === 'tool_use');
      if (msg.stop_reason === 'refusal') {
        live.remove();
        addNote('Claude a refusé cette demande. Reformule-la ou commence une nouvelle conversation.', 'err',
          [{ label: 'Nouvelle conversation', act: 'new-session' }]);
        break;
      }
      if (msg.stop_reason === 'max_tokens' && toolUses.length) {
        live.remove();
        throw new Error('La réponse de Claude a été coupée car trop longue.');
      }
      S.messages.push({ role: 'assistant', content: JSON.parse(JSON.stringify(msg.content)) });
      live.finish(msg);
      if (msg.stop_reason === 'tool_use' && toolUses.length) {
        const results = [];
        for (const tu of toolUses) results.push(await runTool(tu));
        S.messages.push({ role: 'user', content: results });
        await save();
        renderChanges();
        if (running.aborted) { addNote('Arrêté.', '', [{ label: 'Reprendre', act: 'retry' }]); break; }
        continue;
      }
      if (msg.stop_reason === 'max_tokens') addNote('(réponse coupée car trop longue)');
      break;
    }
  } catch (e) {
    if (running.aborted || e instanceof Anthropic.APIUserAbortError) addNote('Arrêté.', '', [{ label: 'Reprendre', act: 'retry' }]);
    else addNote(explain(e), 'err', [{ label: 'Réessayer', act: 'retry' }]);
  } finally {
    if (turnCost) addLog({ k: 'cost', text: `Coût : ${money(turnCost)} · ce mois : ${money(monthCost())}` });
    running = null;
    setRunning(false);
    runs++;
    await save();
    renderChanges();
    updateMonth();
  }
}

function explain(e) {
  if (e && e.source === 'github') {
    if (e.status === 401) return 'GitHub refuse le jeton : il est invalide ou expiré. Change-le dans le menu.';
    if (e.status === 403) return `GitHub refuse l'accès : le jeton doit avoir la permission « Contents : Read and write » sur ce dépôt. (${e.message})`;
    if (e.status === 404) return 'Dépôt, branche ou fichier introuvable sur GitHub (ou jeton sans accès à ce dépôt).';
    if (e.status === 409 || e.status === 422) return `GitHub a refusé l'enregistrement : quelqu'un a modifié le dépôt en même temps. Réessaie. (${e.message})`;
    return `Erreur GitHub : ${e.message}`;
  }
  if (e instanceof Anthropic.AuthenticationError) return 'Claude refuse la clé API : elle est invalide ou révoquée. Change-la dans le menu.';
  if (e instanceof Anthropic.PermissionDeniedError) return `Cette clé Claude n'a pas accès à ce modèle. (${e.message})`;
  if (e instanceof Anthropic.RateLimitError) return 'Trop de demandes à Claude en peu de temps (ou plafond de dépense atteint). Réessaie dans une minute.';
  if (e instanceof Anthropic.APIConnectionError) return 'Claude injoignable : vérifie la connexion internet.';
  if (e instanceof Anthropic.APIError && e.status === 529) return 'Claude est surchargé en ce moment. Réessaie dans un instant.';
  if (e instanceof Anthropic.APIError) return `Erreur de Claude (${e.status ?? '?'}) : ${e.message}`;
  return e && e.message ? e.message : String(e);
}

/* ---------- Publication ---------- */
function syntaxError(path, text) {
  try {
    if (/\.(json|webmanifest)$/i.test(path)) JSON.parse(text);
    else if (/\.m?js$/i.test(path) && !/^\s*(import|export)\s/m.test(text)) new Function(text); // compile sans exécuter
  } catch (e) {
    return e.message;
  }
  return null;
}

function lastAiText() {
  for (let i = S.log.length - 1; i >= 0; i--) if (S.log[i].k === 'ai') return S.log[i].text;
  return '';
}

async function publishCommit(paths) {
  const head = await headState();
  if (head.sha !== S.baseSha) {
    const now = await treeMap(head.treeSha);
    const moved = paths.filter(p => (now[p] ? now[p].sha : null) !== (S.baseTree[p] ? S.baseTree[p].sha : null));
    if (moved.length) {
      throw new Error(`Conflit : ${moved.join(', ')} a été modifié ailleurs pendant la conversation. Abandonne ces modifications et refais la demande.`);
    }
  }
  const tree = await gh('/git/trees', {
    method: 'POST',
    body: {
      base_tree: head.treeSha,
      tree: paths.map(p => ({ path: p, mode: S.baseTree[p] ? S.baseTree[p].mode : '100644', type: 'blob', content: S.files[p].cur })),
    },
  });
  const summary = lastAiText().slice(0, 3000);
  const commit = await gh('/git/commits', {
    method: 'POST',
    body: { message: `${COMMIT_PREFIX}${S.title}\n\n${summary}\n\nModifié depuis l'atelier avec Claude.`, tree: tree.sha, parents: [head.sha] },
  });
  await gh(`/git/refs/heads/${branchPath()}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
  return commit;
}

async function doPublish(btn) {
  if (running) return;
  const paths = changedFiles();
  if (!paths.length) return;
  for (const p of paths) {
    const err = syntaxError(p, S.files[p].cur);
    if (err) {
      addNote(`Erreur dans ${p} : ${err}. Rien n'a été publié.`, 'err',
        [{ label: 'Demander à Claude de corriger', act: 'fix', arg: `La vérification avant publication a trouvé une erreur dans ${p} : « ${err} ». Corrige-la.` }]);
      await save();
      return;
    }
  }
  btn.disabled = true;
  btn.textContent = 'Publication…';
  try {
    await publishCommit(paths);
    S.done = true;
    S.files = {};
    addNote('Publié ✓ Les changements seront en ligne dans 1 à 2 minutes.', 'ok', [{ label: 'Ouvrir Tea Time', act: 'open-app' }]);
  } catch (e) {
    addNote(explain(e), 'err');
  } finally {
    await save();
    renderChanges();
  }
}

/* ---------- Annulation d'une modification publiée ---------- */
async function findUndoTarget() {
  const list = await gh(`/commits?sha=${branchPath()}&per_page=50`);
  const reverted = new Set();
  for (const c of list) {
    const m = c.commit.message;
    if (m.startsWith(REVERT_PREFIX)) {
      const r = m.match(/^Annule: ([0-9a-f]{40})$/m);
      if (r) reverted.add(r[1]);
      continue;
    }
    if (reverted.has(c.sha)) continue;
    if (m.startsWith(COMMIT_PREFIX)) return c;
  }
  return null;
}

async function revertCommit(target, title) {
  const detail = await gh(`/commits/${target.sha}`);
  if (detail.parents.length !== 1) throw new Error('Cette modification ne peut pas être annulée automatiquement.');
  const parent = await gh(`/git/commits/${detail.parents[0].sha}`);
  const head = await headState();
  const [now, before] = await Promise.all([treeMap(head.treeSha), treeMap(parent.tree.sha)]);
  const entries = [];
  const restore = path => {
    if (!before[path]) throw new Error(`Impossible de retrouver l'ancienne version de ${path}.`);
    entries.push({ path, mode: before[path].mode, type: 'blob', sha: before[path].sha });
  };
  const remove = path => entries.push({ path, mode: '100644', type: 'blob', sha: null });
  for (const f of detail.files) {
    const current = now[f.filename] ? now[f.filename].sha : null;
    const expected = f.status === 'removed' ? null : f.sha;
    if (current !== expected) throw new Error(`« ${f.filename} » a été modifié depuis : annulation automatique impossible.`);
    if (f.status === 'added') remove(f.filename);
    else if (f.status === 'renamed') {
      if (now[f.previous_filename]) throw new Error(`« ${f.previous_filename} » existe à nouveau : annulation automatique impossible.`);
      remove(f.filename);
      restore(f.previous_filename);
    } else restore(f.filename);
  }
  const tree = await gh('/git/trees', { method: 'POST', body: { base_tree: head.treeSha, tree: entries } });
  const commit = await gh('/git/commits', {
    method: 'POST',
    body: { message: `${REVERT_PREFIX}${title}\n\nAnnule: ${target.sha}`, tree: tree.sha, parents: [head.sha] },
  });
  await gh(`/git/refs/heads/${branchPath()}`, { method: 'PATCH', body: { sha: commit.sha, force: false } });
}

async function undoLast() {
  if (running) return;
  if (changedFiles().length) {
    await ask('Modifications en cours', 'Publie ou abandonne d’abord les modifications en cours.', 'OK');
    return;
  }
  const wait = sheet('<h3>Recherche…</h3><p>Je cherche la dernière modification publiée depuis l’atelier.</p>');
  let target;
  try { target = await findUndoTarget(); } catch (e) { wait.remove(); await ask('Erreur', explain(e), 'OK'); return; }
  wait.remove();
  if (!target) { await ask('Rien à annuler', 'Aucune modification de l’atelier parmi les 50 derniers changements du dépôt.', 'OK'); return; }
  const title = target.commit.message.split('\n')[0].slice(COMMIT_PREFIX.length);
  const date = new Date(target.commit.author.date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  if (!await ask('Annuler cette modification ?', `« ${title} », publiée le ${date}. L’app reviendra à la version d’avant.`, 'Oui, annuler', 'Non')) return;
  const busy = sheet('<h3>Annulation…</h3>');
  try {
    await revertCommit(target, title);
    busy.remove();
    await ask('Annulé ✓', 'L’ancienne version sera en ligne dans 1 à 2 minutes.', 'OK');
    if (S && !S.done) { S.done = true; S.files = {}; await save(); renderChanges(); }
  } catch (e) {
    busy.remove();
    await ask('Annulation impossible', explain(e), 'OK');
  }
}

/* ================================================================
   Affichage
   ================================================================ */
function md(src) {
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  const out = [];
  let list = null, para = [], code = null;
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; } };
  for (const line of String(src).split('\n')) {
    if (code !== null) {
      if (/^\s*```/.test(line)) { out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`); code = null; } else code.push(line);
      continue;
    }
    if (/^\s*```/.test(line)) { flushPara(); flushList(); code = []; continue; }
    const ul = line.match(/^\s*[-*•]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    flushList();
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) { flushPara(); out.push(`<p><strong>${inline(h[1])}</strong></p>`); continue; }
    para.push(line);
  }
  if (code !== null) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  flushPara(); flushList();
  return out.join('');
}

function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  let p = 0;
  while (p < A.length && p < B.length && A[p] === B[p]) p++;
  let ea = A.length, eb = B.length;
  while (ea > p && eb > p && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const X = A.slice(p, ea), Y = B.slice(p, eb);
  const ops = A.slice(0, p).map(s => ({ t: ' ', s }));
  const n = X.length, m = Y.length;
  if (n * m > 4e6) {
    X.forEach(s => ops.push({ t: '-', s }));
    Y.forEach(s => ops.push({ t: '+', s }));
  } else {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] = X[i] === Y[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (X[i] === Y[j]) { ops.push({ t: ' ', s: X[i] }); i++; j++; }
      else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) ops.push({ t: '-', s: X[i++] });
      else ops.push({ t: '+', s: Y[j++] });
    }
    while (i < n) ops.push({ t: '-', s: X[i++] });
    while (j < m) ops.push({ t: '+', s: Y[j++] });
  }
  A.slice(ea).forEach(s => ops.push({ t: ' ', s }));
  return ops;
}

function diffHtml(a, b) {
  const ops = lineDiff(a, b);
  let add = 0, del = 0;
  const keep = new Uint8Array(ops.length);
  ops.forEach((o, i) => {
    if (o.t === ' ') return;
    if (o.t === '+') add++; else del++;
    for (let k = Math.max(0, i - 2); k <= Math.min(ops.length - 1, i + 2); k++) keep[k] = 1;
  });
  let html = '', shown = 0, ln = 0, prevKept = false;
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (o.t !== '-') ln++;
    if (!keep[i]) { prevKept = false; continue; }
    if (shown >= 400) { html += '<div class="h">… (suite non affichée)</div>'; break; }
    if (!prevKept) html += `<div class="h">ligne ${o.t === '-' ? ln + 1 : ln}</div>`;
    prevKept = true;
    shown++;
    const cls = o.t === '+' ? 'a' : o.t === '-' ? 'd' : '';
    const mark = o.t === '+' ? '+ ' : o.t === '-' ? '− ' : '  ';
    html += `<div class="${cls}">${mark}${esc(o.s) || ' '}</div>`;
  }
  return { html, add, del };
}

function itemEl(item) {
  const el = document.createElement('div');
  switch (item.k) {
    case 'user': {
      el.className = 'bubble user';
      for (const src of item.imgs || []) { const img = document.createElement('img'); img.src = src; img.alt = 'Capture jointe'; el.append(img); }
      if (item.text) el.append(document.createTextNode(item.text));
      break;
    }
    case 'ai': el.className = 'bubble ai'; el.innerHTML = md(item.text); break;
    case 'tool': el.className = 'tool'; el.textContent = item.text; break;
    case 'cost': el.className = 'cost'; el.textContent = item.text; break;
    default: {
      el.className = `notice ${item.cls || ''}`;
      el.textContent = item.text;
      for (const a of item.actions || []) {
        const b = document.createElement('button');
        b.className = 'btn small ghost';
        b.dataset.act = a.act;
        if (a.arg) b.dataset.arg = a.arg;
        b.textContent = a.label;
        el.append(document.createElement('br'), b);
      }
    }
  }
  return el;
}

function chatEl() { return $('#chat'); }
function nearBottom() { const c = chatEl(); return !c || c.scrollHeight - c.scrollTop - c.clientHeight < 120; }
function scrollDown(force) { const c = chatEl(); if (c && (force || nearBottom())) c.scrollTop = c.scrollHeight; }

function addLog(item) {
  S.log.push(item);
  const c = chatEl();
  if (!c) return;
  const empty = $('.empty', c);
  if (empty) empty.remove();
  const stick = nearBottom();
  c.append(itemEl(item));
  if (stick) scrollDown(true);
}
function addNote(text, cls = '', actions) {
  if (!S) { ask('Information', text, 'OK'); return; }
  addLog({ k: 'note', text, cls, actions });
}

function startLive() {
  const el = document.createElement('div');
  el.className = 'bubble ai';
  el.innerHTML = '<span class="thinking"><i></i><i></i><i></i></span>';
  const empty = $('.empty', chatEl());
  if (empty) empty.remove();
  chatEl().append(el);
  scrollDown(true);
  let text = '', raf = 0;
  return {
    onText(d) {
      text += d;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; const stick = nearBottom(); el.innerHTML = md(text); if (stick) scrollDown(true); });
    },
    finish(msg) {
      cancelAnimationFrame(raf);
      el.remove();
      const full = msg.content.filter(b => b.type === 'text').map(b => b.text).join('\n\n').trim();
      if (full) addLog({ k: 'ai', text: full });
    },
    remove() { cancelAnimationFrame(raf); el.remove(); },
  };
}

const IDEAS = [
  'Ajoute 5 mots sur la cuisine dans l’unité « restaurant » du niveau A1',
  'Le bouton « Continuer » est trop petit sur iPhone : agrandis-le',
  'Ajoute au niveau B1 une unité sur le télétravail',
];

function renderChat() {
  const c = chatEl();
  c.innerHTML = '';
  if (!S || !S.log.length) {
    c.innerHTML = `<div class="empty"><strong>Que veux-tu changer dans Tea Time ?</strong><br>Décris-le simplement, Claude s’occupe du reste. Tu valides avant toute publication.
      <div class="ideas">${IDEAS.map(i => `<button class="idea" data-act="idea">${esc(i)}</button>`).join('')}</div></div>`;
    return;
  }
  for (const item of S.log) c.append(itemEl(item));
  scrollDown(true);
}

function renderChanges() {
  const box = $('#changes');
  if (!box) return;
  const paths = changedFiles();
  if (!paths.length) { box.hidden = true; box.innerHTML = ''; return; }
  let add = 0, del = 0;
  const files = paths.map(p => {
    const f = S.files[p];
    const d = diffHtml(f.orig ?? '', f.cur);
    add += d.add; del += d.del;
    return `<details class="file"${paths.length === 1 ? ' open' : ''}><summary>${esc(p)}${f.orig === null ? ' (nouveau)' : ''}<span class="n"><span class="add">+${d.add}</span> <span class="del">−${d.del}</span></span></summary><div class="diff">${d.html}</div></details>`;
  }).join('');
  const dis = running ? ' disabled' : '';
  box.hidden = false;
  box.innerHTML = `<details class="all"><summary class="head"><strong>${paths.length} fichier${paths.length > 1 ? 's' : ''} modifié${paths.length > 1 ? 's' : ''} · à valider</strong><span class="chip">Voir</span></summary>${files}</details>
    <div class="actions"><button class="btn ghost" data-act="discard"${dis}>Abandonner</button><button class="btn ok" data-act="publish"${dis}>Publier ✓</button></div>`;
}

function updateMonth() { const m = $('#month'); if (m) m.textContent = `Ce mois : ${money(monthCost())}`; }

function setRunning(on) {
  const b = $('#sendbtn');
  if (b) {
    b.dataset.act = on ? 'stop' : 'send';
    b.className = `iconbtn ${on ? 'stop' : 'send'}`;
    b.textContent = on ? '■' : '↑';
    b.setAttribute('aria-label', on ? 'Arrêter' : 'Envoyer');
  }
  renderChanges();
}

function renderThumbs() {
  const t = $('#thumbs');
  if (!t) return;
  t.hidden = !pendingImgs.length;
  t.innerHTML = pendingImgs.map((src, i) => `<div><img src="${src}" alt=""><button data-act="unattach" data-arg="${i}" aria-label="Retirer">✕</button></div>`).join('');
}

function autosize() {
  const t = $('#input');
  if (!t) return;
  t.style.height = 'auto';
  t.style.height = `${Math.min(t.scrollHeight + 4, 160)}px`;
}

function renderMain() {
  app.innerHTML = `
    <header class="bar">
      <img class="logo" src="icons/atelier.svg" alt="">
      <h2>Atelier</h2>
      <button class="chip" id="month" data-act="costinfo"></button>
      <button class="iconbtn" data-act="menu" aria-label="Menu">⋯</button>
    </header>
    <div id="chat"></div>
    <div id="changes" hidden></div>
    <footer class="composer">
      <div class="thumbs" id="thumbs" hidden></div>
      <div class="compose">
        <button class="iconbtn" data-act="photo" aria-label="Joindre une capture d’écran">📷</button>
        <textarea id="input" rows="1" placeholder="Que veux-tu changer ?" enterkeyhint="enter"></textarea>
        <button class="iconbtn send" id="sendbtn" data-act="send" aria-label="Envoyer">↑</button>
      </div>
      <input type="file" id="file" accept="image/*" multiple hidden>
    </footer>`;
  $('#input').addEventListener('input', autosize);
  $('#input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
  });
  $('#file').addEventListener('change', async e => {
    for (const f of [...e.target.files].slice(0, 3 - pendingImgs.length)) {
      try { pendingImgs.push(await toJpeg(f)); } catch (err) { /* image illisible */ }
    }
    e.target.value = '';
    renderThumbs();
  });
  renderChat();
  renderChanges();
  renderThumbs();
  updateMonth();
  setRunning(!!running);
}

/* ---------- Feuilles (menus et confirmations) ---------- */
function sheet(html) {
  const bg = document.createElement('div');
  bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet">${html}</div>`;
  document.body.append(bg);
  return bg;
}
function ask(title, text, yes, no) {
  return new Promise(resolve => {
    const bg = sheet(`<h3>${esc(title)}</h3><p>${esc(text)}</p>
      <button class="btn" data-r="1">${esc(yes)}</button>${no ? `<button class="btn ghost" data-r="0">${esc(no)}</button>` : ''}`);
    bg.addEventListener('click', e => {
      const b = e.target.closest('[data-r]');
      if (b || e.target === bg) { bg.remove(); resolve(!!(b && b.dataset.r === '1')); }
    });
  });
}
function menu() {
  const bg = sheet(`<h3>Menu</h3>
    <button class="btn ghost" data-act="new-session">Nouvelle conversation</button>
    <button class="btn ghost" data-act="undo">↩︎ Annuler la dernière modification publiée</button>
    <button class="btn ghost" data-act="open-app">Ouvrir Tea Time</button>
    <button class="btn ghost" data-act="settings">Changer les clés ou le code</button>
    <button class="btn ghost" data-act="lock">Verrouiller</button>
    <p>Claude Opus 5.5 · effort élevé · dépôt ${esc(cfg.owner)}/${esc(cfg.repo)}</p>`);
  bg.addEventListener('click', e => { if (e.target === bg || e.target.closest('[data-act]')) bg.remove(); });
}

/* ---------- Images ---------- */
async function toJpeg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, 1568 / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.naturalWidth * scale);
    cv.height = Math.round(img.naturalHeight * scale);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    return cv.toDataURL('image/jpeg', 0.85);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ================================================================
   Actions
   ================================================================ */
async function send(textArg) {
  if (running) return;
  const input = $('#input');
  const text = (textArg ?? input.value).trim();
  if (!text && !pendingImgs.length) return;
  const imgs = pendingImgs;
  if (textArg === undefined) { input.value = ''; autosize(); }
  pendingImgs = [];
  renderThumbs();
  if (!S || S.done) {
    try {
      await startSession();
    } catch (e) {
      if (textArg === undefined) input.value = text;
      pendingImgs = imgs;
      renderThumbs();
      await ask('Impossible de démarrer', explain(e), 'OK');
      return;
    }
    renderChat();
  }
  const content = imgs.map(d => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: d.split(',')[1] } }));
  content.push({ type: 'text', text: text || 'Regarde cette capture d’écran.' });
  S.messages.push({ role: 'user', content });
  if (!S.title) S.title = (text || 'Capture d’écran').split('\n')[0].slice(0, 72);
  addLog({ k: 'user', text, imgs });
  await save();
  await runLoop();
}

async function discard() {
  if (running) return;
  if (!await ask('Abandonner ?', 'Les modifications non publiées seront perdues.', 'Abandonner', 'Garder')) return;
  S.done = true;
  S.files = {};
  addNote('Modifications abandonnées. Rien n’a été publié.');
  await save();
  renderChanges();
}

async function newSession() {
  if (running) return;
  if (changedFiles().length && !await ask('Nouvelle conversation ?', 'Les modifications non publiées seront perdues.', 'Continuer', 'Annuler')) return;
  S = null;
  await save();
  renderMain();
}

function lock() {
  if (running) return;
  cfg = null;
  client = null;
  renderLock();
}

async function forget() {
  if (!await ask('Effacer les clés ?', 'Les clés et le code seront effacés de cet iPhone. Tu devras les saisir à nouveau.', 'Effacer', 'Annuler')) return;
  localStorage.removeItem(LS_VAULT);
  localStorage.removeItem(LS_FAILS);
  S = null;
  await save();
  cfg = null;
  client = null;
  renderSetup();
}

const appUrl = () => new URL('./', location.href).href;

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  const act = b.dataset.act;
  switch (act) {
    case 'send': send(); break;
    case 'stop': if (running) { running.aborted = true; if (running.stream) running.stream.abort(); } break;
    case 'photo': $('#file').click(); break;
    case 'unattach': pendingImgs.splice(Number(b.dataset.arg), 1); renderThumbs(); break;
    case 'idea': $('#input').value = b.textContent; autosize(); $('#input').focus(); break;
    case 'publish': doPublish(b); break;
    case 'discard': discard(); break;
    case 'retry':
      if (!running && S && !S.done && S.messages.length && S.messages[S.messages.length - 1].role === 'user') runLoop();
      break;
    case 'fix': send(b.dataset.arg); break;
    case 'menu': menu(); break;
    case 'new-session': newSession(); break;
    case 'undo': undoLast(); break;
    case 'open-app': window.open(appUrl(), '_blank'); break;
    case 'settings': if (!running) renderSetup(cfg); break;
    case 'lock': lock(); break;
    case 'costinfo':
      ask('Coût', `Ce mois : ${money(monthCost())} (estimation d’après les tokens utilisés). Le plafond de dépense se règle dans la console Anthropic.`, 'OK');
      break;
    case 'save-setup': saveSetup(b); break;
    case 'cancel-setup': renderMain(); break;
    case 'forget': forget(); break;
    default: break;
  }
});

/* ================================================================
   Écrans de réglage et de déverrouillage
   ================================================================ */
function renderSetup(prev) {
  const g = prev || { ...guessRepo(), branch: 'main' };
  app.innerHTML = `<div class="page">
    <h1>🛠️ Atelier</h1>
    <p class="sub">Modifie Tea Time en discutant avec Claude depuis ton iPhone. Tes clés restent sur cet appareil, chiffrées avec ton code.</p>

    <div class="field">
      <label for="k-ant">Clé API Claude</label>
      <input class="input" id="k-ant" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-ant-…" value="${esc(prev ? prev.anthropic : '')}">
    </div>
    <details class="help"><summary>Comment obtenir la clé Claude ?</summary><ol>
      <li>Ouvre <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">la console Anthropic</a> et connecte-toi.</li>
      <li>Crée une clé (« Create Key »), nomme-la « Atelier Tea Time », copie-la et colle-la ci-dessus.</li>
      <li>Dans « Limits », fixe une limite de dépense mensuelle (par exemple 10 $).</li>
    </ol></details>

    <div class="field">
      <label for="k-gh">Jeton GitHub</label>
      <input class="input" id="k-gh" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="github_pat_…" value="${esc(prev ? prev.github : '')}">
    </div>
    <details class="help"><summary>Comment obtenir le jeton GitHub ?</summary><ol>
      <li>Ouvre <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">github.com › Settings › Developer settings › Fine-grained tokens › Generate new token</a>.</li>
      <li>Nom : « Atelier Tea Time ». Expiration : 1 an.</li>
      <li>Repository access : « Only select repositories » › <strong>${esc(g.owner)}/${esc(g.repo)}</strong>.</li>
      <li>Permissions › Repository permissions › <strong>Contents : Read and write</strong>. Rien d’autre.</li>
      <li>Génère le jeton, copie-le et colle-le ci-dessus.</li>
    </ol></details>

    <details class="help"><summary>Dépôt (avancé)</summary>
      <div class="field" style="margin-top:10px"><label for="k-repo">Dépôt GitHub</label><input class="input" id="k-repo" autocapitalize="off" spellcheck="false" value="${esc(`${g.owner}/${g.repo}`)}"></div>
      <div class="field"><label for="k-branch">Branche publiée</label><input class="input" id="k-branch" autocapitalize="off" spellcheck="false" value="${esc(g.branch || 'main')}"></div>
    </details>

    <div class="field">
      <label for="pin1">Code de verrouillage (4 à 6 chiffres)</label>
      <div class="row2">
        <input class="input pin" id="pin1" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" placeholder="Code">
        <input class="input pin" id="pin2" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" placeholder="Encore">
      </div>
      <small>Demandé à chaque ouverture. Sans lui, personne ne peut utiliser tes clés depuis cet iPhone.</small>
    </div>

    <button class="btn" data-act="save-setup">Vérifier et enregistrer</button>
    <p class="msg-err" id="err"></p>
    ${prev ? '<button class="link" data-act="cancel-setup">Retour</button>' : ''}
  </div>`;
}

async function saveSetup(btn) {
  const err = $('#err');
  err.textContent = '';
  const anthropic = $('#k-ant').value.trim();
  const github = $('#k-gh').value.trim();
  const [owner, repo] = $('#k-repo').value.trim().split('/').map(s => (s || '').trim());
  const branch = $('#k-branch').value.trim() || 'main';
  const pin = $('#pin1').value;
  if (!anthropic || !github) { err.textContent = 'Les deux clés sont nécessaires.'; return; }
  if (!owner || !repo) { err.textContent = 'Dépôt attendu sous la forme propriétaire/nom.'; return; }
  if (!/^\d{4,6}$/.test(pin)) { err.textContent = 'Le code doit faire 4 à 6 chiffres.'; return; }
  if (pin !== $('#pin2').value) { err.textContent = 'Les deux codes ne correspondent pas.'; return; }
  const conf = { anthropic, github, owner, repo, branch };
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Vérification…';
  try {
    const info = await ghFetch(conf, '');
    if (info.permissions && info.permissions.push === false) throw new Error('Ce compte GitHub ne peut pas modifier ce dépôt.');
    await ghFetch(conf, `/git/ref/heads/${encodeURIComponent(branch)}`);
    await makeClient(anthropic).models.retrieve(MODEL);
    await sealVault(pin, conf);
    localStorage.removeItem(LS_FAILS);
    const changedRepo = !cfg || cfg.owner !== owner || cfg.repo !== repo || cfg.branch !== branch;
    if (changedRepo) { S = null; await save(); }
    await unlocked(conf);
  } catch (e) {
    err.textContent = explain(e);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

function fails() { try { return JSON.parse(localStorage.getItem(LS_FAILS)) || { n: 0, until: 0 }; } catch (e) { return { n: 0, until: 0 }; } }

function renderLock() {
  app.innerHTML = `<div class="page" style="text-align:center">
    <img src="icons/atelier.svg" width="72" height="72" alt="" style="border-radius:18px;margin-top:40px">
    <h1>Atelier</h1>
    <p class="sub">Entre ton code pour déverrouiller.</p>
    <form id="lockform">
      <input class="input pin" id="pin" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" aria-label="Code">
      <button class="btn" style="margin-top:14px">Déverrouiller</button>
    </form>
    <p class="msg-err" id="err"></p>
    <button class="link" data-act="forget">Code oublié ? Effacer les clés de cet iPhone</button>
  </div>`;
  const pin = $('#pin');
  pin.focus();
  $('#lockform').addEventListener('submit', async e => {
    e.preventDefault();
    const err = $('#err');
    const f = fails();
    if (Date.now() < f.until) { err.textContent = `Trop d’essais : attends ${Math.ceil((f.until - Date.now()) / 1000)} s.`; return; }
    const btn = e.target.querySelector('button');
    btn.disabled = true;
    err.textContent = '';
    try {
      const conf = await openVault(pin.value);
      localStorage.removeItem(LS_FAILS);
      await unlocked(conf);
    } catch (x) {
      f.n++;
      if (f.n % 5 === 0) f.until = Date.now() + 60000;
      localStorage.setItem(LS_FAILS, JSON.stringify(f));
      err.textContent = 'Code incorrect.';
      pin.value = '';
      btn.disabled = false;
    }
  });
}

function makeClient(apiKey) {
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
}

async function unlocked(conf) {
  cfg = conf;
  client = makeClient(cfg.anthropic);
  if (!S) S = await idb.get('session');
  renderMain();
}

/* ================================================================
   Démarrage
   ================================================================ */
function syncVH() {
  const vv = window.visualViewport;
  document.documentElement.style.setProperty('--app-h', `${vv ? vv.height : window.innerHeight}px`);
  window.scrollTo(0, 0);
}
if (window.visualViewport) window.visualViewport.addEventListener('resize', syncVH);
window.addEventListener('resize', syncVH);
syncVH();

if (localStorage.getItem(LS_VAULT)) renderLock(); else renderSetup();

// Accès pour les tests automatisés
window.__atelier = { get S() { return S; }, get runs() { return runs; }, lineDiff, md, normPath, syntaxError };
