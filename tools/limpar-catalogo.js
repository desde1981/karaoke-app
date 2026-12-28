#!/usr/bin/env node
'use strict';
/* Limpeza geral do catálogo: padroniza os nomes e junta as músicas repetidas de 6 dígitos.
     node tools/limpar-catalogo.js [--gravar] [--detalhes arquivo.json]
   - musicas.ini (5 dígitos): só a grafia; nenhum código sai, porque o número é o nome do vídeo na pasta.
   - canais.cat (6 dígitos): grafia, artista/música trocados e repetidas. A repetida sai da lista, o vídeo dela vira
     versão da música que ficou e juntas.json guarda "código antigo → código que ficou e os vídeos que foram junto".
   Só junta quando artista e música são iguais, fora acento, maiúscula e pontuação. Pode rodar de novo quando quiser. */
const fs = require('fs'), path = require('path');
const P = require('../catalogo/padrao.js');
const D = path.join(__dirname, '..', 'catalogo') + path.sep, GRAVAR = process.argv.includes('--gravar'), MAX = 5;
const ler = f => fs.readFileSync(D + f, 'utf8');
const lerJ = f => { try { return JSON.parse(ler(f)); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; } };
function blocos(txt) {
  const l = []; let c = null;
  for (const raw of txt.split(/\r?\n/)) { const h = /^\[(\d{5,6})\]$/.exec(raw.trim()); if (h) { l.push(c = { code: h[1], artist: '', title: '', id: '' }); continue; }
    const e = raw.indexOf('='); if (!c || e < 0) continue; const k = raw.slice(0, e).trim().toLowerCase(), v = raw.slice(e + 1).trim();
    if (k === 'artista') c.artist = v; else if (k === 'musica') c.title = v; else if (k === 'youtube') c.id = v; }
  return l;
}
const iniTxt = ler('musicas.ini'), catTxt = ler('canais.cat'), yt = lerJ('youtube.json'), juntas = lerJ('juntas.json');
const cinco = blocos(iniTxt), seis = blocos(catTxt).sort((a, b) => a.code < b.code ? -1 : 1), todas = [...cinco, ...seis];
const fora = [...new Set([...catTxt.matchAll(/^;\s*fora=(.*)$/gm)].flatMap(m => m[1].trim().split(',').filter(Boolean)))];
const proximo = Math.max(+(/^;\s*proximo=(\d+)/m.exec(catTxt) || [])[1] || 100001, 1 + Math.max(...seis.map(s => +s.code)));

for (const s of todas) { s.a0 = s.artist; s.t0 = s.title; Object.assign(s, P.padrao(s.artist, s.title)); }
let I = P.indice(todas);
// "Sinatra, Frank": vale para o canal inteiro que escreve assim; fora dele, só se nenhum dos dois lados for artista conhecido
const NOMES_COM_VIRGULA = /^(earth, wind|blood, sweat|crosby, stills|emerson, lake|peter, paul|phillips, craig|hamilton, joe frank|dino, desi|me, myself)/i;
const virg = s => /^[^,]+, [^,]+$/.test(s.artist), vi = seis.map(virg);
seis.forEach((s, i) => {
  if (!vi[i] || NOMES_COM_VIRGULA.test(s.artist)) return;
  const viz = vi.slice(Math.max(0, i - 25), i + 26), bloco = viz.filter(Boolean).length / viz.length > 0.6;
  const m = /^([^,]+), ([^,&]+?)( & .+)?$/.exec(s.artist); if (!m) return;
  const direto = m[2] + ' ' + m[1], q = I.qtd(P.chaveArtista(direto));
  if (bloco || !m[3] && q > 0 && !I.qtd(P.chaveArtista(m[1])) && !I.qtd(P.chaveArtista(m[2]))) s.artist = direto + (m[3] || '');
});
for (const s of cinco) { const m = /^([^,]+), ([^,&]+)$/.exec(s.artist); if (m && !NOMES_COM_VIRGULA.test(s.artist) && I.qtd(P.chaveArtista(m[2] + ' ' + m[1])) > 0 && !I.qtd(P.chaveArtista(m[2]))) s.artist = m[2] + ' ' + m[1]; }
I = P.indice(todas);
// artista e música trocados: os códigos vizinhos vieram do mesmo canal e costumam ter o mesmo defeito
const sinais = seis.map(s => I.sinal(s.artist, s.title));
seis.forEach((s, i) => { let sim = 0, nao = 0; for (let j = Math.max(0, i - 30); j < Math.min(seis.length, i + 31); j++) if (j !== i) { if (sinais[j] > 0) sim++; else if (sinais[j] < 0) nao++; }
  const r = I.ajusta(s, sim >= 4 && sim > nao * 2); s.trocou = P.chave(r.title) !== P.chave(s.title); Object.assign(s, r); });
for (const s of cinco) Object.assign(s, I.ajusta(s));
I = P.indice(todas); for (const s of todas) s.artist = I.nome.get(P.chaveArtista(s.artist)) || s.artist;

// repetidas
const chaveDe = s => { const a = P.chaveDup(s.artist), t = P.chave(s.title); return a && t && !P.generico(s.artist) && t !== 'samba oke' ? a + '|' + t : ''; };
const grupos = new Map(); for (const s of todas) { const k = chaveDe(s); if (!k) continue; const g = grupos.get(k); if (g) g.push(s); else grupos.set(k, [s]); }
const novoYt = { ...yt }, some = new Set(), ganhou = [], uniao = []; let cortados = 0;
const ids = c => String(novoYt[c] || '').split(',').filter(Boolean);
for (const g of grupos.values()) {
  const of = g.filter(s => s.code.length === 5), s6 = g.filter(s => s.code.length === 6); if (!s6.length || of.length + s6.length < 2) continue;
  const ficam = of.length ? of : [s6[0]], saem = of.length ? s6 : s6.slice(1); if (!saem.length) continue;
  const extra = [...new Set(saem.flatMap(s => [s.id, ...ids(s.code)]))];
  for (const f of ficam) { const antes = ids(f.code); if (f.id && !antes.includes(f.id)) antes.unshift(f.id); const tudo = [...new Set([...antes, ...extra])];
    if (!antes.length) ganhou.push(f.code); cortados += Math.max(0, tudo.length - MAX); novoYt[f.code] = tudo.slice(0, Math.max(MAX, antes.length)).join(','); }
  for (const s of saem) { some.add(s.code); fora.push(s.id); }
  for (const s of saem) { const v = [...new Set([s.id, ...ids(s.code)])]; juntas[s.code] = [ficam[0].code, ...v].join(','); delete novoYt[s.code]; }
  uniao.push({ fica: ficam.map(s => s.code), sai: saem.map(s => `${s.code} ${s.a0} | ${s.t0}`), artist: ficam[0].artist, title: ficam[0].title });
}
// corrente: 180000 → 150000 → 01234 vira 180000 → 01234
for (const c of Object.keys(juntas)) { let [k, ...v] = juntas[c].split(','), n = 0; while (juntas[k] && n++ < 9) k = juntas[k].split(',')[0]; juntas[c] = [k, ...v].join(','); }
for (const c of Object.keys(novoYt)) if (juntas[c]) delete novoYt[c];

const restam = seis.filter(s => !some.has(s.code)), foraIds = new Set(fora), vivos = new Set(restam.map(s => s.id));
const foraFinal = [...foraIds].filter(id => !vivos.has(id));
const mud = l => l.filter(s => s.artist !== s.a0 || s.title !== s.t0).length;
const rel = { musicas5: cinco.length, grafia5: mud(cinco), musicas6: seis.length, grafia6: mud(seis), trocados: seis.filter(s => s.trocou).length, repetidas: some.size, comOficial: uniao.filter(u => u.fica[0].length === 5).reduce((n, u) => n + u.sai.length, 0),
  ficam6: restam.length, oficiaisQueGanharamVideo: ganhou.length, videosAlemDoLimite: cortados, artistasAntes: new Set(todas.map(s => s.a0)).size, artistasDepois: new Set([...cinco, ...restam].map(s => s.artist)).size, juntas: Object.keys(juntas).length };
console.log(rel);
const det = process.argv.indexOf('--detalhes'); if (det > 0) fs.writeFileSync(process.argv[det + 1], JSON.stringify({ rel, uniao, nomes: todas.map(s => [s.code, s.a0, s.t0, s.artist, s.title, s.trocou ? 1 : 0]) }));
if (GRAVAR) {
  const porCod = new Map(cinco.map(s => [s.code, s])); let c = null;
  // troca só as linhas de artista e música, sem mexer no resto do arquivo
  fs.writeFileSync(D + 'musicas.ini', iniTxt.split('\r\n').map(l => { const h = /^\[(\d{5})\]$/.exec(l.trim()); if (h) { c = porCod.get(h[1]); return l; } return c && /^Artista=/i.test(l) ? 'Artista=' + c.artist : c && /^Musica=/i.test(l) ? 'Musica=' + c.title : l; }).join('\r\n'));
  let t = '\uFEFF; Músicas karaokê dos canais do YouTube que não estavam no catálogo (códigos de 6 dígitos)\r\n; proximo=' + proximo + '\r\n';
  for (let i = 0; i < foraFinal.length; i += 40) t += '; fora=' + foraFinal.slice(i, i + 40).join(',') + '\r\n';
  for (const s of restam) t += `[${s.code}]\r\nArtista=${s.artist}\r\nMusica=${s.title}\r\nYoutube=${s.id}\r\n`;
  fs.writeFileSync(D + 'canais.cat', t);
  const ord = o => { const r = {}; for (const k of Object.keys(o).sort()) r[k] = o[k]; return JSON.stringify(r).replace(/","/g, '",\n"'); };
  fs.writeFileSync(D + 'youtube.json', ord(novoYt)); fs.writeFileSync(D + 'juntas.json', ord(juntas));
}
