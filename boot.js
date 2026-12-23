'use strict';
/* Partida do servidor no app Android. Se o servidor der erro, o app não fecha sozinho:
   mostra o erro na tela, com o link para baixar a versão mais nova. */
const fs = require('fs'), path = require('path'), http = require('http');
const LOG = path.join(__dirname, 'erro-ao-iniciar.txt');
process.on('uncaughtException', e => { try { fs.appendFileSync(LOG, new Date().toISOString() + ' (erro durante o uso)\n' + ((e && e.stack) || e) + '\n\n'); } catch {} });
process.on('unhandledRejection', e => { try { fs.appendFileSync(LOG, new Date().toISOString() + ' (promessa)\n' + ((e && e.stack) || e) + '\n\n'); } catch {} });
try {
  require('./server.js');
} catch (e) {
  const msg = String((e && e.stack) || e);
  try { fs.writeFileSync(LOG, new Date().toISOString() + ' (ao iniciar)\n' + msg + '\n'); } catch {}
  const esc = t => t.replace(/[<&>]/g, c => ({ '<': '&lt;', '&': '&amp;', '>': '&gt;' }[c]));
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="background:#0b0820;color:#fff;font-family:sans-serif;padding:24px;line-height:1.5">' +
    '<h2>🎤 O karaokê não conseguiu iniciar</h2><p>Esta versão teve um problema neste aparelho. Instale a versão mais nova:</p>' +
    '<p><a style="display:inline-block;padding:12px 18px;border-radius:12px;background:linear-gradient(90deg,#ff4fa3,#8b5cf6);color:#fff;text-decoration:none;font-weight:700" href="https://github.com/desde1981/karaoke-app/releases/latest/download/Karaoke-Android.apk">⬇️ Baixar o app mais novo</a></p>' +
    '<p style="opacity:.7">Se continuar, mande uma foto desta tela para quem te passou o karaokê.</p>' +
    '<pre style="white-space:pre-wrap;opacity:.6;font-size:12px">' + esc(msg) + '</pre></body>';
  http.createServer((q, r) => {
    if (q.url.startsWith('/api/state-ping')) { r.writeHead(200, { 'Content-Type': 'application/json' }); return r.end('{"karaoke":true,"error":true}'); }
    r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); r.end(html);
  }).listen(8080, '0.0.0.0');
}
