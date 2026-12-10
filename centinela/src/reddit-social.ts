import { createHash } from "node:crypto";
import { db, getMeta, nowIso, readJsonFile, setMeta } from "./db.ts";
import { isMegaCap, lexiconPolarity } from "./entities.ts";
import { extractSocialTickers, pickCommentTicker } from "./ticker-filter.ts";
import { config, MARKET_TZ } from "./config.ts";
import { appSettings, blockPhrases } from "./settings.ts";
import { discardBody } from "./http.ts";
import { setPhase, stillRunning } from "./pulse.ts";
import type { TickerPace } from "./types.ts";

/**
 * Recolección social (G3): cuenta y guarda. No clasifica sarcasmo ni “inteligencia”.
 *
 * 1. Ticker en alza (emerging) — pico vs su media 7d, no vs NVDA/SPY.
 * 2. Staples — siempre en palestra; se cuentan aparte.
 * 3. Comentarios únicos vs copypasta.
 * 4. Flag barato: ok | short | deleted | automod | copypasta.
 * 5. Score Reddit + recorte del body (agente futuro).
 * 6. Cruce entre subs.
 * 7. Hilo daily (título, weekday vs weekend).
 */

export type RedditSubConfig = {
  wsb: string;
  dailyTitleIncludes: string[];
  subs: string[];
  hotPostsPerSub: number;
  commentsPerPost: number;
  commentsDaily: number;
};

export type CheapFlag = "ok" | "short" | "deleted" | "automod" | "copypasta";

export type TickerHit = {
  ticker: string;
  role: "emerging" | "staple";
  comments: number;
  variants: number;
  cheapOk: number;
  ratio7d: number | null;
  subs: string[];
};

export type CommentQuote = {
  ticker: string;
  body: string;
  score: number;
  flag: string;
  sub: string;
  created?: string;
};

export type SocialRun = {
  source: "wsb_daily" | "subs";
  comments: number;
  threadTitle: string | null;
  threadKind: "daily" | "weekend" | "unknown";
  schedule: string;
  emerging: TickerHit[];
  emergingBySub: { sub: string; tickers: TickerHit[] }[];
  staples: TickerHit[];
  tickers: TickerHit[];
  quotes: CommentQuote[];
  sentiment: {
    bull: number;
    bear: number;
    unlabeled: number;
    pct_bull: number;
    pct_bear: number;
    pct_flat: number;
    bar_bull: string;
    bar_bear: string;
    bar_flat: string;
    note: string;
  };
  windowHours: number;
  windowComments: number;
  tickers24h: TickerPace[];
  storage: { keepDays: number; comments: number; oldestNyDay: string | null };
  errors: string[];
};

type ListingChild = {
  kind?: string;
  data?: {
    id?: string;
    title?: string;
    body?: string;
    score?: number;
    created_utc?: number;
    author?: string;
    author_flair_text?: string | null;
    parent_id?: string;
    stickied?: boolean;
    replies?: Listing | string;
  };
};

type Listing = { data?: { children?: ListingChild[] } };

const ALWAYS_ON = new Set([
  "NVDA",
  "MSFT",
  "AAPL",
  "GOOG",
  "GOOGL",
  "AMZN",
  "META",
  "TSLA",
  "AVGO",
  "BRK.B",
  "SPY",
  "QQQ",
  "IWM",
  "DIA",
  "VOO",
  "VTI",
  "TLT",
  "GLD",
  "GME",
  "AMC",
]);

export const COMMENT_KEEP_DAYS = 31;

export const WSB_SCHEDULE =
  "Lun–vie: Daily Discussion ~6:00 AM ET (premarket, ~10:00 UTC). Viernes ~16:00 ET: Weekend Discussion. Sáb–dom permanece el weekend hasta el daily del lunes.";

let lastFetch = 0;

function nyParts(d = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: MARKET_TZ,
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return {
    weekday: get("weekday"),
    hour: Number(get("hour")),
    day: `${get("year")}-${get("month")}-${get("day")}`,
  };
}

function nyDayFromCreated(createdUnix: number, fallbackIso: string): string {
  if (createdUnix > 0) return nyParts(new Date(createdUnix * 1000)).day;
  const t = Date.parse(fallbackIso);
  return nyParts(Number.isFinite(t) ? new Date(t) : new Date()).day;
}

function threadKindOf(title: string | null): SocialRun["threadKind"] {
  const t = (title ?? "").toLowerCase();
  if (t.includes("weekend")) return "weekend";
  if (t.includes("daily discussion")) return "daily";
  return "unknown";
}

function preferWsbThread(
  hot: { id?: string; title?: string; stickied?: boolean }[],
  keys: string[],
): { id?: string; title?: string; stickied?: boolean } | undefined {
  const { weekday, hour } = nyParts();
  const weekendWindow = weekday === "Sat" || weekday === "Sun" || (weekday === "Fri" && hour >= 16);
  const want = weekendWindow ? "weekend discussion" : "daily discussion";
  return (
    hot.find((p) => (p.title ?? "").toLowerCase().includes(want)) ??
    hot.find((p) => keys.some((k) => (p.title ?? "").toLowerCase().includes(k))) ??
    hot.find((p) => p.stickied)
  );
}

function meter(pct: number): string {
  const n = Math.max(0, Math.min(10, Math.round(pct / 10)));
  return `${"█".repeat(n)}${"░".repeat(10 - n)}`;
}

function sentimentBoard(bull: number, bear: number, unlabeled: number): SocialRun["sentiment"] {
  const tot = Math.max(1, bull + bear + unlabeled);
  const pct_bull = Math.round((bull / tot) * 100);
  const pct_bear = Math.round((bear / tot) * 100);
  const pct_flat = Math.max(0, 100 - pct_bull - pct_bear);
  return {
    bull,
    bear,
    unlabeled,
    pct_bull,
    pct_bear,
    pct_flat,
    bar_bull: meter(pct_bull),
    bar_bear: meter(pct_bear),
    bar_flat: meter(pct_flat),
    note: "Léxico de las últimas 24 h (no el archivo de 31 días). Palabras sueltas; no lee sarcasmo.",
  };
}

function storageStats(): SocialRun["storage"] {
  const row = db
    .prepare("SELECT COUNT(*) AS n, MIN(ny_day) AS oldest FROM reddit_comments")
    .get() as { n: number; oldest: string | null };
  return { keepDays: appSettings().reddit.keepDays, comments: row.n, oldestNyDay: row.oldest };
}

function cfg(): RedditSubConfig {
  const file = readJsonFile<RedditSubConfig>("reddit-subs.json");
  const s = appSettings().reddit;
  return {
    ...file,
    hotPostsPerSub: s.hotPostsPerSub,
    commentsPerPost: s.commentsPerPost,
    commentsDaily: s.commentsDaily,
  };
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function redditJson<T>(pathAndQuery: string): Promise<T> {
  const wait = 1100 - (Date.now() - lastFetch);
  if (wait > 0) await sleep(wait);
  const path = pathAndQuery.startsWith("http")
    ? pathAndQuery
    : pathAndQuery.startsWith("/")
      ? pathAndQuery
      : `/${pathAndQuery}`;
  const url = pathAndQuery.startsWith("http") ? pathAndQuery : `https://www.reddit.com${path}`;
  setPhase(`reddit ${path.split("?")[0].slice(0, 72)}`);
  const agents = [
    `Centinela/1.2.4 (HAOS; +https://github.com/Nahte-entprs/market-sentinel)`,
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  ];
  let lastErr = "reddit: sin respuesta";
  for (const ua of agents) {
    if (!stillRunning()) throw new Error("cortado por timeout");
    lastFetch = Date.now();
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": ua, Accept: "application/json" },
        signal: AbortSignal.timeout(18000),
        redirect: "follow",
      });
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        await discardBody(res);
        lastErr = `${res.status} ${url}`;
        continue;
      }
      if (!res.ok) {
        await discardBody(res);
        lastErr = `${res.status} ${url}`;
        continue;
      }
      const ctype = res.headers.get("content-type") || "";
      if (!ctype.includes("json") && !ctype.includes("javascript")) {
        await discardBody(res);
        lastErr = `no-json ${url}`;
        continue;
      }
      return (await res.json()) as T;
    } catch (e) {
      const msg = (e as Error).message;
      lastErr = msg.includes(url) ? msg : `${msg} ${url}`;
      if (msg.startsWith("cortado")) break;
    }
  }
  throw new Error(lastErr);
}

function cheapFlag(body: string, author: string): CheapFlag {
  const t = body.trim();
  if (!t || t === "[deleted]" || t === "[removed]") return "deleted";
  if (author === "AutoModerator") return "automod";
  if (t.length < 12) return "short";
  const letters = t.replace(/[^\p{L}\p{N}$]/gu, "");
  if (letters.length < 8) return "short";
  return "ok";
}

function bodyKey(body: string) {
  return createHash("sha1")
    .update(
      body
        .toLowerCase()
        .replace(/[^\p{L}\p{N}$]+/gu, " ")
        .trim()
        .slice(0, 280),
    )
    .digest("hex")
    .slice(0, 16);
}

export { extractSocialTickers } from "./ticker-filter.ts";

function roleOf(ticker: string): TickerHit["role"] {
  if (ALWAYS_ON.has(ticker) || isMegaCap(ticker)) return "staple";
  return "emerging";
}

type PulledComment = {
  id: string;
  body: string;
  score: number;
  author: string;
  authorFlair: string;
  created: number;
};

function flattenComments(listing: Listing | undefined, cap: number): PulledComment[] {
  const out: PulledComment[] = [];
  const walk = (node: Listing | undefined) => {
    if (!node || out.length >= cap) return;
    for (const child of node.data?.children ?? []) {
      if (out.length >= cap) return;
      if (child.kind === "more") continue;
      const d = child.data;
      if (d?.body && d.id) {
        out.push({
          id: d.id,
          body: d.body,
          score: Number(d.score ?? 0),
          author: d.author ?? "",
          authorFlair: (d.author_flair_text ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
          created: Number(d.created_utc ?? 0),
        });
      }
      if (d?.replies && typeof d.replies !== "string") walk(d.replies);
    }
  };
  walk(listing);
  return out;
}

async function fetchHot(sub: string, limit: number) {
  const j = await redditJson<Listing>(`/r/${sub}/hot.json?limit=${limit}&raw_json=1`);
  return (j.data?.children ?? []).map((c) => c.data).filter((d): d is NonNullable<typeof d> => Boolean(d?.id));
}

async function fetchComments(sub: string, id: string, limit: number, sort: "new" | "top") {
  const j = await redditJson<[Listing, Listing]>(`/r/${sub}/comments/${id}.json?limit=${limit}&sort=${sort}&raw_json=1`);
  return flattenComments(j[1], limit);
}

type RawCmt = {
  id?: string;
  body?: string;
  author?: string;
  author_flair_text?: string | null;
  score?: number;
  created_utc?: number;
};

async function fetchArchiveComments(sub: string, size: number): Promise<PulledComment[]> {
  const n = Math.min(Math.max(size, 25), 100);
  const urls = [
    `https://api.pullpush.io/reddit/search/comment/?subreddit=${encodeURIComponent(sub)}&size=${n}&sort=desc`,
    `https://arctic-shift.photon-reddit.com/api/comments/search?subreddit=${encodeURIComponent(sub)}&limit=${n}`,
  ];
  let last = "archivo reddit vacío";
  for (const url of urls) {
    const wait = 800 - (Date.now() - lastFetch);
    if (wait > 0) await sleep(wait);
    lastFetch = Date.now();
    try {
      const res = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Centinela/1.2.4 (+https://github.com/Nahte-entprs/market-sentinel)",
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) {
        await discardBody(res);
        last = `${res.status} ${url}`;
        continue;
      }
      const j = (await res.json()) as { data?: RawCmt[] } | RawCmt[];
      const rows = Array.isArray(j) ? j : j.data;
      if (!Array.isArray(rows) || !rows.length) {
        last = `empty ${url}`;
        continue;
      }
      return rows
        .map((o) => ({
          id: String(o.id ?? ""),
          body: String(o.body ?? ""),
          score: Number(o.score ?? 0),
          author: String(o.author ?? ""),
          authorFlair: String(o.author_flair_text ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
          created: Number(o.created_utc ?? 0),
        }))
        .filter((c) => c.id && c.body);
    } catch (e) {
      last = `${(e as Error).message} ${url}`;
    }
  }
  throw new Error(last);
}

function persistComment(row: {
  id: string;
  sub: string;
  threadId: string;
  kind: string;
  body: string;
  score: number;
  author: string;
  authorFlair: string;
  postTitle: string;
  created: string;
  nyDay: string;
  flag: CheapFlag;
  tickers: string[];
  capturedAt: string;
}) {
  db.prepare(
    `INSERT INTO reddit_comments (id, sub, thread_id, kind, body, score, created_utc, cheap_flag, body_key, captured_at, ny_day, author, author_flair, post_title)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       score=excluded.score,
       cheap_flag=excluded.cheap_flag,
       body=excluded.body,
       ny_day=excluded.ny_day,
       author=CASE WHEN excluded.author != '' THEN excluded.author ELSE reddit_comments.author END,
       author_flair=CASE WHEN excluded.author_flair != '' THEN excluded.author_flair ELSE reddit_comments.author_flair END,
       post_title=CASE WHEN excluded.post_title != '' THEN excluded.post_title ELSE reddit_comments.post_title END`,
  ).run(
    row.id,
    row.sub,
    row.threadId,
    row.kind,
    row.body.slice(0, 800),
    row.score,
    row.created,
    row.flag,
    bodyKey(row.body),
    row.capturedAt,
    row.nyDay,
    row.author.slice(0, 40),
    row.authorFlair.slice(0, 80),
    row.postTitle.slice(0, 180),
  );
  db.prepare("DELETE FROM reddit_comment_tickers WHERE comment_id = ?").run(row.id);
  const insT = db.prepare("INSERT OR IGNORE INTO reddit_comment_tickers (comment_id, ticker) VALUES (?, ?)");
  for (const t of row.tickers) insT.run(row.id, t);
}

function snapshotTickers(sub: string, ts: string): TickerHit[] {
  const rows = db
    .prepare(
      `SELECT t.ticker,
              COUNT(DISTINCT c.id) AS comments,
              COUNT(DISTINCT c.body_key) AS variants,
              SUM(CASE WHEN c.cheap_flag = 'ok' THEN 1 ELSE 0 END) AS cheap_ok
       FROM reddit_comment_tickers t
       JOIN reddit_comments c ON c.id = t.comment_id
       WHERE c.sub = ? AND c.captured_at = ?
       GROUP BY t.ticker`,
    )
    .all(sub, ts) as { ticker: string; comments: number; variants: number; cheap_ok: number }[];

  const ins = db.prepare(
    `INSERT OR REPLACE INTO reddit_ticker_snapshots (ticker, sub, captured_at, mention_comments, body_variants, cheap_ok)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const hits: TickerHit[] = [];
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  for (const r of rows) {
    ins.run(r.ticker, sub, ts, r.comments, r.variants, r.cheap_ok);
    const prev = db
      .prepare(
        `SELECT AVG(mention_comments) AS avg FROM reddit_ticker_snapshots
         WHERE ticker = ? AND sub = ? AND captured_at < ? AND captured_at >= ?`,
      )
      .get(r.ticker, sub, ts, weekAgo) as { avg: number | null };
    const avg = prev.avg ?? 0;
    const ratio = avg >= 0.5 ? r.comments / avg : r.comments >= 3 ? 99 : null;
    hits.push({
      ticker: r.ticker,
      role: roleOf(r.ticker),
      comments: r.comments,
      variants: r.variants,
      cheapOk: r.cheap_ok,
      ratio7d: ratio,
      subs: [sub],
    });
  }
  return hits;
}

function ingestList(sub: string, threadId: string, kind: string, comments: PulledComment[], ts: string, postTitle: string) {
  const seenKey = new Map<string, number>();
  for (const c of comments) {
    const flag0 = cheapFlag(c.body, c.author);
    const key = bodyKey(c.body);
    const n = (seenKey.get(key) ?? 0) + 1;
    seenKey.set(key, n);
    const flag: CheapFlag = n > 1 ? "copypasta" : flag0;
    const tickers = flag === "deleted" || flag === "automod" ? [] : extractSocialTickers(c.body);
    persistComment({
      id: c.id,
      sub,
      threadId,
      kind,
      body: c.body,
      score: c.score,
      author: c.author,
      authorFlair: c.authorFlair,
      postTitle,
      created: c.created ? new Date(c.created * 1000).toISOString() : ts,
      nyDay: nyDayFromCreated(c.created, ts),
      flag,
      tickers,
      capturedAt: ts,
    });
  }
  ingestTitle(sub, threadId, postTitle, ts);
}

/** El título cuenta una vez por post. No se copia a cada comentario, si no un hilo de 40 respuestas inflaría el ticker. */
function ingestTitle(sub: string, threadId: string, postTitle: string, ts: string) {
  const title = postTitle.trim();
  if (!title || !threadId || threadId === "none" || threadId === "archive") return;
  const flag = cheapFlag(title, "");
  if (flag === "deleted" || flag === "automod") return;
  const tickers = extractSocialTickers(title);
  if (!tickers.length) return;
  persistComment({
    id: `title:${sub}:${threadId}`,
    sub,
    threadId,
    kind: "title",
    body: title,
    score: 0,
    author: "",
    authorFlair: "",
    postTitle: title,
    created: ts,
    nyDay: nyDayFromCreated(0, ts),
    flag,
    tickers,
    capturedAt: ts,
  });
}

export function mergeHits(groups: TickerHit[][]): TickerHit[] {
  const map = new Map<string, TickerHit>();
  for (const g of groups) {
    for (const h of g) {
      const cur = map.get(h.ticker);
      if (!cur) {
        map.set(h.ticker, { ...h, subs: [...h.subs] });
        continue;
      }
      cur.comments += h.comments;
      cur.variants += h.variants;
      cur.cheapOk += h.cheapOk;
      for (const s of h.subs) if (!cur.subs.includes(s)) cur.subs.push(s);
      if (h.ratio7d != null) cur.ratio7d = Math.max(cur.ratio7d ?? 0, h.ratio7d);
    }
  }
  return [...map.values()];
}

function rankEmerging(hits: TickerHit[]): TickerHit[] {
  return hits
    .filter((h) => h.role === "emerging")
    .filter((h) => h.variants >= 2 && h.comments >= 3)
    .filter((h) => (h.ratio7d ?? 0) >= 3 || (h.ratio7d === 99 && h.comments >= 4))
    .sort((a, b) => b.comments - a.comments || (b.ratio7d ?? 0) - (a.ratio7d ?? 0))
    .slice(0, 12);
}

function emergingBlocks(groups: { sub: string; hits: TickerHit[] }[]): { sub: string; tickers: TickerHit[] }[] {
  return groups
    .map((g) => ({ sub: g.sub, tickers: rankEmerging(g.hits) }))
    .filter((b) => b.tickers.length > 0);
}

function isoAgo(ms: number) {
  return new Date(Date.now() - ms).toISOString();
}

export function paceTickers(subs: string[]): TickerPace[] {
  if (!subs.length) return [];
  const since24 = isoAgo(24 * 3600_000);
  const since1h = isoAgo(3600_000);
  const since3h = isoAgo(3 * 3600_000);
  const ph = subs.map(() => "?").join(",");
  const paceRows = db
    .prepare(
      `SELECT t.ticker AS ticker,
              COUNT(*) AS comments,
              SUM(CASE WHEN c.created_utc >= ? THEN 1 ELSE 0 END) AS last1h,
              SUM(CASE WHEN c.created_utc >= ? THEN 1 ELSE 0 END) AS last3h
       FROM reddit_comments c
       JOIN reddit_comment_tickers t ON t.comment_id = c.id
       WHERE c.created_utc >= ? AND c.sub IN (${ph})
         AND c.cheap_flag NOT IN ('deleted', 'automod')
       GROUP BY t.ticker
       HAVING comments >= 1`,
    )
    .all(since1h, since3h, since24, ...subs) as {
    ticker: string;
    comments: number;
    last1h: number;
    last3h: number;
  }[];
  const paceCfg = appSettings().reddit;
  const rank = { up: 0, flat: 1, down: 2 };
  return paceRows
    .map((r) => {
      const comments = Number(r.comments);
      const last1h = Number(r.last1h);
      const last3h = Number(r.last3h);
      const rest = Math.max(0, comments - last1h);
      const hourlyAvg = rest / 23;
      const velocity =
        hourlyAvg >= paceCfg.velocityQuietHour
          ? last1h / hourlyAvg
          : last1h >= paceCfg.velocityBurst1h
            ? 20
            : last1h;
      const spike = last1h >= paceCfg.spikeLast1h && velocity >= paceCfg.spikeVelocity;
      const { trend, paceDelta } = mentionTrend(last1h, last3h, paceCfg);
      return { ticker: r.ticker, comments, last1h, last3h, velocity, spike, trend, paceDelta };
    })
    .sort((a, b) => rank[a.trend] - rank[b.trend] || b.paceDelta - a.paceDelta || b.comments - a.comments)
    .slice(0, 120);
}

function mentionTrend(
  last1h: number,
  last3h: number,
  cfg: { surgeUpRatio: number; surgeDownRatio: number; surgeMinGap: number },
): { trend: TickerPace["trend"]; paceDelta: number } {
  const rateNow = last1h;
  const ratePrev = Math.max(0, last3h - last1h) / 2;
  const paceDelta = rateNow - ratePrev;
  if (paceDelta >= cfg.surgeMinGap && (ratePrev === 0 || rateNow >= ratePrev * cfg.surgeUpRatio)) {
    return { trend: "up", paceDelta };
  }
  if (-paceDelta >= cfg.surgeMinGap && rateNow <= ratePrev * cfg.surgeDownRatio) {
    return { trend: "down", paceDelta };
  }
  return { trend: "flat", paceDelta };
}

export function liveTickers(source: "wsb" | "subs"): TickerPace[] {
  const c = cfg();
  return paceTickers(source === "wsb" ? [c.wsb] : c.subs);
}

/** Pico en cualquier sub que Centinela lee, WSB incluido. */
export function redditHeat(): TickerPace[] {
  const c = cfg();
  return paceTickers([c.wsb, ...c.subs]);
}

function board24h(
  subs: string[],
  preferTickers: string[],
): {
  quotes: CommentQuote[];
  sentiment: SocialRun["sentiment"];
  windowComments: number;
  tickers24h: TickerPace[];
} {
  const emptySent = sentimentBoard(0, 0, 0);
  if (!subs.length) {
    return { quotes: [], sentiment: emptySent, windowComments: 0, tickers24h: [] };
  }
  const since24 = isoAgo(24 * 3600_000);
  const since3h = isoAgo(3 * 3600_000);
  const ph = subs.map(() => "?").join(",");

  const windowComments = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM reddit_comments WHERE created_utc >= ? AND sub IN (${ph}) AND cheap_flag = 'ok'`,
      )
      .get(since24, ...subs) as { n: number }
  ).n;

  const polarRows = db
    .prepare(
      `SELECT body FROM reddit_comments WHERE created_utc >= ? AND sub IN (${ph}) AND cheap_flag = 'ok'`,
    )
    .all(since24, ...subs) as { body: string }[];
  let bull = 0;
  let bear = 0;
  let unlabeled = 0;
  for (const r of polarRows) {
    const p = lexiconPolarity(r.body);
    if (p > 0) bull++;
    else if (p < 0) bear++;
    else unlabeled++;
  }

  const tickers24h = paceTickers(subs);

  const prefer = new Set(preferTickers.length ? preferTickers : tickers24h.slice(0, 10).map((t) => t.ticker));
  const quoteRows = db
    .prepare(
      `SELECT c.body, c.score, c.sub, c.created_utc,
              GROUP_CONCAT(t.ticker, ',') AS tickers
       FROM reddit_comments c
       JOIN reddit_comment_tickers t ON t.comment_id = c.id
       WHERE c.created_utc >= ? AND c.sub IN (${ph})
         AND c.cheap_flag = 'ok' AND length(c.body) >= 80
       GROUP BY c.id
       ORDER BY (CASE WHEN c.created_utc >= ? THEN 8 ELSE 0 END) + MIN(c.score, 40) DESC,
                length(c.body) DESC, c.created_utc DESC
       LIMIT 25`,
    )
    .all(since24, ...subs, since3h) as {
    body: string;
    score: number;
    sub: string;
    created_utc: string;
    tickers: string | null;
  }[];

  const quotes: CommentQuote[] = quoteRows.map((r) => ({
    ticker: pickCommentTicker(r.tickers, prefer),
    body: r.body.replace(/\s+/g, " ").slice(0, 420),
    score: r.score,
    flag: "ok",
    sub: r.sub,
  }));

  return {
    quotes,
    sentiment: sentimentBoard(bull, bear, unlabeled),
    windowComments,
    tickers24h,
  };
}

function likeNeedle(phrase: string): string {
  return `%${phrase.replace(/[%_]/g, "")}%`;
}

export function listWindowComments(source: "wsb" | "subs", ticker: string, offset: number) {
  const c = cfg();
  const subs = source === "wsb" ? [c.wsb] : c.subs;
  const s = appSettings().reddit;
  const limit = s.pageSize;
  const start = Math.max(0, Math.floor(offset) || 0);
  if (!subs.length) return { total: 0, offset: start, limit, comments: [] as CommentQuote[] };

  const since24 = isoAgo(24 * 3600_000);
  const phrases = blockPhrases(s.blockText);
  const ph = subs.map(() => "?").join(",");
  const phraseSql = phrases.map(() => "AND lower(c.body) NOT LIKE ?").join(" ");
  const maxSql = s.maxChars > 0 ? "AND length(c.body) <= ?" : "";
  const symbol = ticker.trim().toUpperCase();
  const tickerSql = symbol
    ? "AND EXISTS (SELECT 1 FROM reddit_comment_tickers t WHERE t.comment_id = c.id AND t.ticker = ?)"
    : "AND NOT EXISTS (SELECT 1 FROM reddit_comment_tickers t WHERE t.comment_id = c.id)";
  const where = `c.created_utc >= ? AND c.sub IN (${ph}) AND c.cheap_flag = 'ok' AND length(c.body) >= ? ${maxSql} ${phraseSql} ${tickerSql}`;
  const args: (string | number)[] = [since24, ...subs, s.minChars];
  if (s.maxChars > 0) args.push(s.maxChars);
  for (const p of phrases) args.push(likeNeedle(p));
  if (symbol) args.push(symbol);

  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM reddit_comments c WHERE ${where}`).get(...args) as { n: number }
  ).n;
  const rows = db
    .prepare(
      `SELECT c.body, c.sub, c.created_utc, c.author, c.author_flair, c.post_title, c.thread_id
       FROM reddit_comments c
       WHERE ${where}
       ORDER BY c.created_utc DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...args, limit, start) as {
    body: string;
    sub: string;
    created_utc: string;
    author: string;
    author_flair: string;
    post_title: string;
    thread_id: string;
  }[];

  return {
    total,
    offset: start,
    limit,
    comments: rows.map((r) => ({
      ticker: symbol || "",
      body: r.body.replace(/\s+/g, " ").trim(),
      score: 0,
      flag: "ok",
      sub: r.sub,
      created: r.created_utc,
      author: r.author || "",
      authorFlair: r.author_flair || "",
      postTitle: r.post_title || "",
      postUrl: postLink(r.sub, r.thread_id),
    })),
  };
}

function postLink(sub: string, threadId: string): string {
  if (!sub || !threadId || threadId === "archive" || threadId === "none") return "";
  return `https://www.reddit.com/r/${sub}/comments/${threadId}/`;
}

function prune() {
  const cut = new Date(Date.now() - appSettings().reddit.keepDays * 86400_000).toISOString();
  db.prepare("DELETE FROM reddit_comments WHERE created_utc < ?").run(cut);
  db.prepare("DELETE FROM reddit_ticker_snapshots WHERE captured_at < ?").run(cut);
  db.prepare("DELETE FROM reddit_comment_tickers WHERE comment_id NOT IN (SELECT id FROM reddit_comments)").run();
}

function columnNames(table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
}

function backfillNyDay() {
  const rows = db.prepare("SELECT id, created_utc FROM reddit_comments WHERE ny_day IS NULL OR ny_day = ''").all() as {
    id: string;
    created_utc: string;
  }[];
  if (!rows.length) return;
  const upd = db.prepare("UPDATE reddit_comments SET ny_day = ? WHERE id = ?");
  const tx = db.transaction(() => {
    for (const r of rows) upd.run(nyDayFromCreated(0, r.created_utc), r.id);
  });
  tx();
}

export function ensureRedditTables() {
  db.exec(`
CREATE TABLE IF NOT EXISTS reddit_comments (
  id TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  score INTEGER NOT NULL,
  created_utc TEXT NOT NULL,
  cheap_flag TEXT NOT NULL,
  body_key TEXT NOT NULL,
  captured_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reddit_comment_tickers (
  comment_id TEXT NOT NULL,
  ticker TEXT NOT NULL,
  PRIMARY KEY (comment_id, ticker)
);
CREATE TABLE IF NOT EXISTS reddit_ticker_snapshots (
  ticker TEXT NOT NULL,
  sub TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  mention_comments INTEGER NOT NULL,
  body_variants INTEGER NOT NULL,
  cheap_ok INTEGER NOT NULL,
  PRIMARY KEY (ticker, sub, captured_at)
);
`);
  if (!columnNames("reddit_comments").has("ny_day")) {
    db.exec("ALTER TABLE reddit_comments ADD COLUMN ny_day TEXT NOT NULL DEFAULT ''");
  }
  if (!columnNames("reddit_comments").has("author")) {
    db.exec("ALTER TABLE reddit_comments ADD COLUMN author TEXT NOT NULL DEFAULT ''");
  }
  if (!columnNames("reddit_comments").has("author_flair")) {
    db.exec("ALTER TABLE reddit_comments ADD COLUMN author_flair TEXT NOT NULL DEFAULT ''");
  }
  if (!columnNames("reddit_comments").has("post_title")) {
    db.exec("ALTER TABLE reddit_comments ADD COLUMN post_title TEXT NOT NULL DEFAULT ''");
  }
  backfillNyDay();
  db.exec(`
CREATE INDEX IF NOT EXISTS idx_reddit_comments_ny_day ON reddit_comments(ny_day);
CREATE INDEX IF NOT EXISTS idx_reddit_comments_created ON reddit_comments(created_utc);
`);
}

export async function collectWsbDaily(): Promise<SocialRun> {
  const c = cfg();
  const errors: string[] = [];
  const ts = nowIso();
  let threadTitle: string | null = null;
  let comments: Awaited<ReturnType<typeof fetchComments>> = [];
  let threadId = "";
  setPhase(`reddit r/${c.wsb}`);
  try {
    const hot = await fetchHot(c.wsb, 20);
    const daily = preferWsbThread(hot, c.dailyTitleIncludes);
    if (!daily?.id) throw new Error("no daily/weekend thread");
    threadId = daily.id;
    threadTitle = daily.title ?? null;
    setPhase(`reddit r/${c.wsb} comentarios`);
    comments = await fetchComments(c.wsb, daily.id, c.commentsDaily, "new");
  } catch (e) {
    const msg = (e as Error).message;
    errors.push(`json: ${msg}`.slice(0, 160));
    console.warn(`[reddit] r/${c.wsb} json falló: ${msg.slice(0, 160)}`);
  }
  if (!comments.length && stillRunning()) {
    setPhase(`archivo r/${c.wsb}`);
    try {
      comments = await fetchArchiveComments(c.wsb, c.commentsDaily);
      threadId = threadId || "archive";
      threadTitle = threadTitle || "r/wallstreetbets recientes (archivo; Reddit JSON bloqueado)";
      console.warn(`[reddit] r/${c.wsb} archivo ${comments.length} comentarios nuevos`);
    } catch (e) {
      const msg = (e as Error).message;
      errors.push(`archivo: ${msg}`.slice(0, 160));
      console.warn(`[reddit] r/${c.wsb} archivo falló: ${msg.slice(0, 160)}`);
    }
  }
  ingestList(c.wsb, threadId || "none", "daily", comments, ts, threadTitle ?? "");
  const hits = threadId ? snapshotTickers(c.wsb, ts) : [];
  const insW = db.prepare("INSERT OR REPLACE INTO wsb_mentions (ticker, captured_at, count) VALUES (?, ?, ?)");
  for (const h of hits) insW.run(h.ticker, ts, h.comments);
  const em = rankEmerging(hits);
  setPhase("reddit tablero wsb");
  const board = board24h(
    [c.wsb],
    em.map((h) => h.ticker),
  );
  prune();
  return {
    source: "wsb_daily",
    comments: comments.length,
    threadTitle,
    threadKind: threadKindOf(threadTitle),
    schedule: WSB_SCHEDULE,
    emerging: em,
    emergingBySub: emergingBlocks([{ sub: c.wsb, hits }]),
    staples: hits.filter((h) => h.role === "staple").sort((a, b) => b.comments - a.comments).slice(0, 8),
    tickers: em,
    quotes: board.quotes,
    sentiment: board.sentiment,
    windowHours: 24,
    windowComments: board.windowComments,
    tickers24h: board.tickers24h,
    storage: storageStats(),
    errors,
  };
}

export async function collectOtherSubs(): Promise<SocialRun> {
  const c = cfg();
  const errors: string[] = [];
  const ts = nowIso();
  let nComments = 0;
  const perSub: { sub: string; hits: TickerHit[] }[] = [];
  for (const sub of c.subs) {
    if (!stillRunning()) {
      errors.push("cortado por timeout");
      break;
    }
    setPhase(`reddit r/${sub}`);
    try {
      let n = 0;
      try {
        const hot = await fetchHot(sub, 12);
        const posts = hot.filter((p) => !p.stickied).slice(0, c.hotPostsPerSub);
        for (const p of posts) {
          if (!stillRunning()) break;
          if (!p.id) continue;
          setPhase(`reddit r/${sub} comentarios`);
          const comments = await fetchComments(sub, p.id, c.commentsPerPost, "new");
          n += comments.length;
          ingestList(sub, p.id, "post", comments, ts, p.title ?? "");
        }
      } catch (e) {
        const msg = (e as Error).message;
        console.warn(`[reddit] r/${sub} json falló: ${msg.slice(0, 140)} · archivo`);
        if (!stillRunning()) throw e;
        setPhase(`archivo r/${sub}`);
        const comments = await fetchArchiveComments(sub, c.commentsPerPost * c.hotPostsPerSub);
        n = comments.length;
        ingestList(sub, "archive", "post", comments, ts, "");
        console.warn(`[reddit] r/${sub} archivo ${comments.length} comentarios nuevos`);
      }
      nComments += n;
      perSub.push({ sub, hits: snapshotTickers(sub, ts) });
    } catch (e) {
      errors.push(`${sub}: ${(e as Error).message}`.slice(0, 120));
    }
  }
  const hits = mergeHits(perSub.map((p) => p.hits));
  const bySub = emergingBlocks(perSub);
  const em = rankEmerging(hits);
  setPhase("reddit tablero subs");
  const board = board24h(
    c.subs,
    em.map((h) => h.ticker),
  );
  prune();
  return {
    source: "subs",
    comments: nComments,
    threadTitle: c.subs.join(", "),
    threadKind: "unknown",
    schedule: WSB_SCHEDULE,
    emerging: em,
    emergingBySub: bySub,
    staples: [],
    tickers: bySub.flatMap((b) => b.tickers),
    quotes: board.quotes,
    sentiment: board.sentiment,
    windowHours: 24,
    windowComments: board.windowComments,
    tickers24h: board.tickers24h,
    storage: storageStats(),
    errors,
  };
}

export type LoungeNotice = {
  id: string;
  title: string;
  message: string;
  at: string;
  url: string;
};

type LoungeNode = {
  id: string;
  parent: string;
  author: string;
  body: string;
  created: number;
  stickied: boolean;
};

function absorbLounge(listing: Listing | undefined, into: Map<string, LoungeNode>) {
  const walk = (node: Listing | undefined) => {
    for (const child of node?.data?.children ?? []) {
      if (child.kind === "more") continue;
      const d = child.data;
      if (d?.id && typeof d.body === "string") {
        into.set(d.id, {
          id: d.id,
          parent: d.parent_id ?? "",
          author: d.author ?? "",
          body: d.body,
          created: Number(d.created_utc ?? 0),
          stickied: Boolean(d.stickied),
        });
      }
      if (d?.replies && typeof d.replies !== "string") walk(d.replies);
    }
  };
  walk(listing);
}

function rememberLounge(threadId: string, node: LoungeNode) {
  db.prepare(
    `INSERT INTO lounge_comments (id, thread_id, parent_id, author, body, created_utc)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO NOTHING`,
  ).run(node.id, threadId, node.parent, node.author, node.body.slice(0, 500), node.created);
}

function storedLounge(id: string, into: Map<string, LoungeNode>): LoungeNode | null {
  const hit = into.get(id);
  if (hit) return hit;
  const row = db
    .prepare("SELECT id, parent_id, author, body, created_utc FROM lounge_comments WHERE id = ?")
    .get(id) as
    | { id: string; parent_id: string; author: string; body: string; created_utc: number }
    | undefined;
  if (!row) return null;
  const node: LoungeNode = {
    id: row.id,
    parent: row.parent_id,
    author: row.author,
    body: row.body,
    created: Number(row.created_utc) || 0,
    stickied: false,
  };
  into.set(id, node);
  return node;
}

function oneLine(text: string, max: number) {
  const t = text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).trimEnd()}…`;
}

function loungeClock(unix: number) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: config.tz || "America/Santiago",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(unix * 1000));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${g("hour")}:${g("minute")}:${g("second")}`;
}

const LOUNGE_THREAD_SEC = 30 * 3600;
const LOUNGE_ARM_SEC = 3 * 60;
const LOUNGE_PACE = 15;
const LOUNGE_THREAD_CACHE_MS = 10 * 60_000;

let loungeThreadCache: { id: string; title?: string; at: number } | null = null;

function pickLounge(posts: { id?: string; title?: string; stickied?: boolean; created_utc?: number }[]) {
  const now = Math.floor(Date.now() / 1000);
  const hits = posts.filter(
    (p) => p.id && (p.title ?? "").toLowerCase().includes("the lounge") && Number(p.created_utc ?? 0) >= now - LOUNGE_THREAD_SEC,
  );
  hits.sort((a, b) => Number(b.created_utc ?? 0) - Number(a.created_utc ?? 0));
  return hits[0];
}

async function arcticJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "Centinela/1.6.28 (+https://github.com/Nahte-entprs/market-sentinel)",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`archivo ${res.status}`);
  }
  return (await res.json()) as T;
}

const LOUNGE_BROWSER = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const LOUNGE_MIRRORS = ["https://redlib.zanity.net"];

async function findLoungeOnMirror(): Promise<{ id: string; title?: string } | undefined> {
  const now = Math.floor(Date.now() / 1000);
  for (const base of LOUNGE_MIRRORS) {
    const res = await fetch(`${base}/r/pennystocks/new`, {
      headers: { Accept: "text/html", "User-Agent": LOUNGE_BROWSER },
      signal: AbortSignal.timeout(18000),
      redirect: "follow",
    });
    if (!res.ok) {
      await discardBody(res);
      continue;
    }
    const html = await res.text();
    const re = /<span class="created" title="([^"]+)"[\s\S]{0,2500}?href="\/r\/pennystocks\/comments\/([a-z0-9]+)\/the_lounge\/"/gi;
    let best: { id: string; title?: string; created: number } | undefined;
    for (const match of html.matchAll(re)) {
      const created = Math.floor(Date.parse(match[1] ?? "") / 1000);
      const id = match[2] ?? "";
      if (!id || !(created >= now - LOUNGE_THREAD_SEC)) continue;
      if (!best || created > best.created) best = { id, title: "The Lounge", created };
    }
    if (best) return best;
  }
  return undefined;
}

async function findLoungeThread(): Promise<{ id: string; title?: string } | undefined> {
  if (loungeThreadCache && Date.now() - loungeThreadCache.at < LOUNGE_THREAD_CACHE_MS) return loungeThreadCache;
  const since = Math.floor(Date.now() / 1000) - LOUNGE_THREAD_SEC;
  try {
    const archived = await arcticJson<{ data?: { id?: string; title?: string; stickied?: boolean; created_utc?: number }[] }>(
      `https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=pennystocks&query=${encodeURIComponent("The Lounge")}&after=${since}&limit=15&sort=desc`,
    );
    const picked = pickLounge(archived.data ?? []);
    if (picked?.id) {
      loungeThreadCache = { id: picked.id, title: picked.title, at: Date.now() };
      return loungeThreadCache;
    }
  } catch (err) {
    console.warn(`[lounge] hilo: ${(err as Error).message}`);
  }
  try {
    const mirrored = await findLoungeOnMirror();
    if (mirrored?.id) {
      loungeThreadCache = { id: mirrored.id, title: mirrored.title, at: Date.now() };
      return loungeThreadCache;
    }
  } catch (err) {
    console.warn(`[lounge] hilo espejo: ${(err as Error).message}`);
  }
  if (loungeThreadCache && Date.now() - loungeThreadCache.at < 6 * 3600_000) return loungeThreadCache;
  return undefined;
}

type ArcticComment = {
  id?: string;
  parent_id?: string;
  author?: string;
  body?: string;
  created_utc?: number;
  stickied?: boolean;
};

function loungeEntity(n: number) {
  if (!Number.isFinite(n) || n < 0 || n > 0x10ffff) return "";
  return String.fromCodePoint(n);
}

function decodeLoungeHtml(text: string) {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&#(\d+);/g, (_, n: string) => loungeEntity(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => loungeEntity(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

/** Redlib renders the thread when www.reddit.com answers 403 to /comments/.json. */
function absorbRedlib(html: string, threadId: string, into: Map<string, LoungeNode>) {
  const token = /<div id="([a-z0-9]+)" class="comment\b[^"]*"[^>]*>|<blockquote class="replies">|<\/blockquote>/g;
  const stack: string[] = [];
  let current = "";
  let match: RegExpExecArray | null;
  while ((match = token.exec(html))) {
    if (match[0].startsWith("</")) {
      stack.pop();
      continue;
    }
    if (match[0].startsWith("<blockquote")) {
      if (current) stack.push(current);
      continue;
    }
    const id = match[1] ?? "";
    const end = html.indexOf('<blockquote class="replies">', match.index);
    const head = html.slice(match.index, end > match.index ? end : match.index + 4000);
    const author = (
      /class="comment_author[^"]*"[^>]*href="\/user\/([^"]+)"/.exec(head)?.[1] ??
      (/class="comment_author[^"]*"[^>]*>\s*([^<]+)/.exec(head)?.[1] ?? "").replace(/^u\//, "")
    ).trim();
    const title = /class="created" title="([^"]+)"/.exec(head)?.[1] ?? "";
    const bodyHtml = /<div class="comment_body[^"]*">([\s\S]*?)<\/div>\s*<\/div>/.exec(head)?.[1] ?? "";
    const created = title ? Math.floor(Date.parse(title) / 1000) : 0;
    const parent = stack.at(-1);
    into.set(id, {
      id,
      parent: parent ? `t1_${parent}` : `t3_${threadId}`,
      author,
      body: decodeLoungeHtml(bodyHtml),
      created: Number.isFinite(created) ? created : 0,
      stickied: false,
    });
    current = id;
  }
}

async function pullRedditLounge(threadId: string, sort: "new" | "old", into: Map<string, LoungeNode>) {
  const url = `https://www.reddit.com/r/pennystocks%2Fcomments/${threadId}/.json?limit=100&sort=${sort}&depth=6&raw_json=1`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": LOUNGE_BROWSER },
    signal: AbortSignal.timeout(18000),
    redirect: "follow",
  });
  if (!res.ok) {
    await discardBody(res);
    throw new Error(`reddit ${res.status}`);
  }
  const ctype = res.headers.get("content-type") || "";
  if (!ctype.includes("json") && !ctype.includes("javascript")) {
    await discardBody(res);
    throw new Error("reddit no-json");
  }
  const tree = (await res.json()) as [Listing, Listing];
  absorbLounge(tree[1], into);
}

async function pullLoungeMirror(threadId: string, sort: "new" | "old", into: Map<string, LoungeNode>) {
  let last = "espejo sin respuesta";
  for (const base of LOUNGE_MIRRORS) {
    const res = await fetch(`${base}/r/pennystocks/comments/${encodeURIComponent(threadId)}?sort=${sort}`, {
      headers: { Accept: "text/html", "User-Agent": LOUNGE_BROWSER },
      signal: AbortSignal.timeout(18000),
      redirect: "follow",
    });
    if (!res.ok) {
      await discardBody(res);
      last = `espejo ${res.status}`;
      continue;
    }
    const before = into.size;
    absorbRedlib(await res.text(), threadId, into);
    if (into.size > before) return;
    last = "espejo vacio";
  }
  throw new Error(last);
}

async function pullLounge(threadId: string, sort: "new" | "old", into: Map<string, LoungeNode>, gate: { redditDown: boolean }) {
  let redditError = gate.redditDown ? "reddit 403" : "";
  if (!gate.redditDown) {
    const before = into.size;
    try {
      await pullRedditLounge(threadId, sort, into);
      if (into.size > before) return "reddit";
      redditError = "reddit vacio";
    } catch (err) {
      redditError = (err as Error).message;
      if (redditError.startsWith("reddit 403") || redditError === "reddit no-json") gate.redditDown = true;
    }
  }
  const before = into.size;
  try {
    await pullLoungeMirror(threadId, sort, into);
  } catch (err) {
    throw new Error(`${redditError} · ${(err as Error).message}`);
  }
  if (into.size > before) return `${redditError} · espejo`;
  throw new Error(`${redditError} · espejo vacio`);
}

async function fetchLoungeTree(threadId: string, cursor: number, into: Map<string, LoungeNode>) {
  const gate = { redditDown: false };
  const source = await pullLounge(threadId, "new", into, gate);
  if (!(cursor > 0)) return source;
  const times = [...into.values()].map((node) => node.created).filter((t) => t > 0);
  const oldest = times.length ? Math.min(...times) : 0;
  if (!(oldest > cursor + 15 * 60)) return source;
  try {
    await pullLounge(threadId, "old", into, gate);
  } catch (err) {
    return `${source} · ${(err as Error).message}`;
  }
  return source;
}

function absorbArctic(rows: { id?: string; parent_id?: string; author?: string; body?: string; created_utc?: number; stickied?: boolean }[], into: Map<string, LoungeNode>) {
  for (const row of rows) {
    if (!row.id || typeof row.body !== "string" || into.has(row.id)) continue;
    into.set(row.id, {
      id: row.id,
      parent: row.parent_id ?? "",
      author: row.author ?? "",
      body: row.body,
      created: Number(row.created_utc ?? 0),
      stickied: Boolean(row.stickied),
    });
  }
}

function loungeChainLocal(node: LoungeNode, map: Map<string, LoungeNode>) {
  if (!node.parent.startsWith("t1_")) return { root: null as LoungeNode | null, parent: null as LoungeNode | null };
  const parent = map.get(node.parent.slice(3)) ?? storedLounge(node.parent.slice(3), map);
  if (!parent) return { root: null, parent: null };
  let root = parent;
  for (let guard = 0; guard < 8 && root.parent.startsWith("t1_"); guard++) {
    const up = map.get(root.parent.slice(3)) ?? storedLounge(root.parent.slice(3), map);
    if (!up || up.id === root.id) break;
    root = up;
  }
  if (root.id === parent.id) return { root: null, parent };
  return { root, parent };
}

/** Comentarios nuevos del hilo diario The Lounge de r/pennystocks. */
export async function collectLoungeNotices(): Promise<{ note: string; notices: LoungeNotice[] }> {
  const thread = await findLoungeThread();
  if (!thread?.id) return { note: "sin The Lounge en r/pennystocks", notices: [] };

  const threadId = thread.id;
  const sameThread = getMeta("lounge_thread") === threadId;
  const cursor = sameThread ? Number(getMeta("lounge_cursor") || 0) : 0;
  const label = `${thread.title ?? "The Lounge"} ${threadId}`;

  const map = new Map<string, LoungeNode>();
  let source = "reddit";
  try {
    source = await fetchLoungeTree(threadId, cursor, map);
  } catch (err) {
    source = (err as Error).message;
    console.warn(`[lounge] ${source}`);
  }
  try {
    const archived = await arcticJson<{ data?: ArcticComment[] }>(
      `https://arctic-shift.photon-reddit.com/api/comments/search?link_id=${encodeURIComponent(threadId)}&limit=20&sort=desc`,
    );
    absorbArctic(archived.data ?? [], map);
  } catch (err) {
    console.warn(`[lounge] archivo: ${(err as Error).message}`);
    if (!map.size && source !== "reddit") source = `${source} · archivo sin respuesta`;
  }
  const newest = Math.max(0, ...[...map.values()].map((node) => node.created));
  const until = newest > 0 ? ` · hasta ${loungeClock(newest)}` : "";
  if (!map.size) {
    setMeta("lounge_thread", threadId);
    return { note: `${label}: ${source}`, notices: [] };
  }

  const seen = new Set(
    (db.prepare("SELECT id FROM lounge_comments WHERE thread_id = ?").all(threadId) as { id: string }[]).map((r) => r.id),
  );
  let arm = cursor;
  if (!(arm > 0)) {
    const newest = Math.max(...[...map.values()].map((node) => node.created));
    arm = newest > 0 ? newest - LOUNGE_ARM_SEC : Math.floor(Date.now() / 1000) - LOUNGE_ARM_SEC;
    for (const node of map.values()) {
      if (node.created <= arm) rememberLounge(threadId, node);
    }
  }

  const ordered = [...map.values()]
    .filter((node) => node.created > arm || (arm > 0 && !seen.has(node.id) && node.created > 0))
    .sort((a, b) => a.created - b.created);
  const notices: LoungeNotice[] = [];
  let advanced = arm;
  for (const node of ordered) {
    if (seen.has(node.id)) {
      if (node.created > advanced) advanced = node.created;
      continue;
    }
    const gone = !node.body.trim() || node.body === "[deleted]" || node.body === "[removed]";
    const bot = node.author === "AutoModerator" || node.stickied;
    if (gone || bot) {
      rememberLounge(threadId, node);
      if (node.created > advanced) advanced = node.created;
      continue;
    }
    if (notices.length >= LOUNGE_PACE) break;
    const chain = loungeChainLocal(node, map);
    const author = (node.author || "anon").replace(/\s+/g, "").slice(0, 24);
    const lines: string[] = [];
    if (chain.root && chain.root.id !== chain.parent?.id) lines.push(`> ${oneLine(chain.root.body, 64)}`);
    if (chain.parent) lines.push(`> ${oneLine(chain.parent.body, 64)}`);
    lines.push(oneLine(node.body, lines.length ? 110 : 200));
    let message = lines.join("\n");
    if (message.length > 220) message = `${message.slice(0, 219).trimEnd()}…`;
    const created = node.created > 0 ? node.created : Math.floor(Date.now() / 1000);
    notices.push({
      id: node.id,
      title: `${loungeClock(created)} ${author}`.slice(0, 80),
      message,
      at: new Date(created * 1000).toISOString(),
      url: `https://www.reddit.com/r/pennystocks/comments/${threadId}/_/${node.id}/`,
    });
    rememberLounge(threadId, node);
    if (node.created > advanced) advanced = node.created;
  }
  setMeta("lounge_thread", threadId);
  if (advanced > 0) setMeta("lounge_cursor", String(advanced));
  return { note: `${label}: ${notices.length} nuevos · ${source}${until}`, notices };
}
