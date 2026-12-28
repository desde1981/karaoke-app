'use strict';
/* Padrão dos nomes do catálogo: usado pelo programa (server.js) e pela limpeza geral (tools/limpar-catalogo.js).
   Sem \p{…} nas expressões: o Node do Android não tem as tabelas Unicode. */
const SEM_ARTISTA = 'Artista Não Informado';
const DE = 'áàâãäåéèêëíìîïóòôõöúùûüçñý', PARA = 'aaaaaaeeeeiiiiooooouuuucny';
const semAcento = t => { let x = String(t || '').toLowerCase(); try { x = x.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch {} return x.replace(/[áàâãäåéèêëíìîïóòôõöúùûüçñý]/g, c => PARA[DE.indexOf(c)]); };
const letra = c => c.toLowerCase() !== c.toUpperCase() || c > '\u0900';
const temMinuscula = t => [...t].some(c => c === c.toLowerCase() && c !== c.toUpperCase());

/* ---------- chaves de comparação: ignoram acento, maiúscula, pontuação, "&"/"e"/"and" ---------- */
const CON = new Set(['e', 'and', 'y']);
function chave(t) {
  const x = semAcento(t).replace(/['’‘`´]/g, '').replace(/\b([a-z0-9])\.(?=[a-z0-9]\b)/g, '$1').replace(/&/g, ' and ');
  let o = ''; for (const c of x) o += /[a-z0-9]/.test(c) || c > '\u036f' && letra(c) ? c : ' ';
  const w = o.split(' ').filter(Boolean);
  return w.map((p, i) => i && i < w.length - 1 && CON.has(p) ? '&' : p).join(' ');
}
// as mesmas palavras em outra ordem ou grafia: "Beatles (The)" = "The Beatles"
const mesmasPalavras = (a, b) => a === b || chave(a).split(' ').sort().join(' ') === chave(b).split(' ').sort().join(' ');
const chaveArtista = a => chave(a).replace(/^(the|os|as|o|a) (?=.)/, '');
// a mesma regra que o programa já usa para as repetidas: "Banda X" = "X"
const chaveDup = a => chaveArtista(a).replace(/^(banda|grupo|conjunto) (?=.)/, '');

/* ---------- limpeza de um nome (artista ou música) ---------- */
const ELISAO = /^(?:n|til|till|cause|cuz|coz|bout|round|em|tis|twas|neath|gainst|nuff)\b/i;
function limpa(t) {
  let x = String(t || ''); try { x = x.normalize('NFC'); } catch {}
  x = x.replace(/[\u2018\u2019\u201B\u0060\u00B4\u02BC]/g, "'").replace(/["\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033]/g, ' ').replace(/''+/g, ' ')
    .replace(/[\u200B-\u200F\u2028-\u202F\u205F-\u206F\uFEFF\uFE0F\u00A0]/g, ' ')
    .replace(/[\u2190-\u21FF\u23E9-\u23FF\u2460-\u27BF\u2900-\u2BFF\u2200-\u22FF\u3000]|\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|\uD83E[\uDD00-\uDFFF]/g, ' ')
    .replace(/\u29F8/g, '/').replace(/[\u3008-\u3011\u300C-\u300F]/g, ' ').replace(/_+/g, ' ').replace(/(^|\s)[\u0300-\u036f]+/g, '$1');
  // 'Nome' entre aspas simples; não mexe em 'Til, 'Cause e parecidos
  x = x.replace(/(^|[\s(\[:,-])'([^']+(?:'[a-zA-Z][^']*)*)'(?=$|[\s)\],.!?:;-])/g, (m, a, b) => ELISAO.test(b) ? m : a + b);
  x = x.replace(/\s+/g, ' ').replace(/\s+([,;])/g, '$1').replace(/,{2,}/g, ',').replace(/([(\[])\s+/g, '$1').replace(/\s+([)\]])/g, '$1');
  let y; do { y = x;
    x = x.replace(/^(?:[\s',.;:*~=|\/\\<>)\]}·•…–—-]|! )+/, '').replace(/[\s,;:*~=|\/\\<({\[·•–—-]+$/, '').replace(/([^nNsSzZ.])'$/, '$1');
    if (/[)\]]$/.test(x) && (x.match(/[(\[]/g) || []).length < (x.match(/[)\]]/g) || []).length) x = x.slice(0, -1);
  } while (x !== y);
  return x || String(t || '').trim();
}
const ROMANO = /^(?:II|III|IV|VI|VII|VIII|IX|XI|XII|XIII|XIV|XV|XX|XXI)$/;
const SIGLA = new Set(['DJ', 'MC', 'TV', 'SP', 'RJ', 'BR', 'USA', 'UK', 'CPM', 'NX', 'OK', 'AC/DC', 'ABC', 'YMCA', 'DNA', 'SOS', 'DVD', 'FM', 'AM', 'VIP', 'UTI', 'TNT', 'BTS', 'EXO', 'NCT']);
const SEM_VOGAL = /^(?!(?:JR|SR|DR|MR|MS|MRS|ST|SRS|PT|VS|FT|PM|MY|BY|MC|DJ|TH|ND|RD|NG)$)[BCDFGHJKLMNPQRSTVWXZ]{2,4}$/i; // KLB, BTS, RBD
const capital = w => { let i = 0; while (i < w.length && !letra(w[i])) i++; return /\d/.test(w.slice(0, i)) ? w : w.slice(0, i) + w.charAt(i).toUpperCase() + w.slice(i + 1); };
// "estou apaixonado" / "ESTOU APAIXONADO" → "Estou Apaixonado", como no catálogo original; "McCartney" e "iPhone" ficam como estão
function capitaliza(t) {
  const L = [...t].filter(letra), nl = L.length, mai = L.filter(c => c === c.toUpperCase() && c !== c.toLowerCase()).length;
  const gritado = nl >= 4 && (mai === nl || nl >= 6 && mai / nl >= 0.7);
  let x = t.split(/([\s\/+(\[-]+)/).map((w, i) => {
    if (i % 2 || !w) return w;
    const nu = w.replace(/[^A-Za-z0-9]/g, '');
    if ((gritado || nu.length >= 4 && nu.length === w.replace(/[.,:;!?)\]]+$/, '').length && !temMinuscula(w)) && !(SEM_VOGAL.test(nu) && w === w.toUpperCase()) && !SIGLA.has(nu) && !(ROMANO.test(nu)) && !/\d/.test(w) && !/^(?:.\.){2,}.?$/.test(w)) w = w.toLowerCase().replace(/^([dlo])'(.)/, (m, a, b) => a.toUpperCase() + "'" + b.toUpperCase());
    return /^(?:i[A-Z][a-z]|[$@!])/.test(w) ? w : capital(w);
  }).join('');
  return x.replace(/([A-Za-zÀ-ÿ])'(T|S|M|D|Ll|Re|Ve|LL|RE|VE)(?![A-Za-zÀ-ÿ'])/g, (m, a, b) => a + "'" + b.toLowerCase())
    .replace(/\b(\d+)(Th|St|Nd|Rd|TH|ST|ND|RD)\b/g, (m, a, b) => a + b.toLowerCase()).replace(/\bMC\b/g, 'Mc').replace(/\bDJ\b/g, 'Dj');
}
const ARTIGO = 'the|los|las|el|os|as|o|a';
const artigoNaFrente = t => t.replace(new RegExp('^([^,()]+), (' + ARTIGO + ')$', 'i'), '$2 $1').replace(new RegExp('^([^()]+) \\((' + ARTIGO + '|a turma do|a nova turma do)\\)$', 'i'), '$2 $1');

/* ---------- artista + música ---------- */
// etiquetas que os canais põem no lugar do artista
const ETIQUETA = /^(?:tracks?|shorts?(?: n\.? ?\d+)?|c\/|completo\b.*|musicas?|m[uú]sica c\/.*|(?:m[uú]sica )?\+ ?(?:backings?|segunda voz).*|acoustic|artista não informado)$/i;
function padrao(artista, musica) { // passa de novo até não mudar mais nada
  let r = umaVez(artista, musica); for (let i = 0; i < 3; i++) { const n = umaVez(r.artist, r.title); if (n.artist === r.artist && n.title === r.title) break; r = n; }
  return r;
}
function umaVez(artista, musica) {
  let a = String(artista || '').trim(), t = String(musica || '').trim(), m; const fim = [];
  if ((m = /^(.*?)[\s,]*\bRomanized\b\s*(.*)$/i.exec(a))) { a = m[1]; fim.push((m[2] ? limpa(m[2]) + ', ' : '') + 'Romanized'); }
  if ((m = /^(.+?) \+(\d{1,2})$/.exec(a))) { a = m[1]; fim.push('+' + m[2]); }
  if ((m = /^ritmo\b\s*:?\s*(?!d[aeo]s?\b)(.*)$/i.exec(a))) { if (m[1]) fim.push('Ritmo ' + capitaliza(limpa(m[1]))); a = SEM_ARTISTA; }
  else if (ETIQUETA.test(a.trim())) a = SEM_ARTISTA;
  if ((m = /^Romanized\b\s*(.+)$/i.exec(t))) { t = m[1]; if (!fim.includes('Romanized')) fim.push('Romanized'); }
  if ((m = /^(.*\S)\s*=\s*com backing[- ]?vocal\s*$/i.exec(t))) { t = m[1]; fim.push('Com Backing Vocal'); }
  t = t.replace(/\s+on screen$/i, '').replace(/([^\s+])\s*\+\s*(?=[^\s+\d)])/g, '$1 + ');
  if (/^shorts?$/i.test(String(artista).trim())) t = t.replace(/\s+shorts$/i, '');
  a = capitaliza(artigoNaFrente(limpa(a).replace(/^@(?=\S)/, ''))); t = capitaliza(artigoNaFrente(limpa(t)));
  for (const f of fim) if (!t.toLowerCase().includes('(' + f.toLowerCase() + ')')) t += ` (${f})`;
  return { artist: a, title: t };
}
const generico = a => /^(artista nao informado|samba oke|varios artistas|various artists?|various)$/.test(chave(a).replace(/&/g, 'e'));

/* Nome oficial de cada artista e conserto de artista/música trocados, a partir do catálogo inteiro.
   songs: [{ code, artist, title }] já passados por padrao(). O catálogo original (5 dígitos) pesa mais na grafia. */
const CERTOS = { 'victor & leo': 'Victor E Leo' };
function indice(songs) {
  const nomes = new Map(), of = new Map(), c6 = new Map(), pares = new Set(), titulos = new Map();
  const mais = (m, k, n = 1) => m.set(k, (m.get(k) || 0) + n);
  for (const s of songs) { const k = chaveArtista(s.artist), kt = chave(s.title), o = s.code.length === 5; if (!k) continue;
    let n = nomes.get(k); if (!n) nomes.set(k, n = { o: new Map(), s: new Map() });
    mais(o ? n.o : n.s, s.artist); mais(o ? of : c6, k); mais(titulos, kt); if (o) pares.add(k + '|' + kt); }
  const nome = new Map();
  for (const [k, n] of nomes) {
    const pega = m => { let b = '', v = -1; for (const [x, q] of m) if (q > v) { b = x; v = q; } return b; };
    const base = pega(n.o), e = / E /.test(base) && !/\bthe\b/i.test(base), soma = new Map();
    for (const [x, q] of n.o) mais(soma, x, q * 5);
    for (const [x, q] of n.s) mais(soma, e ? x.replace(/ (?:&|And) /g, ' E ') : x, q);
    let b = pega(soma);
    // a forma com acento ganha quando também é comum: Fábio Jr., Marília Mendonça
    if (b.toLowerCase() === semAcento(b)) for (const [x, q] of soma) if (q >= soma.get(b) * 0.25 && x.toLowerCase() !== semAcento(x)) { b = x; break; }
    // a grafia do próprio artista ganha: OneRepublic, McFly, R.E.M., KLB
    for (const [x, q] of n.s) if (q >= 3 && x !== b && x.toLowerCase() === b.toLowerCase() && /[a-z][A-Z]/.test(x)) { b = x; break; }
    for (const x of soma.keys()) if (/^(?:[A-Z]\.){2,}/.test(x) && !/^(?:[A-Z]\.){2,}/.test(b)) { b = x; break; }
    if (SEM_VOGAL.test(b)) b = b.toUpperCase();
    nome.set(k, CERTOS[k] || b);
  }
  const qtd = k => (of.get(k) || 0) * 3 + (c6.get(k) || 0);
  // o que a música sozinha diz: 1 = artista e música trocados, -1 = certo, 0 = não dá para saber; 2 = trocado com certeza
  function sinal(a, t) {
    const ka = chaveArtista(a), kt = chaveArtista(t); if (!ka || !kt || ka === kt || generico(a)) return 0;
    if (pares.has(ka + '|' + chave(t))) return -1;
    if (pares.has(kt + '|' + chave(a))) return 2;
    const na = qtd(ka), nt = qtd(kt);
    if (na >= 6 && nt < 3) return -1;
    if (nt >= 6 && na <= Math.max(2, nt / 10)) return titulos.has(chave(a)) && !titulos.has(chave(t)) ? 2 : 1;
    return 0;
  }
  return { nome, qtd, sinal, ajusta(s, vizinhos) { // vizinhos: true quando as músicas do mesmo canal também estão trocadas
    let { artist: a, title: t } = s;
    if (s.code.length === 6) { if (/^samba oke$/.test(chave(a))) { t = [a, a = t][0] && 'Samba-Okê'; } else { const n = sinal(a, t); if (n === 2 || n === 1 && vizinhos) [a, t] = [t, a]; } }
    if (t !== s.title) ({ artist: a, title: t } = padrao(a, t));
    return { artist: nome.get(chaveArtista(a)) || a, title: t };
  } };
}
module.exports = { SEM_ARTISTA, chave, mesmasPalavras, chaveArtista, chaveDup, limpa, capitaliza, padrao, generico, indice, semAcento };
