/** Small directed search for the opponent archetypes. Pushes crates, does not remember the unseen. */

export const MOVES = [
  { direction: "up", dx: 0, dy: 1 },
  { direction: "right", dx: 1, dy: 0 },
  { direction: "down", dx: 0, dy: -1 },
  { direction: "left", dx: -1, dy: 0 },
];

const BAN = {
  "→": { dx: -1, dy: 0 },
  "←": { dx: 1, dy: 0 },
  "↑": { dx: 0, dy: -1 },
  "↓": { dx: 0, dy: 1 },
};

const key = ({ x, y }) => `${x}_${y}`;

function canEnter(tiles, from, to) {
  const ban = BAN[tiles.get(key(to))];
  if (!ban) return true;
  return to.x - from.x !== ban.dx || to.y - from.y !== ban.dy;
}

export function pathTo(tiles, crates, blocked, start, goal) {
  const dist = new Map();
  const parent = new Map();
  const buckets = [[]];
  const sk = key(start);
  dist.set(sk, 0);
  buckets[0].push(start);
  const gk = key(goal);
  for (let cost = 0; cost < buckets.length; cost++) {
    const bucket = buckets[cost];
    if (!bucket) continue;
    if (dist.get(gk) != null && cost > dist.get(gk)) break;
    for (const cur of bucket) {
      if (dist.get(key(cur)) !== cost) continue;
      for (const m of MOVES) {
        const nxt = { x: cur.x + m.dx, y: cur.y + m.dy };
        const nk = key(nxt);
        if (!tiles.has(nk) || tiles.get(nk) === "0" || blocked.has(nk)) continue;
        if (!canEnter(tiles, cur, nxt)) continue;
        let step = 1;
        if (crates.has(nk)) {
          const beyond = { x: nxt.x + m.dx, y: nxt.y + m.dy };
          const bk = key(beyond);
          const bt = tiles.get(bk);
          if (!bt || !String(bt).startsWith("5") || crates.has(bk) || blocked.has(bk)) continue;
          step = 4;
        }
        const nd = cost + step;
        if (nd < (dist.get(nk) ?? Infinity)) {
          dist.set(nk, nd);
          parent.set(nk, { dir: m.direction, from: key(cur) });
          (buckets[nd] ??= []).push(nxt);
        }
      }
    }
  }
  if (sk === gk) return [];
  if (!parent.has(gk) && dist.get(gk) !== 0) return null;
  const dirs = [];
  let k = gk;
  for (let n = 0; k !== sk && n < 5000; n++) {
    const p = parent.get(k);
    if (!p) return null;
    dirs.push(p.dir);
    k = p.from;
  }
  dirs.reverse();
  return dirs;
}

export function nearest(tiles, crates, blocked, start, goals) {
  let best = null;
  let bestN = Infinity;
  for (const g of goals) {
    const dirs = pathTo(tiles, crates, blocked, start, g);
    if (!dirs) continue;
    if (dirs.length < bestN) {
      bestN = dirs.length;
      best = { goal: g, dirs };
    }
  }
  return best;
}
