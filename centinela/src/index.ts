import { seedIfNeeded, addIdea, addTicker, upsertTicker, removeTicker, moveTicker, getTicker, listTickersByCategory, parseCategory } from "./universe.ts";
import { startScheduler, runJob, listJobs } from "./jobs.ts";
import { startMqtt, publishTextState } from "./mqtt.ts";
import { startApi, drafts } from "./api.ts";
import { publishCarteraState, publishLiveTape } from "./portfolio.ts";
import { refreshSymbolSoon, symbolsToRenew } from "./quotes.ts";
import { config } from "./config.ts";
import { startPulse } from "./pulse.ts";

startPulse();
seedIfNeeded();
const gaps = symbolsToRenew();
console.log(
  `[quote] CNBC · sin precio ${gaps.missing.length} · desactualizados ${gaps.stale.length} · sin curva ${gaps.noCurve.length}`,
);

function refreshCartera() {
  try {
    publishCarteraState();
  } catch (e) {
    console.error("[cartera]", (e as Error).message);
  }
}

const LIVE_CAP = 8;

function publishTapeNow() {
  try {
    publishLiveTape();
  } catch (e) {
    console.error("[cinta]", (e as Error).message);
  }
  refreshCartera();
}

function liveLevel(raw: unknown) {
  if (raw == null || raw === "") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

await startMqtt({
  onAddTicker: (s) => {
    try {
      addTicker(s);
      drafts.ticker = "";
      publishTextState(drafts);
      refreshSymbolSoon(s, refreshCartera);
      refreshCartera();
    } catch (e) {
      console.error("[ticker]", (e as Error).message);
    }
  },
  onSaveTicker: () => {
    try {
      const saved = upsertTicker({
        symbol: drafts.ticker,
        category: parseCategory(drafts.category),
        shares: drafts.shares,
        fairPrice: drafts.fairPrice,
      });
      publishTextState(drafts);
      refreshSymbolSoon(saved, refreshCartera);
      refreshCartera();
    } catch (e) {
      console.error("[ticker]", (e as Error).message);
    }
  },
  onRemoveTicker: () => {
    try {
      removeTicker(drafts.ticker);
      drafts.ticker = "";
      drafts.shares = 0;
      drafts.fairPrice = 0;
      drafts.category = "watchlist";
      publishTextState(drafts);
      refreshCartera();
    } catch (e) {
      console.error("[ticker]", (e as Error).message);
    }
  },
  onMoveTicker: (dir) => {
    try {
      moveTicker(drafts.ticker, dir);
      refreshCartera();
    } catch (e) {
      console.error("[ticker]", (e as Error).message);
    }
  },
  onTickerDraft: (s) => {
    const t = getTicker(s);
    if (!t || t.enabled !== 1) return;
    drafts.category = t.category;
    drafts.shares = t.shares;
    drafts.fairPrice = t.fair_price ?? 0;
    publishTextState(drafts);
  },
  onAddIdea: (title, claim, factor) => {
    try {
      addIdea(title, claim, factor || "iran");
      drafts.ideaTitle = "";
      drafts.ideaClaim = "";
      publishTextState(drafts);
    } catch (e) {
      console.error("[idea]", (e as Error).message);
    }
  },
  onRunJob: (id) => {
    void runJob(id);
  },
  onLiveUpsert: (raw) => {
    try {
      const body = JSON.parse(raw) as { symbol?: unknown; level?: unknown };
      const symbol = String(body.symbol ?? "").trim();
      if (!/^[A-Z.]{1,8}$/.test(symbol.toUpperCase())) {
        console.error("[ticker] símbolo inválido");
        return;
      }
      const existing = getTicker(symbol);
      const already = existing?.enabled === 1 && existing.category === "live";
      if (!already && listTickersByCategory("live").length >= LIVE_CAP) {
        console.error(`[ticker] ${symbol.toUpperCase()} no entra: la lista en vivo ya tiene ${LIVE_CAP}`);
        return;
      }
      const saved = upsertTicker({
        symbol,
        category: "live",
        tapeLevel: liveLevel(body.level),
      });
      publishTapeNow();
      if (!already) refreshSymbolSoon(saved, publishTapeNow);
    } catch (e) {
      console.error("[ticker]", (e as Error).message);
    }
  },
  onLiveRemove: (raw) => {
    const symbol = raw.trim();
    if (!symbol) return;
    try {
      removeTicker(symbol);
      publishTapeNow();
    } catch (e) {
      console.error("[ticker]", (e as Error).message);
    }
  },
  onReady: refreshCartera,
  drafts,
});

startApi();
startScheduler();
refreshCartera();

console.log(
  `[centinela] arranque · TZ=${config.tz} · ui=${config.previewUi} · mqtt=${config.mqttUrl || "off"} · jobs=${listJobs().length} · cotizaciones en cola aparte · salud=/api/health`,
);
