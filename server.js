// Servidor do Truker. Não usa nenhuma biblioteca externa: basta "node server.js".
// O servidor é o dealer: embaralha, distribui, confere as jogadas e só manda a cada pessoa as próprias cartas.
// Variáveis de ambiente: PORT, PAINEL_CHAVE (senha do painel), DADOS (arquivo das estatísticas).
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORTA = process.env.PORT || 3000, CHAVE = process.env.PAINEL_CHAVE || '', ARQ = process.env.DADOS || path.join(__dirname, 'dados.json');
const VEL = Number(process.env.TESTE_VELOCIDADE) || 1; // só para testes automáticos
const pagina = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

// ----- Motor: o mesmo código da página, com sorteio criptográfico -----
let poco = Buffer.alloc(0), pos = 0;
const sorteio = () => { if (pos + 4 > poco.length) { poco = crypto.randomBytes(65536); pos = 0; } const x = poco.readUInt32LE(pos); pos += 4; return x / 4294967296; };
const Mat = Object.create(Math, { random: { value: sorteio } });
const codigo = pagina.match(/<script id="engine">([\s\S]*?)<\/script>/)[1];
const E = new Function('Math', codigo + ';return{newGame,startHand,endTrick,ai,actBet,actBid,actPlay,banned,shuf,NM,P4}')(Mat);
const { P4, NM } = E;

// ----- Estatísticas anônimas -----
let est = { dias: {}, jog: {} };
try { est = JSON.parse(fs.readFileSync(ARQ, 'utf8')); } catch {}
let sujo = false;
const hoje = () => new Date().toLocaleDateString('sv', { timeZone: 'America/Sao_Paulo' });
const dia = () => est.dias[hoje()] ||= { ativos: 0, novos: 0, sozinho: 0, online: 0 };
const grava = () => { if (!sujo) return; sujo = false; try { fs.writeFileSync(ARQ + '.tmp', JSON.stringify(est)); fs.renameSync(ARQ + '.tmp', ARQ); } catch (e) { console.error('Não consegui gravar as estatísticas:', e.message); } };
const resumo = s => crypto.createHash('sha256').update(s).digest('base64url').slice(0, 16);
function visita(tk) {
  const k = resumo(tk), h = hoje(); let j = est.jog[k];
  if (!j) { if (Object.keys(est.jog).length >= 100000) return; j = est.jog[k] = { p: h, u: '', d: 0 }; dia().novos++; }
  if (j.u !== h) { j.u = h; j.d++; dia().ativos++; sujo = true; }
}
const conta = c => { dia()[c]++; sujo = true; };
setInterval(grava, 60000).unref();

// ----- Pessoas e salas -----
const gente = new Map(), salas = new Map(); // gente: token -> {tk, nome, conexoes, sala}
const pessoa = tk => { let p = gente.get(tk); if (!p) gente.set(tk, p = { tk, nome: 'Jogador', cx: new Set(), sala: null, t: Date.now() }); return p; };
const online = p => p.cx.size > 0;
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function novoCodigo() { let c; do c = Array.from({ length: 5 }, () => LETRAS[crypto.randomInt(LETRAS.length)]).join(''); while (salas.has(c)); return c; }
function criaSala(publica, fichas) { const s = { cod: novoCodigo(), publica, fichas, lug: [null, null, null, null], dono: null, G: null, q: 1, tm: null, fim: 0, ini: 0, t: Date.now() }; salas.set(s.cod, s); return s; }
const humanos = s => s.lug.filter(Boolean);
function senta(s, p) {
  if (p.sala === s) return true;
  let k = s.lug.findIndex((x, i) => !x && (!s.G || s.G.phase === 'over' || s.G.chips[i] + s.G.bet[i] > 0));
  if (k < 0) return false;
  sai(p); s.lug[k] = p; p.sala = s; s.dono ||= p; return true;
}
function sai(p) {
  const s = p.sala; if (!s) return; p.sala = null;
  s.lug = s.lug.map(x => x === p ? null : x); if (s.dono === p) s.dono = humanos(s).find(online) || humanos(s)[0] || null;
  if (!humanos(s).length) fecha(s); else muda(s);
}
function fecha(s) { clearTimeout(s.tm); clearTimeout(s.tIni); salas.delete(s.cod); for (const p of humanos(s)) { p.sala = null; manda(p); } }

function comeca(s) {
  clearTimeout(s.tIni); s.ini = 0; if (s.G && s.G.phase !== 'over') return;
  s.G = E.newGame(0, 0, E.shuf([...Array(15).keys()].map(x => x + 1)).slice(0, 4), s.fichas); s.G.net = true; s.q++; conta('online'); muda(s);
}
// ----- O que cada pessoa pode ver -----
function vista(s, k) {
  const { h, seen, pos: _p, ...P } = s.G, g = a => P4.map(i => a[(i + k) % 4]), x = j => j >= 0 ? (j - k + 4) % 4 : -1, V = { ...P };
  for (const f of ['chips', 'start', 'bet', 'fold', 'acted', 'bid', 'won', 'say', 'ids']) V[f] = g(P[f]);
  for (const f of ['dealer', 'sb', 'bb', 'turn', 'lead', 'tw']) V[f] = x(P[f] ?? -1);
  V.names = g(s.lug.map((p, i) => p ? p.nome : NM[P.ids[i]])); V.names[0] = 'Você'; V.off = g(s.lug.map(p => !!p && !online(p)));
  V.trick = P.trick.map(([p, c]) => [x(p), c]); V.res = P.res && { ...P.res, delta: g(P.res.delta) }; V.h = [h[k], [], [], []]; V.q = s.q; return V;
}
function estado(p, erro) {
  const s = p.sala; if (!s) return { sala: null, erro };
  return { erro, sala: { cod: s.cod, publica: s.publica, dono: s.dono?.nome || '', host: s.dono === p, lug: s.lug.map(x => x ? x.nome : null), ini: s.ini ? Math.max(0, Math.ceil((s.ini - Date.now()) / 1000)) : 0, seg: s.fim ? Math.max(0, Math.ceil((s.fim - Date.now()) / 1000)) : 0 }, S: s.G ? vista(s, s.lug.indexOf(p)) : null };
}
function manda(p, erro) { const t = 'data: ' + JSON.stringify(estado(p, erro)) + '\n\n'; for (const r of p.cx) r.write(t); }
function muda(s) { s.t = Date.now(); agenda(s); for (const p of humanos(s)) manda(p); }
// ----- Relógio da mesa -----
function agenda(s) {
  clearTimeout(s.tm); s.fim = 0; const G = s.G;
  if (!G || G.phase === 'over' || !humanos(s).some(online)) return; // mesa sem ninguém fica parada
  const em = (ms, f) => s.tm = setTimeout(() => { try { f(); s.q++; muda(s); } catch (e) { console.error('Erro na mesa', s.cod, e); fecha(s); } }, ms / VEL);
  if (G.phase === 'trick') return em(1700, () => E.endTrick(G));
  if (G.phase === 'end') return em(9000, () => E.startHand(G));
  const i = G.turn, p = s.lug[i];
  if (!p) return em(900, () => E.ai(G, nBot(G)));
  if (!online(p)) return em(6000, () => E.ai(G, nBot(G)));
  const ms = s.publica ? 30000 : 60000; if (s.fq !== s.q) { s.fq = s.q; s.fAt = Date.now() + ms; } // reconectar não zera o relógio
  s.fim = s.fAt; em(Math.max(500, (s.fAt - Date.now())), () => G.phase === 'bet' ? E.actBet(G, i, G.bet[i] < G.cur ? -1 : G.cur) : E.ai(G, nBot(G)));
}
const nBot = G => Math.min(120, Math.max(40, Math.round(360 / G.n)));
// ----- Jogada: só vale a de quem está na vez, dentro das regras -----
function joga(p, m) {
  const s = p.sala, G = s?.G; if (!G || m.q !== s.q || s.lug.indexOf(p) !== G.turn || G.phase !== m.k || !Number.isInteger(m.v)) return manda(p);
  const i = G.turn; let v = m.v;
  if (m.k === 'bet') {
    const max = G.bet[i] + G.chips[i];
    if (v < 0) { if (G.bet[i] >= G.cur) return manda(p); v = -1; }
    else { v = Math.min(v, max); if (v < Math.min(G.cur, max) || (v > G.cur && v < G.cur + G.minR && v < max)) return manda(p); }
    E.actBet(G, i, v);
  } else if (m.k === 'bid') { if (v < 0 || v > G.n || v === E.banned(G, i)) return manda(p); E.actBid(G, i, v); }
  else if (m.k === 'play') { if (!G.h[i].includes(v)) return manda(p); E.actPlay(G, i, v); }
  else return manda(p);
  s.q++; muda(s);
}
const limpa = x => (typeof x === 'string' ? x.replace(/[<>&"'`\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 12) : '') || 'Jogador';
function acao(p, m) {
  if (m.nome !== undefined && !p.sala) p.nome = limpa(m.nome);
  switch (m.t) {
    case 'oi': return visita(p.tk);
    case 'solo': return conta('sozinho');
    case 'criar': { if (salas.size >= 1000) return manda(p, 'O site está cheio agora. Tente daqui a pouco.'); sai(p); const s = criaSala(false, m.fichas === 1000 ? 1000 : 100); senta(s, p); return muda(s); }
    case 'entrar': { const s = salas.get(String(m.cod || '').toUpperCase().slice(0, 8)); if (!s) return manda(p, 'Essa sala não existe mais.'); if (!senta(s, p)) return manda(p, 'Essa sala está cheia.'); return muda(s); }
    case 'rapida': {
      const L = [...salas.values()].filter(s => s.publica && s !== p.sala && s.lug.includes(null));
      const s = L.find(s => !s.G) || L.find(s => s.G.phase !== 'over' && s.G.volta === 1 && s.lug.some((x, i) => !x && s.G.chips[i] > 0));
      if (s && senta(s, p)) { if (!s.G && !s.lug.includes(null)) return comeca(s); return muda(s); }
      if (salas.size >= 1000) return manda(p, 'O site está cheio agora. Tente daqui a pouco.');
      sai(p); const n = criaSala(true, 100); senta(n, p); n.ini = Date.now() + 12000 / VEL; n.tIni = setTimeout(() => comeca(n), 12000 / VEL); return muda(n);
    }
    case 'comecar': if (p.sala?.dono === p) comeca(p.sala); return;
    case 'passa': { const s = p.sala, G = s?.G; if (s?.dono === p && !s.publica && G?.phase === 'end') { E.startHand(G); s.q++; muda(s); } return; }
    case 'fichas': if (p.sala?.dono === p && !p.sala.G) p.sala.fichas = m.v === 1000 ? 1000 : 100; return;
    case 'joga': return joga(p, m);
    case 'sair': sai(p); return manda(p);
  }
}
// ----- Faxina -----
setInterval(() => {
  const t = Date.now();
  for (const s of salas.values()) { if (!humanos(s).some(online) && t - s.t > 300000) fecha(s); else if (!s.G) for (const p of humanos(s)) if (!online(p) && t - p.t > 90000) sai(p); }
  for (const [k, p] of gente) if (!online(p) && !p.sala && t - p.t > 600000) gente.delete(k);
  baldes.clear();
}, 60000).unref();
// ----- Limite de pedidos -----
const baldes = new Map();
const cheio = (k, max) => { const n = (baldes.get(k) || 0) + 1; baldes.set(k, n); return n > max; };
const ipDe = r => String(r.headers['x-forwarded-for'] || r.socket.remoteAddress || '').split(',')[0].trim();
const TK = /^[A-Za-z0-9_-]{20,64}$/;

const SEG = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" };
const resp = (r, c, tipo, txt) => { r.writeHead(c, { ...SEG, 'Content-Type': tipo + '; charset=utf-8', 'Cache-Control': 'no-store' }); r.end(txt); };
const corpo = q => new Promise((ok, nao) => { let b = ''; q.setEncoding('utf8'); q.on('data', d => { b += d; if (b.length > 2000) { nao(new Error('grande')); q.destroy(); } }); q.on('end', () => ok(b)); q.on('error', nao); });

const srv = http.createServer(async (q, r) => {
  try {
    const u = new URL(q.url, 'http://x'), ip = ipDe(q);
    if (q.method === 'GET' && u.pathname === '/') return resp(r, 200, 'text/html', pagina);
    if (q.method === 'GET' && u.pathname === '/saude') return resp(r, 200, 'text/plain', 'ok');
    if (q.method === 'GET' && u.pathname === '/api/eventos') {
      const tk = u.searchParams.get('s') || ''; if (!TK.test(tk) || cheio('e' + ip, 600) || (gente.size > 20000 && !gente.has(tk))) return resp(r, 429, 'text/plain', 'Espere um pouco.');
      const p = pessoa(tk); if (p.cx.size >= 4) return resp(r, 429, 'text/plain', 'Muitas abas abertas.');
      r.writeHead(200, { ...SEG, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }); r.write('retry: 2000\n\n');
      const antes = online(p); p.cx.add(r); p.t = Date.now(); if (p.sala && !antes) muda(p.sala); else manda(p);
      const bat = setInterval(() => r.write(': oi\n\n'), 25000);
      r.on('close', () => { clearInterval(bat); p.cx.delete(r); p.t = Date.now(); if (!online(p) && p.sala) muda(p.sala); }); return;
    }
    if (q.method === 'POST' && u.pathname === '/api/acao') {
      const o = q.headers.origin; if (o && new URL(o).host !== q.headers.host) return resp(r, 403, 'text/plain', 'Origem errada.');
      const m = JSON.parse(await corpo(q)); if (!m || !TK.test(m.s || '')) return resp(r, 400, 'text/plain', 'Pedido inválido.');
      if (cheio('t' + m.s, 240) || cheio('i' + ip, 6000) || (gente.size > 20000 && !gente.has(m.s))) return resp(r, 429, 'text/plain', 'Devagar.');
      const p = pessoa(m.s); p.t = Date.now(); acao(p, m); return resp(r, 200, 'application/json', '{}');
    }
    if (u.pathname === '/painel') return painel(q, r, ip);
    resp(r, 404, 'text/plain', 'Não encontrado.');
  } catch (e) { if (!r.headersSent) resp(r, 400, 'text/plain', 'Pedido inválido.'); }
});
// ----- Painel do dono -----
const igual = (a, b) => { const h = x => crypto.createHash('sha256').update(x).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
async function painel(q, r, ip) {
  const casca = c => `<!DOCTYPE html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Painel do Truker</title><style>:root{color-scheme:light}body{margin:0;background:#ffc21a;color:#1a1233;font:700 16px/1.4 system-ui,sans-serif}main{max-width:640px;margin:auto;padding:20px 16px}h1{font-size:32px;margin:0 0 14px}.n{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:18px}.n div{background:#d62f2b;color:#fff;border-radius:14px;padding:12px}.n b{display:block;font-size:34px;line-height:1.1}table{width:100%;border-collapse:collapse;background:#fff8e4;border-radius:14px}td,th{padding:8px 5px;text-align:right;font-size:13px}td:first-child,th:first-child{text-align:left}input,button{font:inherit;min-height:48px;width:100%;box-sizing:border-box;border-radius:12px;border:2px solid #1a1233;padding:0 12px;margin-top:8px}button{background:#1b3fa3;color:#fff;border:0}</style><main><h1>Painel do Truker</h1>${c}</main></html>`;
  if (!CHAVE) return resp(r, 200, 'text/html', casca('<p>Defina a variável PAINEL_CHAVE na hospedagem para liberar o painel.</p>'));
  const form = '<form method="post"><label for="c">Senha do painel</label><input id="c" name="c" type="password" autocomplete="current-password" required><button>Entrar</button></form>';
  if (q.method !== 'POST') return resp(r, 200, 'text/html', casca(form));
  if (cheio('p' + ip, 10) || cheio('p', 60)) return resp(r, 429, 'text/html', casca('<p>Muitas tentativas. Espere um minuto.</p>'));
  if (!igual(new URLSearchParams(await corpo(q)).get('c') || '', CHAVE)) return resp(r, 403, 'text/html', casca('<p>Senha errada.</p>' + form));
  const h = hoje(), J = Object.values(est.jog), velhos = J.filter(j => j.p < h), volt = velhos.filter(j => j.d > 1).length;
  const s7 = new Date(Date.now() - 6 * 864e5).toLocaleDateString('sv', { timeZone: 'America/Sao_Paulo' }), d = dia(), on = [...gente.values()].filter(online).length;
  const lin = Object.keys(est.dias).sort().reverse().slice(0, 14).map(k => { const x = est.dias[k]; return `<tr><td>${k.slice(8)}/${k.slice(5, 7)}</td><td>${x.ativos}</td><td>${x.novos}</td><td>${x.sozinho}</td><td>${x.online}</td></tr>`; }).join('');
  resp(r, 200, 'text/html', casca(`<div class="n"><div><b>${d.ativos}</b>jogadores hoje</div><div><b>${J.filter(j => j.u >= s7).length}</b>nos últimos 7 dias</div><div><b>${velhos.length ? Math.round(volt / velhos.length * 100) + '%' : 'sem dados'}</b>voltaram em outro dia</div><div><b>${on}</b>no online agora, em ${salas.size} ${salas.size === 1 ? 'mesa' : 'mesas'}</div></div><table><tr><th>Dia</th><th>Jogadores</th><th>Novos</th><th>Partidas sozinho</th><th>Partidas online</th></tr>${lin}</table>`));
}
for (const x of ['SIGTERM', 'SIGINT']) process.on(x, () => { sujo = true; grava(); process.exit(0); });
srv.listen(PORTA, () => console.log('Truker no ar na porta ' + PORTA));
