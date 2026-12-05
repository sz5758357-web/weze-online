const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const N = 50;            // rozmiar areny (N x N pól)
const TICK = 110;        // ms na ruch
const MAX_FOOD = 90;
const MIN_SNAKES = 5;    // gdy mało graczy, arenę uzupełniają boty
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const BOT_NAMES = ['Kuba', 'Ola', 'Marek', 'Zuza', 'Bartek', 'Ania', 'Piotrek', 'Kasia'];

const server = http.createServer((req, res) => {
  fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
    res.writeHead(err ? 500 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(err ? 'Błąd serwera' : data);
  });
});
const wss = new WebSocketServer({ server });

let nextId = 1;
const snakes = new Map();
let food = [];

// Ranking zapisywany w ranking.json (na darmowym Render plik znika po restarcie serwera)
const RANK_FILE = path.join(__dirname, 'ranking.json');
let rank = { day: '', all: {}, today: {} };
try { rank = JSON.parse(fs.readFileSync(RANK_FILE, 'utf8')); } catch (e) {}
const dayStr = () => new Date().toISOString().slice(0, 10);
function rollDay() { if (rank.day !== dayStr()) { rank.day = dayStr(); rank.today = {}; } }
function bump(map, name, score) {
  const k = 'k:' + name.toLowerCase();
  if (!map[k] || map[k].s < score) { map[k] = { n: name, s: score }; return true; }
  return false;
}
function prune(map) {
  const e = Object.entries(map);
  if (e.length < 300) return map;
  return Object.fromEntries(e.sort((a, b) => b[1].s - a[1].s).slice(0, 100));
}
const topList = map => Object.values(map).sort((a, b) => b.s - a.s).slice(0, 10).map(r => [r.n, r.s]);
function rankMsg() { rollDay(); return JSON.stringify({ t: 'rank', all: topList(rank.all), today: topList(rank.today) }); }
let saveTimer = null;
function record(name, score) {
  if (score < 5) return;
  rollDay();
  const a = bump(rank.all, name, score), t = bump(rank.today, name, score);
  if (!a && !t) return;
  rank.all = prune(rank.all); rank.today = prune(rank.today);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(RANK_FILE, JSON.stringify(rank), () => {}), 2000);
  const m = rankMsg();
  for (const c of wss.clients) if (c.readyState === 1) c.send(m);
}

const key = (x, y) => x * 1000 + y;
const occupied = () => {
  const s = new Set();
  for (const sn of snakes.values()) for (const c of sn.body) s.add(key(c[0], c[1]));
  return s;
};

function spawn(name, ws, bot) {
  const occ = occupied();
  const id = nextId++;
  let body, d;
  for (let t = 0; t < 50; t++) {
    const x = 8 + Math.floor(Math.random() * (N - 16));
    const y = 8 + Math.floor(Math.random() * (N - 16));
    d = DIRS[Math.floor(Math.random() * 4)];
    body = [[x, y], [x - d[0], y - d[1]], [x - 2 * d[0], y - 2 * d[1]]];
    if (!body.some(c => occ.has(key(c[0], c[1])))) break;
  }
  const s = {
    id, name, bot, ws, body, dir: d, q: [], grow: 0, score: 0,
    color: `hsl(${(id * 47) % 360} 80% 55%)`
  };
  snakes.set(id, s);
  return s;
}

function setDir(s, x, y) {
  const last = s.q.length ? s.q[s.q.length - 1] : s.dir;
  if (last[0] === -x && last[1] === -y) return;
  if (last[0] === x && last[1] === y) return;
  if (s.q.length < 2) s.q.push([x, y]);
}

function kill(s) {
  for (let i = 0; i < s.body.length; i += 2) {
    const c = s.body[i];
    if (c[0] >= 0 && c[1] >= 0 && c[0] < N && c[1] < N && food.length < 400) food.push([c[0], c[1]]);
  }
  snakes.delete(s.id);
  if (!s.bot) record(s.name, s.body.length);
  if (s.ws) {
    s.ws.snake = null;
    if (s.ws.readyState === 1) s.ws.send(JSON.stringify({ t: 'dead', score: s.body.length }));
  }
}

function think(s, occ) {
  const h = s.body[0];
  const opts = DIRS.filter(d => !(d[0] === -s.dir[0] && d[1] === -s.dir[1])).filter(d => {
    const x = h[0] + d[0], y = h[1] + d[1];
    return x >= 0 && y >= 0 && x < N && y < N && !occ.has(key(x, y));
  });
  if (!opts.length) return;
  let target = null, best = 1e9;
  for (const f of food) {
    const dist = Math.abs(f[0] - h[0]) + Math.abs(f[1] - h[1]);
    if (dist < best) { best = dist; target = f; }
  }
  if (target) {
    opts.sort((a, b) =>
      (Math.abs(target[0] - h[0] - a[0]) + Math.abs(target[1] - h[1] - a[1])) -
      (Math.abs(target[0] - h[0] - b[0]) + Math.abs(target[1] - h[1] - b[1])));
  }
  const pick = Math.random() < 0.05 ? opts[Math.floor(Math.random() * opts.length)] : opts[0];
  s.q = [pick];
}

function rebalanceBots() {
  const all = [...snakes.values()];
  const humans = all.filter(s => !s.bot).length;
  const need = Math.max(0, MIN_SNAKES - humans);
  const bots = all.filter(s => s.bot);
  while (bots.length < need) {
    bots.push(spawn(BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)], null, true));
  }
  while (bots.length > need) snakes.delete(bots.pop().id);
}

function tick() {
  rebalanceBots();
  const occ = occupied();
  const list = [...snakes.values()];

  for (const s of list) {
    if (s.bot) think(s, occ);
    if (s.q.length) s.dir = s.q.shift();
    const h = [s.body[0][0] + s.dir[0], s.body[0][1] + s.dir[1]];
    s.body.unshift(h);
    const fi = food.findIndex(f => f[0] === h[0] && f[1] === h[1]);
    if (fi >= 0) { food.splice(fi, 1); s.grow += 1; s.score += 1; }
    if (s.grow > 0) s.grow--; else s.body.pop();
  }

  const dead = new Set();
  for (const s of list) {
    const h = s.body[0];
    if (h[0] < 0 || h[1] < 0 || h[0] >= N || h[1] >= N) { dead.add(s); continue; }
    for (const o of list) {
      for (let i = (o === s ? 1 : 0); i < o.body.length; i++) {
        if (o.body[i][0] === h[0] && o.body[i][1] === h[1]) { dead.add(s); break; }
      }
      if (dead.has(s)) break;
    }
  }
  for (const s of dead) kill(s);

  while (food.length < MAX_FOOD) {
    food.push([Math.floor(Math.random() * N), Math.floor(Math.random() * N)]);
  }

  const top = [...snakes.values()].sort((a, b) => b.body.length - a.body.length).slice(0, 5)
    .map(s => [s.id, s.name, s.body.length]);
  const msg = JSON.stringify({
    t: 's',
    humans: [...snakes.values()].filter(s => !s.bot).length,
    snakes: [...snakes.values()].map(s => ({ id: s.id, name: s.name, color: s.color, body: s.body })),
    food, top
  });
  for (const c of wss.clients) if (c.readyState === 1) c.send(msg);
}

wss.on('connection', ws => {
  ws.snake = null;
  ws.send(rankMsg());
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'join' && !ws.snake) {
      const name = String(m.name || 'Gracz').replace(/[<>&]/g, '').trim().slice(0, 14) || 'Gracz';
      ws.snake = spawn(name, ws, false);
      ws.send(JSON.stringify({ t: 'joined', id: ws.snake.id, n: N }));
    } else if (m.t === 'dir' && ws.snake) {
      const x = Math.sign(+m.x | 0), y = Math.sign(+m.y | 0);
      if (Math.abs(x) + Math.abs(y) === 1) setDir(ws.snake, x, y);
    }
  });
  ws.on('close', () => {
    if (ws.snake) {
      if (!ws.snake.bot) record(ws.snake.name, ws.snake.body.length);
      snakes.delete(ws.snake.id);
    }
  });
});

setInterval(tick, TICK);
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log('Serwer działa na porcie ' + PORT));
