'use strict';
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || "16"; // pasta da rede travada não segura o resto do servidor
/*  Karaokê — servidor local
 *  - Serve a tela da TV (/) e o controle do celular (/m)
 *  - Lê os vídeos da pasta (nome do arquivo = código) e o catálogo Dados_Ct.Ini
 *  - Mantém a fila compartilhada e avisa todas as telas em tempo real (SSE)
 */
const YTAR = new Map();
const http = require('http'), https = require('https'), fs = require('fs'), fsp = fs.promises;
const path = require('path'), os = require('os'), zlib = require('zlib'), crypto = require('crypto');
const { spawn } = require('child_process');
const QR = require('qrcode-generator');
const PADRAO = require('./catalogo/padrao.js'); // grafia dos nomes e chaves das repetidas

const BASE = process.pkg ? path.dirname(process.execPath) : __dirname;
const ASSETS = __dirname;
const CFG_FILE = path.join(BASE, 'karaoke-config.json');
const STATS_FILE = path.join(BASE, 'karaoke-stats.json');

/* ---------------- configuração ---------------- */
const VERSION = require('./package.json').version;
const RESTARTED = process.argv.includes('--restarted');
const LEARN_MODE = process.argv.includes('--aprender');
const IS_ANDROID = process.argv.includes('--android'); // app do celular (Node embutido)
const ARG_IP = (process.argv.find(a => a.startsWith('--lan-ip=')) || '').slice(9); // chamado pela tarefa agendada do Windows
const DEF_CFG = { scoreSkipped: false, onlyMainLang: true, port: 8080, title: 'Karaokê', videoDirs: [], catalogPath: '', youtubeApiKey: '', autoUpdate: true, updateRepo: 'desde1981/karaoke-app', pin: '', authSalt: '', gapSeconds: 30, fairQueue: true, applause: true, soundWhere: 'all', orient: 'h', screenOf: '', screenAsked: '', ytFallback: true, githubToken: '', tvName: 'TV', remoteServer: '', audioDelayMs: 0, learn: true, learnMax: 90, learnTime: '03:00', learnReserve: 20, quotaPerDay: 100, extraCatalog: true, screenFormat: 'auto', videoFit: 'contain',
  openBrowser: true, kiosk: true, lanIp: '', volume: 80, resetTom: true };
function readJSON(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return d; } }
let CFG = { ...DEF_CFG, ...readJSON(CFG_FILE, {}) };
if (IS_ANDROID && readJSON(CFG_FILE, {}).learn === undefined) CFG.learn = false; // celular/carro/TV box: não gasta a cota aprendendo sozinho (o computador da casa faz isso)
if (CFG.videoDir && !CFG.videoDirs.length) CFG.videoDirs = [CFG.videoDir];
delete CFG.videoDir;
if (!Array.isArray(CFG.videoDirs)) CFG.videoDirs = [];
if (!CFG.authSalt) CFG.authSalt = crypto.randomBytes(16).toString('hex');
function saveCfg() { try { fs.writeFileSync(CFG_FILE, JSON.stringify(CFG, null, 2)); } catch (e) { log('Não consegui salvar a configuração:', e.message); } }
let STATS = { total: 0, partial: 0, ...readJSON(STATS_FILE, {}) };
// as músicas tocadas só para conferir versões não contam na festa (limpa as de versões antigas)
if (STATS.party && Array.isArray(STATS.party.list)) STATS.party.list = STATS.party.list.filter(x => !(x && (x.by === 'Avaliação' || x.name === 'Avaliação' || x.singer === 'Avaliação')));
function saveStats() { try { fs.writeFileSync(STATS_FILE, JSON.stringify(STATS)); } catch {} }
const LOG_FILE = path.join(BASE, 'karaoke-log.txt');
const log = (...a) => {
  const line = `${new Date().toISOString()} ${a.map(x => x instanceof Error ? x.stack || x.message : typeof x === 'object' ? JSON.stringify(x) : x).join(' ')}`;
  console.log(new Date().toLocaleTimeString('pt-BR'), ...a);
  try { const st = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0; if (st > 512 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); fs.appendFileSync(LOG_FILE, line + '\r\n'); } catch {}
};
log(`Iniciando a versão ${VERSION}${RESTARTED ? ' (reinício automático após atualizar)' : ''}${LEARN_MODE ? ' (aprender)' : ''} — ${process.execPath}`);

/* ---------------- catálogo (Dados_Ct.Ini, Windows-1252) ---------------- */
const CP1252 = { 0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160,
  0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02DC,
  0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153, 0x9E: 0x017E, 0x9F: 0x0178 };
function decodeText(buf) {
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.slice(3).toString('utf8');
  const u = buf.toString('utf8');
  if (!u.includes('\uFFFD')) return u;
  let s = ''; const CH = 8192;
  for (let i = 0; i < buf.length; i += CH) {
    const part = buf.subarray(i, i + CH), codes = new Array(part.length);
    for (let j = 0; j < part.length; j++) { const b = part[j]; codes[j] = b >= 0x80 && b < 0xA0 ? (CP1252[b] || b) : b; }
    s += String.fromCharCode.apply(null, codes);
  }
  return s;
}
// códigos: 5 dígitos (00001–99999) e, para as músicas vindas dos canais do YouTube, 6 dígitos (100001 em diante)
const normCode = x => { const d = String(x == null ? '' : x).replace(/\D/g, '').replace(/^0+(?=\d{6})/, ''); if (!d) return ''; const t = d.replace(/^0+/, ''); return t.length >= 6 ? t.slice(-6) : d.slice(-5).padStart(5, '0'); };
let CAT = new Map(), catJSON = null, catGz = null, catV = 0, catSource = '', catMtime = 0;
function parseCatalog(text) {
  const m = new Map(); let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const h = /^\[(\d{1,6})\]$/.exec(line);
    if (h) { const code = normCode(h[1]); cur = m.get(code) || { code, artist: '', title: '', start: '', file: '' }; m.set(code, cur); continue; }
    if (!cur) continue;
    const eq = line.indexOf('='); if (eq < 0) continue;
    const k = line.slice(0, eq).trim().toLowerCase(), v = line.slice(eq + 1).trim();
    if (k === 'artista') cur.artist = v; else if (k === 'musica' || k === 'música') cur.title = v;
    else if (k === 'inicio' || k === 'início') cur.start = v; else if (k === 'arquivo') cur.file = v;
  }
  return m;
}
/* Catálogo: junta TODOS os Dados_Ct*.Ini encontrados (pasta/arquivo do catálogo + pastas das músicas e subpastas).
   Os arquivos são lidos do mais antigo para o mais novo; o mais novo prevalece, e os campos vazios são completados pelos outros. */
const INI_RE = /^dados[ _-]?ct.*\.ini$/i;
let INI_LIST = [], INI_FROM_SCAN = new Set(), CAT_FILES = [];
const EXTRA_DIR = path.join(BASE, 'catalogo-extra'), EXTRA_NAMES = ['musicas.ini'];
const EXTRA_INI = /^[\w.-]+\.ini$/i;
/* ritmos (sertanejo, pagode…) por artista: catalogo/ritmos.json */
const ACC = { á:'a', à:'a', â:'a', ã:'a', ä:'a', é:'e', è:'e', ê:'e', ë:'e', í:'i', ì:'i', î:'i', ï:'i', ó:'o', ò:'o', ô:'o', õ:'o', ö:'o', ú:'u', ù:'u', û:'u', ü:'u', ç:'c', ñ:'n', ý:'y' };
const fold = s => String(s || '').toLowerCase().replace(/[áàâãäéèêëíìîïóòôõöúùûüçñý]/g, c => ACC[c]).replace(/[^a-z0-9]+/g, ' ').trim();
let RITMOS = { ordem: [], artistas: {} };
function loadRitmos() { const f = [path.join(BASE, 'catalogo-extra', 'ritmos.json'), path.join(__dirname, 'catalogo', 'ritmos.json')].find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  RITMOS = f ? readJSON(f, RITMOS) : RITMOS; }
/* ano de lançamento de cada música (épocas: anos 60, 70, 80…): catalogo/anos.json */
let ANOS = {};
function loadAnos() { const f = [path.join(BASE, 'catalogo-extra', 'anos.json'), path.join(__dirname, 'catalogo', 'anos.json')].find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  ANOS = f ? readJSON(f, {}) : {}; }
function ritmoOf(artist) {
  const A = RITMOS.artistas || {}, k = fold(artist);
  if (A[k]) return A[k];
  const acc = []; // dueto ou participação: junta os ritmos de cada artista
  for (const part of String(artist).split(/\s+-\s+|\s+(?:part\.?|feat\.?|ft\.?)\s+/i)) { const r = A[fold(part)]; for (const x of (Array.isArray(r) ? r : r ? [r] : [])) if (!acc.includes(x)) acc.push(x); }
  if (acc.length) return acc.length === 1 ? acc[0] : acc;
  if (/infantil|crian[cç]a/i.test(artist)) return 'Infantil';
  return 'Outros';
} // arquivos do catálogo do programa (pasta catalogo-extra)
const BUNDLED_DIR = path.join(__dirname, 'catalogo'); // cópia que vem dentro do programa
/* Na primeira vez (ou se algum arquivo sumiu), copia o catálogo e as versões do YouTube que vêm dentro do programa.
   Depois eles são mantidos atualizados pelo GitHub. */
function seedBundled() {
  try {
    fs.mkdirSync(EXTRA_DIR, { recursive: true });
    let keep = EXTRA_NAMES; try { const l = fs.readFileSync(path.join(BUNDLED_DIR, 'lista.txt'), 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean); if (l.length) keep = l; } catch {}
    for (const f of fs.readdirSync(EXTRA_DIR)) if (EXTRA_INI.test(f) && !keep.some(n => n.toLowerCase() === f.toLowerCase())) { fs.rmSync(path.join(EXTRA_DIR, f), { force: true }); log('Catálogo antigo removido:', f); }
    for (const name of fs.readdirSync(BUNDLED_DIR)) {
      if (!EXTRA_INI.test(name) && !/^(youtube|ritmos|anos|juntas)\.json$/i.test(name)) continue;
      const dst = path.join(EXTRA_DIR, name);
      if (!fs.existsSync(dst)) { fs.writeFileSync(dst, fs.readFileSync(path.join(BUNDLED_DIR, name))); log('Catálogo embutido copiado:', name); }
    }
  } catch (e) { log('Catálogo embutido:', e.message); }
}
/* Músicas de 6 dígitos que eram repetidas e foram juntadas (catalogo/juntas.json): código antigo → código que ficou.
   O código antigo continua funcionando para reservar, e os vídeos dele viram versões da música que ficou. */
let JUNTAS = {}, JUNTAS_YT = new Map();
function loadJuntas() {
  const f = [path.join(EXTRA_DIR, 'juntas.json'), path.join(BUNDLED_DIR, 'juntas.json')].find(p => fs.existsSync(p)); JUNTAS = {}; JUNTAS_YT = new Map();
  for (const [c, v] of Object.entries(f ? readJSON(f, {}) : {})) { const [k, ...ids] = String(v).split(','); if (!/^\d{5,6}$/.test(k) || k === c) continue;
    JUNTAS[c] = k; JUNTAS_YT.set(k, [...(JUNTAS_YT.get(k) || []), ...ids]); }
}
const codeNow = x => { const c = normCode(x); return JUNTAS[c] || c; };
// leva o que este karaokê guardou nos códigos antigos (versões, favoritos, mais cantadas) para o código que ficou
function juntasLocais() {
  let y = 0, f = 0, p = 0;
  for (const c of Object.keys(YTC)) { const k = JUNTAS[c]; if (!k) continue; const de = (YTC[c] && YTC[c].ids) || [], para = YTC[k];
    if (de.length) { if (para && para.ids && para.ids.length) para.ids = [...para.ids, ...de].filter((x, i, a) => a.findIndex(z => z.id === x.id) === i).slice(0, 5); else YTC[k] = YTC[c]; }
    delete YTC[c]; y++; }
  for (const r of Object.values(FAV)) { let m = 0; for (const it of r.items || []) { const k = it.code && JUNTAS[it.code]; if (k) { it.code = it.key = k; m++; } }
    if (m) { r.items = r.items.filter((x, i, a) => a.findIndex(z => z.key === x.key) === i); f += m; } }
  const pl = STATS.plays || {}; for (const c of Object.keys(pl)) { const k = JUNTAS[c]; if (k) { pl[k] = (pl[k] || 0) + pl[c]; delete pl[c]; p++; } }
  if (y) saveYtc(); if (f) saveFav(); if (p) { try { fs.writeFileSync(STATS_FILE, JSON.stringify(STATS)); } catch {} }
  if (y || f || p) log(`Repetidas juntadas: ${y} versões, ${f} favoritos e ${p} contagens passaram para o código que ficou`);
}
const isExtra = f => path.resolve(f).toLowerCase().startsWith(path.resolve(EXTRA_DIR).toLowerCase() + path.sep);
/* Catálogo próprio: músicas que não existem no catálogo e foram tocadas pelo YouTube ganham um código
   (99001…99999; depois faixas de mil códigos totalmente vazias no catálogo: 96000…, 95000…) e passam a aparecer na busca */
const OWN_INI = path.join(BASE, 'catalogo-proprio.ini');
// músicas dos canais do YouTube que não estavam no catálogo: códigos de 6 dígitos, iguais em todos os karaokês (vêm do GitHub)
const CHX_FILE = path.join(BASE, 'catalogo-extra', 'canais-youtube.cat'), CHX_GONE_FILE = path.join(BASE, 'karaoke-canais-removidas.json');
/* músicas dos canais em outro idioma (japonês, coreano…): o padrão é só português, inglês e espanhol */
// detecção simples de "outro idioma" (fora português, inglês e espanhol) pelo artista + título
const deaccL = s => nrm(s);
const FOREIGN_SCRIPT = /[\u0400-\u04FF\u0590-\u05FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u3400-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;
const FOREIGN_WORDS = /\b(romanized|romaji|romanji|j-?pop|k-?pop|c-?pop|vocaloid|hatsune|bollywood|lagu|nhac|bisaya|tagalog)\b/i;
const COMMON = new Set(('a o e de da do que se eu te me no na um uma os as em por pra para com nao meu minha voce amor vida la el los las y en mi tu yo es un una del con por te quiero corazon the you me my i love to of in on it is be and your all we this baby oh yeah no not don t s go get let girl boy man way night day time heart one two').split(' '));
const JP_WORDS = new Set('no wa wo ga ni kimi boku watashi anata koi yume kokoro sayonara arigato aishiteru sakura hana sora'.split(' '));
const ROMAJI = /^(?:(?:[kgsztdnhbpmr]y?|ch|sh|ts|f|j|w|y)?[aiueo]|n)+$/;
function isForeign(artist, title) {
  const raw = (artist || '') + ' ' + (title || '');
  if (FOREIGN_SCRIPT.test(raw)) return 'escrita';
  const t = deaccL(raw).toLowerCase();
  if (FOREIGN_WORDS.test(t)) return 'palavra';
  const all = t.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean), w = all.filter(x => x.length > 1);
  // japonês escrito com letras (romaji): todas as palavras com sílabas de japonês e algum pedaço bem típico
  if (w.length >= 3 && !all.some(x => COMMON.has(x)) && w.every(x => ROMAJI.test(x)) && (w.some(x => JP_WORDS.has(x)) || (w.join(' ').match(/shi|chi|tsu|kyo|ryo|ryu|sho|kya|uu|ou/g) || []).length >= 2)) return 'romaji';
  return '';
}
let CHX_HIDDEN = 0, CHX_FOREIGN = new Set();
const noRandom = c => CFG.onlyMainLang !== false && CHX_FOREIGN.has(c);
let CHX = { next: 100001, songs: {}, fora: [] }, CHX_GONE = {}; // CHX.songs: código → { artist, title, id }; fora: vídeos que não voltam
function chxParse(text) {
  const out = { next: 100001, songs: {}, fora: [] }; let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) { const line = raw.trim(); if (!line) continue;
    let m = /^;\s*proximo=(\d+)/i.exec(line); if (m) { out.next = Math.max(out.next, +m[1]); continue; }
    m = /^;\s*fora=(.*)$/i.exec(line); if (m) { out.fora.push(...m[1].split(',').filter(id => /^[\w-]{11}$/.test(id))); continue; }
    m = /^\[(\d{6})\]$/.exec(line); if (m) { cur = out.songs[m[1]] = { artist: '', title: '', id: '' }; out.next = Math.max(out.next, +m[1] + 1); continue; }
    if (!cur) continue; const eq = line.indexOf('='); if (eq < 0) continue; const k = line.slice(0, eq).trim().toLowerCase(), v = line.slice(eq + 1).trim();
    if (k === 'artista') cur.artist = v; else if (k === 'musica') cur.title = v; else if (k === 'youtube') cur.id = v; }
  for (const [c, x] of Object.entries(out.songs)) if (!x.id || !x.title) delete out.songs[c];
  return out;
}
function chxText(x) {
  let t = '\uFEFF; Músicas karaokê dos canais do YouTube que não estavam no catálogo (códigos de 6 dígitos)\r\n; proximo=' + x.next + '\r\n';
  for (let i = 0; i < x.fora.length; i += 40) t += '; fora=' + x.fora.slice(i, i + 40).join(',') + '\r\n';
  for (const c of Object.keys(x.songs).sort()) { const v = x.songs[c]; t += `[${c}]\r\nArtista=${v.artist}\r\nMusica=${v.title}\r\nYoutube=${v.id}\r\n`; }
  return t;
}
function chxLoad() { try { CHX = chxParse(fs.readFileSync(CHX_FILE, 'utf8')); } catch { CHX = { next: 100001, songs: {}, fora: [] }; } try { CHX_GONE = JSON.parse(fs.readFileSync(CHX_GONE_FILE, 'utf8')) || {}; } catch { CHX_GONE = {}; } }
function chxSave() { try { fs.mkdirSync(path.dirname(CHX_FILE), { recursive: true }); fs.writeFileSync(CHX_FILE, chxText(CHX)); } catch (e) { log('Canais: não salvou', e.message); } }
chxLoad();
let OWN = readJSON(path.join(BASE, 'karaoke-proprias.json'), { byYt: {} }); if (!OWN.byYt) OWN.byYt = {};
const saveOwn = () => { try { fs.writeFileSync(path.join(BASE, 'karaoke-proprias.json'), JSON.stringify(OWN)); } catch {} };
function refreshIniList() {
  const set = new Set();
  if (CFG.catalogPath) {
    try { const st = fs.statSync(CFG.catalogPath); if (st.isDirectory()) findIni(CFG.catalogPath, 6).forEach(f => set.add(f)); else set.add(CFG.catalogPath); } catch {}
  }
  for (const f of INI_FROM_SCAN) set.add(f);
  if (!set.size) findIni(BASE, 2).forEach(f => set.add(f));
  for (const f of [...set]) if (isExtra(f) || path.resolve(f).toLowerCase().startsWith(path.resolve(BUNDLED_DIR).toLowerCase() + path.sep)) set.delete(f);
  try { if (fs.statSync(OWN_INI).isFile()) set.add(OWN_INI); } catch {}
  try { if (CFG.extraCatalog !== false && fs.statSync(CHX_FILE).isFile()) set.add(CHX_FILE); } catch {}
  if (CFG.extraCatalog !== false) { try { for (const f of fs.readdirSync(EXTRA_DIR)) if (EXTRA_INI.test(f)) set.add(path.join(EXTRA_DIR, f)); } catch {} } // catálogo complementar baixado do GitHub
  INI_LIST = [...set].filter(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}
function findIni(dir, depth) {
  const out = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isFile() && INI_RE.test(e.name)) out.push(p);
      else if (e.isDirectory() && depth > 0 && !/^(\$|node_modules|windows$)/i.test(e.name)) out.push(...findIni(p, depth - 1));
    }
  } catch {}
  return out;
}
let catSig = '';
// stat sem travar o servidor: pasta da rede de um computador desligado demora minutos para responder
const statT = (f, ms = 4000) => Promise.race([fsp.stat(f).catch(() => null), new Promise(r => setTimeout(() => r(null), ms))]);
const SLOW = new Map(); // caminho -> até quando evitar (pasta da rede que não respondeu)
const slowNow = f => [...SLOW].some(([k, t]) => t > Date.now() && f.startsWith(k));
async function catStats() { return (await Promise.all(INI_LIST.map(async f => { if (slowNow(f)) return null; const st = await statT(f); if (!st) { SLOW.set(path.dirname(f), Date.now() + 120000); return null; } return { f, mtime: st.mtimeMs, size: st.size, extra: isExtra(f) }; }))).filter(Boolean); }
function loadCatalog(force, pre) {
  if (force) refreshIniList();
  const files = pre ? pre.sort((a, b) => (b.extra - a.extra) || a.mtime - b.mtime) : INI_LIST.filter(f => !slowNow(f)).map(f => { try { const st = fs.statSync(f); return { f, mtime: st.mtimeMs, size: st.size, extra: isExtra(f) }; } catch { return null; } }).filter(Boolean)
    .sort((a, b) => (b.extra - a.extra) || a.mtime - b.mtime); // o complementar entra primeiro: os seus arquivos sempre prevalecem
  const sig = files.map(x => x.f + '|' + x.mtime + '|' + x.size).join('\n');
  if (!force && sig === catSig) return false;
  // nome já padronizado no catálogo do programa: o arquivo da pessoa só troca se for outro nome mesmo, não outra grafia
  const merged = new Map(), info = [], PAD = { artist: 1, title: 1 };
  for (const x of files) {
    let m; try { m = parseCatalog(decodeText(fs.readFileSync(x.f))); } catch (e) { log('Erro lendo', x.f, e.message); continue; }
    let novas = 0;
    for (const [code, e] of m) {
      const cur = merged.get(code);
      if (!cur) { merged.set(code, { ...e, pad: x.extra }); novas++; continue; }
      for (const k of ['artist', 'title', 'start', 'file']) if (e[k] && !(cur.pad && k in PAD && PADRAO.mesmasPalavras(e[k], cur[k]))) cur[k] = e[k];
    }
    info.push({ path: x.f, songs: m.size, added: novas, date: new Date(x.mtime).toISOString(), extra: x.extra, keys0: [...m.keys()] });
  }
  { const ownCodes = new Set(); for (const x of info) if (!x.extra) for (const k of x.keys0) ownCodes.add(k); // complementar: conta só o que falta nos seus arquivos
    for (const x of info) { if (x.extra) x.added = x.keys0.filter(k => !ownCodes.has(k)).length; delete x.keys0; } }
  for (const c of Object.keys(CHX_GONE)) merged.delete(c);
  for (const [c, k] of Object.entries(JUNTAS)) if (merged.has(k)) merged.delete(c);
  // músicas dos canais: tira enfeites (🎤 ♬); a grafia e artista/música trocados já vêm arrumados do catálogo compartilhado
  { const clean = t => String(t || '').replace(/[\u2600-\u27BF\u2B00-\u2BFF\u3000-\u303F\uFE0F]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|\uD83E[\uDD00-\uDFFF]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s,.\-–—|]+|[\s,.\-–—|]+$/g, '').trim();
    for (const [c, v] of merged) { if (c.length !== 6) continue; let a = clean(v.artist), t = clean(v.title);
      if (a !== v.artist || t !== v.title) { v.artist = a || v.artist; v.title = t || v.title; const x = CHX.songs[c]; if (x) { x.artist = v.artist; x.title = v.title; } } } }
  // músicas dos canais em outro idioma: continuam na busca (no fim da lista), mas ficam fora da aleatória
  CHX_FOREIGN = new Set(); for (const [c, v] of merged) if (c.length === 6 && isForeign(v.artist, v.title)) CHX_FOREIGN.add(c);
  for (const c of CHX_FOREIGN) { const v = merged.get(c); merged.delete(c); merged.set(c, v); } // vão para o fim do catálogo
  CHX_HIDDEN = CHX_FOREIGN.size;
  CAT = merged; CAT_FILES = info;
  if (typeof fillAllDups === 'function') setTimeout(() => { try { chxReconcile(); fillAllDups(); } catch (e) { log('Repetidas:', e.message); } }, 3000);
  const src = !files.length ? '' : files.length === 1 ? files[0].f : `${files.length} arquivos de catálogo juntados`, mtime = 0;
  catSig = sig;
  const artists = [], aIdx = new Map(), rows = [];
  for (const s of CAT.values()) {
    if (!aIdx.has(s.artist)) { aIdx.set(s.artist, artists.length); artists.push(s.artist); }
    const r = [s.code, aIdx.get(s.artist), s.title]; if (s.start) r.push(s.start); rows.push(r);
  }
  catV++; catSource = src; catMtime = mtime;
  const G = RITMOS.ordem && RITMOS.ordem.length ? RITMOS.ordem : ['Outros'];
  const gi = r => { const i = G.indexOf(r); return i < 0 ? Math.max(0, G.indexOf('Outros')) : i; };
  const g = artists.map(a => { const r = ritmoOf(a); return Array.isArray(r) ? r.map(gi) : gi(r); }); // um artista pode estar em mais de um ritmo
  const y = {}; for (const c of CAT.keys()) if (ANOS[c]) y[c] = ANOS[c]; // ano de cada música (épocas)
  catJSON = Buffer.from(JSON.stringify({ v: catV, a: artists, s: rows, G, g, y, x: [...CHX_FOREIGN], j: JUNTAS }));
  catGz = zlib.gzipSync(catJSON, { level: 6 });
  if (src) { log(`Catálogo: ${CAT.size} músicas — ${src}`); for (const i of info) log(`  ${i.path}: ${i.songs} músicas (${i.added} novas)`); }
  else if (lastScan || !CFG.videoDirs.length) log('Catálogo de músicas não encontrado — informe nas configurações (tecla E)');
  return true;
}

/* ---------------- vídeos da pasta ---------------- */
const PLAY_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv']);
const OTHER_EXT = new Set(['avi', 'mpg', 'mpeg', 'wmv', 'vob', 'flv', '3gp', 'ts', 'divx']);
const RANK = { video: 3, other: 2, rps: 1 };
const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', ogv: 'video/ogg',
  avi: 'video/x-msvideo', mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', ts: 'video/mp2t' };
let FILES = new Map(), filesV = 0, filesJSON = '{}', scanning = false, lastScan = 0, DIRSTAT = [];
/* ---------- pastas da rede (compartilhamento do Windows / SMB) ---------- */
const run = (cmd, args, opt = {}) => new Promise(res => { let out = '', err = ''; let ch;
  try { ch = spawn(cmd, args, { windowsHide: true, ...opt }); } catch (e) { return res({ code: -1, out, err: e.message }); }
  ch.stdout?.on('data', d => out += d); ch.stderr?.on('data', d => err += d); ch.on('error', e => res({ code: -1, out, err: e.message })); ch.on('close', code => res({ code, out, err })); });
function parseShare(addr) { // \\192.168.0.10\Karaoke\Videos  ou  smb://192.168.0.10/Karaoke/Videos
  const m = String(addr || '').trim().replace(/^smb:/i, '').replace(/\//g, '\\').match(/^\\\\([^\\]+)\\([^\\]+)((?:\\[^\\]+)*)\\?$/);
  return m ? { host: m[1], share: m[2], sub: m[3].replace(/\\/g, '/') } : null; }
const NET_DIR = path.join(BASE, 'rede');
const netMount = s => path.join(NET_DIR, `${s.host}_${s.share}`.replace(/[^\w.-]+/g, '_'));
const isMounted = mp => { try { return fs.readFileSync('/proc/mounts', 'utf8').split('\n').some(l => l.split(' ')[1] === mp.replace(/ /g, '\\040')); } catch { return false; } };
async function connectShare(addr, user, pass, quiet) {
  const s = parseShare(addr); if (!s) return { ok: false, msg: 'Endereço inválido. Use assim: \\\\192.168.0.10\\Karaoke' };
  if (IS_ANDROID) return { ok: false, msg: 'No Android use "Computador da casa" (em Tela e som) — ele já toca os vídeos do PC pela rede.' };
  if (process.platform === 'win32') {
    const unc = `\\\\${s.host}\\${s.share}`;
    if (user) await run('cmdkey', [`/add:${s.host}`, `/user:${user}`, `/pass:${pass || ''}`]); // guarda a senha no Windows
    let r = await run('net', ['use', unc, ...(user ? [pass || '', `/user:${user}`] : []), '/persistent:yes']);
    const dir = unc + s.sub.replace(/\//g, '\\');
    try { fs.readdirSync(dir); return { ok: true, dir }; } catch (e) { return { ok: false, msg: 'Não consegui abrir a pasta: ' + ((r.err || r.out).trim() || e.message) }; }
  }
  const mp = netMount(s), dir = mp + s.sub;
  if (!isMounted(mp) || !quiet) {
    if (isMounted(mp)) await run('umount', [mp]);
    fs.mkdirSync(mp, { recursive: true });
    const credDir = path.join(BASE, '.rede'); fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });
    const cred = path.join(credDir, path.basename(mp) + '.cred');
    if (user != null) { const m = /^([^\\/]+)[\\/](.+)$/.exec(user || ''); // aceita PC\usuario
      fs.writeFileSync(cred, `username=${m ? m[2] : (user || 'guest')}\npassword=${pass || ''}\n${m ? `domain=${m[1]}\n` : ''}`, { mode: 0o600 }); }
    const root = process.getuid?.() === 0, pre = root ? [] : ['sudo', '-n'];
    let r;
    if (process.platform === 'darwin') {
      const c = fs.existsSync(cred) ? Object.fromEntries(fs.readFileSync(cred, 'utf8').split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2))) : {};
      r = await run('mount_smbfs', [`//${encodeURIComponent(c.username || 'guest')}:${encodeURIComponent(c.password || '')}@${s.host}/${s.share}`, mp]);
    } else {
      if (!fs.existsSync('/sbin/mount.cifs') && !fs.existsSync('/usr/sbin/mount.cifs')) {
        if (root) { log('Instalando cifs-utils para abrir pastas da rede…'); await run('apt-get', ['install', '-y', 'cifs-utils'], { env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } }); }
        if (!fs.existsSync('/sbin/mount.cifs') && !fs.existsSync('/usr/sbin/mount.cifs')) return { ok: false, msg: 'Falta instalar o cifs-utils no computador do karaokê: sudo apt install cifs-utils' };
      }
      const base = [`//${s.host}/${s.share}`, mp, '-o'], o = `credentials=${cred},ro,iocharset=utf8,uid=${process.getuid?.() ?? 0},gid=${process.getgid?.() ?? 0},file_mode=0444,dir_mode=0555,soft,echo_interval=5`;
      const cmd = (x, opt) => root ? run(x, opt) : run(pre[0], [...pre.slice(1), x, ...opt]);
      r = await cmd('mount', ['-t', 'cifs', ...base, o]);
      if (r.code !== 0) r = await cmd('mount', ['-t', 'cifs', ...base, o + ',vers=2.0']);
      if (r.code !== 0 && !root && /password|sudo/i.test(r.err)) return { ok: false, msg: 'Para montar pastas da rede o karaokê precisa rodar como root (ou com sudo sem senha).' };
    }
    if (!isMounted(mp) && process.platform !== 'darwin') { const e = (r.err || r.out || '');
      const why = /error\(13\)|denied/i.test(e) ? 'o Windows recusou o usuário ou a senha (se for conta local, tente escrever NOMEDOPC\\usuario)' : /error\((112|113|115|110|111)\)|host is down|no route|timed out|refused/i.test(e) ? `o computador ${s.host} não respondeu (está ligado? o compartilhamento de arquivos está ativo?)`
        : /error\(2\)|No such file/i.test(e) ? `não existe a pasta compartilhada "${s.share}" em ${s.host}` : /error\(19\)|filesystem not supported/i.test(e) ? 'este sistema não tem suporte a pastas da rede (módulo cifs do kernel)' : /error\(95\)|not supported/i.test(e) ? 'versão do compartilhamento não suportada' : (e.match(/mount error.*$/m) || [e.trim().split('\n')[0] || 'erro desconhecido'])[0];
      return { ok: false, msg: 'Não consegui conectar: ' + why }; }
  }
  try { fs.readdirSync(dir); } catch { return { ok: false, msg: 'Conectou, mas não achei a pasta ' + (s.sub || '/') }; }
  return { ok: true, dir };
}
async function mountNetShares() { // reconecta as pastas da rede ao ligar
  if (process.platform === 'win32' || IS_ANDROID) return;
  for (const n of CFG.netShares || []) { const r = await connectShare(n.addr, null, null, true); log(r.ok ? `Pasta da rede conectada: ${n.addr}` : `Pasta da rede ${n.addr}: ${r.msg}`); }
}

async function scanVideos() {
  if (scanning) return; scanning = true;
  const m = new Map();
  let cnt = null; const inis = new Set();
  async function walk(dir, depth) {
    let ents; try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 5 && !e.name.startsWith('$')) await walk(p, depth + 1); continue; }
      if (INI_RE.test(e.name)) { inis.add(p); continue; }
      const mm = /(\d+)\.([a-z0-9]+)$/i.exec(e.name); if (!mm) continue;
      const ext = mm[2].toLowerCase();
      const kind = ext === 'rps' ? 'rps' : PLAY_EXT.has(ext) ? 'video' : OTHER_EXT.has(ext) ? 'other' : null;
      if (!kind) continue;
      cnt[kind]++;
      const code = normCode(mm[1]), prev = m.get(code);
      if (!prev || RANK[kind] > RANK[prev.kind]) m.set(code, { path: p, kind, ext, name: e.name });
    }
  }
  /* vídeos do computador de casa (app do celular): entram depois dos locais */
  for (const [code, f] of REMOTE.files) if (!m.has(code) || RANK[f.kind] > RANK[m.get(code).kind]) m.set(code, f);
  const ds = [];
  for (const d of CFG.videoDirs) {
    cnt = { video: 0, rps: 0, other: 0 };
    let exists = false; if (!slowNow(d)) { const st = await statT(d); exists = !!st && st.isDirectory(); if (!st) SLOW.set(d, Date.now() + 120000); }
    if (exists) await walk(d, 0);
    ds.push({ path: d, exists, ...cnt });
  }
  DIRSTAT = ds;
  const iniChanged = inis.size !== INI_FROM_SCAN.size || [...inis].some(f => !INI_FROM_SCAN.has(f));
  INI_FROM_SCAN = inis;
  if (iniChanged) { refreshIniList(); if (loadCatalog(false)) broadcastState(); }
  const changed = m.size !== FILES.size || [...m].some(([k, v]) => FILES.get(k)?.path !== v.path || FILES.get(k)?.kind !== v.kind);
  FILES = m; lastScan = Date.now(); scanning = false;
  if (changed || filesJSON === '{}') {
    filesV++;
    const v = [], r = [], o = [];
    for (const [c, f] of FILES) (f.kind === 'video' ? v : f.kind === 'rps' ? r : o).push(c);
    filesJSON = JSON.stringify({ v: filesV, video: v.join(','), rps: r.join(','), other: o.join(',') });
    log(`Pasta: ${v.length} vídeos, ${r.length} .rps, ${o.length} outros — ${CFG.videoDirs.join(' | ') || '(nenhuma pasta definida)'}`);
    broadcastState();
  }
}
function counts() { let v = 0, r = 0, o = 0; for (const f of FILES.values()) f.kind === 'video' ? v++ : f.kind === 'rps' ? r++ : o++; return { video: v, rps: r, other: o }; }

/* ---------------- computador de casa (app do celular toca os vídeos dele pela rede) ---------------- */
const REMOTE = { base: '', files: new Map(), fails: 0, at: 0, msg: '', scanning: false };
function httpGetText(url, ms = 1500) {
  return new Promise((res, rej) => {
    const rq = http.get(url, { timeout: ms }, r => { if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)); } let b = ''; r.setEncoding('utf8'); r.on('data', d => b += d); r.on('end', () => res(b)); });
    rq.on('error', rej); rq.on('timeout', () => rq.destroy(new Error('tempo esgotado')));
  });
}
async function remoteRefresh() {
  if (!REMOTE.base) return false;
  try {
    const j = JSON.parse(await httpGetText(REMOTE.base + '/api/files', 6000));
    if (typeof j.video !== 'string') throw new Error('não é um karaokê');
    const m = new Map();
    for (const [k, list] of [['video', j.video], ['other', j.other], ['rps', j.rps]]) for (const c of (list ? list.split(',') : [])) if (c) m.set(c, { remote: true, path: 'remoto:' + c, kind: k, ext: 'mp4', name: c });
    const before = REMOTE.files.size; REMOTE.files = m; REMOTE.fails = 0; REMOTE.at = Date.now();
    REMOTE.msg = `Conectado ao computador ${REMOTE.base.replace(/^http:\/\//, '')} — ${[...m.values()].filter(f => f.kind === 'video').length.toLocaleString('pt-BR')} vídeos`;
    if (before !== m.size) { log(REMOTE.msg); await scanVideos(); }
    if (REMOTE.told !== REMOTE.base) { REMOTE.told = REMOTE.base; broadcastState(); } // a tela pergunta se quer virar tela desse computador
    return true;
  } catch (e) {
    if (++REMOTE.fails >= 3 && REMOTE.files.size) { REMOTE.files = new Map(); REMOTE.msg = 'Computador da casa desconectado'; log(REMOTE.msg); await scanVideos(); }
    return false;
  }
}
/* procura o karaokê do computador na mesma rede (porta 8080) */
async function remoteDiscover() {
  if (REMOTE.scanning) return; REMOTE.scanning = true;
  try {
    if (CFG.remoteServer) { REMOTE.base = /^https?:/.test(CFG.remoteServer) ? CFG.remoteServer.replace(/\/+$/, '') : `http://${CFG.remoteServer}${/:\d+$/.test(CFG.remoteServer) ? '' : ':8080'}`; await remoteRefresh(); return; }
    const me = lanIp(); const m = /^(\d+\.\d+\.\d+)\.(\d+)$/.exec(me); if (!m) { REMOTE.msg = 'Sem rede Wi-Fi para procurar o computador'; return; }
    REMOTE.msg = 'Procurando o computador da casa…';
    const hosts = []; for (let i = 1; i < 255; i++) if (String(i) !== m[2]) hosts.push(`${m[1]}.${i}`);
    let found = '';
    for (let i = 0; i < hosts.length && !found; i += 64) {
      await Promise.all(hosts.slice(i, i + 64).map(async h => { try { const t = await httpGetText(`http://${h}:8080/api/state-ping`, 900); if (t.includes('"karaoke"')) found = found || h; } catch {} }));
    }
    if (found) { REMOTE.base = `http://${found}:8080`; await remoteRefresh(); } else { REMOTE.msg = 'Computador da casa não encontrado nesta rede (o karaokê precisa estar aberto nele)'; }
  } finally { REMOTE.scanning = false; }
}
function remoteActive() { return IS_ANDROID || !!CFG.remoteServer; }
function proxyRemoteVideo(req, res, code) {
  const headers = {}; if (req.headers.range) headers.range = req.headers.range;
  const rq = http.get(`${REMOTE.base}/video/${code}`, { headers }, r => {
    const h = {}; for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (r.headers[k]) h[k] = r.headers[k];
    h['cache-control'] = 'no-store'; res.writeHead(r.statusCode, h); r.pipe(res);
  });
  rq.on('error', () => { if (!res.headersSent) { res.writeHead(502); } res.end(); });
  req.on('close', () => rq.destroy());
}

/* ---------------- rede / QR ---------------- */
function lanIp() {
  if (CFG.lanIp) return CFG.lanIp;
  if (ARG_IP) return ARG_IP;
  const cands = [];
  let ifs = {}; try { ifs = os.networkInterfaces(); } catch {}
  for (const [name, list] of Object.entries(ifs)) {
    if (/vethernet|virtualbox|vmware|wsl|docker|hyper-v|loopback|tailscale|zerotier|hamachi/i.test(name)) continue;
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) cands.push(a.address);
  }
  const score = ip => /^192\.168\./.test(ip) ? 3 : /^10\./.test(ip) ? 2 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 1 : 0;
  cands.sort((a, b) => score(b) - score(a));
  return cands[0] || 'localhost';
}
const phoneUrl = () => `http://${lanIp()}:${CFG.port}/m`;
function qrSvg(text) {
  const q = QR(0, 'M'); q.addData(text); q.make();
  const n = q.getModuleCount(), m = 2; let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + m * 2} ${n + m * 2}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#0b0820"/></svg>`;
}

/* ---------------- estado da fila ---------------- */
const S = { queue: [], current: null, paused: false, stopped: false, volume: CFG.volume, tom: 0, startedAt: 0, waitUntil: 0 };
let waitTimer = null;
const HISTORY = []; // músicas já tocadas (para voltar à anterior)
function retire() { if (S.current) { const { startedAt, ...it } = S.current; HISTORY.push(it); if (HISTORY.length > 30) HISTORY.shift(); } }
const uid = () => crypto.randomBytes(5).toString('hex');
function songInfo(code) { const s = CAT.get(code); return s ? { title: s.title, artist: s.artist } : { title: '', artist: '' }; }
function publicState() {
  if (S.waitUntil && !S.queue.length) cancelWait();
  const pub = it => it && (({ owner, ...rest }) => rest)(it);
  return { type: 'state', queue: S.queue.map(pub), current: pub(S.current), paused: S.paused, stopped: S.stopped,
    party: (() => { const P = partyRank(); return { ...P, rank: P.rank.slice(0, 8), ended: PARTY_ENDED }; })(), votes: S.current && VOTE.id === S.current.id ? VOTE.by.size : 0, reacts: S.current && VOTE.id === S.current.id ? VOTE.reN : 0, reactsBy: S.current && VOTE.id === S.current.id ? Object.entries(VOTE.reE || {}).sort((a, b) => b[1] - a[1]).slice(0, 5) : [], singerFoto: S.current && S.current.by && hasFoto(S.current.by) ? fotoUrl(S.current.by) : null,
    waiting: S.waitUntil ? { remainMs: Math.max(0, S.waitUntil - Date.now()), totalMs: (CFG.gapSeconds || 0) * 1000 } : null, volume: S.volume, applause: CFG.applause !== false, soundWhere: CFG.soundWhere === 'local' ? 'local' : 'all', tom: S.tom,
    title: CFG.title, version: VERSION, locked: !!CFG.pin, ytAuto: ytFallbackOn(), ytFallback: ytFallbackOn() && usedToday() < (+CFG.quotaPerDay || 100), ytLeft: Math.max(0, (+CFG.quotaPerDay || 100) - usedToday()), tvName: CFG.tvName || 'TV', android: IS_ANDROID, audioDelayMs: +CFG.audioDelayMs || 0, remoteBase: REMOTE.base && REMOTE.at && REMOTE.fails < 3 ? REMOTE.base : '', screenOf: CFG.screenOf || '', screenAsked: CFG.screenAsked || '', singers: singersPublic(), askSinger: CFG.askSinger !== false, screenFormat: CFG.screenFormat, orient: CFG.orient || 'h', videoFit: CFG.videoFit, canQuit: !!CFG.pin, catalogOk: !!catSource, phoneUrl: phoneUrl(), catV, filesV, yt: !!CFG.youtubeApiKey, counts: counts(), stats: STATS, resetTom: CFG.resetTom };
}
const clients = new Set();
function send(res, obj) { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} }
function broadcast(obj) { for (const c of clients) send(c.res, obj); }
// a cada 20 s um "sinal de vida": o celular percebe se a conexão caiu e o servidor larga conexões mortas (celular que apagou a tela)
setInterval(() => { for (const c of clients) { if (c.res.destroyed || c.res.writableLength > 2e6) { clients.delete(c); try { c.res.destroy(); } catch {} continue; } try { c.res.write('event: ping\ndata: 1\n\n'); } catch { clients.delete(c); } } }, 20000);
let bTimer = null;
/* Estado salvo: se o karaokê travar, for fechado ou o aparelho desligar (carro), reabre com a fila, a música e o ponto onde parou */
const STATE_FILE = path.join(BASE, 'karaoke-estado.json'); let stT = null, POS = { id: '', t: 0 }, STATE_READY = false;
// só grava depois de ler o estado salvo (assim não apaga a fila ao abrir)
function saveState() { if (stT || !STATE_READY) return; stT = setTimeout(() => { stT = null; try { fs.writeFileSync(STATE_FILE, JSON.stringify({ at: Date.now(), queue: S.queue, current: S.current, pos: S.current && POS.id === S.current.id ? POS.t : 0, tom: S.tom })); } catch {} }, 800); }
function loadState() {
  STATE_READY = true;
  const st = readJSON(STATE_FILE, null); if (!st || !st.at || Date.now() - st.at > 3 * 864e5) return;
  S.queue = Array.isArray(st.queue) ? st.queue.filter(x => x && x.id) : [];
  if (st.current && st.current.id) { S.current = { ...st.current, id: uid(), resumeAt: Math.max(0, Math.floor((+st.pos || 0) - 3)), startedAt: Date.now() }; S.tom = +st.tom || 0; S.paused = false; }
  if (S.current || S.queue.length) log(`Voltando de onde parou: ${S.current ? label(S.current) + (S.current.resumeAt ? ` (a partir de ${Math.floor(S.current.resumeAt / 60)}:${String(S.current.resumeAt % 60).padStart(2, '0')})` : '') : 'nada tocando'} · ${S.queue.length} na fila`);
}
function broadcastState() { saveState(); if (bTimer) return; bTimer = setTimeout(() => { bTimer = null; broadcast(publicState()); }, 15); }
function toastAll(msg, kind = '') { broadcast({ type: 'toast', msg, kind }); }
function startNext() {
  cancelWait(); retire();
  S.current = S.queue.shift() || null; S.paused = false;
  VOTE = { id: S.current ? S.current.id : null, by: new Map(), re: new Map(), reN: 0, reE: {} };
  if (S.current && PARTY_ENDED) { PARTY_ENDED = false; broadcast({ type: 'podiumClose' }); } // voltou a cantar: a festa continua
  if (S.current && S.current.review) S.current.startedAt = Date.now(); // conferindo versões: não conta como música cantada nem entra na festa
  else if (S.current) {
    S.current.startedAt = Date.now(); STATS.total++; STATS.partial++;
    if (S.current.code) { STATS.plays = STATS.plays || {}; STATS.plays[S.current.code] = (STATS.plays[S.current.code] || 0) + 1; } // mais cantadas
    { const P = STATS.party = STATS.party || { start: Date.now(), list: [] }; // modo festa: quem cantou o quê nesta noite
      P.list.push({ c: S.current.code || '', t: S.current.title || '', a: S.current.artist || '', by: String(S.current.by || '').trim(), at: Date.now() }); if (P.list.length > 600) P.list.shift(); }
    saveStats();
    { const sg = S.current.by ? singerOf(S.current.by) : null; if (sg) { sg.n = (sg.n || 0) + 1; sg.last = Date.now(); saveSing(); }
      if (CFG.resetTom) S.tom = sg && sg.tom ? sg.tom : 0; else if (sg && sg.tom) S.tom = sg.tom; } // tom preferido do cantor
  } else maybeStartIdle();
  broadcastState();
}
/* ---------- nota da plateia: quem está com o celular vota de 1 a 10 enquanto a pessoa canta ---------- */
const REACTS = ['❤️', '👏', '👍', '🔥', '🤩'];
let VOTE = { id: null, by: new Map(), re: new Map(), reN: 0, reE: {} };
const FOTO_DIR = path.join(BASE, 'fotos');
const fotoFile = name => { const k = singerKey({ by: name }); return k ? path.join(FOTO_DIR, crypto.createHash('sha1').update(k).digest('hex').slice(0, 16) + '.jpg') : null; };
const hasFoto = name => { const f = fotoFile(name); try { return !!f && fs.statSync(f).size > 0; } catch { return false; } };
const fotoUrl = name => { const f = fotoFile(name); try { return f ? `/api/foto?n=${encodeURIComponent(name)}&v=${Math.floor(fs.statSync(f).mtimeMs)}` : null; } catch { return null; } };
function scoreZone(sc) { return sc >= 95 ? 5 : sc >= 85 ? 4 : sc >= 70 ? 3 : sc >= 50 ? 2 : 1; }
function finishScore(c) { // fim da música: média dos votos, de 0 a 100; sem votos, não mostra nada
  if (c && c.review) return false; // música tocada só para avaliar a versão: não dá nota
  if (!c || VOTE.id !== c.id || (!VOTE.by.size && !VOTE.reN)) return false; // sem votos e sem reações: não mostra nota
  const vals = [...VOTE.by.values()].map(x => x.v), avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  // a nota dos votos vale até 90; os outros 10 pontos são a energia da plateia (reações), para que só dê 100 com votos altos E muita reação
  const base = Math.round(avg), singer = String(c.by || '').trim();
  // energia: reações de cada pessoa contam até 25 (uma pessoa sozinha não enche a barra), comparadas com a média da festa
  const eff = [...VOTE.re.values()].reduce((a, r) => a + Math.min(25, r.n || 0), 0);
  const P = STATS.party, past = ((P && P.list) || []).filter(x => x.score != null && x.re != null).map(x => x.re);
  const ref = past.length ? past.reduce((a, b) => a + b, 0) / past.length : 0, target = Math.max(40, ref * 2); // 10 pontos só com muita reação: o dobro da média da festa (no mínimo 40)
  let bonus = Math.min(10, Math.round(10 * Math.min(1, eff / target))), score = Math.min(100, base + bonus), baseShow = base;
  if (!vals.length) { // ninguém votou, mas a plateia reagiu: as reações viram a nota, de 50 a 85 (menos que uma nota de verdade)
    if (!eff) { VOTE = { id: null, by: new Map(), re: new Map(), reN: 0, reE: {} }; return false; }
    baseShow = 50; bonus = Math.round(35 * Math.min(1, eff / target)); score = 50 + bonus; }
  if (P && P.list) for (let i = P.list.length - 1; i >= 0; i--) { const x = P.list[i]; if (x.c === (c.code || '') && x.t === (c.title || '') && x.score == null) { x.score = score; x.votes = vals.length; x.re = eff; break; } }
  saveStats();
  broadcast({ type: 'score', id: c.id, score, base: baseShow, bonus: score - baseShow, reacts: VOTE.reN, votes: vals.length, zone: scoreZone(score), singer, foto: singer && hasFoto(singer) ? fotoUrl(singer) : null, title: c.title || '', artist: c.artist || '' });
  log(`Nota da plateia: ${score} (${vals.length ? vals.length + ' voto' + (vals.length > 1 ? 's' : '') : 'só reações'}) — ${singer || 'sem nome'} — ${c.title || c.code || ''}`);
  VOTE = { id: null, by: new Map(), re: new Map(), reN: 0, reE: {} }; return true;
}

/* ---------- festa: ranking (pela média das notas, se houve votação; senão por músicas cantadas) e encerramento com pódio ---------- */
function partyRank() {
  const L = (STATS.party && STATS.party.list) || [], m = new Map();
  for (const x of L) { const name = String(x.by || '').trim(), k = name ? singerKey({ by: name }) : ''; if (!k) continue;
    const o = m.get(k) || { name, n: 0, sc: [], best: null }; o.name = name; o.n++; if (x.score != null) { o.sc.push(x.score); if (o.best == null || x.score > o.best) o.best = x.score; } m.set(k, o); }
  const byScore = [...m.values()].some(o => o.sc.length);
  // média ajustada: quem cantou pouco é puxado um pouco para a média da festa (evita campeão com uma música só)
  const all = [...m.values()].flatMap(o => o.sc), mean = all.length ? all.reduce((a, b) => a + b, 0) / all.length : 0, K = 2;
  const rank = [...m.values()].map(o => ({ name: o.name, n: o.n, avg: o.sc.length ? Math.round((o.sc.reduce((a, b) => a + b, 0) + mean * K) / (o.sc.length + K)) : null,
    raw: o.sc.length ? Math.round(o.sc.reduce((a, b) => a + b, 0) / o.sc.length) : null, best: o.best, foto: hasFoto(o.name) ? fotoUrl(o.name) : null }))
    .sort((a, b) => byScore ? ((b.avg ?? -1) - (a.avg ?? -1)) || (b.n - a.n) || ((b.best ?? 0) - (a.best ?? 0)) : (b.n - a.n) || ((b.best ?? 0) - (a.best ?? 0)) || a.name.localeCompare(b.name));
  return { by: byScore ? 'nota' : 'musicas', rank, songs: L.length, start: (STATS.party && STATS.party.start) || 0, name: (STATS.party && STATS.party.name) || '' };
}
let PARTY_ENDED = false;
function partyEnd() { const P = partyRank(); if (!P.songs) return false; PARTY_ENDED = true;
  let best = null; for (const x of STATS.party.list) if (x.score != null && (!best || x.score > best.score)) best = x;
  broadcast({ type: 'podium', ...P, rank: P.rank.slice(0, 10), ms: Date.now() - P.start, best: best ? { name: best.by, score: best.score, t: best.t } : null });
  log(`Festa encerrada: ${P.rank.slice(0, 3).map(r => r.name).join(', ')}`); broadcastState(); return true; }
function partyClose(fresh) { PARTY_ENDED = false; if (fresh) { STATS.partial = 0; STATS.party = { start: Date.now(), list: [] }; saveStats(); }
  broadcast({ type: 'podiumClose', fresh: !!fresh }); broadcastState(); }

function cancelWait() { if (waitTimer) clearTimeout(waitTimer); waitTimer = null; S.waitUntil = 0; }
/* fim de uma música: mostra a próxima com contagem regressiva (intervalo configurável) */
function nextAfterSong(scored) {
  if (scored && S.current && S.current.type === 'yt' && S.current.code) { const o = ytInfoOf(S.current.code, S.current.yt); if (o) chrNote(cidOf(o), o.channel, 'plays'); }
  let gap = Math.max(0, Math.min(300, +CFG.gapSeconds || 0)); if (scored) gap += 11; // com nota: primeiro a nota (~11 s), só depois começa a contagem do intervalo
  if (!gap || !S.queue.length || S.stopped) { startNext(); return; }
  cancelWait(); retire(); S.current = null; S.paused = false; S.waitUntil = Date.now() + gap * 1000;
  waitTimer = setTimeout(() => { cancelWait(); startNext(); }, gap * 1000);
  broadcastState();
}
function startNow() { if (S.waitUntil) { cancelWait(); startNext(); return true; } return false; }
function maybeStartIdle() { if (!S.current && !S.queue.length) setTimeout(tryApplyUpdate, 3000); }
function maybeStart() { if (!S.current && !S.waitUntil && !S.stopped && S.queue.length) startNext(); }
const posOf = it => S.current && S.current.id === it.id ? 0 : S.queue.indexOf(it) + 1;
function label(it) { return it.type === 'yt' ? `${it.code ? it.code + ' · ' : ''}${it.title} (YouTube)` : `${it.code} · ${it.title || 'sem nome'}`; }

/* Fila justa: a 1ª música de cada cantor vem antes da 2ª de qualquer um, e assim por diante.
   O cantor é identificado pelo nome (sem acento/maiúscula); reservas sem nome formam um grupo só. */
const singerKey = it => String(it.by || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function enqueue(it) {
  if (it.by) touchSinger(it.by);
  if (!CFG.fairQueue) { S.queue.push(it); return; }
  const cnt = new Map(), key = singerKey(it);
  if (S.current) cnt.set(singerKey(S.current), 1); // quem está cantando agora já usou a rodada 0
  const roundOf = q => { const k = singerKey(q), r = cnt.get(k) || 0; cnt.set(k, r + 1); return r; };
  const rounds = S.queue.map(roundOf);
  const mine = cnt.get(key) || 0; // rodada em que a nova música entra
  const at = rounds.findIndex(r => r > mine);
  if (at < 0) S.queue.push(it); else S.queue.splice(at, 0, it);
}
/* Música do catálogo sem vídeo tocável na pasta (.rps ou ausente): procura a versão karaokê no YouTube.
   O resultado fica guardado em karaoke-youtube.json para não gastar a cota da API de novo. */
const YTC_FILE = path.join(BASE, 'karaoke-youtube.json');
let YTC = readJSON(YTC_FILE, {});
let YTC_DIRTY = false;
const saveYtc = () => { YTC_DIRTY = true; try { fs.writeFileSync(YTC_FILE, JSON.stringify(YTC)); } catch {} };
// versões novas (reservas, colheitas, links colados) vão para a lista compartilhada no GitHub de 2 em 2 horas
setInterval(() => { if (YTC_DIRTY && CFG.githubToken) { YTC_DIRTY = false; shareYoutube().catch(() => { YTC_DIRTY = true; }); } }, 2 * 3600000);
const ytFallbackOn = () => !!(CFG.ytFallback && CFG.youtubeApiKey);
/* “Não gostei”: versões do YouTube descartadas e códigos cujo vídeo da pasta é ruim (esses passam a tocar pelo YouTube) */
const BAD_FILE = path.join(BASE, 'karaoke-naogostei.json');
let BAD = { yt: {}, local: {}, ...readJSON(BAD_FILE, {}) };
const saveBad = () => { try { fs.writeFileSync(BAD_FILE, JSON.stringify(BAD)); } catch {} };
const badCounts = () => ({ yt: Object.keys(BAD.yt).length, local: Object.keys(BAD.local).length });
/* Versões do YouTube compartilhadas (catalogo/youtube.json no GitHub): o que um karaokê aprende serve para todos */
const SHARED_FILE = path.join(EXTRA_DIR, 'youtube.json');
let SHARED = {};
function loadShared() { SHARED = readJSON(SHARED_FILE, {}); for (const c of Object.keys(SHARED)) if (JUNTAS[c]) delete SHARED[c]; filesV++; setTimeout(() => { try { if (CAT.size) fillAllDups(); } catch (e) { log('Repetidas:', e.message); } }, 2000); if (typeof broadcastState === 'function') try { broadcastState(); } catch {} return SHARED; }
/* códigos que já têm versão do YouTube conhecida (aprendida aqui ou compartilhada): tocam mesmo sem chave */
function ytKnownCodes() { const set = new Set(Object.keys(SHARED)); for (const c of Object.keys(CHX.songs)) if (!CHX_GONE[c] && CAT.has(c)) set.add(c); for (const [c, h] of Object.entries(YTC)) if (h && h.ids && h.ids.length) set.add(c); return [...set].join(','); }
function sharedFor(code) { const v = [SHARED[code] || (CHX.songs[code] && !CHX_GONE[code] ? CHX.songs[code].id : ''), ...(JUNTAS_YT.get(code) || [])].filter(Boolean).join(','); if (!v) return null; const ids = [...new Set(v.split(','))].filter(id => /^[\w-]{11}$/.test(id) && !BAD.yt[id]); return ids.length ? ids : null; }
/* Colheita: uma busca no YouTube traz até 50 vídeos (pela mesma cota de 15); cada vídeo que for a versão karaokê
   de outra música do mesmo artista no catálogo já fica guardado — uma busca resolve várias músicas */
const ACC2 = { 'á':'a','à':'a','â':'a','ã':'a','ä':'a','é':'e','è':'e','ê':'e','ë':'e','í':'i','ì':'i','î':'i','ï':'i','ó':'o','ò':'o','ô':'o','õ':'o','ö':'o','ú':'u','ù':'u','û':'u','ü':'u','ç':'c','ñ':'n' };
const deacc = t => { const x = String(t || '').toLowerCase(); let y = x; try { y = x.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch {} return y.replace(/[áàâãäéèêëíìîïóòôõöúùûüçñ]/g, c => ACC2[c]); }; // sem depender das tabelas Unicode (o Node do Android não tem)
const nrm = t => deacc(t).replace(/[^a-z0-9]+/g, ' ').trim();
function needsYt(code) { const f = FILES.get(code); if (f && f.kind !== 'rps' && !BAD.local[code]) return false; const h = YTC[code]; if (h && h.ids && h.ids.length) return false; return !sharedFor(code) && CAT.has(code); }
// sem versão do YouTube guardada, mesmo que tenha o vídeo na pasta: a colheita guarda essas também (para tocar em outro lugar, sem a pasta)
const ownYt = code => !!((YTC[code] && YTC[code].ids && YTC[code].ids.length) || sharedFor(code));
// Músicas repetidas: o mesmo artista e título com mais de um código. Uma busca serve para todos os códigos.
let DUP_IDX = null, DUP_OF = null, DUP_SIG = 0;
const dupArt = a => nrm(a).replace(/^(os|as|o|a|the|banda|grupo|conjunto) /, '');
function dupIndex() {
  if (DUP_IDX && DUP_SIG === CAT.size) return;
  DUP_IDX = new Map(); DUP_OF = new Map(); DUP_SIG = CAT.size;
  for (const s of CAT.values()) { if (s.code.length === 6) continue; const t = nrm(s.title), a = dupArt(s.artist); if (!t || !a) continue; const k = a + '|' + t; const l = DUP_IDX.get(k) || []; l.push(s.code); DUP_IDX.set(k, l); }
  for (const [k, l] of DUP_IDX) { if (l.length < 2) { DUP_IDX.delete(k); continue; } for (const c of l) DUP_OF.set(c, l); }
}
const dupCodes = code => { dupIndex(); return DUP_OF.get(code) || null; };
const hasYt = code => { if (ownYt(code)) return true; const d = dupCodes(code); return !!(d && d.some(c => c !== code && ownYt(c))); };
// copia a versão de um código para as repetidas dele que ainda não têm nenhuma
function fillDups(code) {
  const d = dupCodes(code); if (!d) return 0; const src = YTC[code] && YTC[code].ids && YTC[code].ids.length ? YTC[code].ids : (sharedFor(code) || []).map(id => ({ id, title: (CAT.get(code) || {}).title || '' }));
  if (!src.length) return 0; let n = 0;
  for (const c of d) if (c !== code && !ownYt(c)) { YTC[c] = { ids: src.slice(0, 5), at: Date.now(), dup: code }; n++; }
  return n;
}
function fillAllDups() {
  dupIndex(); let n = 0;
  for (const l of DUP_IDX.values()) { const src = l.find(ownYt); if (src && l.some(c => !ownYt(c))) n += fillDups(src); }
  if (n) { saveYtc(); filesV++; log(`YouTube: ${n} músicas repetidas (mesmo artista e título com outro código) ganharam a versão da outra, sem gastar busca`); }
  return n;
}
function dupStats() { dupIndex(); let codes = 0; for (const l of DUP_IDX.values()) codes += l.length; return { groups: DUP_IDX.size, codes, extra: codes - DUP_IDX.size }; }
const needsYtAny = code => CAT.has(code) && !hasYt(code);
function ytKnownStats() { const set = new Set(Object.keys(SHARED)); for (const c of Object.keys(CHX.songs)) if (!CHX_GONE[c] && CAT.has(c)) set.add(c); for (const [c, h] of Object.entries(YTC)) if (h && h.ids && h.ids.length) set.add(c); let local = 0; for (const c of set) { const f = FILES.get(c); if (f && f.kind !== 'rps') local++; } return { known: set.size, knownLocal: local }; }
let ART_IDX = null, ART_SIG = 0;
function artistSongs(artist) {
  if (!ART_IDX || ART_SIG !== CAT.size) { ART_IDX = new Map(); ART_SIG = CAT.size; for (const s of CAT.values()) { const k = nrm(s.artist); if (!k) continue; const l = ART_IDX.get(k) || []; l.push(s); ART_IDX.set(k, l); } }
  return ART_IDX.get(nrm(artist)) || [];
}
function harvest(items, songs, skipCode) {
  const cands = songs.map(s => ({ s, t: nrm(s.title) })).filter(x => x.t.length >= 3).sort((a, b) => b.t.length - a.t.length); // título mais longo primeiro: "Chão de Giz" antes de "Giz"
  let n = 0; const codes = [];
  for (const it of items || []) {
    if (!it || BAD.yt[it.id]) continue;
    const vt = ' ' + nrm(it.title) + ' '; if (!/karaok|videok|playback/.test(vt)) continue;
    const m = cands.find(x => vt.includes(' ' + x.t + ' ')); if (!m) continue;
    const aw = nrm(m.s.artist).split(' ').filter(w => w.length > 2), all = vt + ' ' + nrm(it.channel);
    if (aw.length && !aw.some(w => all.includes(w))) continue; // o artista tem que aparecer no título ou no canal
    for (const x of cands) if (x.t === m.t && x.s.code !== skipCode && needsYtAny(x.s.code)) {
      YTC[x.s.code] = { ids: [{ id: it.id, title: String(it.title).slice(0, 140), channel: String(it.channel || '').slice(0, 80) }], at: Date.now(), h: 1 }; n++; codes.push(x.s.code); n += fillDups(x.s.code); }
  }
  if (n) { saveYtc(); filesV++; log(`YouTube: colheita guardou mais ${n} música${n > 1 ? 's' : ''} (${codes.slice(0, 8).join(', ')}${n > 8 ? '…' : ''})`); }
  return n;
}
async function harvestArtist(artist) {
  const r = await ytSearch(`${artist} karaoke`, 50);
  if (!r.ok) return { ok: false, n: 0, error: r.msg };
  return { ok: true, n: harvest(r.items, artistSongs(artist)) };
}
async function ytForCode(code) {
  const hit = YTC[code];
  if (!(hit && hit.ids && hit.ids.length)) { const sh = sharedFor(code); if (sh) { const s0 = CAT.get(code); return { ids: sh.map(id => ({ id, title: s0 ? s0.title : '' })), shared: true }; } }
  if (hit && hit.ids) { const ok = hit.ids.filter(x => !BAD.yt[x.id]); if (ok.length !== hit.ids.length) { hit.ids = ok; saveYtc(); } }
  if (hit && hit.ids && hit.ids.length) return { ...hit, ids: rankIds(hit.ids) };
  const s = CAT.get(code); if (!s) return { error: `Código ${code} não encontrado` };
  // a mesma música com outro código já tem versão: usa ela, sem gastar busca
  const dsrc = (dupCodes(code) || []).find(c => c !== code && ownYt(c));
  if (dsrc && fillDups(dsrc) && YTC[code]?.ids?.length) { saveYtc(); filesV++; log(`YouTube: ${code} · ${s.title} usou a versão do código ${dsrc} (mesma música)`); return YTC[code]; }
  // artista com várias músicas sem versão: primeiro uma busca pelo artista (50 vídeos), que resolve esta e várias outras dele de uma vez
  const ak = nrm(s.artist), missing = ak ? artistSongs(s.artist).filter(x => needsYtAny(x.code)).length : 0;
  if (missing >= 4 && !(LEARN.artDone2 || []).includes(ak)) {
    LEARN.artDone2 = [...(LEARN.artDone2 || []), ak].slice(-3000); saveLearn();
    const h = await harvestArtist(s.artist);
    if (!h.ok && /quota|cota/i.test(h.error || '')) return { error: h.error };
    if (YTC[code]?.ids?.length) { log(`YouTube: ${code} · ${s.title} veio na busca do artista (+${h.n - 1} do mesmo artista)`); return YTC[code]; }
  }
  const r = await ytSearch(`${s.title} ${s.artist}`.trim(), 50);
  if (!r.ok) return { error: r.msg };
  const bonus = harvest(r.items, artistSongs(s.artist), code);
  const norm = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const words = norm(s.title).split(/\W+/).filter(w => w.length > 2);
  const aw = norm(s.artist || '').split(/\W+/).filter(w => w.length > 2 && !/^(and|the|banda|grupo|feat)$/.test(w));
  const tw = norm(s.title).split(/\W+/).filter(Boolean);
  const score = it => { const t = norm(it.title), ch = norm(it.channel || ''), all = t + ' ' + ch, tWords = t.split(/\W+/).filter(Boolean);
    const artistHit = aw.length ? aw.filter(w => all.includes(w)).length / aw.length : 0;
    const exact = tWords.join(' ').includes(tw.join(' ')) ? 2 : 0;
    return (/karaok|videok|playback|instrumental/.test(t) ? 10 : 0) + words.filter(w => t.includes(w)).length + exact + artistHit * 6; };
  const ids = r.items.slice(0, 15).filter(it => !BAD.yt[it.id]).map((it, i) => ({ it, sc: score(it) - i * 0.01 })).sort((a, b) => b.sc - a.sc).slice(0, 5).map(x => ({ id: x.it.id, title: x.it.title, channel: x.it.channel }));
  if (!ids.length) { YTC[code] = { ids: [], at: Date.now(), none: true }; saveYtc(); return { error: `Não achei versão karaokê no YouTube para ${code} · ${s.title}` }; }
  YTC[code] = { ids, at: Date.now() }; fillDups(code); saveYtc();
  log(`YouTube: ${code} · ${s.title} → ${ids[0].id} (${ids[0].title})${bonus ? ` · +${bonus} do mesmo artista` : ''}`);
  return YTC[code];
}
/* Cantores: lista guardada em karaoke-cantores.json (nome, tom preferido, quantas vezes cantou, quando foi a última) */
const SING_FILE = path.join(BASE, 'karaoke-cantores.json');
let SING = readJSON(SING_FILE, { list: [] }); if (!Array.isArray(SING.list)) SING.list = [];
const saveSing = () => { try { fs.writeFileSync(SING_FILE, JSON.stringify(SING)); } catch (e) { log('Cantores: erro ao salvar', e.message); } };
const SKIP_SINGER = n => !n || /^🎲/.test(n);
const singerOf = name => { const k = singerKey({ by: name }); return k ? SING.list.find(x => singerKey({ by: x.name }) === k) : null; };
function touchSinger(name, sang) { // quem reserva entra sozinho na lista
  name = String(name || '').trim().slice(0, 24); if (SKIP_SINGER(name)) return;
  let r = singerOf(name); if (!r) { r = { name, tom: 0, n: 0, at: Date.now(), last: 0 }; SING.list.push(r); }
  if (sang) { r.n = (r.n || 0) + 1; r.last = Date.now(); } else r.last = Math.max(r.last || 0, Date.now() - 1);
  if (SING.list.length > 300) SING.list.sort((a, b) => (b.last || 0) - (a.last || 0)).length = 300;
  saveSing();
}
const singersPublic = () => [...SING.list].sort((a, b) => (b.last || 0) - (a.last || 0) || a.name.localeCompare(b.name, 'pt-BR')).slice(0, 120)
  .map(x => ({ name: x.name, tom: x.tom || 0, n: x.n || 0, last: x.last || 0, foto: hasFoto(x.name) ? fotoUrl(x.name) : null }));
function renameSinger(from, to) { // troca o nome em todo lugar: fila, festa, favoritos e foto
  const kf = singerKey({ by: from }), kt = singerKey({ by: to }); if (!kf || !kt) return;
  for (const it of [S.current, ...S.queue]) if (it && singerKey(it) === kf) it.by = to;
  for (const e of (STATS.party?.list || [])) if (singerKey(e) === kf) e.by = to;
  if (kf !== kt && FAV[kf]) { const src = FAV[kf], dst = FAV[kt] || { name: to, items: [] }; for (const i of src.items) if (!dst.items.some(x => x.key === i.key)) dst.items.push(i); dst.name = to; FAV[kt] = dst; delete FAV[kf]; saveFav(); }
  else if (FAV[kt]) { FAV[kt].name = to; saveFav(); }
  const ff = fotoFile(from), ft = fotoFile(to); if (ff && ft && ff !== ft) { try { if (fs.existsSync(ff) && !fs.existsSync(ft)) fs.renameSync(ff, ft); } catch {} }
  saveStats();
}
function singersOp(b) {
  if (b.op === 'clear') { SING.list = []; saveSing(); broadcastState(); return { ok: true, msg: 'Lista de cantores limpa', list: [] }; }
  if (b.op === 'save') {
    const old = new Map(SING.list.map(x => [singerKey({ by: x.name }), x])), out = [], seen = new Set();
    for (const r of (Array.isArray(b.list) ? b.list : [])) {
      const name = String(r.name || '').trim().slice(0, 24); if (!name || SKIP_SINGER(name)) continue;
      const k = singerKey({ by: name }); if (seen.has(k)) continue; seen.add(k);
      const from = String(r.old || '').trim(), prev = old.get(singerKey({ by: from || name })) || old.get(k);
      if (from && from !== name) renameSinger(from, name);
      out.push({ name, tom: Math.max(-7, Math.min(7, Math.round(+r.tom || 0))), n: prev?.n || 0, at: prev?.at || Date.now(), last: prev?.last || Date.now() });
    }
    SING.list = out; saveSing(); broadcastState(); return { ok: true, msg: `Lista salva: ${out.length} ${out.length === 1 ? 'cantor' : 'cantores'}`, list: singersPublic() };
  }
  if (b.op === 'add') { touchSinger(b.name); broadcastState(); return { ok: true, list: singersPublic() }; }
  return { ok: true, list: singersPublic() };
}
/* Favoritos por pessoa (ligados ao nome do celular), guardados em karaoke-favoritos.json */
const FAV_FILE = path.join(BASE, 'karaoke-favoritos.json');
let FAV = readJSON(FAV_FILE, {});
const saveFav = () => { try { fs.writeFileSync(FAV_FILE, JSON.stringify(FAV)); } catch (e) { log('Favoritos: erro ao salvar', e.message); } };
// favoritos por cantor e por perfil: o mesmo "Marcelo" pode ter vários perfis (Rock, Sertanejo…), cada um com a sua lista
const favKeyOf = (name, list) => { const k = singerKey({ by: name }); const l = nrm(list || '').slice(0, 30); return k ? (l ? k + '|' + l : k) : ''; };
function favList(name, list) { const k = favKeyOf(name, list); return k && FAV[k] ? FAV[k].items : []; }
function favOp(b) {
  const name = String(b.name || '').trim().slice(0, 24), k = favKeyOf(name, b.list);
  if (!k) return { ok: false, msg: 'Preencha “Seu nome” para guardar favoritos' };
  const rec = FAV[k] || (FAV[k] = { name, items: [] }); rec.name = name;
  if (b.op === 'order' && Array.isArray(b.keys)) { // nova ordem da playlist de favoritos
    const pos = new Map(b.keys.map((k, i) => [String(k), i])); rec.items.sort((x, y) => (pos.has(x.key) ? pos.get(x.key) : 1e9) - (pos.has(y.key) ? pos.get(y.key) : 1e9)); saveFav(); return { ok: true, items: rec.items }; }
  const code = b.code ? codeNow(b.code) : '';
  const yt = b.yt ? ytIdFrom(b.yt) : '';
  const key = code ? code : yt ? 'yt:' + yt : '';
  if (!key) return { ok: false, msg: 'Música inválida' };
  const i = rec.items.findIndex(x => x.key === key);
  if (b.op === 'remove' || (b.op === 'toggle' && i >= 0)) { if (i >= 0) rec.items.splice(i, 1); saveFav(); return { ok: true, fav: false, items: rec.items }; }
  if (i < 0) {
    const s = code ? CAT.get(code) : null;
    rec.items.unshift({ key, code, yt, title: String((s && s.title) || b.title || '').slice(0, 140), artist: String((s && s.artist) || b.artist || '').slice(0, 80), at: Date.now() });
    if (rec.items.length > 500) rec.items.length = 500;
    saveFav();
    if (code) ensureYtSoon(code);
  }
  return { ok: true, fav: true, items: rec.items };
}
/* Favoritos sempre com versão do YouTube: assim tocam em qualquer karaokê (carro, festa), mesmo sem a pasta.
   Uma por vez, guardando 10 buscas do dia para quem estiver cantando. */
const ENSURE = []; let ensureBusy = false;
function ensureYtSoon(code) { if (!CFG.youtubeApiKey || !CAT.has(code) || hasYt(code) || ENSURE.includes(code)) return; ENSURE.push(code); if (!ensureBusy) setTimeout(runEnsure, 3000); }
async function runEnsure() {
  if (ensureBusy) return; ensureBusy = true; let n = 0;
  try {
    while (ENSURE.length) {
      if ((+CFG.quotaPerDay || 100) - usedToday() <= 10) { log('Favoritos: guardando as buscas que sobraram; o resto fica para o aprendizado.'); ENSURE.length = 0; break; }
      const code = ENSURE.shift(); if (hasYt(code)) continue;
      const y = await ytForCode(code); if (y && y.ids && y.ids.length) n++;
      if (/quota|cota/i.test((y && y.error) || '')) { quotaExhausted(); ENSURE.length = 0; break; }
      await new Promise(r => setTimeout(r, 400));
    }
  } finally { ensureBusy = false; }
  if (n) { log(`Favoritos: ${n} música${n > 1 ? 's' : ''} ganharam versão do YouTube`); broadcastState(); if (CFG.githubToken) shareYoutube().catch(() => {}); }
}
async function playFavs(b) {
  const name = String(b.name || '').trim().slice(0, 24); const items = favList(name, b.list);
  if (!items.length) return { ok: false, msg: 'Você ainda não tem favoritos' };
  let list = items.slice(); if (b.shuffle) for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  const queued = new Set([S.current, ...S.queue].filter(Boolean).filter(x => singerKey(x) === singerKey({ by: name })).map(x => x.code || 'yt:' + x.yt));
  let ok = 0, fail = 0;
  for (const it of list.slice(0, 60)) {
    if (queued.has(it.code || 'yt:' + it.yt)) continue;
    const r = it.code ? await reserveLocal(it.code, name, b.cid || '') : await reserveYt({ id: it.yt, title: it.title, channel: it.artist, by: name, cid: b.cid || '' });
    if (r && r.ok) ok++; else fail++;
  }
  for (const it of items) if (it.code) ensureYtSoon(it.code);
  broadcastState();
  return { ok: true, n: ok, fail, msg: `${ok} música${ok === 1 ? '' : 's'} dos favoritos na fila${b.shuffle ? ' (aleatório)' : ''}${fail ? ` · ${fail} não deu` : ''}` };
}
async function reserveLocal(rawCode, by, cid) {
  const code = codeNow(rawCode);
  if (!/^\d{5,6}$/.test(code) || code === '00000') return { ok: false, msg: 'Código inválido' };
  const f = FILES.get(code), s = CAT.get(code);
  if ((!f || f.kind === 'rps' || BAD.local[code]) && s && (ytFallbackOn() || (CFG.ytFallback !== false && (sharedFor(code) || (YTC[code] && YTC[code].ids && YTC[code].ids.length))))) {
    const y = await ytForCode(code);
    if ((!y.ids || !y.ids.length) && f && f.kind !== 'rps') return reserveFile(code, f, s, by, cid); // sem outra opção: usa o vídeo da pasta mesmo
    if (!y.ids || !y.ids.length) return { ok: false, msg: y.error || 'Não foi possível buscar no YouTube' };
    const it = { id: uid(), type: 'yt', yt: y.ids[0].id, alts: y.ids.map(x => x.id), code, title: s.title, artist: s.artist,
      by: String(by || '').slice(0, 24), owner: String(cid || '').slice(0, 64) };
    enqueue(it); S.stopped = S.stopped && !!S.current; maybeStart(); broadcastState();
    if (it.by) toastAll(`${it.by} reservou ${code} · ${s.title} (YouTube)`, 'ok');
    return { ok: true, msg: `Reservada pelo YouTube: ${code} · ${s.title}`, pos: posOf(it), id: it.id };
  }
  if (!f) return { ok: false, msg: s ? `Sem vídeo na pasta: ${code} · ${s.title}${CFG.youtubeApiKey ? '' : ' (configure a chave do YouTube para tocar pela internet)'}` : `Código ${code} não encontrado` };
  if (f.kind === 'rps') return { ok: false, msg: `${code} · ${s?.title || ''} é .rps protegido — não toca aqui${CFG.youtubeApiKey ? '' : ' (configure a chave do YouTube para tocar pela internet)'}` };
  return reserveFile(code, f, s, by, cid);
}
function reserveFile(code, f, s, by, cid) {
  const it = { id: uid(), type: 'local', code, ...songInfo(code), by: String(by || '').slice(0, 24), ext: f.ext, owner: String(cid || '').slice(0, 64) };
  enqueue(it); S.stopped = S.stopped && !!S.current; maybeStart(); broadcastState();
  if (it.by) toastAll(`${it.by} reservou ${label(it)}`, 'ok');
  return { ok: true, msg: `Reservada: ${label(it)}`, pos: posOf(it), id: it.id };
}
/* música aleatória: só entre as que tocam sem gastar cota (vídeo na pasta ou versão do YouTube já conhecida) */
async function reserveRandom(by, cid) {
  const recent = new Set([...HISTORY.map(h => h.code), ...S.queue.map(q => q.code), S.current?.code].filter(Boolean));
  const pool = [];
  for (const [c, f] of FILES) if (f.kind === 'video' && CAT.has(c) && !BAD.local[c] && !recent.has(c)) pool.push(c);
  if (CFG.ytFallback !== false) { const known = new Set(Object.keys(SHARED)); for (const [c, h] of Object.entries(YTC)) if (h && h.ids && h.ids.length) known.add(c);
    for (const c of Object.keys(CHX.songs)) if (!CHX_GONE[c]) known.add(c);
    for (const c of known) if (CAT.has(c) && !recent.has(c) && !noRandom(c) && !(FILES.get(c)?.kind === 'video')) pool.push(c); }
  if (!pool.length) return { ok: false, msg: 'Não há músicas disponíveis para sortear' };
  const code = pool[crypto.randomInt(pool.length)];
  const r = await reserveLocal(code, String(by || '').trim() || '🎲 Aleatória', cid);
  if (r.ok) r.msg = '🎲 ' + r.msg; return { ...r, code };
}
function ytIdFrom(s) {
  s = String(s || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/|v\/))([\w-]{11})/i.exec(s);
  return m ? m[1] : null;
}
function getJSON(url, redirects = 5, token = '') {
  return new Promise((res, rej) => {
    const headers = { 'User-Agent': 'Karaoke-Local/1.0' }; if (token && /^https:\/\/api\.github\.com\//.test(url)) headers.Authorization = 'Bearer ' + token;
    https.get(url, { headers }, r => {
      if ([301, 302, 307, 308].includes(r.statusCode) && r.headers.location && redirects > 0) { r.resume(); return getJSON(new URL(r.headers.location, url).href, redirects - 1).then(res, rej); }
      let b = ''; r.setEncoding('utf8'); r.on('data', d => b += d);
      r.on('end', () => { try { const j = JSON.parse(b); r.statusCode >= 400 ? rej(new Error(j.error?.message || `HTTP ${r.statusCode}`)) : res(j); } catch (e) { rej(new Error(`HTTP ${r.statusCode}`)); } });
    }).on('error', rej).setTimeout(8000, function () { this.destroy(new Error('tempo esgotado')); });
  });
}
function nextOwnCode() {
  const ownCodes = new Set(Object.values(OWN.byYt)), used = new Set([...CAT.keys(), ...FILES.keys()]);
  const busy = new Set(); for (const c of used) if (!ownCodes.has(c)) busy.add(Math.floor(+c / 1000)); // faixas que o catálogo oficial já usa
  const ranges = [99]; for (let r = 96; r >= 10; r--) if (!busy.has(r)) ranges.push(r);
  // o 99999 fica reservado (segredo)
  for (const r of ranges) for (let n = r === 99 ? 1 : 0; n < (r === 99 ? 999 : 1000); n++) { const c = String(r * 1000 + n).padStart(5, '0'); if (!used.has(c)) return c; }
  return null;
}
function ytTitleParts(t) {
  let x = String(t || '').replace(/[\[(【{][^\])】}]*[\])】}]/g, ' ').replace(/(^|[\s\-–—|#:])\d{5,6}(?=[\s\-–—|:.]|$)/g, '$1 ');
  x = x.replace(/(?<![A-Za-zÀ-ÿ0-9])(karaok[eê]s?|videok[eê]|playback|vers[aã]o|version|instrumental|com letra|letra|lyrics?|official|oficial|video|v[ií]deo|clipe|hd|4k|cover|ao vivo|live|original|tom (masculino|feminino)|sem voz|with|sing ?along|backing track|minus one)(?![A-Za-zÀ-ÿ0-9])/gi, ' ').replace(/[#|]+/g, ' - ').replace(/\s+/g, ' ').trim();
  const parts = x.split(/\s+[-–—•:|]\s+|\s*[–—|]\s*/).map(v => v.replace(/^[\s\-–—•:|.]+|[\s\-–—•:|.]+$/g, '').trim()).filter(v => v.length > 1);
  return parts;
}
function parseYtTitle(t, ch) {
  const parts = ytTitleParts(t); let x = parts.join(' - ') || String(t || '');
  let artist = '', title = x;
  if (parts.length >= 2) { const [a, b] = parts; if (artistSongs(b).length > artistSongs(a).length) { artist = b; title = a; } else { artist = a; title = b; } }
  else if (ch && !/karaok|videok|playback|sing ?king|karafun|singstar|lugn|zoom|cantar|sing/i.test(ch)) artist = String(ch).replace(/\s*-\s*topic$/i, '').replace(/\s*vevo$/i, '');
  title = title.replace(/^[\s\-–]+|[\s\-–.]+$/g, '');
  return { artist: (artist || 'Vários').slice(0, 80), title: (title || String(t || 'Música')).slice(0, 120) };
}
function ownSongFor(id, ytTitle, channel) { // devolve o código (existente ou novo) para este vídeo
  if (OWN.byYt[id] && CAT.has(OWN.byYt[id])) return { ...CAT.get(OWN.byYt[id]), created: false };
  const p = parseYtTitle(ytTitle, channel), kt = nrm(p.title), ka = nrm(p.artist);
  for (const x of artistSongs(p.artist)) if (nrm(x.title) === kt) { // já existe no catálogo: só guarda o vídeo para ela
    if (needsYtAny(x.code)) { YTC[x.code] = { ids: [{ id, title: String(ytTitle).slice(0, 140), channel: String(channel || '').slice(0, 80) }], at: Date.now(), manual: 1 }; saveYtc(); filesV++; }
    return x; }
  if (!kt || kt.length < 2) return null;
  const code = nextOwnCode(); if (!code) return null;
  const head = fs.existsSync(OWN_INI) ? '' : '\uFEFF; Catálogo próprio — músicas que não existiam no catálogo e foram tocadas pelo YouTube\r\n';
  fs.appendFileSync(OWN_INI, `${head}[${code}]\r\nArtista=${p.artist}\r\nMusica=${p.title}\r\nInicio=\r\n`, 'utf8');
  OWN.byYt[id] = code; saveOwn();
  YTC[code] = { ids: [{ id, title: String(ytTitle).slice(0, 140), channel: String(channel || '').slice(0, 80) }], at: Date.now(), manual: 1, own: 1 }; saveYtc(); filesV++;
  refreshIniList(); loadCatalog(true); broadcastState();
  log(`Catálogo próprio: ${code} · ${p.artist} — ${p.title} (${id})`);
  return { ...(CAT.get(code) || { code, title: p.title, artist: p.artist }), created: true };
}
async function reserveYt(body) {
  const id = ytIdFrom(body.id || body.url);
  if (!id) return { ok: false, msg: 'Link do YouTube inválido' };
  let title = String(body.title || ''), channel = String(body.channel || '');
  if (!title) { try { const j = await getJSON(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`); title = j.title || ''; channel = j.author_name || ''; } catch { title = 'Vídeo do YouTube'; } }
  const it = { id: uid(), type: 'yt', yt: id, title: title.slice(0, 140), artist: channel.slice(0, 80), by: String(body.by || '').slice(0, 24), owner: String(body.cid || '').slice(0, 64) };
  const sc = body.code && CAT.get(String(body.code)); // link colado para uma música do catálogo: fica guardado para ela (toca direto da próxima vez, para todos)
  if (sc) { Object.assign(it, { code: sc.code, title: sc.title, artist: sc.artist }); delete BAD.yt[id];
    YTC[sc.code] = { ids: [{ id, title: title.slice(0, 140), channel: channel.slice(0, 80) }, ...((YTC[sc.code]?.ids) || []).filter(x => x.id !== id)].slice(0, 5), at: Date.now(), manual: 1 }; fillDups(sc.code); saveYtc(); filesV++;
    log(`YouTube: link colado para ${sc.code} · ${sc.title} → ${id}`); }
  else if (!body.code && CFG.ownCatalog !== false) { // música fora do catálogo: ganha um código próprio e passa a aparecer na busca
    try { const o = ownSongFor(id, title, channel); if (o) { Object.assign(it, { code: o.code, title: o.title, artist: o.artist }); it.newCode = !!o.created; } } catch (e) { log('Catálogo próprio: erro', e.message); } }
  enqueue(it); maybeStart(); broadcastState();
  if (it.by) toastAll(`${it.by} reservou ${label(it)}`, 'ok');
  return { ok: true, msg: it.newCode ? `Reservada e adicionada ao catálogo com o código ${it.code}: ${it.title}` : `Reservada: ${label(it)}`, code: it.code || '', pos: posOf(it), id: it.id };
}
const decodeHtml = s => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
async function ytSearch(q, max = 15) {
  if (process.env.KARAOKE_YT_MOCK) { countSearch(); try { const m = JSON.parse(fs.readFileSync(process.env.KARAOKE_YT_MOCK, 'utf8')); const k = Object.keys(m).find(k => q.toLowerCase().includes(k)); return { ok: true, items: (m[k] || []).slice(0, max) }; } catch (e) { return { ok: false, msg: e.message }; } } // só para testes
  if (!CFG.youtubeApiKey) return { ok: false, nokey: true, msg: 'Busca no YouTube precisa da chave da API (Configurações na TV). Você ainda pode colar um link.' };
  const query = /karaok|videok/i.test(q) ? q : `${q} karaoke`;
  countSearch();
  const u = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&videoSyndicated=true&maxResults=${Math.max(1, Math.min(50, max))}&safeSearch=none&regionCode=BR&relevanceLanguage=pt&q=${encodeURIComponent(query)}&key=${encodeURIComponent(CFG.youtubeApiKey)}`;
  try {
    const j = await getJSON(u);
    return { ok: true, items: (j.items || []).filter(i => i.id?.videoId).map(i => ({ id: i.id.videoId, title: decodeHtml(i.snippet.title), channel: decodeHtml(i.snippet.channelTitle), thumb: i.snippet.thumbnails?.medium?.url || i.snippet.thumbnails?.default?.url || '' })) };
  } catch (e) { return { ok: false, msg: 'Erro na busca do YouTube: ' + e.message }; }
}
/* Trocar versão: lista outras versões do YouTube da música que está tocando, para escolher na hora */
const thumbOf = id => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
async function versionsFor() {
  const c = S.current; if (!c || c.type !== 'yt') return { ok: false, msg: 'Só dá para trocar a versão de música do YouTube' };
  S.paused = true; broadcastState(); // pausa enquanto escolhe
  const out = [], seen = new Set([c.yt]); const add = (id, title, channel) => { if (!id || seen.has(id) || BAD.yt[id]) return; seen.add(id); out.push({ id, title: title || '', channel: channel || '', thumb: thumbOf(id) }); };
  const s0 = c.code ? CAT.get(c.code) : null;
  if (c.code && YTC[c.code]) for (const x of rankIds(YTC[c.code].ids || [])) add(x.id, x.title, x.channel);
  if (c.code) for (const id of sharedFor(c.code) || []) add(id, '', '');
  let msg = '';
  if (CFG.youtubeApiKey) {
    const q = s0 ? `${s0.title} ${s0.artist}` : String(c.title || '').replace(/\b(karaok\w*|videok\w*|playback|instrumental|vers[aã]o)\b/gi, ' ').replace(/[|()\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
    const r = await ytSearch(q || c.title || '');
    if (r.ok) for (const it of r.items) add(it.id, it.title, it.channel); else msg = r.msg;
  } else if (!out.length) msg = 'Para procurar outras versões, configure a chave do YouTube';
  if (!out.length && c.code && CHX.songs[c.code] && chxRemove(c.code)) { // música dos canais sem nenhuma parecida: sai do catálogo e pula
    toastAll('🗑 Versão ruim: a música saiu do catálogo', 'ok'); S.paused = false; nextAfterSong();
    return { ok: false, removed: true, msg: '🗑 Não tinha outra versão: a música saiu do catálogo e pulamos para a próxima' };
  }
  return { ok: true, current: { id: c.yt, title: c.title }, items: out.slice(0, 15), msg };
}
function swapVersion(curId, yt, info) {
  const c = S.current; if (!c || c.id !== curId || c.type !== 'yt') return { ok: false, msg: 'A música mudou — tente de novo' };
  if (!/^[\w-]{11}$/.test(yt || '')) return { ok: false, msg: 'Versão inválida' };
  BAD.yt[c.yt] = { code: c.code || '', title: c.title || '', at: Date.now() }; saveBad();
  { const o = ytInfoOf(c.code, c.yt); chrNote(cidOf(o), o && o.channel, 'swaps'); }
  if (c.code) { const old = (YTC[c.code]?.ids || []).filter(x => x.id !== yt && !BAD.yt[x.id]);
    YTC[c.code] = { ids: [{ id: yt, title: String(info?.title || '').slice(0, 140), channel: String(info?.channel || '').slice(0, 80) }, ...old].slice(0, 5), at: Date.now() }; saveYtc(); filesV++; }
  log(`Trocar versão: ${c.code || ''} ${c.yt} → ${yt}`);
  S.current = { ...c, id: uid(), yt, alts: [yt], swapFrom: c.yt, startedAt: Date.now(), ...(c.code ? {} : { title: String(info?.title || c.title).slice(0, 140), artist: String(info?.channel || c.artist).slice(0, 80) }) };
  S.paused = false; toastAll('🔁 Versão trocada', 'ok'); broadcastState(); return { ok: true };
}
function swapCancel(curId) {
  const c = S.current; if (!c || c.id !== curId) return { ok: false, msg: 'A música mudou' };
  if (c.type === 'yt') { BAD.yt[c.yt] = { code: c.code || '', title: c.title || '', at: Date.now() }; saveBad(); }
  toastAll(`Pulada: ${label(c)}`); S.paused = false; nextAfterSong(); return { ok: true };
}
async function dislike() {
  const c = S.current; if (!c) return { ok: false, msg: 'Nada tocando agora' };
  const swapTo = (y, msg) => { S.current = { ...c, ext: undefined, type: 'yt', id: uid(), yt: y.ids[0].id, alts: y.ids.map(x => x.id), startedAt: Date.now() }; S.paused = false; toastAll(msg, 'ok'); broadcastState(); return { ok: true, msg }; };
  if (c.type === 'yt') {
    BAD.yt[c.yt] = { code: c.code || '', title: c.title || '', at: Date.now() }; saveBad();
    log(`Não gostei: YouTube ${c.yt} (${c.code || ''} ${c.title})`);
    if (c.code && CAT.get(c.code) && CFG.youtubeApiKey) {
      const y = await ytForCode(c.code);
      if (y.ids && y.ids.length) return swapTo(y, '👎 Versão descartada — tocando outra');
      toastAll(`👎 Descartada. ${y.error || 'Não achei outra versão.'}`, 'err');
    } else toastAll(`👎 Descartada: ${label(c)}`);
    nextAfterSong(); return { ok: true, msg: 'Descartada' };
  }
  BAD.local[c.code] = Date.now(); saveBad(); log(`Não gostei: vídeo da pasta ${c.code} (${c.title})`);
  if (ytFallbackOn() && CAT.get(c.code)) {
    const y = await ytForCode(c.code);
    if (y.ids && y.ids.length) return swapTo(y, '👎 Vídeo da pasta descartado — tocando a versão do YouTube');
    toastAll(`👎 Anotado. ${y.error || ''}`, 'err');
  } else toastAll(`👎 Anotado: ${c.code} vai pelo YouTube quando a chave estiver configurada`);
  nextAfterSong(); return { ok: true, msg: 'Anotado' };
}
/* Cota do YouTube: zera à meia-noite do horário do Pacífico (04h ou 05h em Brasília). Cada busca gasta 1 das ~100 do dia. */
function quotaDay() {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); }
  catch { return new Date(Date.now() - 8 * 3600000).toISOString().slice(0, 10); }
}
const USAGE_FILE = path.join(BASE, 'karaoke-cota.json');
let USAGE = readJSON(USAGE_FILE, { day: '', n: 0 });
// a contagem é por chave: trocou a chave do YouTube (outra conta, outra cota), o contador recomeça do zero
const keyFp = () => require('crypto').createHash('sha1').update(String(CFG.youtubeApiKey || '')).digest('hex').slice(0, 10);
function usedToday() { if (USAGE.day !== quotaDay() || (USAGE.k && USAGE.k !== keyFp())) USAGE = { day: quotaDay(), n: 0, k: keyFp() }; if (!USAGE.k) USAGE.k = keyFp(); return USAGE.n; }
function countSearch() { usedToday(); USAGE.n++; try { fs.writeFileSync(USAGE_FILE, JSON.stringify(USAGE)); } catch {} }
function quotaExhausted() { usedToday(); USAGE.n = Math.max(USAGE.n, +CFG.quotaPerDay || 100); try { fs.writeFileSync(USAGE_FILE, JSON.stringify(USAGE)); } catch {} }
/* Ranking dos canais: cada versão do YouTube guarda de qual canal veio. Música trocada conta contra o canal,
   música cantada até o fim conta a favor; o dono pode marcar 👍/👎. Na hora de tocar, vai primeiro a versão do melhor canal. */
const CHR_FILE = path.join(BASE, 'karaoke-canais-ranking.json');
// ranking compartilhado: CHR_R = o que está no GitHub (soma de todos os karaokês), CHR_D = votos daqui ainda não enviados; CHR = a soma dos dois
const CHR_R_FILE = path.join(BASE, 'catalogo-extra', 'canais-ranking.json'), CHR_D_FILE = path.join(BASE, 'karaoke-canais-ranking-pendente.json');
const CHR_SUM = ['good', 'meh', 'nope', 'plays', 'swaps'], CHR_MAX = ['views', 'subs', 'videos'];
let CHR_R = readJSON(CHR_R_FILE, {}), CHR_D = readJSON(CHR_D_FILE, null), CHR = {}, chrT = 0, chrPushT = 0;
if (!CHR_D) { CHR_D = readJSON(CHR_FILE, {}); for (const r of Object.values(CHR_D)) if (r.vote) r.voteAt = Date.now(); } // primeira vez: os votos antigos daqui viram envio
function chrMerge1(r = {}, d = {}) {
  const o = { t: d.t || r.t || '' };
  for (const k of CHR_SUM) { const v = (+r[k] || 0) + (+d[k] || 0); if (v) o[k] = v; }
  for (const k of CHR_MAX) { const v = Math.max(+r[k] || 0, +d[k] || 0); if (v) o[k] = v; }
  const dv = (d.voteAt || 0) > (r.voteAt || 0); o.vote = dv ? (d.vote || 0) : (r.vote || 0); o.voteAt = dv ? d.voteAt : (r.voteAt || 0);
  return o;
}
function chrRebuild(only) { for (const id of only ? [only] : new Set([...Object.keys(CHR_R), ...Object.keys(CHR_D)])) CHR[id] = chrMerge1(CHR_R[id], CHR_D[id]); }
chrRebuild();
const saveChr = () => { clearTimeout(chrT); chrT = setTimeout(() => { try { fs.writeFileSync(CHR_D_FILE, JSON.stringify(CHR_D)); } catch {} }, 1500);
  if (CFG.githubToken) { clearTimeout(chrPushT); chrPushT = setTimeout(() => chrPush().catch(e => log('Ranking dos canais:', e.message)), 120000); } }; // envia 2 min depois do último voto
function chrSet(cid, f) { if (!cid) return; const d = CHR_D[cid] || (CHR_D[cid] = {}); f(d); chrRebuild(cid); saveChr(); }
const CHR_URL = () => `https://api.github.com/repos/${CFG.updateRepo}/contents/catalogo/canais-ranking.json`;
async function chrPush() {
  if (!CFG.githubToken || !Object.keys(CHR_D).length || !/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return;
  for (let tries = 0; tries < 3; tries++) {
    let sha = null, rem = {};
    try { const f = await ghFresh(CHR_URL()); sha = f.sha; rem = JSON.parse(f.text || '{}'); } catch (e) { if (e.status !== 404) throw e; }
    const send = CHR_D; const out = { ...rem }; for (const [id, d] of Object.entries(send)) out[id] = chrMerge1(rem[id], d);
    try { await ghApi('PUT', CHR_URL(), { message: `Ranking dos canais: ${Object.keys(send).length} canais com votos novos`, content: Buffer.from(JSON.stringify(out)).toString('base64'), branch: 'main', ...(sha ? { sha } : {}) });
      CHR_R = out; CHR_D = {}; try { fs.mkdirSync(path.dirname(CHR_R_FILE), { recursive: true }); fs.writeFileSync(CHR_R_FILE, JSON.stringify(CHR_R)); fs.writeFileSync(CHR_D_FILE, '{}'); } catch {}
      chrRebuild(); log(`Ranking dos canais: votos enviados para o GitHub (${Object.keys(send).length} canais)`); return; }
    catch (e) { if (e.status !== 409 && e.status !== 422) throw e; }
  }
}
async function chrPull() { // todos os karaokês baixam o ranking somado
  const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/canais-ranking.json`); const j = JSON.parse(buf.toString('utf8') || '{}');
  if (j && typeof j === 'object') { CHR_R = j; try { fs.mkdirSync(path.dirname(CHR_R_FILE), { recursive: true }); fs.writeFileSync(CHR_R_FILE, JSON.stringify(j)); } catch {} CHR = {}; chrRebuild(); }
}
function chrByTitle(t) { const k = nrm(t); if (!k) return ''; for (const [id, r] of Object.entries(CHR)) if (nrm(r.t) === k) return id; return ''; }
const cidOf = x => (x && (x.cid || chrByTitle(x.channel))) || '';
function chrBad(r) { const b = (r.swaps || 0) + 2 * (r.nope || 0), g = (r.plays || 0) + 2 * (r.good || 0); return r.vote === -1 || (b >= 5 && b / (g + b) > 0.4); }
function chScore(cid) {
  const r = CHR[cid]; if (!r) return 0.5;
  const good = (r.plays || 0) + 3 * (r.good || 0), badv = (r.swaps || 0) + (r.meh || 0) + 3 * (r.nope || 0);
  const q = (good + 1) / (good + badv + 2), pop = Math.min(1, Math.log10((r.views || 0) + 1) / 10) * 0.3;
  return q + pop + (r.vote === 1 ? 2 : 0) + (chrBad(r) ? -1.5 : 0); // 👍 do dono: o canal fica sempre na frente
}
function rankIds(ids) { if (!ids || ids.length < 2) return ids; return ids.map((x, i) => ({ x, i, s: chScore(cidOf(x)) + (x.rate === 1 ? 3 : x.rate === -1 ? -0.7 : 0) })).sort((a, b) => b.s - a.s || a.i - b.i).map(o => o.x); }
function chrNote(cid, title, k) { chrSet(cid, d => { if (title) d.t = title; d[k] = (d[k] || 0) + 1; }); }
function ytInfoOf(code, id) { const h = code && YTC[code]; return (h && h.ids || []).find(x => x.id === id) || null; }
function chrList() {
  const songs = {}; for (const h of Object.values(YTC)) for (const x of (h && h.ids) || []) { const c = cidOf(x); if (c) songs[c] = (songs[c] || 0) + 1; }
  return Object.entries(CHR).map(([id, r]) => ({ id, title: r.t || id, views: r.views || 0, subs: r.subs || 0, videos: r.videos || 0, plays: r.plays || 0, swaps: r.swaps || 0, good: r.good || 0, meh: r.meh || 0, nope: r.nope || 0, vote: r.vote || 0, songs: songs[id] || 0, bad: chrBad(r), score: Math.round(chScore(id) * 100) / 100 }))
    .filter(x => x.songs || x.vote || x.plays || x.swaps).sort((a, b) => b.score - a.score || b.songs - a.songs);
}
/* Avaliar versões: toca uma música do YouTube sorteada e o dono marca 👍 boa, 👎 ruim mas serve ou 🗑 não serve */
function rateCur(curId, r, next, onlyNew) {
  const res = rateCur0(curId, r, next);
  if (res.ok && next) { const nx = playRandomYt(onlyNew); if (!nx.ok) res.msg += ' · ' + nx.msg; }
  return res;
}
function rateCur0(curId, r, next) {
  const c = S.current; if (!c || c.id !== curId || c.type !== 'yt' || !c.code) return { ok: false, msg: 'A música mudou ou não é do YouTube' };
  let h = YTC[c.code]; if (!h || !h.ids || !h.ids.some(x => x.id === c.yt)) { const sh = sharedFor(c.code) || [c.yt]; h = YTC[c.code] = { ids: [...new Set([c.yt, ...sh, ...((h && h.ids) || []).map(x => x.id)])].map(id => ((YTC[c.code]?.ids) || []).find(x => x.id === id) || { id, title: '' }).slice(0, 5), at: Date.now() }; }
  const x = h.ids.find(y => y.id === c.yt), cid = cidOf(x);
  if (r === 'good') { x.rate = 1; chrNote(cid, x.channel, 'good'); saveYtc(); filesV++; toastAll('👍 Versão boa', 'ok'); return { ok: true, msg: '👍 Marcada como boa' + (cid ? ' (conta a favor do canal)' : '') }; }
  if (r === 'meh') { x.rate = -1; chrNote(cid, x.channel, 'meh'); saveYtc(); filesV++; toastAll('👎 Versão ruim, mas serve', 'ok'); return { ok: true, msg: '👎 Ruim, mas serve: outras versões vêm antes' }; }
  if (r !== 'bad') return { ok: false, msg: 'Opção inválida' };
  const wasExtra = !!CHX.songs[c.code];
  chrNote(cid, x.channel, 'nope'); BAD.yt[c.yt] = { code: c.code, title: c.title || '', at: Date.now() }; saveBad();
  h.ids = h.ids.filter(y => y.id !== c.yt); if (!h.ids.length) delete YTC[c.code]; saveYtc(); filesV++;
  const rest = h.ids.length ? rankIds(h.ids) : (sharedFor(c.code) || []).map(id => ({ id }));
  if (rest.length && !next) { S.current = { ...c, id: uid(), yt: rest[0].id, alts: rest.map(y => y.id), startedAt: Date.now() }; S.paused = false; toastAll('🗑 Não serve: tocando outra versão', 'ok'); broadcastState(); return { ok: true, msg: '🗑 Apagada. Tocando outra versão da mesma música' }; }
  if (!rest.length && CHX.songs[c.code]) chxRemove(c.code);
  if (!next) { toastAll('🗑 Não serve: pulando', 'ok'); S.paused = false; nextAfterSong(); }
  return { ok: true, msg: rest.length ? '🗑 Versão apagada (a música tem outra guardada)' : wasExtra ? '🗑 Apagada e a música saiu do catálogo' : '🗑 Apagada. A música fica sem versão até achar outra' };
}
function playRandomYt(onlyNew) {
  const pool = [];
  for (const s0 of CAT.values()) { if (!hasYt(s0.code) || noRandom(s0.code)) continue; const h = YTC[s0.code]; if (onlyNew && h && h.ids && h.ids.some(x => x.rate)) continue; pool.push(s0.code); }
  if (!pool.length) return { ok: false, msg: 'Nenhuma música do YouTube para sortear' };
  // de preferência as que sabem de qual canal vieram (assim a nota também vale para o ranking do canal)
  const withCh = pool.filter(c => (YTC[c]?.ids || []).some(x => cidOf(x))), from = withCh.length && Math.random() < 0.85 ? withCh : pool;
  const doubt = c => { const l = YTC[c]?.ids?.length ? rankIds(YTC[c].ids.filter(x => !BAD.yt[x.id])).map(x => x.id) : sharedFor(c) || []; return !!(l[0] && PRE.seen[l[0]] && PRE.seen[l[0]][1]); };
  const sus = onlyNew && Math.random() < 0.5 ? pool.filter(doubt) : [], pick = sus.length ? sus : from; // metade das vezes, uma das que a pré-seleção deixou em dúvida
  const code = pick[Math.floor(Math.random() * pick.length)], s0 = CAT.get(code), h = YTC[code];
  const ids = h && h.ids && h.ids.length ? rankIds(h.ids.filter(x => !BAD.yt[x.id])).map(x => x.id) : (sharedFor(code) || []);
  if (!ids.length) return { ok: false, msg: 'Sorteio sem versão, tente de novo' };
  const it = { id: uid(), type: 'yt', yt: ids[0], alts: ids, code, title: s0.title, artist: s0.artist, by: 'Avaliação', review: 1 };
  S.queue.unshift(it); S.stopped = false; if (S.current || S.waitUntil) startNext(); else maybeStart(); broadcastState();
  return { ok: true, msg: `🎲 Tocando ${code} · ${s0.title}` };
}
function curYtInfo() { const c = S.current; if (!c || c.type !== 'yt') return null; const x = ytInfoOf(c.code, c.yt) || {}; const cid = cidOf(x), r = CHR[cid];
  return { cur: c.id, code: c.code || '', title: c.title || '', artist: c.artist || '', yt: c.yt, channel: x.channel || (r && r.t) || '', ytTitle: x.title || '', rate: x.rate || 0, versions: ((c.code && YTC[c.code]?.ids) || []).length || (sharedFor(c.code) || []).length, chScore: cid ? Math.round(chScore(cid) * 100) / 100 : null }; }
/* Varrer canais de karaokê: em vez de buscar música por música (100 pontos da cota cada busca), lê a lista inteira
   de vídeos dos canais de karaokê (1 ponto para cada 50 vídeos) e cruza com o catálogo. Só preenche músicas que
   ainda não têm versão; não mexe em nada que já existe. As versões vindas daqui ficam marcadas com ch: 1. */
const CHS_FILE = path.join(BASE, 'karaoke-canais.json');
let CHS = { running: false, phase: '', units: 0, added: 0, checked: 0, rejected: 0, channels: [], sample: [], msg: '', at: 0, done: {}, ...readJSON(CHS_FILE, {}), running: false };
const saveChs = () => { try { fs.writeFileSync(CHS_FILE, JSON.stringify(CHS)); } catch {} };
let CH_UNITS_ACC = 0;
function chUnits(n) { CHS.units += n; CH_UNITS_ACC += n; while (CH_UNITS_ACC >= 100) { CH_UNITS_ACC -= 100; countSearch(); } }
async function ytApi(endpoint, params, cost = 1) {
  if (process.env.KARAOKE_YT_MOCK_CH) { // só para testes
    chUnits(cost); const m = JSON.parse(fs.readFileSync(process.env.KARAOKE_YT_MOCK_CH, 'utf8'));
    const k = endpoint + ':' + (params.id || params.playlistId || params.q || '') + ':' + (params.pageToken || '');
    const hit = m[k] || m[endpoint + ':' + (params.playlistId || params.q || '') + ':' + (params.pageToken || '')];
    if (hit) return hit;
    if (endpoint === 'channels') return { items: String(params.id).split(',').map(id => m['channel:' + id]).filter(Boolean) };
    if (endpoint === 'videos') return { items: String(params.id).split(',').map(id => (m['video:' + id] || { id, snippet: { channelId: 'UCx', channelTitle: 'x' }, status: { embeddable: true, privacyStatus: 'public' }, contentDetails: {} })) };
    return { items: [] };
  }
  chUnits(cost);
  const q = Object.entries({ ...params, key: CFG.youtubeApiKey }).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  return getJSON(`https://www.googleapis.com/youtube/v3/${endpoint}?${q}`);
}
const sqz = t => t.replace(/y/g, 'i').replace(/([a-z])\1+/g, '$1'); // Hawaii = Hawai, Lynda = Linda
let CH_ART = null, CH_ART_SIG = 0;
function chArtistIndex() { // primeira palavra do artista → artistas (para achar o artista no título do vídeo sem testar todos)
  if (CH_ART && CH_ART_SIG === CAT.size) return CH_ART;
  CH_ART = new Map(); CH_ART_SIG = CAT.size; const seen = new Set();
  for (const s of CAT.values()) { const a = nrm(s.artist); if (a.length < 3 || seen.has(a)) continue; seen.add(a);
    for (const v of new Set([sqz(a), sqz(dupArt(s.artist))])) { if (v.length < 3) continue; const w = v.split(' ')[0]; const l = CH_ART.get(w) || []; l.push({ v, a }); CH_ART.set(w, l); } }
  return CH_ART;
}
// um vídeo do canal → códigos do catálogo que ele resolve (o artista inteiro tem que aparecer no título ou no nome do canal)
// título com o código do catálogo ("15225 - Artista - Música"): quem subiu já pôs o número de propósito
function codeInTitle(t) {
  const vt = ' ' + nrm(t) + ' ';
  for (const n of String(t || '').match(/(?<!\d)\d{4,5}(?!\d)/g) || []) {
    const code = n.padStart(5, '0'), s0 = CAT.get(code); if (!s0) continue; const st = sqz(nrm(s0.title)), vs = sqz(vt);
    // o número já é forte; basta boa parte do título (às vezes vem cortado) ou o artista junto com um pedaço dele
    const tw = st.split(' ').filter(w => w.length >= 2), hit = tw.filter(w => vs.includes(' ' + w + ' ')).length, ratio = tw.length ? hit / tw.length : 0;
    const artOk = dupArt(s0.artist).split(' ').filter(w => w.length > 2).some(w => vs.includes(' ' + sqz(w) + ' '));
    if (st.length >= 2 && (vs.includes(' ' + st + ' ') || ratio >= 0.6 || (artOk && hit >= 1))) { const d = dupCodes(code); return d ? [...d] : [code]; }
  }
  return null;
}
function chMatch(it) {
  const vt = ' ' + nrm(it.title) + ' '; if (!/karaok|videok|playback/.test(vt)) return null;
  const byNum = codeInTitle(it.title); if (byNum) return { codes: byNum, artistFirst: null };
  const vs = sqz(vt), all = vs + sqz(nrm(it.channel)) + ' ', words = new Set(all.split(' ')), idx = chArtistIndex(); let best = null;
  for (const w of words) for (const x of idx.get(w) || []) if (all.includes(' ' + x.v + ' ')) {
    const songs = artistSongs(x.a).map(s => ({ s, t: sqz(nrm(s.title)) })).filter(y => y.t.length >= 3 && y.t !== x.v).sort((p, q) => q.t.length - p.t.length);
    const m = songs.find(y => vs.replace(' ' + x.v + ' ', ' | ').includes(' ' + y.t + ' '));
    if (m && (!best || m.t.length + x.v.length > best.score)) best = { score: m.t.length + x.v.length, t: m.t, art: x.a, songs, af: vs.indexOf(' ' + x.v + ' ') < vs.indexOf(' ' + m.t + ' ') };
  }
  if (!best) return null;
  return { codes: best.songs.filter(y => y.t === best.t).map(y => y.s.code), artistFirst: best.af };
}
// vídeo de karaokê de uma música que não está no catálogo: separa artista e música pelo título
function chxCandidate(it) {
  if (!/karaok|videok/.test(nrm(it.title))) return null;
  const parts = ytTitleParts(String(it.title).replace(/[\u2600-\u27BF\u2B00-\u2BFF\uFE0F]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|\uD83E[\uDD00-\uDFFF]/g, ' ')).filter(v => !/^(pop|rock|mpb|sertanejo|samba|pagode|forr[oó]|funk|gospel|internacional|nacional|romantic[oa]s?|brega|ax[eé]|reggae|country|hd|4k)$/i.test(v));
  if (parts.length < 2) return null;
  const [a, b] = parts, ok = v => v.length >= 2 && v.length <= 70 && /[a-zA-ZÀ-ÿ]/.test(v) && !/karaok|videok|playback|cante|canal|inscreva|parte \d|medley|pot.?pourri|\bvol\.?\s*\d/i.test(v);
  if (!ok(a) || !ok(b)) return null;
  return { a, b };
}
// buscas usadas para achar canais novos: uma por rodada da varredura
const CH_QUERIES = ['karaokê', 'videokê', 'karaokê sertanejo', 'karaoke playback', 'karaokê gospel', 'karaokê MPB', 'karaokê forró', 'karaokê pagode', 'karaokê rock', 'karaokê anos 80', 'karaoke version', 'karaoke instrumental com letra', 'karaokê brega', 'karaokê infantil', 'karaoke español', 'karaoke italiano'];
/* A varredura anda em rodadas: descobre canais que ainda não leu, lê todos e volta a procurar mais, até a cota do dia
   acabar ou não aparecer canal novo. opts.rounds limita as rodadas (o aprendizado da madrugada usa 1, para sobrar cota para as buscas por artista). */
async function channelScan(opts = {}) {
  if (CHS.running) return { ok: false, msg: 'A varredura já está rodando' };
  if (PRE.running) return { ok: false, msg: 'Espere a pré-seleção terminar' };
  if (!CFG.youtubeApiKey && !process.env.KARAOKE_YT_MOCK_CH) return { ok: false, msg: 'Precisa da chave do YouTube' };
  if (!CAT.size) return { ok: false, msg: 'Catálogo ainda não carregou' };
  // usa toda a cota que sobrou do dia (para sozinho se a cota acabar antes)
  const budget = +opts.budget > 0 ? +opts.budget : Math.max(0, ((+CFG.quotaPerDay || 100) - usedToday()) * 100);
  if (budget < 200) return { ok: false, msg: 'A cota do YouTube de hoje já acabou — tente depois que ela zerar' };
  Object.assign(CHS, { running: true, phase: 'Descobrindo os canais de karaokê…', units: 0, added: 0, alts: 0, checked: 0, rejected: 0, channels: [], sample: [], msg: '', at: Date.now() }); STOP_YT = false; broadcastState();
  const left = () => budget - CHS.units, stop = () => STOP_YT || left() < 2;
  const makeExtras = !!CFG.githubToken && opts.extras !== false; CHS.extras = 0; let xNew = 0;
  const catKeys = new Set(), xKey = s0 => PADRAO.chaveDup(s0.artist) + '|' + PADRAO.chave(s0.title); let PI = null;
  if (makeExtras) { PI = PADRAO.indice([...CAT.values()]); for (const s0 of CAT.values()) catKeys.add(xKey(s0)); }
  const xIds = new Set([...Object.values(CHX.songs).map(v => v.id), ...CHX.fora]);
  if (makeExtras) await chxPull().catch(e => log('Canais: não baixei a lista dos canais', e.message));
  try {
    const cutoff = Date.now() - 20 * 86400e3; CHS.doneX = CHS.doneX || {};
    const freq = new Map(), seen = new Set(), fresh = id => !seen.has(id) && !((makeExtras ? CHS.doneX[id] : CHS.done[id]) > cutoff);
    const hit = (id, title, n) => { const f = freq.get(id) || { id, title: decodeHtml(title || ''), hits: 0 }; f.hits += n; freq.set(id, f); };
    // canais que já conhecemos (das versões guardadas e do ranking compartilhado): não gastam cota para descobrir
    const known = new Set(), ready = new Set();
    for (const h of Object.values(YTC)) for (const x of (h && h.ids) || []) { if (!x.cid) { known.add(x.id); continue; } if (!ready.has(x.id)) { ready.add(x.id); hit(x.cid, x.channel, 1); } }
    for (const v of Object.values(SHARED)) for (const id of String(v).split(',')) if (/^[\w-]{11}$/.test(id)) known.add(id);
    for (const [id, c] of Object.entries(CHR)) if (c.vote !== -1) hit(id, c.t, 0);
    const pool = [...known].filter(id => !ready.has(id)).sort(() => Math.random() - 0.5), queries = [...CH_QUERIES], maxRounds = +opts.rounds > 0 ? +opts.rounds : Infinity;
    let fails = 0;
    for (let round = 1; round <= maxRounds && !stop(); round++) {
      if (round > 1) { CHS.phase = `Procurando mais canais de karaokê (rodada ${round})…`; broadcastState(); }
      // 1) de quais canais vêm as outras versões que já temos (videos.list: 1 ponto para cada 50 vídeos)
      const ids = pool.splice(0, 1500);
      for (let i = 0; i < ids.length && !stop(); i += 50) {
        const j = await ytApi('videos', { part: 'snippet', id: ids.slice(i, i + 50).join(','), maxResults: 50 });
        for (const v of j.items || []) if (v.snippet?.channelId) hit(v.snippet.channelId, v.snippet.channelTitle, 1);
      }
      // 2) mais canais: uma busca por canais de karaokê (100 pontos), com palavras diferentes a cada rodada
      if (queries.length && left() > 400 && !stop()) { const q = queries.shift(); try { const j = await ytApi('search', { part: 'snippet', type: 'channel', q, regionCode: 'BR', relevanceLanguage: 'pt', maxResults: 50 }, 100);
        for (const v of j.items || []) { const c = v.id?.channelId || v.snippet?.channelId; if (c) hit(c, v.snippet?.channelTitle || v.snippet?.title, 0); } } catch (e) { log('Canais: busca de canais falhou:', e.message); } }
      let list = [...freq.values()].filter(c => fresh(c.id)).sort((a, b) => b.hits - a.hits).slice(0, 60);
      // nada novo nesta rodada: continua procurando enquanto houver onde procurar
      if (!list.length) { if (pool.length || (queries.length && left() > 400)) continue; break; }
      for (const c of list) seen.add(c.id);
      // 3) tamanho e lista de envios de cada canal (channels.list: 1 ponto para até 50 canais)
      for (let i = 0; i < list.length && !stop(); i += 50) {
        const j = await ytApi('channels', { part: 'contentDetails,statistics', id: list.slice(i, i + 50).map(c => c.id).join(','), maxResults: 50 });
        for (const v of j.items || []) { const c = list.find(x => x.id === v.id); if (c) { c.uploads = v.contentDetails?.relatedPlaylists?.uploads; c.videos = +(v.statistics?.videoCount || 0); chrSet(c.id, d => { d.t = c.title || d.t; d.views = +(v.statistics?.viewCount || 0); d.subs = +(v.statistics?.subscriberCount || 0); d.videos = c.videos; }); } }
      }
      list = list.filter(c => c.uploads && c.videos > 0 && (c.hits > 0 || c.videos >= 100));
      // 4) lê os vídeos de cada canal (playlistItems: 1 ponto para cada 50) e cruza com o catálogo
      for (const c of list) {
        if (stop()) break;
        try {
          CHS.phase = `Lendo o canal ${c.title} (${c.videos.toLocaleString('pt-BR')} vídeos)…`; broadcastState();
          let token = '', pend = [], read = 0, xc = [], af = 0, tf = 0; c.matched = 0; c.added = 0; c.extras = 0;
          const flush = async () => { // confere se pode tocar fora do YouTube e no Brasil (videos.list: 1 ponto para cada 50)
            while (pend.length) { if (stop()) return; const part = pend.splice(0, 50);
              const j = await ytApi('videos', { part: 'status,contentDetails', id: part.map(x => x.it.id).join(','), maxResults: 50 }), ok = new Map((j.items || []).map(v => [v.id, v]));
              for (const x of part) { CHS.checked++; const v = ok.get(x.it.id), rr = v?.contentDetails?.regionRestriction;
                if (!v || v.status?.embeddable === false || v.status?.privacyStatus !== 'public' || (rr && ((rr.blocked || []).includes('BR') || (rr.allowed && !rr.allowed.includes('BR'))))) { CHS.rejected++; continue; }
                let n = 0; const ent = { id: x.it.id, title: x.it.title.slice(0, 140), channel: c.title.slice(0, 80), cid: c.id };
                for (const code of x.codes) { if (needsYtAny(code)) { YTC[code] = { ids: [ent], at: Date.now(), ch: 1 }; n++; n += fillDups(code); continue; }
                  // a música já tinha versão: guarda esta também (até 5), para trocar e para o ranking escolher a do melhor canal
                  const h = YTC[code]; if (!h || !h.ids) { const sh = sharedFor(code); if (sh) { YTC[code] = { ids: [...sh.map(id => ({ id, title: '' })), ent].slice(0, 5), at: Date.now() }; c.alts = (c.alts || 0) + 1; CHS.alts = (CHS.alts || 0) + 1; } continue; }
                  const same = h.ids.find(y => y.id === ent.id); if (same) { if (!same.cid) { same.cid = c.id; same.channel = same.channel || ent.channel; } continue; }
                  if (h.ids.length < 5) { h.ids.push(ent); c.alts = (c.alts || 0) + 1; CHS.alts = (CHS.alts || 0) + 1; } }
                if (x.extra) { x.extra = PI.ajusta({ code: '100001', ...PADRAO.padrao(x.extra.artist, x.extra.title) }); const k = xKey(x.extra); if (catKeys.has(k) || xIds.has(x.it.id)) continue;
                  const code = String(CHX.next++); CHX.songs[code] = { artist: x.extra.artist, title: x.extra.title, id: x.it.id, isNew: 1 }; catKeys.add(k); xIds.add(x.it.id); c.extras++; CHS.extras++; xNew++;
                  if (CHS.sample.length < 400 && Math.random() < 0.3) CHS.sample.push({ code, id: x.it.id, title: x.it.title.slice(0, 140), channel: c.title, artist: x.extra.artist, song: x.extra.title, extra: 1 }); continue; }
                if (n) { c.added += n; CHS.added += n; if (CHS.sample.length < 400) CHS.sample.push({ code: x.codes[0], id: x.it.id, title: x.it.title.slice(0, 140), channel: c.title }); } }
            } };
          do {
            const j = await ytApi('playlistItems', { part: 'snippet', playlistId: c.uploads, maxResults: 50, ...(token ? { pageToken: token } : {}) });
            for (const v of j.items || []) { read++; const id = v.snippet?.resourceId?.videoId; if (!id || BAD.yt[id]) continue;
              const it = { id, title: decodeHtml(v.snippet.title || ''), channel: c.title }; const m = chMatch(it);
              if (m) { if (m.artistFirst === true) af++; else if (m.artistFirst === false) tf++; }
              if (m) { c.matched++; pend.push({ it, codes: m.codes }); }
              else if (!m && makeExtras && !xIds.has(id)) { const x = chxCandidate(it); if (x) xc.push({ it, x }); } }
            if (pend.length >= 50) await flush();
            token = j.nextPageToken || '';
          } while (token && !stop());
          // músicas fora do catálogo: a ordem (artista primeiro ou música primeiro) vem do que o canal faz nas que já conhecemos
          if (xc.length && af + tf >= 5 && Math.max(af, tf) / (af + tf) >= 0.8) {
            for (const { it, x } of xc.slice(0, 20000)) { const artist = af >= tf ? x.a : x.b, title = af >= tf ? x.b : x.a; pend.push({ it, codes: [], extra: { artist, title } }); }
          }
          await flush();
          c.read = read; if (!token && !pend.length) { CHS.done[c.id] = Date.now(); if (makeExtras) CHS.doneX[c.id] = Date.now(); }
          CHS.channels.push({ id: c.id, title: c.title, videos: c.videos, read, matched: c.matched, added: c.added, extras: c.extras, alts: c.alts || 0, hits: c.hits });
          if (c.added || c.alts) { saveYtc(); filesV++; }
          if (c.extras) { chxSave(); loadCatalog(true); } // as novas já aparecem na busca, sem esperar a varredura acabar
          saveChs(); fails = 0;
        } catch (e) { // um canal com problema não derruba a varredura; cota esgotada ou erro atrás de erro, sim
          if (/quota/i.test(e.message) || ++fails >= 5) throw e;
          log(`Canais: pulei o canal ${c.title}:`, e.message);
          if (c.added || c.alts) { saveYtc(); filesV++; }
          if (c.extras) chxSave();
        }
      }
    }
    CHS.msg = STOP_YT ? 'Parada pelo botão' : left() < 2 || (!opts.rounds && queries.length) ? 'Parou: usou toda a cota do YouTube de hoje' : opts.rounds ? 'Varredura terminada' : 'Varredura terminada: não achei mais canais novos';
    log(`Canais: ${CHS.msg} — ${CHS.channels.length} canais, ${CHS.added} músicas novas, ${CHS.extras} fora do catálogo (códigos de 6 dígitos), ${CHS.rejected} vídeos recusados (não tocam fora do YouTube ou no Brasil), ${CHS.units} pontos da cota`);
    if (xNew) { chxSave(); await chxPush().catch(e => log('Canais: não enviei as músicas novas', e.message)); loadCatalog(true); }
    if (CHS.added && CFG.githubToken) shareYoutube().catch(() => {});
  } catch (e) { if (/quota/i.test(e.message)) { quotaExhausted(); CHS.msg = 'Parou: a cota do YouTube de hoje acabou'; } else CHS.msg = 'Erro: ' + e.message; log('Canais:', CHS.msg);
    if (xNew) { chxSave(); await chxPush().catch(e2 => log('Canais: não enviei as músicas novas', e2.message)); loadCatalog(true); }
    if (CHS.added || CHS.alts) { saveYtc(); filesV++; if (CFG.githubToken) shareYoutube().catch(() => {}); } }
  CHS.running = false; CHS.phase = ''; saveChs(); filesV++; broadcastState();
  return { ok: true };
}
/* Pré-seleção automática: confere na API do YouTube, de 50 em 50 vídeos por 1 ponto da cota, todas as versões guardadas
   e descarta só o que é certeza: apagado, privado, que não toca fora do YouTube ou no Brasil, só para maiores (pede login) ou com menos de 1 minuto.
   O que gera dúvida (título ou duração) não é descartado: só aparece antes no Conferir versões. */
const PRE_FILE = path.join(BASE, 'karaoke-preselecao.json'), PRE_DAYS = 30, PRE_MIN_S = 60;
let PRE = { running: false, total: 0, done: 0, removed: 0, songs: 0, doubts: 0, why: {}, msg: '', at: 0, seen: {}, last: [], ...readJSON(PRE_FILE, {}), running: false }; // seen: vídeo → [dia em que foi conferido, 1 se gera dúvida]
const savePre = () => { try { fs.writeFileSync(PRE_FILE, JSON.stringify(PRE)); } catch {} };
const preDay = () => Math.floor(Date.now() / 864e5);
const isoSecs = d => { const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d || ''); return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0; };
function preWhy(v) { // motivo certo para descartar, ou '' se o vídeo toca
  const st = v.status || {}, cd = v.contentDetails || {}, rr = cd.regionRestriction, s = isoSecs(cd.duration);
  if (st.privacyStatus === 'private') return 'privado';
  if (st.embeddable === false) return 'não toca fora do YouTube';
  if (rr && ((rr.blocked || []).includes('BR') || (rr.allowed && !rr.allowed.includes('BR')))) return 'bloqueado no Brasil';
  if (cd.contentRating && cd.contentRating.ytRating === 'ytAgeRestricted') return 'só para maiores';
  if (s > 0 && s < PRE_MIN_S) return 'menos de 1 minuto';
  return '';
}
function preDoubt(v) {
  const s = isoSecs(v.contentDetails && v.contentDetails.duration), t = ' ' + nrm(decodeHtml((v.snippet && v.snippet.title) || '')) + ' ';
  return (s > 0 && s < 100) || s > 600 || / (com voz|with vocals?|voz guia|com guia|guide vocals?) /.test(t) || (/ (playback|instrumental) /.test(t) && !/ (karaok\w*|videok\w*|letras?|lyrics?|legendado) /.test(t));
}
function preIds() { // vídeo → códigos que usam ele
  const m = new Map(), add = (id, c) => { if (!/^[\w-]{11}$/.test(id) || BAD.yt[id]) return; const l = m.get(id); if (l) { if (!l.includes(c)) l.push(c); } else m.set(id, [c]); };
  for (const [c, h] of Object.entries(YTC)) for (const x of (h && h.ids) || []) add(x.id, c);
  for (const [c, v] of Object.entries(SHARED)) for (const id of String(v).split(',')) add(id, c);
  for (const [c, v] of Object.entries(CHX.songs)) if (!CHX_GONE[c]) add(v.id, c);
  for (const [c, l] of JUNTAS_YT) for (const id of l) add(id, c);
  return m;
}
function preApply(dead, byId) { // tira de uma vez os vídeos descartados; a música só sai do catálogo se for dos canais e não tiver outra versão
  const codes = new Set(); let gone = 0; const last = [];
  for (const [id, why] of dead) { const l = byId.get(id) || [], s0 = CAT.get(l[0]) || {};
    BAD.yt[id] = { code: l[0] || '', title: s0.title || '', at: Date.now(), why }; for (const c of l) codes.add(c); last.push({ id, code: l[0] || '', artist: s0.artist || '', title: s0.title || '', why }); }
  for (const c of codes) {
    const h = YTC[c]; if (h && h.ids) { h.ids = h.ids.filter(x => !BAD.yt[x.id]); if (!h.ids.length) delete YTC[c]; }
    if (YTC[c] || sharedFor(c)) continue;
    gone++; const v = CHX.songs[c]; if (!v) continue;
    if (CFG.githubToken) { delete CHX.songs[c]; CHX.fora.push(v.id); } else CHX_GONE[c] = v.id;
  }
  saveBad(); saveYtc(); if (CFG.githubToken) chxSave(); else { try { fs.writeFileSync(CHX_GONE_FILE, JSON.stringify(CHX_GONE)); } catch {} }
  PRE.last = [...last, ...(PRE.last || [])].slice(0, 5000); filesV++; loadCatalog(true); return gone;
}
async function preCheck(opts = {}) {
  if (PRE.running || CHS.running) return { ok: false, msg: 'Já tem uma busca do YouTube rodando' };
  if (!CFG.youtubeApiKey && !process.env.KARAOKE_YT_MOCK_CH) return { ok: false, msg: 'Precisa da chave do YouTube' };
  const free = Math.max(0, ((+CFG.quotaPerDay || 100) - usedToday()) * 100), budget = Math.min(free, +opts.budget > 0 ? +opts.budget : free);
  if (budget < 2) return { ok: false, msg: 'A cota do YouTube de hoje já acabou — tente depois que ela zerar' };
  const day = preDay(), byId = preIds(), seen = {}; for (const id of byId.keys()) if (PRE.seen[id]) seen[id] = PRE.seen[id];
  const todo = [...byId.keys()].filter(id => !seen[id] || day - seen[id][0] >= PRE_DAYS);
  if (!todo.length) return { ok: false, msg: `Todas as versões já foram conferidas nos últimos ${PRE_DAYS} dias` };
  Object.assign(PRE, { running: true, total: todo.length, done: 0, removed: 0, songs: 0, doubts: 0, why: {}, msg: '', at: Date.now(), seen }); STOP_YT = false; broadcastState();
  const info = new Map(); for (const h of Object.values(YTC)) for (const x of (h && h.ids) || []) if (!x.title || !x.cid) { const l = info.get(x.id); if (l) l.push(x); else info.set(x.id, [x]); }
  const dead = new Map(), ask = ids => ytApi('videos', { part: 'snippet,status,contentDetails', id: ids.join(','), maxResults: 50 });
  let used = 0, end = '', empty = 0;
  try {
    for (let i = 0; i < todo.length; i += 50) {
      if (STOP_YT) { end = 'Parada pelo botão'; break; } if (used + 2 > budget) { end = 'Parou: continua na próxima vez (cota do YouTube)'; break; }
      const part = todo.slice(i, i + 50), got = new Map(((await ask(part)).items || []).map(v => [v.id, v])); used++;
      let miss = part.filter(id => !got.has(id)), sure = true;
      // sumiu da resposta = apagado ou privado; pergunta de novo antes de acreditar. Resposta toda vazia é falha do YouTube, não vídeo apagado
      if (miss.length) { const j = await ask(miss); used++; for (const v of j.items || []) got.set(v.id, v); miss = miss.filter(id => !got.has(id)); sure = got.size > 0; }
      if (sure) empty = 0; else if (++empty >= 5) { end = 'Parou: o YouTube não está respondendo direito, tente mais tarde'; break; }
      if (sure) for (const id of miss) dead.set(id, 'apagado ou privado');
      for (const [id, v] of got) { const why = preWhy(v); if (why) { dead.set(id, why); continue; }
        const dv = preDoubt(v) ? 1 : 0; PRE.doubts += dv; PRE.seen[id] = dv ? [day, 1] : [day];
        for (const x of info.get(id) || []) { x.title = x.title || decodeHtml((v.snippet && v.snippet.title) || '').slice(0, 140); x.channel = x.channel || decodeHtml((v.snippet && v.snippet.channelTitle) || '').slice(0, 80); x.cid = x.cid || (v.snippet && v.snippet.channelId) || ''; } }
      PRE.done += part.length; PRE.removed = dead.size;
    }
  } catch (e) { if (/quota/i.test(e.message)) { quotaExhausted(); end = 'Parou: a cota do YouTube de hoje acabou (continua na próxima vez)'; } else end = 'Parou por erro: ' + e.message; }
  // trava: se quase metade "não toca", o mais provável é um problema na resposta do YouTube — não apaga nada
  if (PRE.done >= 200 && dead.size > PRE.done * 0.45) { end = `Não apaguei nada: ${dead.size} de ${PRE.done} vídeos vieram como indisponíveis, o que parece erro do YouTube`; dead.clear(); PRE.removed = 0; }
  if (dead.size) { for (const why of dead.values()) PRE.why[why] = (PRE.why[why] || 0) + 1; PRE.songs = preApply(dead, byId); } else saveYtc();
  PRE.running = false; PRE.msg = end || 'Pré-seleção terminada'; savePre();
  log(`Pré-seleção: ${PRE.msg} — ${PRE.done} conferidos, ${PRE.removed} descartados ${JSON.stringify(PRE.why)}, ${PRE.songs} músicas sem versão, ${PRE.doubts} em dúvida, ${used} pontos da cota`);
  broadcastState();
  if (dead.size && CFG.githubToken) { await chxPush().catch(e => log('Pré-seleção: não enviei a lista dos canais:', e.message)); await shareYoutube().catch(() => {}); loadCatalog(true); }
  return { ok: true, msg: PRE.msg };
}
const prePublic = () => ({ running: PRE.running, total: PRE.total, done: PRE.done, removed: PRE.removed, songs: PRE.songs, doubts: PRE.doubts, why: PRE.why, msg: PRE.msg, at: PRE.at });
function chsPublic() { return { running: CHS.running, phase: CHS.phase, units: CHS.units, added: CHS.added, checked: CHS.checked, rejected: CHS.rejected, msg: CHS.msg, at: CHS.at, channels: CHS.channels, extras: CHS.extras || 0, extrasTotal: Object.keys(CHX.songs).length, sample: [...CHS.sample].sort(() => Math.random() - 0.5).slice(0, 30).map(x => ({ ...x, artist: x.artist || (CAT.get(x.code) || {}).artist || '', song: x.song || (CAT.get(x.code) || {}).title || '' })), fromChannels: Object.values(YTC).filter(h => h && h.ch).length }; }
/* Aprender sozinho: usa a cota que sobrou do dia para já deixar guardada a versão do YouTube das músicas sem vídeo na pasta.
   Roda no horário escolhido (padrão 23:30) pelo programa aberto ou pela tarefa agendada do Windows; sempre deixa uma reserva de buscas para o uso normal. */
const LEARN_TASK = 'Karaoke - aprender YouTube';
let STOP_YT = false, PREP_BUSY = false; // botão Parar: interrompe o aprendizado e o Preparar a festa
let LEARN = { running: false, lastDay: '', lastRun: 0, learned: 0, tried: 0, msg: '', ...readJSON(path.join(BASE, 'karaoke-aprender.json'), {}), running: false };
const saveLearn = () => { try { const { running, ...r } = LEARN; fs.writeFileSync(path.join(BASE, 'karaoke-aprender.json'), JSON.stringify(r)); } catch {} };
const today = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
function learnQueue() {
  const need = c => { const f = FILES.get(c); if (f && f.kind !== 'rps' && !BAD.local[c]) return false;
    const h = YTC[c]; if (h && h.ids && h.ids.length) return false; if (sharedFor(c)) return false; if (h && h.none && Date.now() - h.at < 30 * 864e5) return false; return CAT.has(c); };
  const fav = new Set(); for (const r of Object.values(FAV)) for (const it of r.items || []) if (it.code && need(it.code)) fav.add(it.code);
  const rest = [...CAT.keys()].filter(c => !fav.has(c) && need(c)).sort((a, b) => b.localeCompare(a)); // favoritos primeiro, depois as mais novas
  return [...fav, ...rest];
}
/* Ordem do aprendizado por artista: primeiro os nacionais, depois os internacionais; em cada grupo pela época
   (anos 80, 90, 2000, 2010, mais recentes, depois os mais antigos) e, dentro da época, os mais populares
   (quantas músicas o artista tem no catálogo, quantas vezes foram cantadas e favoritadas) */
const NACIONAL = new Set(['Sertanejo', 'Pagode e Samba', 'Forró e Piseiro', 'Axé', 'MPB', 'Rock Nacional', 'Pop Nacional', 'Românticas e Bregas', 'Jovem Guarda e Anos 60', 'Gospel', 'Funk e Rap', 'Infantil']);
const ERA_ORD = { 1980: 0, 1990: 1, 2000: 2, 2010: 3, 2020: 4, 1970: 5, 1960: 6, 1950: 7 };
function learnArtists(list) {
  const miss = new Map(); for (const c of list) { const a = nrm(CAT.get(c)?.artist); if (a) miss.set(a, (miss.get(a) || 0) + 1); }
  const plays = STATS.plays || {}, favs = {}; for (const r of Object.values(FAV)) for (const it of r.items || []) if (it.code) favs[it.code] = (favs[it.code] || 0) + 1;
  const out = [];
  for (const [a] of miss) {
    const songs = artistSongs(a); if (!songs.length) continue;
    const r0 = ritmoOf(songs[0].artist), rl = (Array.isArray(r0) ? r0 : r0 ? [r0] : []), rit = rl[0] || '', nat = rl.some(x => NACIONAL.has(x)) ? 0 : rl.some(x => x !== 'Outros') ? 1 : 2;
    const ys = songs.map(x => +ANOS[x.code] || 0).filter(y => y > 1900).sort((x, y) => x - y), y = ys.length ? ys[Math.floor(ys.length / 2)] : 0;
    const era = y ? (ERA_ORD[y < 1960 ? 1950 : Math.floor(y / 10) * 10] ?? 4) : 8;
    let pop = songs.length; for (const x of songs) pop += (plays[x.code] || 0) * 5 + (favs[x.code] || 0) * 10;
    if (rl.includes('Infantil')) pop *= 0.3; // infantil fica por último dentro da época
    out.push({ a, nat, era, pop });
  }
  return out.sort((x, y) => x.nat - y.nat || x.era - y.era || y.pop - x.pop).map(x => x.a);
}
async function learn(manual) {
  if (LEARN.running) return { ok: false, msg: 'Já está aprendendo' };
  if (!CFG.youtubeApiKey) return { ok: false, msg: 'Configure a chave do YouTube primeiro' };
  if (!manual && LEARN.lastDay === today()) return { ok: true, msg: 'Já rodou hoje' };
  if (!manual) { // pasta (da rede) fora do ar: não gastar cota com músicas que já têm vídeo lá
    await mountNetShares(); await scanVideos();
    const off = DIRSTAT.filter(d => !d.exists || !d.video);
    if (off.length) { LEARN = { ...LEARN, lastRun: Date.now(), waitUntil: Date.now() + 3600000, msg: `Não aprendi agora: a pasta ${off.map(d => d.path).join(', ')} está fora do ar ou vazia (o computador dela está desligado?). Tento de novo daqui a 1 hora.` }; saveLearn(); log(LEARN.msg); return { ok: true, msg: LEARN.msg }; }
  }
  // a cota do YouTube zera à meia-noite do Pacífico (5h em Brasília no verão de lá, 4h no horário de verão deles):
  // aprendendo nas horas antes de zerar, usa TODAS as buscas que sobraram — não há mais o que guardar para o dia
  const msReset = (() => { try { const la = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })), mid = new Date(la); mid.setHours(24, 0, 0, 0); return mid - la; } catch { return 864e5; } })();
  const nearReset = msReset <= 5 * 3600000, reserve = nearReset ? 0 : Math.max(0, +CFG.learnReserve || 0);
  const free = (+CFG.quotaPerDay || 100) - usedToday() - reserve;
  let max = Math.min(nearReset ? (+CFG.quotaPerDay || 100) : Math.max(1, +CFG.learnMax || 90), free);
  if (nearReset) log(`Aprender: faltam ${Math.round(msReset / 60000)} min para a cota do YouTube renovar — usando todas as ${Math.max(0, free)} buscas que sobraram.`);
  if (max <= 0) { LEARN = { ...LEARN, lastRun: Date.now(), lastDay: today(), msg: `Sem sobra de cota hoje (${usedToday()} buscas usadas; reserva de ${CFG.learnReserve}) — tenta de novo amanhã` }; saveLearn(); return { ok: true, msg: LEARN.msg }; }
  // antes de tudo, a pré-seleção: tira as versões que pararam de tocar (no máximo 5 buscas da cota por noite)
  if (!CHS.running && !PRE.running && max >= 10) { const u0 = usedToday(); try { await preCheck({ budget: 500 }); } catch (e) { log('Pré-seleção:', e.message); } max -= usedToday() - u0; }
  // depois a varredura dos canais (rende muito mais por ponto da cota); com o que sobrar, as buscas por artista
  if (CFG.learnChannels !== false && !CHS.running && max >= 3) {
    const u0 = usedToday(); log('Aprender: primeiro a varredura dos canais de karaokê');
    try { await channelScan({ budget: max * 100, rounds: 1 }); } catch (e) { log('Aprender: varredura dos canais:', e.message); }
    max = Math.min(max - (usedToday() - u0), (+CFG.quotaPerDay || 100) - usedToday() - reserve);
    if (max <= 0 || STOP_YT) { LEARN = { ...LEARN, lastRun: Date.now(), lastDay: today(), learned: CHS.added + (CHS.extras || 0), msg: `Varredura dos canais: +${CHS.added} músicas${CHS.extras ? `, +${CHS.extras} fora do catálogo` : ''} (${CHS.msg || ''})` }; saveLearn(); return { ok: true, msg: LEARN.msg }; }
  }
  LEARN.running = true; STOP_YT = false; let tried = 0, ok = 0, stop = '';
  const list = learnQueue(); log(`Aprender: ${list.length} músicas sem vídeo e sem versão guardada; buscando até ${max}.`);
  // artistas com várias músicas faltando: uma busca pelo artista (50 vídeos) resolve várias de uma vez
  const arts = learnArtists(list);
  const doneArt = new Set(LEARN.artDone2 || []), artMax = max;
  for (const a of arts) {
    if (STOP_YT) { stop = 'parado por você'; break; }
    if (tried >= artMax) break; if (doneArt.has(a)) continue;
    const songs = artistSongs(a), miss = songs.filter(x => needsYt(x.code)); doneArt.add(a);
    if (!miss.length) continue;
    if (miss.length < 4) { doneArt.delete(a); continue; } // poucas faltando: rende mais buscar música por música (fica para a segunda parte)
    if (miss.length === 1) { const y = await ytForCode(miss[0].code); tried++; if (y.ids && y.ids.length) ok++; else if (/quota|cota/i.test(y.error || '')) { quotaExhausted(); stop = 'cota do dia acabou'; break; } continue; } // só uma faltando: busca a música direto
    const name = songs[0]?.artist || a, r = await harvestArtist(name); tried++;
    if (r.ok) ok += r.n; else if (/quota|cota/i.test(r.error || '')) { quotaExhausted(); stop = 'cota do dia acabou'; break; } else if (/API key|chave|forbidden|HTTP 4/i.test(r.error || '')) { stop = r.error; break; }
    await new Promise(r2 => setTimeout(r2, 250));
  }
  LEARN.artDone2 = [...doneArt].slice(-3000);
  if (!stop) for (const code of list) {
    if (STOP_YT) { stop = 'parado por você'; break; }
    if (tried >= max) break;
    if (!needsYt(code)) continue; // já veio na colheita
    const y = await ytForCode(code); tried++;
    if (y.ids && y.ids.length) ok++;
    else if (/quota|cota/i.test(y.error || '')) { quotaExhausted(); stop = 'cota do dia acabou'; break; }
    else if (/API key|chave|forbidden|HTTP 4/i.test(y.error || '')) { stop = y.error; break; }
    await new Promise(r => setTimeout(r, 250));
  }
  LEARN = { ...LEARN, running: false, lastDay: today(), lastRun: Date.now(), learned: ok, tried, left: Math.max(0, list.length - ok),
    msg: `Aprendeu ${ok} músicas com ${tried} buscas${stop ? ' (' + stop + ')' : ''} · faltam ${Math.max(0, list.length - ok).toLocaleString('pt-BR')}` };
  saveLearn(); log('Aprender: ' + LEARN.msg);
  if (ok) { filesV++; broadcastState(); }
  if (ok && CFG.githubToken) await shareYoutube();
  return { ok: true, msg: LEARN.msg };
}
function learnStatus() { return { ...LEARN, busy: LEARN.running || PREP_BUSY, shared: Object.keys(SHARED).length, share: SHARE, canShare: !!CFG.githubToken, used: usedToday(), quota: +CFG.quotaPerDay || 100, time: CFG.learnTime, reserve: +CFG.learnReserve || 0, cached: Object.values(YTC).filter(h => h.ids && h.ids.length).length, ...ytKnownStats(), enabled: CFG.learn !== false, task: LEARN_TASK_ON }; }
let LEARN_TASK_ON = null;
const learnMinutes = () => { const m = /^(\d{1,2}):(\d{2})$/.exec(CFG.learnTime || ''); return m ? +m[1] * 60 + +m[2] : 3 * 60; };
function psRun(script) {
  return new Promise(res => {
    if (process.platform !== 'win32') return res({ ok: false, out: 'Só no Windows' });
    const ch = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true });
    let out = ''; ch.stdout.on('data', d => out += d); ch.stderr.on('data', d => out += d);
    ch.on('error', e => res({ ok: false, out: e.message })); ch.on('exit', code => res({ ok: code === 0, out: out.trim() }));
  });
}
async function checkLearnTask() { const r = await psRun(`if (Get-ScheduledTask -TaskName '${LEARN_TASK}' -ErrorAction SilentlyContinue) { 'sim' } else { 'nao' }`); LEARN_TASK_ON = r.ok ? r.out === 'sim' : null; return LEARN_TASK_ON; }
async function setLearnTask(on) {
  if (!process.pkg) return { ok: false, msg: 'A tarefa agendada funciona só no Karaoke.exe do Windows' };
  const q = v => "'" + String(v).replace(/'/g, "''") + "'";
  let script;
  if (on) {
    const inner = `Start-Process -FilePath ${q(process.execPath)} -ArgumentList '--aprender' -WorkingDirectory ${q(BASE)} -WindowStyle Hidden`;
    const arg = `-NoProfile -WindowStyle Hidden -Command "${inner}"`;
    script = `$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${q(arg)}; $t = New-ScheduledTaskTrigger -Daily -At '${/^\d{1,2}:\d{2}$/.test(CFG.learnTime) ? CFG.learnTime : '23:30'}';`
      + ` $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2);`
      + ` Register-ScheduledTask -TaskName '${LEARN_TASK}' -Description 'Karaokê: guarda as versões do YouTube das músicas sem vídeo, usando a cota que sobrou do dia.' -Action $a -Trigger $t -Settings $s -Force | Out-Null`;
  } else script = `Unregister-ScheduledTask -TaskName '${LEARN_TASK}' -Confirm:$false -ErrorAction SilentlyContinue`;
  const r = await psRun(script); await checkLearnTask(); log('Tarefa agendada', on ? 'criar' : 'remover', r.ok ? 'ok' : r.out);
  return { ok: r.ok, msg: r.ok ? (on ? `Tarefa agendada criada: todo dia às ${CFG.learnTime}` : 'Tarefa agendada removida') : 'Não consegui: ' + r.out.slice(0, 200) };
}
/* Catálogo do programa: baixado do GitHub de tempos em tempos, só substitui se mudou */
function getBuf(url) {
  return new Promise((res, rej) => {
    https.get(url, { headers: { 'User-Agent': 'Karaoke-Local/' + VERSION } }, r => {
      if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)); }
      const ch = []; r.on('data', d => ch.push(d)); r.on('end', () => res(Buffer.concat(ch))); r.on('error', rej);
    }).on('error', rej).setTimeout(20000, function () { this.destroy(new Error('tempo esgotado')); });
  });
}
async function syncExtraCatalog() {
  if (CFG.extraCatalog === false || !/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return;
  let changed = false, novasMus = false, names = EXTRA_NAMES;
  try { // a lista de arquivos complementares fica no GitHub: novos catálogos chegam sem precisar de versão nova
    const l = (await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/lista.txt`)).toString('utf8').split(/\r?\n/).map(x => x.trim()).filter(x => EXTRA_INI.test(x));
    if (l.length) names = l;
  } catch {}
  try { for (const f of fs.readdirSync(EXTRA_DIR)) if (EXTRA_INI.test(f) && !names.some(n => n.toLowerCase() === f.toLowerCase())) { fs.rmSync(path.join(EXTRA_DIR, f), { force: true }); changed = true; log('Catálogo antigo removido:', f); } } catch {}
  for (const name of names) {
    try {
      const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/${name}`);
      if (buf.length < 30 || !/^\[\d{3,5}\]/m.test(buf.toString('utf8'))) continue;
      const dst = path.join(EXTRA_DIR, name); let old = null; try { old = fs.readFileSync(dst); } catch {}
      if (old && old.equals(buf)) continue;
      fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(dst, buf); changed = true; novasMus = true;
      log(`Catálogo complementar atualizado: ${name} (${buf.length} bytes)`);
    } catch (e) { log('Catálogo complementar:', name, e.message); }
  }
  try { // repetidas juntadas: antes das versões e das músicas dos canais, que dependem dela
    const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/juntas.json`); JSON.parse(buf.toString('utf8'));
    const dst = path.join(EXTRA_DIR, 'juntas.json'); let old = null; try { old = fs.readFileSync(dst); } catch {}
    if (!old || !old.equals(buf)) { fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(dst, buf); loadJuntas(); juntasLocais(); loadShared(); changed = true; log(`Repetidas juntadas: ${Object.keys(JUNTAS).length}`); }
  } catch (e) { if (!/404/.test(e.message)) log('Repetidas juntadas:', e.message); }
  try {
    const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/youtube.json`);
    const j = JSON.parse(buf.toString('utf8'));
    if (j && typeof j === 'object') { let old = null; try { old = fs.readFileSync(SHARED_FILE); } catch {}
      if (!old || !old.equals(buf)) { fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(SHARED_FILE, buf); loadShared(); log(`Versões do YouTube compartilhadas: ${Object.keys(SHARED).length}`); } }
  } catch (e) { if (!/404/.test(e.message)) log('YouTube compartilhado:', e.message); }
  try { await chrPull(); if (CFG.githubToken && Object.keys(CHR_D).length) chrPush().catch(e => log('Ranking dos canais:', e.message)); } catch (e) { if (!/404/.test(e.message)) log('Ranking dos canais:', e.message); }
  try { // músicas dos canais (6 dígitos)
    if (CFG.githubToken) { const before = chxText(CHX); const r = await chxPull(); if (chxText(CHX) !== before) changed = true;
      if (r && Object.keys(CHX.songs).length > Object.keys(r.x.songs).length) { log(`Canais: ${Object.keys(CHX.songs).length - Object.keys(r.x.songs).length} músicas daqui não estão no GitHub, enviando`); chxPush().catch(e => log('Canais:', e.message)); } }
    else { const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/canais.cat`); let old = null; try { old = fs.readFileSync(CHX_FILE); } catch {}
      if (buf.length > 20 && (!old || !old.equals(buf))) { fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(CHX_FILE, buf); chxLoad(); changed = true; novasMus = true; log(`Músicas dos canais: ${Object.keys(CHX.songs).length}`); } }
  } catch (e) { if (!/404/.test(e.message)) log('Músicas dos canais:', e.message); }
  try { // ritmos
    const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/ritmos.json`); JSON.parse(buf.toString('utf8'));
    const dst = path.join(EXTRA_DIR, 'ritmos.json'); let old = null; try { old = fs.readFileSync(dst); } catch {}
    if (!old || !old.equals(buf)) { fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(dst, buf); loadRitmos(); changed = true; log('Ritmos atualizados'); }
  } catch (e) { if (!/404/.test(e.message)) log('Ritmos:', e.message); }
  try { // épocas (ano de cada música)
    const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/anos.json`); JSON.parse(buf.toString('utf8'));
    const dst = path.join(EXTRA_DIR, 'anos.json'); let old = null; try { old = fs.readFileSync(dst); } catch {}
    if (!old || !old.equals(buf)) { fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(dst, buf); loadAnos(); changed = true; log('Épocas atualizadas'); }
  } catch (e) { if (!/404/.test(e.message)) log('Épocas:', e.message); }
  if (changed && loadCatalog(true)) { broadcastState(); if (novasMus) toastAll('Catálogo atualizado com músicas novas', 'ok'); }
}
/* Dono do repositório: com um token do GitHub configurado, manda as versões que este karaokê aprendeu para o arquivo compartilhado. */
let SHARE = { at: 0, msg: '' };
function ghApi(method, url, body) {
  return new Promise((res, rej) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const rq = https.request(url, { method, headers: { 'User-Agent': 'Karaoke-Local/' + VERSION, Accept: 'application/vnd.github.object+json', Authorization: 'Bearer ' + CFG.githubToken,
      'X-GitHub-Api-Version': '2022-11-28', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) } }, r => {
      let b = ''; r.setEncoding('utf8'); r.on('data', d => b += d);
      r.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch {} r.statusCode >= 400 ? rej(Object.assign(new Error(j.message || 'HTTP ' + r.statusCode), { status: r.statusCode })) : res(j); });
    });
    rq.on('error', rej); rq.setTimeout(30000, () => rq.destroy(new Error('tempo esgotado'))); if (data) rq.write(data); rq.end();
  });
}
/* ---------- músicas dos canais (códigos de 6 dígitos): só o computador com o token cria e envia; os outros recebem ---------- */
function chxMerge(remote) { // junta a lista do GitHub com a daqui; código usado lá por outro vídeo → a nossa ganha outro número
  const out = { next: Math.max(remote.next, 100001), songs: { ...remote.songs }, fora: [...new Set([...remote.fora, ...CHX.fora])] };
  const fora = new Set(out.fora), remoteIds = new Set(Object.values(remote.songs).map(v => v.id)); let moved = 0;
  for (const c of Object.keys(out.songs)) if (fora.has(out.songs[c].id)) delete out.songs[c];
  for (const [c, v] of Object.entries(CHX.songs)) { if (remoteIds.has(v.id) || fora.has(v.id)) continue;
    let code = c; if (out.songs[code] && out.songs[code].id !== v.id) { while (out.songs[String(out.next)]) out.next++; code = String(out.next++); moved++; }
    out.songs[code] = { artist: v.artist, title: v.title, id: v.id }; out.next = Math.max(out.next, +code + 1); }
  out.next = Math.max(out.next, CHX.next); for (const c of Object.keys(out.songs)) out.next = Math.max(out.next, +c + 1);
  if (moved) log(`Canais: ${moved} músicas ganharam outro número para não repetir código`);
  return out;
}
const CHX_URL = () => `https://api.github.com/repos/${CFG.updateRepo}/contents/catalogo/canais.cat`;
async function chxRemote() {
  try { const f = await ghFresh(CHX_URL()); return { sha: f.sha, x: chxParse(f.text) }; }
  catch (e) { if (e.status === 404) return { sha: null, x: chxParse('') }; throw e; }
}
async function chxPull() { if (!CFG.githubToken || !/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return; const r = await chxRemote(); CHX = chxMerge(r.x); chxSave(); return r; }
async function chxPush() {
  if (!CFG.githubToken || !/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return { ok: false };
  for (let tries = 0; tries < 3; tries++) {
    const r = await chxRemote(); CHX = chxMerge(r.x); chxSave(); const text = chxText(CHX);
    if (r.sha && chxText(r.x) === text) return { ok: true, same: true };
    try { await ghApi('PUT', CHX_URL(), { message: `Músicas dos canais: ${Object.keys(CHX.songs).length} (6 dígitos)`, content: Buffer.from(text).toString('base64'), branch: 'main', ...(r.sha ? { sha: r.sha } : {}) });
      log(`Canais: enviadas ${Object.keys(CHX.songs).length.toLocaleString('pt-BR')} músicas de 6 dígitos para o GitHub`); return { ok: true }; }
    catch (e) { if (e.status !== 409 && e.status !== 422) throw e; } // alguém mexeu ao mesmo tempo: baixa de novo e tenta outra vez
  }
  return { ok: false };
}
// música ruim vinda dos canais (sem outra versão para trocar): sai do catálogo e o vídeo não volta
function chxRemove(code) {
  const v = CHX.songs[code]; if (!v) return false;
  BAD.yt[v.id] = { code, title: v.title, at: Date.now() }; saveBad(); delete YTC[code];
  if (CFG.githubToken) { delete CHX.songs[code]; CHX.fora.push(v.id); chxSave(); chxPush().catch(e => log('Canais:', e.message)); }
  else { CHX_GONE[code] = v.id; try { fs.writeFileSync(CHX_GONE_FILE, JSON.stringify(CHX_GONE)); } catch {} }
  CAT.delete(code); log(`Canais: ${code} · ${v.artist} — ${v.title} saiu do catálogo (versão ruim, sem outra para trocar)`);
  loadCatalog(true); return true;
}
// a música entrou no catálogo oficial (código de 5 dígitos): o link do YouTube passa para o código oficial e o de 6 dígitos sai
function chxReconcile() {
  const ex = Object.entries(CHX.songs).filter(([c]) => !CHX_GONE[c]); if (!ex.length) return 0;
  const off = new Map(); for (const s0 of CAT.values()) if (s0.code.length === 5) { const k = dupArt(s0.artist) + '|' + nrm(s0.title); if (!off.has(k)) off.set(k, []); off.get(k).push(s0.code); }
  let n = 0;
  for (const [c, v] of ex) { const codes = off.get(dupArt(v.artist) + '|' + nrm(v.title)) || off.get(dupArt(v.title) + '|' + nrm(v.artist)) || codeInTitle(v.artist + ' - ' + v.title); if (!codes) continue;
    for (const oc of codes) { const h = YTC[oc]; if (!h || !h.ids || !h.ids.length) { const sh = (SHARED[oc] && sharedFor(oc)) || []; YTC[oc] = { ids: [...sh.map(id => ({ id, title: '' })), { id: v.id, title: v.title, channel: '' }].filter((x, i, a) => a.findIndex(y => y.id === x.id) === i).slice(0, 5), at: Date.now(), ch: 1, from: c }; }
      else if (!h.ids.some(x => x.id === v.id) && h.ids.length < 5) h.ids.push({ id: v.id, title: v.title, channel: '' }); }
    delete YTC[c];
    if (CFG.githubToken) { delete CHX.songs[c]; CHX.fora.push(v.id); } else CHX_GONE[c] = 'oficial';
    log(`Canais: ${v.artist} — ${v.title} entrou no catálogo oficial (${codes.join(', ')}); o código ${c} saiu e o link foi junto`); n++; }
  if (n) { saveYtc(); filesV++; if (CFG.githubToken) { chxSave(); chxPush().catch(e => log('Canais:', e.message)); } else { try { fs.writeFileSync(CHX_GONE_FILE, JSON.stringify(CHX_GONE)); } catch {} } setTimeout(() => loadCatalog(true), 500); }
  return n;
}
/* ---------- épocas: o computador que aprende consulta, aos poucos, o ano de cada música no MusicBrainz e compartilha ---------- */
const MBFILE = path.join(BASE, 'karaoke-anos-mb.json'); let MB = {}; try { MB = JSON.parse(fs.readFileSync(MBFILE, 'utf8')); } catch {}
let mbBusy = false, mbNew = 0, mbMsg = '';
const cleanT = t => String(t || '').replace(/\(.*?\)|\[.*?\]/g, ' ').split(/\s+-\s+(?:ao vivo|live|remaster|vers|ac[uú]stic|radio edit)/i)[0].replace(/\s+/g, ' ').trim();
const artParts = a => { const full = fold(a); const parts = String(a || '').split(/\s+-\s+|-(?=[A-ZÁÉÍÓÚÂÊÔÃÕÇ])|\s+&\s+|\s+(?:feat\.?|ft\.?|part\.?|participa[cç][aã]o)\s+|\s+[Ee]\s+(?=[A-ZÁÉÍÓÚ])|,\s*/).map(fold).filter(Boolean); return [full, ...parts.filter(p => p !== full)]; };
const titleOk = (w, g) => { w = fold(w); g = fold(cleanT(g)); return !!w && (w === g || (w.length > 3 && (g.startsWith(w) || (w.startsWith(g) && g.length > 3)))); };
const artistOk = (parts, g) => { g = fold(g); return !!g && parts.some(p => p.length >= 3 && (g.includes(p) || p.includes(g))); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function mbGet(url) {
  return new Promise(res => { const rq = https.get(url, { headers: { 'User-Agent': 'KaraokeCatalogo/1.0 ( https://github.com/desde1981/karaoke-app )', Accept: 'application/json' } }, r => {
    let b = ''; r.setEncoding('utf8'); r.on('data', d => b += d); r.on('end', () => { try { res({ status: r.statusCode, j: JSON.parse(b) }); } catch { res({ status: r.statusCode || 0, j: null }); } }); });
    rq.on('error', () => res({ status: 0, j: null })); rq.setTimeout(20000, () => rq.destroy()); });
}
async function mbYear(song) {
  const parts = artParts(song.artist), t = cleanT(song.title), a = (parts[1] || parts[0]).replace(/[^\w\s]/g, ' ');
  const q = `recording:"${t.replace(/"/g, '')}" AND artist:(${a})`;
  const r = await mbGet('https://musicbrainz.org/ws/2/recording?fmt=json&limit=100&query=' + encodeURIComponent(q));
  if (r.status !== 200 || !r.j) return null;
  const now = new Date().getFullYear(); let best = 0;
  for (const x of r.j.recordings || []) {
    if ((x.score || 0) < 70 || !titleOk(t, x.title)) continue;
    const names = (x['artist-credit'] || []).map(c => (c.name || '') + ' ' + (c.artist?.name || '')).join(' ');
    if (!artistOk(parts, names)) continue;
    const y = +String(x['first-release-date'] || '').slice(0, 4); if (y >= 1900 && y <= now && (!best || y < best)) best = y;
  }
  return best;
}
async function pushAnos() {
  if (!CFG.githubToken || !/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return;
  const url = `https://api.github.com/repos/${CFG.updateRepo}/contents/catalogo/anos-mb.json`;
  let sha, remote = {};
  try { const f = await ghFresh(url); sha = f.sha; remote = JSON.parse(f.text || '{}'); } catch (e) { if (e.status !== 404) throw e; }
  const merged = { ...remote, ...MB }, sorted = {}; for (const k of Object.keys(merged).sort()) sorted[k] = merged[k];
  if (Object.keys(sorted).length === Object.keys(remote).length) return;
  await ghApi('PUT', url, { message: `Épocas: ${Object.keys(sorted).length} músicas consultadas`, content: Buffer.from(JSON.stringify(sorted)).toString('base64'), branch: 'main', ...(sha ? { sha } : {}) });
  MB = sorted; fs.writeFileSync(MBFILE, JSON.stringify(MB)); log(`Épocas compartilhadas: ${Object.keys(MB).length} músicas consultadas`);
}
async function anosWorker() {
  if (mbBusy || IS_ANDROID || CFG.learn === false || !CFG.githubToken) return; mbBusy = true;
  try {
    try { const buf = await getBuf(`https://raw.githubusercontent.com/${CFG.updateRepo}/main/catalogo/anos-mb.json`); MB = { ...JSON.parse(buf.toString('utf8')), ...MB }; } catch {}
    const todo = [...CAT.keys()].filter(c => !(c in MB)); if (!todo.length) { mbMsg = 'Épocas: todas as músicas já foram consultadas'; return; }
    log(`Épocas: consultando o ano de ${todo.length} músicas (1 por segundo, em segundo plano)`);
    let errs = 0;
    for (const c of todo) {
      if (CFG.learn === false || !CFG.githubToken) break;
      const s = CAT.get(c); if (!s) continue;
      await sleep(1150);
      const y = await mbYear(s);
      if (y === null) { if (++errs > 30) { log('Épocas: a base de músicas não está respondendo; tento mais tarde'); break; } await sleep(20000); continue; }
      errs = 0; MB[c] = y; mbNew++;
      if (mbNew % 100 === 0) fs.writeFileSync(MBFILE, JSON.stringify(MB));
      if (mbNew >= 1000) { try { await pushAnos(); mbNew = 0; } catch (e) { log('Épocas: não consegui compartilhar —', e.message); } }
    }
  } finally {
    try { fs.writeFileSync(MBFILE, JSON.stringify(MB)); if (mbNew) { await pushAnos(); mbNew = 0; } } catch (e) { log('Épocas: não consegui compartilhar —', e.message); }
    mbBusy = false;
  }
}

// lê um arquivo do repositório sempre atualizado: arquivos acima de 1 MB vêm sem conteúdo na API de conteúdo e o link "raw"
// pode estar com uma cópia velha de alguns minutos, o que fazia o envio seguinte apagar o que outro karaokê tinha acabado de enviar
async function ghFresh(url) {
  const f = await ghApi('GET', url + (url.includes('?') ? '' : '?ref=main'));
  if (f.content && f.encoding === 'base64' && f.size < 900000) return { sha: f.sha, text: Buffer.from(f.content, 'base64').toString('utf8') };
  const repo = (url.match(/repos\/([^/]+\/[^/]+)\//) || [])[1], b = await ghApi('GET', `https://api.github.com/repos/${repo}/git/blobs/${f.sha}`);
  return { sha: f.sha, text: Buffer.from(b.content || '', 'base64').toString('utf8') };
}
async function shareYoutube() {
  if (!CFG.githubToken || !/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return { ok: false, msg: 'Sem token do GitHub' };
  const url = `https://api.github.com/repos/${CFG.updateRepo}/contents/catalogo/youtube.json`;
  try {
    let sha, remote = {};
    try { const f = await ghFresh(url); sha = f.sha; remote = JSON.parse(f.text || '{}'); } catch (e) { if (e.status !== 404) throw e; }
    const merged = { ...remote }; let added = 0;
    for (const [code, h] of Object.entries(YTC)) {
      if (!h || !h.ids || !h.ids.length) continue;
      const v = rankIds(h.ids.filter(x => !BAD.yt[x.id])).slice(0, 3).map(x => x.id).join(',');
      if (JUNTAS[code] || !v) continue;
      // as daqui vêm primeiro; as que só o GitHub tem continuam na lista (até 5)
      const l = v.split(','), u = [...l, ...String(merged[code] || '').split(',').filter(id => id && !l.includes(id))].slice(0, 5).join(',');
      if (merged[code] !== u) { if (!merged[code]) added++; merged[code] = u; }
    }
    for (const code of Object.keys(merged)) if (JUNTAS[code]) delete merged[code];
    for (const code of Object.keys(merged)) { const ids = String(merged[code]).split(',').filter(id => !BAD.yt[id]); if (ids.length) merged[code] = ids.join(','); else delete merged[code]; }
    const sorted = {}; for (const k of Object.keys(merged).sort()) sorted[k] = merged[k];
    const text = JSON.stringify(sorted).replace(/","/g, '",\n"');
    if (JSON.stringify(sorted) === JSON.stringify(remote)) { SHARE = { at: Date.now(), msg: 'Nada novo para compartilhar' }; return { ok: true, msg: SHARE.msg }; }
    await ghApi('PUT', url, { message: `YouTube compartilhado: ${Object.keys(sorted).length} músicas (+${added})`, content: Buffer.from(text).toString('base64'), branch: 'main', ...(sha ? { sha } : {}) });
    fs.mkdirSync(EXTRA_DIR, { recursive: true }); fs.writeFileSync(SHARED_FILE, text); loadShared();
    SHARE = { at: Date.now(), msg: `Compartilhadas ${Object.keys(sorted).length.toLocaleString('pt-BR')} músicas (+${added} novas)` }; log('YouTube compartilhado:', SHARE.msg);
    return { ok: true, msg: SHARE.msg };
  } catch (e) { SHARE = { at: Date.now(), msg: 'Não consegui compartilhar: ' + e.message }; log(SHARE.msg); return { ok: false, msg: SHARE.msg }; }
}
function command(cmd, arg) {
  switch (cmd) {
    case 'pause': if (startNow()) return true; if (S.current) { S.paused = !S.paused; } break;
    case 'go': if (startNow()) return true; S.stopped = false; maybeStart(); break;
    case 'skip': if (startNow()) return true; if (S.current) {
      if (!CFG.scoreSkipped) { // música pulada não conta: sem nota e fora do ranking da festa
        const c = S.current, P = STATS.party; if (P && P.list) for (let i = P.list.length - 1; i >= 0; i--) { const x = P.list[i]; if (x.c === (c.code || '') && x.t === (c.title || '') && x.score == null) { P.list.splice(i, 1); saveStats(); break; } }
        VOTE = { id: null, by: new Map(), re: new Map(), reN: 0, reE: {} }; toastAll(`Pulada: ${label(c)} — não conta na festa`); nextAfterSong(false); return true; }
      const sc = finishScore(S.current); if (!sc) toastAll(`Pulada: ${label(S.current)}`); nextAfterSong(sc); return true; } break;
    case 'stop': cancelWait(); retire(); S.stopped = true; S.current = null; S.paused = false; break;
    case 'restart': if (S.current) { S.paused = false; broadcast({ type: 'cmd', cmd: 'restart', id: S.current.id }); } break;
    case 'prev': {
      if (!HISTORY.length) { toastAll('Não há música anterior'); return true; }
      const prev = HISTORY.pop();
      cancelWait();
      if (S.current) { const { startedAt, ...cur } = S.current; S.queue.unshift(cur); } // a atual volta para o 1º lugar da fila
      S.current = { ...prev, id: uid(), startedAt: Date.now() }; S.paused = false; S.stopped = false;
      if (CFG.resetTom) S.tom = 0;
      toastAll(`Voltando: ${label(S.current)}`); break;
    }
    case 'play': if (startNow()) return true; S.stopped = false; maybeStart(); break;
    case 'volUp': S.volume = Math.min(100, S.volume + 5); break;
    case 'volDown': S.volume = Math.max(0, S.volume - 5); break;
    case 'vol': S.volume = Math.max(0, Math.min(100, Math.round(+arg || 0))); break;
    case 'tomUp': S.tom = Math.min(7, S.tom + 1); break;
    case 'tomDown': S.tom = Math.max(-7, S.tom - 1); break;
    case 'tomReset': S.tom = 0; break;
    case 'remove': { const i = S.queue.findIndex(q => q.id === arg); if (i >= 0) S.queue.splice(i, 1); break; }
    case 'removeLast': S.queue.pop(); break;
    case 'up': { const i = S.queue.findIndex(q => q.id === arg); if (i > 0) [S.queue[i - 1], S.queue[i]] = [S.queue[i], S.queue[i - 1]]; break; }
    case 'top': { const i = S.queue.findIndex(q => q.id === arg); if (i > 0) S.queue.unshift(...S.queue.splice(i, 1)); break; }
    case 'clearQueue': S.queue.length = 0; break;
    case 'reorder': {
      const order = Array.isArray(arg?.order) ? arg.order : [], removed = new Set(Array.isArray(arg?.removed) ? arg.removed : []);
      const byId = new Map(S.queue.map(q => [q.id, q])), seen = new Set(), next = [];
      for (const id of order) { const q = byId.get(id); if (q && !removed.has(id) && !seen.has(id)) { next.push(q); seen.add(id); } }
      for (const q of S.queue) if (!seen.has(q.id) && !removed.has(q.id)) next.push(q); // reservas feitas enquanto alguém organizava vão para o fim
      S.queue = next; break;
    }
    case 'partyEnd': if (!partyEnd()) return false; break;
    case 'partyContinue': partyClose(false); break;
    case 'partyNew': partyClose(true); S.queue = []; if (S.current) { S.current = null; cancelWait(); } S.paused = false; broadcastState(); break; // nova festa: começa do zero
    case 'zeroPartial': STATS.partial = 0; STATS.party = { start: Date.now(), list: [] }; saveStats(); break;
    case 'tvClose': broadcast({ type: 'tvClose' }); break; // celular fecha o que ficou aberto na TV (TV sem mouse)
    case 'partyName': STATS.party = STATS.party || { start: Date.now(), list: [] }; STATS.party.name = String(arg || '').replace(/\s+/g, ' ').trim().slice(0, 40); saveStats(); break; // ex.: "Aniversário da Ana"
    default: return false;
  }
  broadcastState(); return true;
}

/* ---------------- senha dos comandos ---------------- */
const isLocal = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
/* configurações (F2) também por outro computador da casa: rede local + senha, se houver senha */
const isLan = req => { const a = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|fc|fd)/i.test(a); };
const isAdmin = req => isLocal(req) || (isLan(req) && (!CFG.pin || req.headers['x-karaoke-token'] === authToken()));
const NOADMIN = req => ({ ok: false, needPin: isLan(req) && !!CFG.pin, msg: isLan(req) ? 'Digite a senha do karaokê para abrir as configurações' : 'Só pela rede de casa' });
const authToken = () => crypto.createHmac('sha256', CFG.authSalt).update(String(CFG.pin)).digest('hex').slice(0, 32);
const canControl = (req, b) => isLocal(req) || !CFG.pin || (b && b.token === authToken()) || req.headers['x-karaoke-token'] === authToken(); // celular manda no corpo; tela da TV de outro computador manda no cabeçalho
const FAILS = new Map();
async function auth(req, b) {
  if (!CFG.pin) return { ok: true, token: '', open: true };
  if (b.token) return { ok: b.token === authToken(), token: b.token === authToken() ? b.token : '' };
  const ip = req.socket.remoteAddress, f = FAILS.get(ip) || { n: 0, until: 0 };
  if (Date.now() < f.until) return { ok: false, msg: `Muitas tentativas. Espere ${Math.ceil((f.until - Date.now()) / 1000)} s.` };
  await new Promise(r => setTimeout(r, 600));
  if (String(b.pin || '') === String(CFG.pin)) { FAILS.delete(ip); return { ok: true, token: authToken() }; }
  f.n++; if (f.n >= 5) { f.until = Date.now() + 60000; f.n = 0; } FAILS.set(ip, f);
  return { ok: false, msg: 'Senha incorreta' };
}

/* ---------------- HTTP ---------------- */
const PAGES = {};
function page(name) {
  if (!PAGES[name] || !process.pkg) PAGES[name] = fs.readFileSync(path.join(ASSETS, 'public', name));
  return PAGES[name];
}
function body(req) {
  return new Promise(res => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e6) req.destroy(); }); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); });
}
function json(res, obj, code = 200) { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); }
function serveVideo(req, res, code) {
  const f = FILES.get(code);
  if (!f || f.kind === 'rps') { res.writeHead(404); return res.end(); }
  if (f.remote) return proxyRemoteVideo(req, res, code);
  fs.stat(f.path, (err, st) => {
    if (err) { res.writeHead(404); return res.end(); }
    const type = MIME[f.ext] || 'application/octet-stream', size = st.size, range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range); let start = m && m[1] ? +m[1] : 0, end = m && m[2] ? +m[2] : size - 1;
      if (m && !m[1] && m[2]) { start = size - +m[2]; end = size - 1; }
      if (start >= size || end >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' });
      fs.createReadStream(f.path, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' });
      fs.createReadStream(f.path).pipe(res);
    }
  });
}
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), p = u.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/api/explore-top') { // mais cantadas e favoritos da galera
        const plays = Object.entries(STATS.plays || {}).sort((a, b) => b[1] - a[1]).slice(0, 150);
        const fc = {}; for (const r of Object.values(FAV)) for (const it of r.items || []) if (it.code) fc[it.code] = (fc[it.code] || 0) + 1;
        const favs = Object.entries(fc).sort((a, b) => b[1] - a[1]).slice(0, 150);
        return json(res, { ok: true, plays, favs });
      }
      if (p === '/api/ch-scan') return json(res, { ok: true, ...chsPublic() });
      if (p === '/api/pre-check') return json(res, { ok: true, ...prePublic() });
      if (p === '/api/rate-now') return json(res, { ok: true, now: curYtInfo() });
      if (p === '/api/ch-rank') return json(res, { ok: true, list: chrList().slice(0, 300) });
      if (p === '/api/ch-samples') { // amostras sorteadas de um canal, para conferir se o canal é bom
        const cid = String(u.searchParams.get('id') || ''), out = [], seenV = new Set();
        for (const [code, h] of Object.entries(YTC)) for (const x of (h && h.ids) || []) if (cidOf(x) === cid && !BAD.yt[x.id] && CAT.has(code)) { if (seenV.has(x.id)) break; seenV.add(x.id); out.push({ code, id: x.id, video: x.title || '', artist: CAT.get(code).artist, song: CAT.get(code).title }); break; }
        return json(res, { ok: true, total: out.length, list: out.sort(() => Math.random() - 0.5).slice(0, 12) }); }
      if (p === '/api/speedtest') { // teste de rede: manda N MB para a tela medir a velocidade até este computador
        const mb = Math.max(1, Math.min(32, +u.searchParams.get('mb') || 4)), chunk = Buffer.alloc(1 << 20);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': mb << 20, 'Cache-Control': 'no-store' });
        let i = 0; const next = () => { while (i < mb) { i++; if (!res.write(chunk)) return res.once('drain', next); } res.end(); }; return next();
      }
      if (p === '/api/vinfo') { const f = FILES.get(u.searchParams.get('code') || ''); if (!f || !f.path || f.remote) return json(res, { ok: false }); try { return json(res, { ok: true, size: fs.statSync(f.path).size, ext: f.ext }); } catch { return json(res, { ok: false }); } }
      if (p === '/api/prepare-list') { // artistas que ainda têm músicas sem vídeo e sem versão do YouTube, na ordem do aprendizado
        const q = nrm(u.searchParams.get('q') || ''), need = [...CAT.keys()].filter(needsYtAny), done = new Set(LEARN.artDone2 || []);
        const cnt = new Map(); for (const c of need) { const a = nrm(CAT.get(c).artist); if (a) cnt.set(a, (cnt.get(a) || 0) + 1); }
        const out = [];
        // "Para preparar": ainda não buscado aqui e com menos de 60% das músicas já prontas.
        // "Já preparados": buscado aqui, ou quase completo (o resto entra música por música).
        const wantDone = u.searchParams.get('mode') === 'done'; let nTodo = 0, nDone = 0;
        const ready = a => { const songs = artistSongs(a), m = cnt.get(a) || 0; return done.has(a) || !m || (songs.length - m) / songs.length >= 0.6; };
        const order = wantDone ? [...new Set([...done, ...learnArtists(need)])] : learnArtists(need);
        for (const a of order) { const songs = artistSongs(a); if (!songs.length) continue; const isDone = ready(a); if (isDone) nDone++; else nTodo++;
          if (isDone !== wantDone || (q && !a.includes(q)) || out.length >= 300) continue;
          const r0 = ritmoOf(songs[0].artist); out.push({ name: songs[0].artist, missing: cnt.get(a) || 0, total: songs.length, rit: Array.isArray(r0) ? r0[0] : (r0 || ''), done: isDone }); }
        if (wantDone) out.sort((x, y) => x.name.localeCompare(y.name, 'pt-BR'));
        return json(res, { ok: true, total: cnt.size, nTodo, nDone, dups: dupStats(), songs: need.length, cached: Object.values(YTC).filter(h => h.ids && h.ids.length).length, shared: Object.keys(SHARED).length, ...ytKnownStats(), left: Math.max(0, (+CFG.quotaPerDay || 100) - usedToday()), list: out });
      }
      if (p === '/api/state-ping') return json(res, { karaoke: true, version: VERSION, title: CFG.title, android: IS_ANDROID });
      if (p === '/' || p === '/tv') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(page('tv.html')); }
      if (p === '/manifest.webmanifest') { const b = Buffer.from(JSON.stringify({ name: CFG.title || 'Karaokê', short_name: 'Karaokê', start_url: '/m', scope: '/', display: 'fullscreen', orientation: 'portrait', background_color: '#0b0820', theme_color: '#0b0820', icons: [{ src: '/icone.svg', sizes: 'any', type: 'image/svg+xml' }, { src: '/icone-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icone-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }] }));
        res.writeHead(200, { 'Content-Type': 'application/manifest+json', 'Content-Length': b.length }); return res.end(b); } // celular: "instalar como app", abre em tela cheia
      { const m = /^\/(icone(?:-\d+)?\.(?:png|svg))$/.exec(p); if (m) { let b; try { b = page('icones/' + m[1]); } catch { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': m[1].endsWith('svg') ? 'image/svg+xml' : 'image/png', 'Content-Length': b.length, 'Cache-Control': 'max-age=86400' }); return res.end(b); } }
      { const m = /^\/sons\/(plateia-\d+\.mp3)$/.exec(p); if (m) { let b; try { b = page('sons/' + m[1]); } catch { res.writeHead(404); return res.end(); } // aplausos da plateia
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': b.length, 'Cache-Control': 'max-age=86400' }); return res.end(b); } }
      if (p === '/api/foto') { const f = fotoFile(u.searchParams.get('n') || ''); let buf; try { buf = fs.readFileSync(f); } catch { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'Cache-Control': 'max-age=31536000' }); return res.end(buf); }
      { const m = /^\/sons\/((?:nota|festa)-[\w-]+\.mp3)$/.exec(p); if (m) { let b; try { b = page('sons/' + m[1]); } catch { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': b.length, 'Cache-Control': 'max-age=86400' }); return res.end(b); } }
      if (p === '/ajuda' || p === '/ajuda/') { const b = page('ajuda.html'); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': b.length }); return res.end(b); }
      if (p === '/m' || p === '/m/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(page('m.html')); }
      if (p === '/api/catalog') {
        const gz = /gzip/.test(req.headers['accept-encoding'] || '');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
        return res.end(gz ? catGz : catJSON);
      }
      if (p === '/api/files') { if (Date.now() - lastScan > 120000) scanVideos(); res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); const o = JSON.parse(filesJSON); o.v = filesV; o.yt = ytKnownCodes(); return res.end(JSON.stringify(o)); }
      if (p === '/api/state') return json(res, publicState());
      if (p === '/api/yt-ar') {
        // proporção do vídeo do YouTube (largura/altura), para o ajuste de tela valer também nos vídeos do YouTube
        const id = String(u.searchParams.get('id') || '').replace(/[^\w-]/g, '').slice(0, 20);
        if (!id) return json(res, {ar: 16 / 9});
        if (!YTAR.has(id)) {
          let ar = 0;
          try { const o = await getJSON('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id)); if (o && o.width > 0 && o.height > 0) ar = o.width / o.height; } catch {}
          if (!ar) return json(res, {ar: 16 / 9, guess: 1});
          YTAR.set(id, ar); if (YTAR.size > 3000) YTAR.delete(YTAR.keys().next().value);
        }
        return json(res, {ar: YTAR.get(id)});
      }
      if (p === '/api/qr.svg') { res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }); return res.end(qrSvg(phoneUrl())); }
      if (p === '/api/fav') return json(res, { ok: true, items: favList(u.searchParams.get('name'), u.searchParams.get('list')) });
      if (p === '/api/profile') { // perfil para levar a outro karaokê: nome, tom preferido, favoritos e foto
        const name = String(u.searchParams.get('name') || '').trim().slice(0, 24); if (!singerKey({ by: name })) return json(res, { ok: false, msg: 'Escreva seu nome primeiro' });
        const r = singerOf(name); let foto = null; try { const f = fotoFile(name); if (f && fs.existsSync(f)) foto = 'data:image/jpeg;base64,' + fs.readFileSync(f).toString('base64'); } catch {}
        const label = String(u.searchParams.get('list') || '').trim().slice(0, 30);
        return json(res, { ok: true, profile: { kind: 'karaoke-perfil', v: 2, label, name: (r && r.name) || name, tom: (r && r.tom) || 0, favs: favList(name, label), foto, at: Date.now() } });
      }
      if (p === '/api/preview') { // prévia no celular: vídeo da pasta ou versão do YouTube
        const code = codeNow(u.searchParams.get('code')), f = FILES.get(code);
        if (f && f.kind === 'video' && !BAD.local[code]) return json(res, { ok: true, type: 'local', url: '/video/' + code });
        if (!CAT.get(code)) return json(res, { ok: false, msg: 'Código não encontrado' });
        if (!ytFallbackOn() && !sharedFor(code) && !(YTC[code] && YTC[code].ids && YTC[code].ids.length)) return json(res, { ok: false, msg: 'Sem prévia: não tem vídeo na pasta nem versão do YouTube' });
        const y = await ytForCode(code); return json(res, y.ids && y.ids.length ? { ok: true, type: 'yt', id: y.ids[0].id } : { ok: false, msg: y.error || 'Sem prévia' });
      }
      if (p === '/api/yt') return json(res, await ytSearch(String(u.searchParams.get('q') || '').slice(0, 120)));
      if ((p === '/api/config' || p === '/api/browse') && !isAdmin(req)) return json(res, NOADMIN(req), 403);
      if (p === '/api/config') return json(res, { ...CFG, hiddenLang: CHX_HIDDEN, authSalt: undefined, youtubeApiKey: CFG.youtubeApiKey ? '••••' + CFG.youtubeApiKey.slice(-4) : '', githubToken: CFG.githubToken ? '••••' + CFG.githubToken.slice(-4) : '', catalogFound: catSource, catalogSize: CAT.size, catalogFiles: CAT_FILES, counts: counts(), android: IS_ANDROID, platform: process.platform, remote: { active: remoteActive(), base: REMOTE.base, msg: REMOTE.msg }, learn: learnStatus(), learnOn: CFG.learn !== false, bad: badCounts(), dirs: DIRSTAT, base: BASE, version: VERSION, update: UPD });
      if (p === '/api/browse') return json(res, await browse(u.searchParams.get('path') || '', u.searchParams.get('mode') || 'dir'));
      if (p.startsWith('/video/')) return serveVideo(req, res, p.slice(7, 12));
      if (p === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write('retry: 2000\n\n');
        const c = { res, tv: u.searchParams.get('tv') === '1' }; clients.add(c); send(res, publicState());
        req.on('close', () => clients.delete(c)); return;
      }
      if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    }
    if (req.method === 'POST') {
      const b = await body(req);
      if (p === '/api/quit' && !isLocal(req)) {
        // desligar pelo celular: só com senha configurada e digitada de novo nesta hora
        if (!CFG.pin) return json(res, { ok: false, msg: 'Configure uma senha na TV para poder desligar pelo celular' }, 403);
        const a = await auth(req, { pin: b.pin });
        if (!a.ok) return json(res, { ok: false, msg: a.msg || 'Senha incorreta' }, 403);
        log('Desligado pelo celular (' + req.socket.remoteAddress + ')'); json(res, { ok: true }); setTimeout(quitAll, 300); return;
      }
      if (['/api/config', '/api/rescan', '/api/update', '/api/quit', '/api/learn', '/api/naogostei-reset', '/api/share', '/api/remote-scan', '/api/netshare'].includes(p) && !isAdmin(req)) return json(res, NOADMIN(req), 403);
      if (p === '/api/auth') return json(res, await auth(req, b));
      if (p === '/api/cmd' && !canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Comandos protegidos por senha' }, 403); // o aviso de fim de música (/api/ended) passa sempre: sem ele a música trava na tela
      if (p === '/api/reserve') return json(res, await reserveLocal(b.code, b.by, b.cid));
      if (p === '/api/vote') { // nota da plateia (não precisa de senha, como reservar)
        const c = S.current, v = Math.round(+b.v), cid = String(b.client || '').slice(0, 40), name = String(b.name || '').trim().slice(0, 24);
        if (!c || c.id !== b.id) return json(res, { ok: false, msg: 'Essa música já acabou' });
        if (!(v >= 0 && v <= 90 && v % 10 === 0) || !cid) return json(res, { ok: false, msg: 'Voto inválido — atualize a página do celular' }); // notas 0, 10, 20 … 90
        if (name && c.by && singerKey({ by: name }) === singerKey(c)) return json(res, { ok: false, self: true, msg: 'Quem canta não vota na própria música 😉' });
        if (VOTE.id !== c.id) VOTE = { id: c.id, by: new Map(), re: new Map(), reN: 0, reE: {} };
        VOTE.by.set(cid, { v, name }); broadcastState();
        return json(res, { ok: true, v, votes: VOTE.by.size }); }
      if (p === '/api/react') { // reações durante a música: aparecem subindo na TV
        const c = S.current, cid = String(b.client || '').slice(0, 40), e = String(b.e || ''), name = String(b.name || '').trim().slice(0, 24);
        if (!c || c.id !== b.id || !REACTS.includes(e) || !cid) return json(res, { ok: false });
        if (VOTE.id !== c.id) VOTE = { id: c.id, by: new Map(), re: new Map(), reN: 0, reE: {} };
        const r = VOTE.re.get(cid) || { n: 0, t: 0, self: false }, now = Date.now();
        if (now - r.t < 180) return json(res, { ok: false, slow: true }); // o celular junta os toques e manda em pacotes
        const n = Math.max(1, Math.min(12, Math.floor(+b.n || 1))); // quantos toques nesse pacote: sobe a mesma quantidade na TV
        r.t = now; const self = !!(name && c.by && singerKey({ by: name }) === singerKey(c));
        if (!self) { r.n += n; VOTE.re.set(cid, r); VOTE.reN += n; } // o próprio cantor aparece na tela, mas não conta para a nota
        VOTE.reE[e] = (VOTE.reE[e] || 0) + n; // quantos de cada emoji: a TV mostra o mais apertado na frente
        for (const cl of clients) if (cl.tv) send(cl.res, { type: 'react', e, n });
        { const top = Object.entries(VOTE.reE).sort((a, b) => b[1] - a[1])[0][0]; if (top !== VOTE.top || VOTE.reN % 5 === 1 || VOTE.reN < 5) { VOTE.top = top; broadcastState(); } }
        return json(res, { ok: true }); }
      if (p === '/api/photo') { // foto do cantor (tela da nota)
        const name = String(b.name || '').trim().slice(0, 24), f = fotoFile(name);
        if (!f) return json(res, { ok: false, msg: 'Escreva seu nome primeiro' });
        if (!b.data) { try { fs.rmSync(f, { force: true }); } catch {} broadcastState(); return json(res, { ok: true, removed: true }); }
        const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.data)); if (!m) return json(res, { ok: false, msg: 'Imagem inválida' });
        const buf = Buffer.from(m[1], 'base64'); if (buf.length > 400000 || buf[0] !== 0xff || buf[1] !== 0xd8) return json(res, { ok: false, msg: 'Imagem inválida' });
        fs.mkdirSync(FOTO_DIR, { recursive: true }); fs.writeFileSync(f, buf); broadcastState();
        return json(res, { ok: true, url: fotoUrl(name) }); }
      if (p === '/api/singers') { if (b.op && b.op !== 'add' && !isAdmin(req)) return json(res, NOADMIN(req), 403); return json(res, singersOp(b)); }
      if (p === '/api/random') return json(res, await reserveRandom(b.by, b.cid));
      if (p === '/api/fav') return json(res, favOp(b));
      if (p === '/api/play-favs') return json(res, await playFavs(b));
      if (p === '/api/profile') { // carregar um perfil trazido de outro karaokê (junta os favoritos, não apaga nada)
        const pr = b.profile || {}; if (pr.kind !== 'karaoke-perfil') return json(res, { ok: false, msg: 'Esse arquivo não é um perfil do karaokê' });
        const name = String(pr.name || '').trim().slice(0, 24); if (!singerKey({ by: name }) || SKIP_SINGER(name)) return json(res, { ok: false, msg: 'Perfil sem nome' });
        touchSinger(name); const r = singerOf(name); if (r && Number.isFinite(+pr.tom) && +pr.tom >= -6 && +pr.tom <= 6 && +pr.tom !== 0) { r.tom = +pr.tom; saveSing(); }
        const list = String(pr.label || '').trim().slice(0, 30), before = favList(name, list).length;
        for (const it of (Array.isArray(pr.favs) ? pr.favs : []).slice(0, 500).reverse()) favOp({ name, list, op: 'add', code: it.code || '', yt: it.yt || '', title: it.title || '', artist: it.artist || '' });
        let fotoOk = false; const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(pr.foto || ''));
        if (m) { const buf = Buffer.from(m[1], 'base64'), f = fotoFile(name); if (f && buf.length <= 400000 && buf[0] === 0xff && buf[1] === 0xd8 && (b.foto !== false)) { try { fs.mkdirSync(FOTO_DIR, { recursive: true }); fs.writeFileSync(f, buf); fotoOk = true; } catch {} } }
        broadcastState(); const total = favList(name, list).length;
        log(`Perfil carregado: ${name} (+${total - before} favoritos${fotoOk ? ', foto' : ''})`);
        return json(res, { ok: true, name, label: list, added: total - before, total, foto: fotoOk });
      }
      if (p === '/api/remove-own') {
        const i = S.queue.findIndex(q => q.id === b.id);
        if (i < 0) return json(res, { ok: false, msg: 'Essa música já não está na fila' });
        const q = S.queue[i];
        if (!(q.owner && q.owner === String(b.cid || '')) && !canControl(req, b)) return json(res, { ok: false, msg: 'Só quem reservou (ou quem tem a senha) pode remover' }, 403);
        S.queue.splice(i, 1); broadcastState(); return json(res, { ok: true, msg: `Removida: ${label(q)}` });
      }
      if (p === '/api/reserve-yt') return json(res, await reserveYt(b));
      if (p === '/api/rate') { if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403); if (b.r === 'stop') { // sai do modo de conferir: tira as sorteadas da fila e encerra a atual
          S.queue = S.queue.filter(x => !x.review); if (S.current && S.current.review) { S.current = null; S.paused = false; S.stopped = true; S.waitUntil = 0; saveState(); } broadcastState();
          return json(res, { ok: true, msg: 'Conferir versões encerrado', now: null }); }
        if (b.r === 'skip' && b.cur && (!S.current || S.current.id !== b.cur)) return json(res, { ok: false, msg: 'A música já mudou', now: curYtInfo() }); // o voto chegou junto com o pulo automático
        return json(res, { ...(b.r === 'skip' ? playRandomYt(!!b.onlyNew) : rateCur(String(b.cur || ''), String(b.r || ''), !!b.next, !!b.onlyNew)), now: curYtInfo() }); }
      if (p === '/api/rate-random') { if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403); return json(res, { ...playRandomYt(!!b.onlyNew), now: curYtInfo() }); }
      if (p === '/api/ch-vote') { if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403);
        const cid = String(b.id || ''), v = +b.vote; if (!CHR[cid]) return json(res, { ok: false, msg: 'Canal não encontrado' });
        chrSet(cid, d => { d.vote = v === 1 ? 1 : v === -1 ? -1 : 0; d.voteAt = Date.now(); }); YTC_DIRTY = true; log(`Canais: ${CHR[cid].t} marcado como ${v === 1 ? 'bom 👍' : v === -1 ? 'ruim 👎' : 'normal'}`);
        return json(res, { ok: true, msg: v === 1 ? '👍 Canal com prioridade' : v === -1 ? '👎 Canal ruim: as outras versões vêm antes' : 'Canal normal' }); }
      if (p === '/api/ch-scan') { if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403); if (CHS.running || PRE.running) return json(res, { ok: false, msg: CHS.running ? 'A varredura já está rodando' : 'Espere a pré-seleção terminar' });
        if (!CFG.youtubeApiKey && !process.env.KARAOKE_YT_MOCK_CH) return json(res, { ok: false, msg: 'Precisa da chave do YouTube' });
        if (((+CFG.quotaPerDay || 100) - usedToday()) < 2) return json(res, { ok: false, msg: 'A cota do YouTube de hoje já acabou — tente depois que ela zerar' });
        channelScan({ budget: b.budget }).catch(e => log('Canais:', e.message)); return json(res, { ok: true, msg: 'Varredura dos canais começou (usa a cota que sobrou hoje)' }); }
      if (p === '/api/pre-check') { if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403);
        const r = await Promise.race([preCheck(), new Promise(z => setTimeout(() => z({ ok: true, msg: 'Pré-seleção começou' }), 300))]).catch(e => ({ ok: false, msg: e.message })); return json(res, r); }
      if (p === '/api/yt-stop') { if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403); STOP_YT = true; ENSURE.length = 0; return json(res, { ok: true, msg: 'Parando as buscas…' }); }
      if (p === '/api/prepare') { // preparar festa: uma busca por artista, guarda as versões karaokê das músicas dele
        if (!canControl(req, b)) return json(res, { ok: false, auth: true, msg: 'Precisa da senha' }, 403);
        if (!CFG.youtubeApiKey) return json(res, { ok: false, msg: 'Falta a chave do YouTube nas configurações' });
        const left = Math.max(0, (+CFG.quotaPerDay || 100) - usedToday()), keep = Math.min(10, left);
        const wanted = [...new Set((Array.isArray(b.artists) ? b.artists : String(b.artists || '').split(/[,;\n]+/)).map(x => String(x).trim()).filter(Boolean))].slice(0, 40);
        if (!wanted.length) return json(res, { ok: false, msg: 'Digite pelo menos um artista' });
        if (left - keep <= 0) return json(res, { ok: false, msg: `As buscas de hoje acabaram (${left} sobrando, guardadas para tocar). Amanhã a cota renova.` });
        if (!ART_IDX || ART_SIG !== CAT.size) artistSongs('');
        const out = []; let used = 0; STOP_YT = false; PREP_BUSY = true;
        try {
        for (const w of wanted) {
          const k = nrm(w); let key = ART_IDX.has(k) ? k : '';
          if (!key) { let best = 0; for (const [ak, l] of ART_IDX) if (ak.includes(k) && l.length > best) { best = l.length; key = ak; } }
          if (!key) { out.push({ artist: w, msg: 'não está no catálogo' }); continue; }
          const songs = ART_IDX.get(key), name = songs[0].artist, missing = songs.filter(x => needsYtAny(x.code)).length;
          if (!missing) { out.push({ artist: name, n: 0, msg: 'já está tudo pronto' }); continue; }
          if (STOP_YT) { out.push({ artist: name, msg: 'não buscado (parado)' }); continue; }
          if (used >= left - keep) { out.push({ artist: name, msg: 'ficou para amanhã (cota)' }); continue; }
          if ((LEARN.artDone2 || []).includes(key) && !b.force) { out.push({ artist: name, n: 0, missing, msg: `já buscado antes; faltam ${missing} (essas tocam com busca na hora)` }); continue; }
          LEARN.artDone2 = [...(LEARN.artDone2 || []), key].slice(-3000); saveLearn();
          const r = await harvestArtist(name); used++;
          if (!r.ok) { if (/quota|cota/i.test(r.error || '')) quotaExhausted(); out.push({ artist: name, msg: r.error || 'erro' }); if (/quota|cota/i.test(r.error || '')) break; continue; }
          out.push({ artist: name, n: r.n, missing, msg: r.n ? `${r.n} de ${missing} prontas` : `nenhuma nova (faltam ${missing})` });
        }
        } finally { PREP_BUSY = false; }
        if (out.some(x => x.n)) { broadcastState(); if (CFG.githubToken) shareYoutube().catch(() => {}); }
        return json(res, { ok: true, used, left: Math.max(0, (+CFG.quotaPerDay || 100) - usedToday()), out });
      }
      if (p === '/api/cmd' && b.cmd === 'dislike') return json(res, await dislike());
      if (p === '/api/cmd' && b.cmd === 'versions') return json(res, await versionsFor());
      if (p === '/api/cmd' && b.cmd === 'swap') return json(res, swapVersion(b.arg?.cur, b.arg?.yt, b.arg));
      if (p === '/api/cmd' && b.cmd === 'swapCancel') return json(res, swapCancel(b.arg?.cur));
      if (p === '/api/cmd' && b.cmd === 'swapResume') { S.paused = false; broadcastState(); return json(res, { ok: true }); }
      if (p === '/api/cmd') return json(res, { ok: command(b.cmd, b.arg) });
      if (p === '/api/learn') {
        if (b.task != null) return json(res, { ...(await setLearnTask(!!b.task)), learn: learnStatus() });
        if (b.run) { const r = learn(true); if (b.wait) return json(res, { ...(await r), learn: learnStatus() }); return json(res, { ok: true, msg: 'Aprendendo… acompanhe aqui', learn: { ...learnStatus(), running: true } }); }
        if (b.scheduled) { learn(false); return json(res, { ok: true }); }
        return json(res, { ok: true, learn: learnStatus() });
      }
      if (p === '/api/remote-scan') { CFG.remoteServer = String(b.remoteServer || '').trim(); saveCfg(); REMOTE.base = ''; await remoteDiscover(); return json(res, { ok: !!REMOTE.files.size, msg: REMOTE.msg }); }
      if (p === '/api/share') return json(res, { ...(await shareYoutube()), learn: learnStatus() });
      if (p === '/api/naogostei-reset') { BAD = { yt: {}, local: {} }; saveBad(); return json(res, { ok: true, bad: badCounts() }); }
      if (p === '/api/pos') { if (S.current && b.id === S.current.id && Number.isFinite(+b.t)) { POS = { id: b.id, t: +b.t }; saveState(); } return json(res, { ok: true }); }
      if (p === '/api/ended') {
        if (S.current && S.current.id === b.id) {
          const c = S.current;
          if (b.error && c.type === 'yt' && c.alts && c.alts.indexOf(c.yt) + 1 < c.alts.length) {
            const next = c.alts[c.alts.indexOf(c.yt) + 1];
            { const o = ytInfoOf(c.code, c.yt); chrNote(cidOf(o), o && o.channel, 'swaps'); }
            if (c.code && YTC[c.code]) { YTC[c.code].ids = YTC[c.code].ids.filter(x => x.id !== c.yt); saveYtc(); } // descarta a versão que falhou
            log(`YouTube: ${c.code || ''} ${c.yt} falhou (${b.error}); tentando ${next}`);
            toastAll('Essa versão do YouTube não toca aqui — tentando outra…');
            S.current = { ...c, id: uid(), yt: next }; broadcastState(); return json(res, { ok: true });
          }
          if (b.error && c.type === 'yt' && c.swapFrom && c.swapFrom !== c.yt) { // versão escolhida na troca não toca aqui: volta para a anterior e deixa escolher outra
            delete BAD.yt[c.swapFrom]; saveBad();
            if (c.code && YTC[c.code]) { YTC[c.code].ids = YTC[c.code].ids.filter(x => x.id !== c.yt); saveYtc(); }
            log(`Trocar versão: ${c.yt} não toca fora do YouTube; voltando para ${c.swapFrom}`);
            toastAll('Essa versão não toca fora do YouTube — voltei para a anterior. Escolha outra em "Trocar versão".', 'err');
            S.current = { ...c, id: uid(), yt: c.swapFrom, alts: [c.swapFrom], swapFrom: '', startedAt: Date.now() }; S.paused = false; broadcastState(); return json(res, { ok: true });
          }
          if (b.error && c.type === 'yt') { BAD.yt[c.yt] = { code: c.code || '', title: c.title || '', at: Date.now(), why: String(b.error).slice(0, 60) }; saveBad(); }
          if (b.error && c.type === 'yt' && c.code && CAT.has(c.code) && !c.retried && !c.review && CFG.youtubeApiKey && (+CFG.quotaPerDay || 100) - usedToday() > 3) {
            // o dono do vídeo não deixa tocar fora do YouTube: procura outra versão e continua a mesma música
            { const o = ytInfoOf(c.code, c.yt); chrNote(cidOf(o), o && o.channel, 'swaps'); }
            // tira só o vídeo que falhou: se tiver outra versão guardada (de outro canal), usa ela sem gastar busca
            if (YTC[c.code]) { YTC[c.code].ids = (YTC[c.code].ids || []).filter(x => x.id !== c.yt); if (!YTC[c.code].ids.length) delete YTC[c.code]; saveYtc(); }
            toastAll('Esse vídeo não pode tocar fora do YouTube — procurando outra versão…');
            const failed = c.yt; json(res, { ok: true });
            ytForCode(c.code).then(y => {
              if (!S.current || S.current.id !== c.id) return;
              const ids = ((y && y.ids) || []).map(x => x.id).filter(id => id !== failed && !BAD.yt[id]);
              if (ids.length) { log(`YouTube: ${c.code} ${failed} bloqueado fora do YouTube; trocado por ${ids[0]}`); S.current = { ...c, id: uid(), yt: ids[0], alts: ids, retried: true, startedAt: Date.now() }; broadcastState(); }
              else { toastAll(`Não achei outra versão de ${label(c)} que toque aqui`, 'err'); if (CHX.songs[c.code]) chxRemove(c.code); if (c.review) playRandomYt(true); else nextAfterSong(false); }
            }).catch(() => nextAfterSong(false));
            return;
          }
          if (b.error && c.type === 'yt' && c.code && YTC[c.code]) { delete YTC[c.code]; saveYtc(); } // todas falharam: busca de novo na próxima vez
          if (b.error && c.type === 'yt' && c.code && CHX.songs[c.code]) chxRemove(c.code); // música dos canais que não toca em lugar nenhum: sai do catálogo
          if (b.error && c.review) { toastAll('🚫 Vídeo indisponível: descartado, indo para a próxima', 'ok'); playRandomYt(true); return json(res, { ok: true }); } // conferindo versões: descarta sem gastar busca e já vai para a próxima
          if (b.error) toastAll(`Não foi possível tocar ${label(S.current)}: ${b.error}`, 'err');
          nextAfterSong(!b.error && finishScore(c));
        }
        return json(res, { ok: true });
      }
      if (p === '/api/quit') { json(res, { ok: true }); setTimeout(quitAll, 300); return; }
      if (p === '/api/update') {
        if (b.install && UPD.state === 'ready') { if (S.current) return json(res, { ok: false, update: UPD, version: VERSION, msg: 'Espere a música terminar para instalar.' }); tryApplyUpdate(true); return json(res, { ok: true, installing: true, update: UPD, version: VERSION }); }
        const before = Object.keys(SHARED).length;
        await Promise.all([checkUpdate(true), learnRepo().then(syncExtraCatalog).catch(() => {})]); // também baixa na hora a lista compartilhada de músicas
        const got = Object.keys(SHARED).length - before;
        return json(res, { ok: true, update: UPD, version: VERSION, shared: Object.keys(SHARED).length, sharedNew: got });
      }
      if (p === '/api/netshare') { // adicionar pasta da rede
        const r = await connectShare(b.addr, b.user || '', b.pass || '');
        if (r.ok) { CFG.netShares = (CFG.netShares || []).filter(n => n.addr.toLowerCase() !== String(b.addr).trim().toLowerCase()); CFG.netShares.push({ addr: String(b.addr).trim(), user: b.user || '' }); saveCfg(); }
        return json(res, r); }
      if (p === '/api/rescan') { await scanVideos(); loadCatalog(true); broadcastState(); return json(res, { ok: true, counts: counts(), catalog: CAT.size }); }
      if (p === '/api/config') {
        for (const k of ['title', 'catalogPath', 'lanIp']) if (typeof b[k] === 'string') CFG[k] = b[k].trim().replace(/^"|"$/g, '');
        if (Array.isArray(b.videoDirs)) CFG.videoDirs = [...new Set(b.videoDirs.map(d => { d = String(d).trim().replace(/^"|"$/g, ''); return d.length > 3 ? d.replace(/[\\/]+$/, '') : d; }).filter(Boolean))];
        if (typeof b.autoUpdate === 'boolean') { CFG.autoUpdate = b.autoUpdate; if (CFG.autoUpdate) setTimeout(() => checkUpdate(false), 1000); }
        if (typeof b.youtubeApiKey === 'string' && !b.youtubeApiKey.startsWith('••••') && b.youtubeApiKey.trim() !== CFG.youtubeApiKey) {
          CFG.youtubeApiKey = b.youtubeApiKey.trim();
          USAGE = { day: quotaDay(), n: 0, k: keyFp() }; try { fs.writeFileSync(USAGE_FILE, JSON.stringify(USAGE)); } catch {} // chave nova = cota nova
          log('YouTube: chave trocada — contador de buscas zerado');
        }
        if (typeof b.resetTom === 'boolean') CFG.resetTom = b.resetTom;
        if (typeof b.pin === 'string') CFG.pin = b.pin.trim().slice(0, 20);
        if (typeof b.fairQueue === 'boolean') CFG.fairQueue = b.fairQueue;
        if (typeof b.scoreSkipped === 'boolean') CFG.scoreSkipped = b.scoreSkipped;
        if (typeof b.onlyMainLang === 'boolean' && b.onlyMainLang !== (CFG.onlyMainLang !== false)) { CFG.onlyMainLang = b.onlyMainLang; setTimeout(() => loadCatalog(true), 300); }
        if (typeof b.applause === 'boolean') CFG.applause = b.applause;
        if (b.soundWhere === 'all' || b.soundWhere === 'local') CFG.soundWhere = b.soundWhere;
        if (typeof b.ytFallback === 'boolean') CFG.ytFallback = b.ytFallback;
        if (b.onlyIp && typeof b.lanIp === 'string') { CFG.lanIp = b.lanIp.trim(); saveCfg(); broadcastState(); return json(res, { ok: true }); } // app do celular: IP mudou
        if (typeof b.remoteServer === 'string' && b.remoteServer.trim() !== CFG.remoteServer) { CFG.remoteServer = b.remoteServer.trim(); REMOTE.base = ''; REMOTE.files = new Map(); setTimeout(remoteDiscover, 300); }
        if (b.audioDelayMs != null) CFG.audioDelayMs = Math.max(0, Math.min(2000, Math.round(+b.audioDelayMs || 0)));
        if (typeof b.learn === 'boolean') CFG.learn = b.learn;
        if (typeof b.tvName === 'string') CFG.tvName = b.tvName.trim().slice(0, 24) || 'TV';
        if (typeof b.githubToken === 'string' && !b.githubToken.startsWith('••••')) CFG.githubToken = b.githubToken.trim();
        if (typeof b.learnTime === 'string' && /^\d{1,2}:\d{2}$/.test(b.learnTime) && b.learnTime !== CFG.learnTime) { CFG.learnTime = b.learnTime; if (LEARN_TASK_ON) setTimeout(() => setLearnTask(true), 500); } // muda o horário da tarefa do Windows também
        if (['auto', '16:9', '4:3', '21:9'].includes(b.screenFormat)) CFG.screenFormat = b.screenFormat;
        if (['h', 'v', 'auto'].includes(b.orient)) CFG.orient = b.orient;
        if (typeof b.askSinger === 'boolean') CFG.askSinger = b.askSinger;
        if (typeof b.screenOf === 'string') CFG.screenOf = /^https?:\/\/[\w.:-]+$/.test(b.screenOf.trim()) ? b.screenOf.trim() : ''; // este aparelho é só a tela de outro karaokê da rede
        if (typeof b.screenAsked === 'string') CFG.screenAsked = b.screenAsked.trim().slice(0, 80);
        if (['contain', 'stretchOld', 'zoomOld', 'fill', 'zoom'].includes(b.videoFit)) CFG.videoFit = b.videoFit;
        if (typeof b.extraCatalog === 'boolean') { CFG.extraCatalog = b.extraCatalog; if (b.extraCatalog) setTimeout(syncExtraCatalog, 500); }
        if (b.gapSeconds != null) CFG.gapSeconds = Math.max(0, Math.min(300, Math.round(+b.gapSeconds || 0)));
        if (b.volume != null) CFG.volume = Math.max(0, Math.min(100, +b.volume || 0));
        saveCfg(); await scanVideos(); loadCatalog(true); broadcastState();
        return json(res, { ok: true, counts: counts(), catalog: CAT.size, catalogFound: catSource });
      }
    }
    res.writeHead(404); res.end('não encontrado');
  } catch (e) { log('Erro:', e); try { json(res, { ok: false, msg: e.message }, 500); } catch {} }
});

/* ---------------- navegador de pastas ---------------- */
const VID_RE = /\d+\.(mp4|m4v|webm|mov|mkv|ogv|avi|mpg|mpeg|wmv|vob|rps)$/i;
async function browse(p, mode) {
  if (!p) {
    const roots = [];
    if (process.platform === 'win32') {
      for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; try { fs.accessSync(d); roots.push({ name: d, path: d }); } catch {} }
      const h = os.homedir();
      for (const [n, sub] of [['Área de Trabalho', 'Desktop'], ['Vídeos', 'Videos'], ['Músicas', 'Music'], ['Downloads', 'Downloads'], ['Documentos', 'Documents']]) {
        const d = path.join(h, sub); try { if (fs.statSync(d).isDirectory()) roots.push({ name: n, path: d }); } catch {}
      }
    } else roots.push({ name: '/', path: '/' }, { name: 'Pasta pessoal', path: os.homedir() });
    for (const d of CFG.videoDirs) roots.push({ name: '★ ' + d, path: d });
    return { ok: true, path: '', parent: null, dirs: roots, files: [], videos: 0 };
  }
  let ents;
  try { ents = await fsp.readdir(p, { withFileTypes: true }); }
  catch (e) { return { ok: false, msg: 'Não consegui abrir: ' + e.message, path: p, parent: parentOf(p), dirs: [], files: [], videos: 0 }; }
  const dirs = [], files = []; let videos = 0;
  for (const e of ents) {
    let isDir = e.isDirectory(), isFile = e.isFile();
    if (e.isSymbolicLink()) { try { const st = fs.statSync(path.join(p, e.name)); isDir = st.isDirectory(); isFile = st.isFile(); } catch {} }
    if (isDir) { if (!/^(\$|System Volume Information$|Recovery$|Config\.Msi$)/i.test(e.name) && !e.name.startsWith('.')) dirs.push({ name: e.name, path: path.join(p, e.name) }); }
    else if (isFile) { if (VID_RE.test(e.name)) videos++; else if (mode === 'file' && /\.ini$/i.test(e.name)) files.push({ name: e.name, path: path.join(p, e.name) }); }
  }
  const coll = typeof Intl !== 'undefined' && Intl.Collator ? new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' }) : { compare: (a, b) => String(a).localeCompare(String(b)) };
  dirs.sort((a, b) => coll.compare(a.name, b.name)); files.sort((a, b) => (/dados_ct/i.test(b.name) - /dados_ct/i.test(a.name)) || coll.compare(a.name, b.name));
  return { ok: true, path: p, parent: parentOf(p), dirs, files, videos };
}
function parentOf(p) { const d = path.dirname(p); return d === p ? '' : d; }

/* ---------------- atualização automática (GitHub Releases) ---------------- */
let UPD = { state: 'idle', latest: '', msg: '', checkedAt: 0 };
const EXT = process.platform === 'win32' ? '.exe' : '';
const NEW_EXE = () => process.execPath.replace(/\.exe$/i, '') + '.new' + EXT;
const OLD_EXE = () => process.execPath.replace(/\.exe$/i, '') + '.old' + EXT;
const IS_LINUX = process.platform === 'linux', UNDER_SYSTEMD = !!process.env.INVOCATION_ID;
function cmpVer(a, b) { const x = String(a).split('.').map(n => +n || 0), y = String(b).split('.').map(n => +n || 0); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; }
function download(url, dest, redirects = 6) {
  return new Promise((res, rej) => {
    https.get(url, { headers: { 'User-Agent': 'Karaoke-Local/' + VERSION, Accept: 'application/octet-stream' } }, r => {
      if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location) { r.resume(); if (!redirects) return rej(new Error('redirecionamentos demais')); return download(new URL(r.headers.location, url).href, dest, redirects - 1).then(res, rej); }
      if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)); }
      const tmp = dest + '.part', w = fs.createWriteStream(tmp);
      r.pipe(w); r.on('error', rej); w.on('error', rej);
      w.on('finish', () => w.close(() => { try { fs.renameSync(tmp, dest); res(fs.statSync(dest).size); } catch (e) { rej(e); } }));
    }).on('error', rej);
  });
}
let checking = false;
/* Se o repositório mudar de dono ou de nome, o GitHub redireciona: aprende o endereço novo e passa a usá-lo */
async function learnRepo() {
  if (!/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) return;
  try {
    const j = await getJSON(`https://api.github.com/repos/${CFG.updateRepo}`, 5, CFG.githubToken);
    if (j && j.full_name && j.full_name.toLowerCase() !== CFG.updateRepo.toLowerCase() && /^[\w.-]+\/karaoke[\w.-]*$/i.test(j.full_name)) {
      log(`Repositório mudou de endereço: ${CFG.updateRepo} → ${j.full_name}`); CFG.updateRepo = j.full_name; saveCfg();
    }
  } catch (e) { log('Repositório:', e.message); }
}
/* Versão mais nova no GitHub. A API do GitHub limita a 60 consultas por hora por endereço de internet
   (vários karaokês na mesma casa esgotam rápido); com o token usa o limite maior, e sem a API cai para a página de releases */
async function latestRelease() {
  try { return await getJSON(`https://api.github.com/repos/${CFG.updateRepo}/releases/latest`, 5, CFG.githubToken); }
  catch (e) {
    const loc = await new Promise(res => { https.get(`https://github.com/${CFG.updateRepo}/releases/latest`, { headers: { 'User-Agent': 'Karaoke-Local/1.0' } }, r => { r.resume(); res(r.headers.location || ''); }).on('error', () => res('')).setTimeout(8000, function () { this.destroy(); res(''); }); });
    const m = /\/tag\/v?([\d.]+)$/.exec(loc); if (!m) throw e;
    const v = m[1], base = `https://github.com/${CFG.updateRepo}/releases/download/v${v}/`;
    log(`Atualização: a API do GitHub não respondeu (${e.message}); usando a página de releases (versão ${v})`);
    return { tag_name: 'v' + v, assets: [`Karaoke-${v}-Linux.tar.gz`, `Karaoke-${v}.exe`, `Karaoke-${v}-macOS.zip`].map(n => ({ name: n, browser_download_url: base + n })) };
  }
}
async function checkUpdate(manual) {
  if (checking || UPD.state === 'restart' || UPD.state === 'restarting') return; if (!manual && !CFG.autoUpdate) return;
  if (IS_ANDROID) { UPD = { ...UPD, state: 'off', msg: 'No celular: aperte Procurar atualização para ver se tem app novo (baixar o .apk).' }; return; }
  if (!process.pkg || !(process.platform === 'win32' || IS_LINUX)) { UPD = { ...UPD, state: 'off', msg: process.pkg ? `No Mac, baixe a versão nova em github.com/${CFG.updateRepo}/releases` : 'A atualização automática funciona só no Karaoke.exe do Windows.' }; return; }
  if (!/^[\w.-]+\/[\w.-]+$/.test(CFG.updateRepo || '')) { UPD = { ...UPD, state: 'off', msg: 'Repositório de atualização não configurado.' }; return; }
  checking = true;
  try {
    await learnRepo();
    const rel = await latestRelease();
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    UPD.checkedAt = Date.now(); UPD.latest = latest;
    if (!latest || cmpVer(latest, VERSION) <= 0) { UPD = { ...UPD, state: 'uptodate', msg: `Você já está na versão mais nova (${VERSION}).` }; return; }
    const asset = (rel.assets || []).find(a => IS_LINUX ? /Linux\.tar\.gz$/i.test(a.name) : /\.exe$/i.test(a.name));
    if (!asset) { UPD = { ...UPD, state: 'error', msg: `A versão ${latest} não tem o arquivo ${IS_LINUX ? 'do Linux' : '.exe'} publicado.` }; return; }
    if (UPD.state === 'ready' && UPD.readyVer === latest && fs.existsSync(NEW_EXE())) return;
    UPD = { ...UPD, state: 'downloading', msg: `Baixando a versão ${latest}…` }; log(UPD.msg);
    const dl = IS_LINUX ? NEW_EXE() + '.tar.gz' : NEW_EXE();
    const size = await download(asset.browser_download_url, dl);
    if (asset.size && size !== asset.size) { try { fs.rmSync(dl, { force: true }); } catch {} throw new Error('download incompleto'); }
    if (IS_LINUX) { // tira o programa de dentro do .tar.gz
      const tmp = NEW_EXE() + '.d'; fs.rmSync(tmp, { recursive: true, force: true }); fs.mkdirSync(tmp);
      const r = await run('tar', ['xzf', dl, '-C', tmp]); fs.rmSync(dl, { force: true });
      const bin = path.join(tmp, 'Karaoke'); if (r.code !== 0 || !fs.existsSync(bin)) { fs.rmSync(tmp, { recursive: true, force: true }); throw new Error('não consegui abrir o arquivo baixado'); }
      fs.renameSync(bin, NEW_EXE()); fs.chmodSync(NEW_EXE(), 0o755); fs.rmSync(tmp, { recursive: true, force: true }); }
    UPD = { ...UPD, state: 'ready', readyVer: latest, msg: `Versão ${latest} baixada — instala sozinha quando nada estiver tocando.` }; log(UPD.msg);
    toastAll(`Nova versão ${latest} baixada. Ela será instalada quando a fila terminar.`, 'ok');
    tryApplyUpdate();
  } catch (e) { UPD = { ...UPD, state: 'error', msg: 'Não consegui verificar a atualização: ' + e.message }; if (manual) log(UPD.msg); }
  finally { checking = false; }
}
function tryApplyUpdate(force) {
  if (UPD.state !== 'ready' || S.current || (S.queue.length && !force) || (S.waitUntil && !force)) return;
  const exe = process.execPath, old = OLD_EXE(), nw = NEW_EXE();
  try { fs.rmSync(old, { force: true }); } catch {}
  try { fs.renameSync(exe, old); fs.renameSync(nw, exe); }
  catch (e) { try { if (!fs.existsSync(exe) && fs.existsSync(old)) fs.renameSync(old, exe); } catch {} UPD = { ...UPD, state: 'error', msg: 'Não consegui instalar a atualização: ' + e.message }; log(UPD.msg); return; }
  log(`Instalando a versão ${UPD.readyVer} e reiniciando…`);
  toastAll(`Atualizando para a versão ${UPD.readyVer}…`, 'ok');
  UPD = { ...UPD, state: 'restarting' }; // evita instalar de novo enquanto reinicia
  setTimeout(() => relaunch(exe).catch(e => log('Erro ao reiniciar:', e)), 800);
}
/* Reinício depois de atualizar: o programa antigo para de atender, abre o novo e SÓ fecha quando o novo responder.
   1º pelo Agendador de Tarefas do Windows (o novo nasce independente deste), depois Start-Process, depois direto.
   Se nada funcionar, este volta a atender e avisa para fechar e abrir. */
const RESTART_TASK = 'Karaoke - reiniciar';
function newIsUp() {
  return new Promise(res => {
    const rq = http.get({ host: '127.0.0.1', port: CFG.port, path: '/api/config', timeout: 1500 }, r => {
      let b = ''; r.setEncoding('utf8'); r.on('data', d => b += d); r.on('end', () => { try { res(JSON.parse(b).version !== VERSION); } catch { res(false); } }); });
    rq.on('error', () => res(false)); rq.on('timeout', () => { rq.destroy(); res(false); });
  });
}
async function waitNew(ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await newIsUp()) return true; await new Promise(r => setTimeout(r, 1000)); } return false; }
async function relaunch(exe) {
  const q = v => "'" + String(v).replace(/'/g, "''") + "'";
  await new Promise(r => { server.close(() => r()); for (const c of clients) try { c.res.end(); } catch {} setTimeout(r, 2500); });
  log('Servidor antigo parou de atender; abrindo a versão nova…');
  if (IS_LINUX) { // Linux: como serviço, o systemd abre a versão nova sozinho; senão, abre aqui e espera responder
    if (UNDER_SYSTEMD) { log('Encerrando para o serviço abrir a versão nova.'); setTimeout(() => process.exit(0), 300); return; }
    try { const ch = spawn(exe, ['--restarted'], { detached: true, stdio: 'ignore', cwd: BASE }); ch.unref(); } catch (e) { log('Erro ao abrir a versão nova:', e.message); }
    if (await waitNew(25000)) { setTimeout(() => process.exit(0), 300); return; }
    UPD = { ...UPD, state: 'restart', msg: `Versão ${UPD.readyVer} instalada — feche e abra o karaokê para usar` }; server.listen(CFG.port, '0.0.0.0'); return;
  }
  const ways = [
    ['agendador de tarefas', () => psRun(`$a = New-ScheduledTaskAction -Execute ${q(exe)} -Argument '--restarted' -WorkingDirectory ${q(BASE)};`
      + ` $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew;`
      + ` Register-ScheduledTask -TaskName '${RESTART_TASK}' -Action $a -Settings $s -Force | Out-Null; Start-ScheduledTask -TaskName '${RESTART_TASK}'`)],
    ['Start-Process', () => psRun(`Start-Process -FilePath ${q(exe)} -ArgumentList '--restarted' -WorkingDirectory ${q(BASE)}`)],
    ['direto', async () => { try { const ch = spawn(exe, ['--restarted'], { detached: true, stdio: 'ignore', cwd: BASE }); ch.unref(); return { ok: true }; } catch (e) { return { ok: false, out: e.message }; } }],
  ];
  for (const [name, run] of ways) {
    const r = await run();
    log(`Reinício (${name}): ${r.ok ? 'comando aceito' : 'falhou — ' + String(r.out || '').slice(0, 300)}`);
    if (!r.ok) continue;
    if (await waitNew(25000)) { log(`A versão nova respondeu (${name}). Encerrando a antiga.`); setTimeout(() => process.exit(0), 300); return; }
    log(`A versão nova não respondeu em 25 s (${name}).`);
  }
  log('Não consegui abrir a versão nova sozinho. Voltando a atender com esta; a nova abre na próxima vez que o programa for aberto.');
  UPD = { ...UPD, state: 'restart', msg: `Versão ${UPD.readyVer} instalada — feche e abra o karaokê para usar` };
  server.listen(CFG.port, '0.0.0.0');
  setTimeout(() => toastAll(UPD.msg, 'err'), 4000);
}
function cleanupOld(n = 0) { if (!process.pkg) return; try { fs.rmSync(OLD_EXE(), { force: true }); fs.rmSync(NEW_EXE() + '.part', { force: true }); } catch { if (n < 10) setTimeout(() => cleanupOld(n + 1), 3000); } }

/* ---------------- início ---------------- */
function guessVideoDir() {
  if (CFG.videoDirs.length) return;
  const tries = [BASE, path.join(BASE, 'Musicas'), path.join(BASE, 'Músicas'), path.join(BASE, 'Videos'), path.join(BASE, 'Vídeos')];
  for (const d of tries) { try { if (fs.readdirSync(d).some(n => /\d+\.(mp4|rps|mkv|webm|avi)$/i.test(n))) { CFG.videoDirs = [d]; saveCfg(); return; } } catch {} }
}
let browserPid = 0;
function quitAll() {
  if (IS_ANDROID) { broadcast({ type: 'cmd', cmd: 'androidExit' }); return; } // o app fecha a si mesmo
  log('Fechando o karaokê…');
  const done = () => { server.close(); setTimeout(() => process.exit(0), 200); };
  if (process.platform === 'win32') {
    const dir = path.join(process.env.LOCALAPPDATA || BASE, 'KaraokeTV').replace(/'/g, "''");
    // fecha só o navegador do karaokê (perfil KaraokeTV), sem mexer no Chrome/Edge normal
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${dir}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    const k = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { stdio: 'ignore', windowsHide: true });
    k.on('exit', done); k.on('error', () => { if (browserPid) spawn('taskkill', ['/PID', String(browserPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('exit', done); else done(); });
    setTimeout(done, 6000);
  } else done();
}
function openBrowserUnix() {
  const url = `http://localhost:${CFG.port}/`, prof = path.join(os.homedir(), '.karaoke-tv');
  const flags = [`--user-data-dir=${prof}`, '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', CFG.kiosk ? '--kiosk' : '--start-fullscreen', url];
  if (process.platform === 'darwin') {
    const apps = ['/Applications/Google Chrome.app', '/Applications/Microsoft Edge.app', '/Applications/Chromium.app', path.join(os.homedir(), 'Applications/Google Chrome.app')];
    const app = apps.find(a => { try { return fs.statSync(a).isDirectory(); } catch { return false; } });
    const ch = app ? spawn('open', ['-na', app, '--args', ...flags], { detached: true, stdio: 'ignore' }) : spawn('open', [url], { detached: true, stdio: 'ignore' });
    ch.on('error', () => {}); ch.unref(); return;
  }
  const tryRun = list => { if (!list.length) { const x = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }); x.on('error', () => {}); x.unref(); return; }
    const ch = spawn(list[0], flags, { detached: true, stdio: 'ignore' }); ch.on('error', () => tryRun(list.slice(1))); ch.unref(); };
  tryRun(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']);
}
function openBrowser() {
  if (!CFG.openBrowser || IS_ANDROID) return;
  if (process.platform !== 'win32') return openBrowserUnix();
  const L = process.env.LOCALAPPDATA || '', PF = process.env.ProgramFiles || 'C:\\Program Files', PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const cands = [path.join(PF, 'Google\\Chrome\\Application\\chrome.exe'), path.join(PF86, 'Google\\Chrome\\Application\\chrome.exe'), path.join(L, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(PF86, 'Microsoft\\Edge\\Application\\msedge.exe'), path.join(PF, 'Microsoft\\Edge\\Application\\msedge.exe')];
  const exe = cands.find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  const url = `http://localhost:${CFG.port}/`;
  if (!exe) { spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref(); return; }
  const args = [`--user-data-dir=${path.join(L || BASE, 'KaraokeTV')}`, '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check',
    '--disable-features=Translate,TranslateUI', '--overscroll-history-navigation=0', '--disable-pinch'];
  args.push(CFG.kiosk ? '--kiosk' : '--start-fullscreen', url);
  const ch = spawn(exe, args, { detached: true, stdio: 'ignore' }); ch.unref(); browserPid = ch.pid;
}
guessVideoDir();
if (CFG.extraCatalog !== false) seedBundled();
loadRitmos(); loadAnos(); loadJuntas(); juntasLocais();
loadShared();
loadCatalog(true);
saveCfg();
let listenTries = 0;
server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    if (RESTARTED && listenTries++ < 20) { setTimeout(() => server.listen(CFG.port, '0.0.0.0'), 1000); return; }
    if (RESTARTED) { log(`Porta ${CFG.port} ainda ocupada após atualizar — outra cópia já está rodando. Encerrando esta.`); setTimeout(() => process.exit(0), 300); return; }
    log(`A porta ${CFG.port} já está em uso — o karaokê provavelmente já está aberto. Abrindo a tela…`); openBrowser(); setTimeout(() => process.exit(0), 1500);
  } else { log('Erro no servidor:', e.message); }
});
if (LEARN_MODE) runLearnCli(); else { try { loadState(); } catch (e) { log('Estado salvo não pôde ser lido:', e.message); } server.listen(CFG.port, '0.0.0.0'); }
async function runLearnCli() {
  log('Tarefa agendada: aprender YouTube');
  // se o karaokê estiver aberto, pede para ele mesmo fazer (assim não disputam os arquivos)
  const viaServer = await new Promise(res => { const rq = http.request({ host: '127.0.0.1', port: CFG.port, path: '/api/learn', method: 'POST', headers: { 'Content-Type': 'application/json' } },
    r => { r.resume(); res(r.statusCode === 200); }); rq.on('error', () => res(false)); rq.setTimeout(5000, () => { rq.destroy(); res(false); }); rq.end('{"scheduled":true}'); });
  if (viaServer) { log('O karaokê está aberto; ele mesmo vai aprender.'); return setTimeout(() => process.exit(0), 300); }
  await syncExtraCatalog(); await scanVideos(); loadCatalog(true);
  await learn(false); setTimeout(() => process.exit(0), 500);
}
let started = false;
server.on('listening', async () => {
  if (started) { log('Servidor voltou a atender.'); return; } started = true;
  if (RESTARTED) psRun(`Unregister-ScheduledTask -TaskName '${RESTART_TASK}' -Confirm:$false -ErrorAction SilentlyContinue`);
  console.log('\n  ==============================================');
  console.log(`   ${CFG.title} ${VERSION} — servidor ligado`);
  console.log(`   TV:       http://localhost:${CFG.port}/`);
  console.log(`   Celular:  ${phoneUrl()}`);
  console.log('   Deixe esta janela aberta enquanto usa o karaokê.');
  console.log('  ==============================================\n');
  await mountNetShares(); await scanVideos();
  if (!RESTARTED) openBrowser(); else log(`Atualizado para a versão ${VERSION}.`);
  cleanupOld();
  setTimeout(() => checkUpdate(false), 60000);
  setInterval(() => checkUpdate(false), 3600000); // de hora em hora
  setInterval(tryApplyUpdate, 60000);
  let catBusy = false; setInterval(async () => { if (catBusy) return; catBusy = true; try { if (loadCatalog(false, await catStats())) broadcastState(); } finally { catBusy = false; } }, 30000);
  setInterval(() => scanVideos(), 300000);
  setTimeout(() => learnRepo().then(syncExtraCatalog), 20000); setInterval(() => learnRepo().then(syncExtraCatalog), 3 * 3600000); // lista compartilhada e catálogos: independem de versão nova do app
  if (remoteActive()) { setTimeout(remoteDiscover, 2000); setInterval(() => { if (REMOTE.base && REMOTE.fails < 3) remoteRefresh(); else remoteDiscover(); }, 60000); }
  if (CFG.githubToken) { setTimeout(shareYoutube, 90000); setInterval(shareYoutube, 12 * 3600000); }
  checkLearnTask();
  setInterval(() => { const d = new Date(); if (CFG.learn !== false && d.getHours() * 60 + d.getMinutes() >= learnMinutes() && LEARN.lastDay !== today() && Date.now() > (LEARN.waitUntil || 0)) learn(false); }, 60000);
  setTimeout(anosWorker, 120000); setInterval(anosWorker, 3 * 3600000); // épocas (só no computador que aprende)
});
