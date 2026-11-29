import fs from 'fs';
import path from 'path';
import {
  amendBybitOrderPrice,
  cancelBybitOrder,
  fetchBybitClosedPnl,
  fetchBybitJson,
  fetchBybitPrivateAccount,
  fetchBybitPrivateState,
  getAllBybitAccountsStatus,
  getBybitEnvConfig,
  getBybitNetworkDiagnostics,
  getDefaultBybitEnv,
  placeBybitOrder,
  triggerBybitKillSwitch,
} from './serverBybit';
import { buildIndicatorSeries, evaluatePointSignal, parseBybitKlines } from './src/engine/indicators';
import {
  ALL_SCANNER_ASSETS,
  ActivePosition,
  BotEvent,
  BotRunState,
  Candle,
  ClosedTrade,
  DEFAULT_STRATEGY_CONFIG,
  ExecutionMode,
  IndicatorPoint,
  PendingOrder,
  PrivateAccountSnapshot,
  PrivateEnv,
  PrivateExchangeStatus,
  StrategyConfig,
  formatBybitSymbol,
  resolveBybitCategory,
} from './src/engine/types';

interface TickerQuote {
  symbol: string;
  lastPrice: number;
  bidPrice: number;
  askPrice: number;
  price24hPcnt: number;
  turnover24h: number;
}

interface SignalSnapshot {
  base: string;
  symbol: string;
  displayPair: string;
  lastPrice: number;
  bidPrice: number;
  askPrice: number;
  zScore: number;
  rsi7: number;
  adx14: number;
  atr14: number;
  ema20: number;
  vwap: number;
  lastBarTime: number;
}

interface PersistedBotState {
  config: StrategyConfig;
  executionMode: ExecutionMode;
  privateEnv?: PrivateEnv;
  botState: BotRunState;
  paperEquity: number;
  closedTrades: ClosedTrade[];
  events: BotEvent[];
  migratedAssets?: string[];
  upgradedV2Execution?: boolean;
  positionOpenedAtById?: Record<string, number>;
  consecutiveLosses?: number;
  cooldownUntil?: number;
  lastSignalBarByBase?: Record<string, number>;
  dailyLossGuardDate?: string | null;
}

const DEFAULT_START_EQUITY = 25000;
const NEW_RECOMMENDED_ASSETS = ['ENA', 'WLD', 'HBAR', 'FARTCOIN'];
const STATE_FILE_PATH = path.resolve(process.cwd(), '.scalpengine-state.json');

function getUtcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function clampNum(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function sanitizeStrategyConfig(
  raw: Partial<StrategyConfig>,
  fallback: StrategyConfig = DEFAULT_STRATEGY_CONFIG
): StrategyConfig {
  const allowedAssets = new Set(ALL_SCANNER_ASSETS);
  const rawPairs = Array.isArray(raw.activePairs) ? raw.activePairs : fallback.activePairs;
  const activePairs = Array.from(
    new Set(rawPairs.filter((p): p is string => typeof p === 'string' && allowedAssets.has(p)))
  );
  const safeActivePairs = activePairs.length > 0 ? activePairs : [...fallback.activePairs];

  const rawPaused = Array.isArray(raw.pausedPairs) ? raw.pausedPairs : fallback.pausedPairs;
  const pausedPairs = Array.from(
    new Set(rawPaused.filter((p): p is string => typeof p === 'string' && allowedAssets.has(p)))
  );

  const preset =
    raw.preset === 'conservative' || raw.preset === 'balanced' || raw.preset === 'aggressive'
      ? raw.preset
      : fallback.preset;
  const marketType =
    raw.marketType === 'perp_usdt' || raw.marketType === 'perp_usdc' || raw.marketType === 'spot_margin'
      ? raw.marketType
      : fallback.marketType;
  const quoteCurrency =
    raw.quoteCurrency === 'USDT' || raw.quoteCurrency === 'USDC' || raw.quoteCurrency === 'EURQ'
      ? raw.quoteCurrency
      : fallback.quoteCurrency;
  const timeframe =
    raw.timeframe === '1' || raw.timeframe === '3' || raw.timeframe === '5'
      ? raw.timeframe
      : fallback.timeframe;
  const meanAnchor =
    raw.meanAnchor === 'ema20' || raw.meanAnchor === 'vwap' ? raw.meanAnchor : fallback.meanAnchor;
  const sizingMode =
    raw.sizingMode === 'percent' || raw.sizingMode === 'fixed' ? raw.sizingMode : fallback.sizingMode;
  const tpMode = raw.tpMode === 'mean' || raw.tpMode === 'atr' ? raw.tpMode : fallback.tpMode;

  const rsiLongMax = Math.round(clampNum(raw.rsiLongMax, fallback.rsiLongMax, 5, 45));
  const rsiShortMin = Math.round(
    clampNum(raw.rsiShortMin, fallback.rsiShortMin, Math.max(55, rsiLongMax + 10), 95)
  );

  const maxConcurrentPositions = Math.round(
    clampNum(raw.maxConcurrentPositions, fallback.maxConcurrentPositions, 1, 10)
  );

  return {
    preset,
    marketType,
    quoteCurrency,
    timeframe,
    activePairs: safeActivePairs,
    pausedPairs,
    postOnly: typeof raw.postOnly === 'boolean' ? raw.postOnly : fallback.postOnly,
    makerTakeProfit:
      typeof raw.makerTakeProfit === 'boolean' ? raw.makerTakeProfit : fallback.makerTakeProfit,
    limitOffsetTicks: clampNum(raw.limitOffsetTicks, fallback.limitOffsetTicks, 0, 15),
    orderTtlSec: Math.round(clampNum(raw.orderTtlSec, fallback.orderTtlSec, 5, 180)),
    meanAnchor,
    zScoreThreshold: Number(clampNum(raw.zScoreThreshold, fallback.zScoreThreshold, 1.2, 4.0).toFixed(2)),
    rsiLongMax,
    rsiShortMin,
    adxMax: Number(clampNum(raw.adxMax, fallback.adxMax, 10, 60).toFixed(1)),
    antiCrashAtrMult: Number(clampNum(raw.antiCrashAtrMult, fallback.antiCrashAtrMult, 1.5, 8.0).toFixed(1)),
    confirmCandleClose:
      typeof raw.confirmCandleClose === 'boolean' ? raw.confirmCandleClose : fallback.confirmCandleClose,
    htfTrendFilter:
      typeof raw.htfTrendFilter === 'boolean' ? raw.htfTrendFilter : fallback.htfTrendFilter,
    wickConfirmFilter:
      typeof raw.wickConfirmFilter === 'boolean' ? raw.wickConfirmFilter : fallback.wickConfirmFilter,
    minWickRatioPct: Math.round(clampNum(raw.minWickRatioPct, fallback.minWickRatioPct, 5, 60)),
    sizingMode,
    positionPercent: Number(clampNum(raw.positionPercent, fallback.positionPercent, 1, 35).toFixed(1)),
    positionFixedUsd: Math.round(clampNum(raw.positionFixedUsd, fallback.positionFixedUsd, 10, 100000)),
    leverage: Math.round(clampNum(raw.leverage, fallback.leverage, 1, 10)),
    tpMode,
    tpAtrMult: Number(clampNum(raw.tpAtrMult, fallback.tpAtrMult, 0.5, 6.0).toFixed(2)),
    slAtrMult: Number(clampNum(raw.slAtrMult, fallback.slAtrMult, 0.8, 5.0).toFixed(2)),
    timeStopMinutes: Math.round(clampNum(raw.timeStopMinutes, fallback.timeStopMinutes, 3, 120)),
    maxConcurrentPositions,
    maxSameSidePositions: Math.round(
      clampNum(raw.maxSameSidePositions, fallback.maxSameSidePositions, 1, maxConcurrentPositions)
    ),
    dailyMaxLossPct: Number(clampNum(raw.dailyMaxLossPct, fallback.dailyMaxLossPct, 0.5, 25).toFixed(1)),
    maxConsecutiveLosses: Math.round(
      clampNum(raw.maxConsecutiveLosses, fallback.maxConsecutiveLosses, 1, 15)
    ),
    cooldownMinutes: Math.round(clampNum(raw.cooldownMinutes, fallback.cooldownMinutes, 5, 720)),
    makerFeePct: Number(clampNum(raw.makerFeePct, fallback.makerFeePct, -0.05, 0.5).toFixed(4)),
    takerFeePct: Number(clampNum(raw.takerFeePct, fallback.takerFeePct, 0, 0.5).toFixed(4)),
    slippagePct: Number(clampNum(raw.slippagePct, fallback.slippagePct, 0, 1.0).toFixed(3)),
  };
}

class ServerBotDaemon {
  private config: StrategyConfig = { ...DEFAULT_STRATEGY_CONFIG };
  private executionMode: ExecutionMode = 'paper';
  private privateEnv: PrivateEnv = getDefaultBybitEnv();
  private botState: BotRunState = 'RUNNING';
  private paperEquity: number = DEFAULT_START_EQUITY;

  private activePositions: ActivePosition[] = [];
  private pendingOrders: PendingOrder[] = [];
  private closedTrades: ClosedTrade[] = [];
  private exchangeClosedTrades: ClosedTrade[] = [];
  private events: BotEvent[] = [];
  private migratedAssets: string[] = [...NEW_RECOMMENDED_ASSETS];
  private upgradedV2Execution = true;

  private privateAccount: PrivateAccountSnapshot = {
    equity: 0,
    availableBalance: 0,
    walletBalance: 0,
    unrealizedPnl: 0,
    updatedAt: null,
    error: null,
  };

  private candlesByBase: Record<string, Candle[]> = {};
  private tickersBySymbol: Record<string, TickerQuote> = {};
  private latestSignalsByBase: Record<string, SignalSnapshot> = {};

  private consecutiveLosses = 0;
  private cooldownUntil = 0;
  private dailyLossGuardDate: string | null = null;
  private lastApiKeyErrorAlertKey: string | null = null;
  private lastSignalBarByBase: Record<string, number> = {};
  private lastAdxWarnByBase: Record<string, number> = {};
  private inFlightOrders = new Set<string>();
  private inFlightCancellations = new Set<string>();
  private inFlightClosures = new Set<string>();
  private inFlightTpSync = new Set<string>();
  private tpOrderByPosId: Record<
    string,
    { orderId: string; price: number; qtyStr: string; updatedAt: number }
  > = {};
  private tpSyncRetryAfterByPosId: Record<string, number> = {};
  private positionOpenedAtById: Record<string, number> = {};
  private positionIdxById: Record<string, number> = {};
  private positionRawSizeById: Record<string, string> = {};
  private closeRetryAfterById: Record<string, number> = {};
  private orderMetaBySymbol: Record<
    string,
    {
      zScoreAtEntry: number;
      rsiAtEntry: number;
      adxAtEntry: number;
      tpPrice: number;
      slPrice: number;
      expiresAt: number;
      submittedAt: number;
    }
  > = {};

  private startedAt = Date.now();
  private lastMarketSyncAt: number | null = null;
  private lastMarketError: string | null = null;
  private lastExchangeSyncAt = 0;
  private lastClosedPnlSyncAt = 0;
  private isRefreshingKlines = false;
  private isEvaluatingTick = false;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.loadPersistedState();
    const envCfg = getBybitEnvConfig(this.privateEnv);
    if (!envCfg.configured) {
      // Fallback to demo if configured, else paper
      const demoCfg = getBybitEnvConfig('demo');
      if (demoCfg.configured) {
        this.privateEnv = 'demo';
      } else {
        this.executionMode = 'paper';
      }
    }
    const finalCfg = getBybitEnvConfig(this.privateEnv);
    const envLabel = finalCfg.env === 'mainnet' ? 'BYBIT REAL LIVE' : `BYBIT ${finalCfg.env.toUpperCase()}`;
    this.pushEvent({
      category: 'SYSTEM',
      tag: '24/7 DAEMON',
      badgeText: envLabel,
      message: finalCfg.configured
        ? `Uruchomiono autonomiczny silnik 24/7 na serwerze (Tryb: ${this.executionMode === 'exchange' ? envLabel : 'PAPER'}, Klucz: ${finalCfg.keyMask}).`
        : 'Uruchomiono autonomiczny silnik 24/7 na serwerze w trybie PAPER (brak kluczy Bybit w zmiennych środowiskowych).',
    });
  }

  private loadPersistedState() {
    try {
      if (fs.existsSync(STATE_FILE_PATH)) {
        const raw = fs.readFileSync(STATE_FILE_PATH, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<PersistedBotState>;
        if (parsed.config) {
          this.config = sanitizeStrategyConfig(parsed.config, DEFAULT_STRATEGY_CONFIG);
          const prevMigrated = new Set(Array.isArray(parsed.migratedAssets) ? parsed.migratedAssets : []);
          const toAdd = NEW_RECOMMENDED_ASSETS.filter(
            (asset) => !prevMigrated.has(asset) && !this.config.activePairs.includes(asset)
          );
          if (toAdd.length > 0) {
            this.config = {
              ...this.config,
              activePairs: [...this.config.activePairs, ...toAdd],
            };
            this.schedulePersist();
          }
          this.migratedAssets = Array.from(new Set([...prevMigrated, ...NEW_RECOMMENDED_ASSETS]));

          // One-time gentle V2 execution upgrade (Package 1 + Package 2 defaults) for legacy saved configs
          if (!parsed.upgradedV2Execution) {
            this.config = {
              ...this.config,
              makerTakeProfit: true,
              confirmCandleClose: true,
              htfTrendFilter: true,
              wickConfirmFilter: true,
              minWickRatioPct: 20,
              maxSameSidePositions: Math.min(this.config.maxConcurrentPositions, 2),
              timeStopMinutes: this.config.timeStopMinutes === 30 ? 45 : this.config.timeStopMinutes,
            };
            this.upgradedV2Execution = true;
            this.schedulePersist();
          }
        }
        if (parsed.botState === 'RUNNING' || parsed.botState === 'PAUSED' || parsed.botState === 'HALTED') {
          this.botState = parsed.botState;
        }
        if (typeof parsed.paperEquity === 'number' && Number.isFinite(parsed.paperEquity) && parsed.paperEquity > 0) {
          this.paperEquity = parsed.paperEquity;
        }
        if (Array.isArray(parsed.closedTrades)) {
          this.closedTrades = parsed.closedTrades.slice(0, 500);
        }
        if (Array.isArray(parsed.events)) {
          this.events = parsed.events.slice(0, 100);
        }
        if (parsed.positionOpenedAtById && typeof parsed.positionOpenedAtById === 'object') {
          this.positionOpenedAtById = { ...parsed.positionOpenedAtById };
        }
        if (typeof parsed.consecutiveLosses === 'number' && Number.isFinite(parsed.consecutiveLosses)) {
          this.consecutiveLosses = Math.max(0, Math.round(parsed.consecutiveLosses));
        }
        if (typeof parsed.cooldownUntil === 'number' && Number.isFinite(parsed.cooldownUntil)) {
          this.cooldownUntil = Math.max(0, parsed.cooldownUntil);
        }
        if (parsed.lastSignalBarByBase && typeof parsed.lastSignalBarByBase === 'object') {
          this.lastSignalBarByBase = { ...parsed.lastSignalBarByBase };
        }
        if (typeof parsed.dailyLossGuardDate === 'string' && parsed.dailyLossGuardDate.length === 10) {
          this.dailyLossGuardDate = parsed.dailyLossGuardDate;
        }
        if (
          parsed.privateEnv === 'demo' ||
          parsed.privateEnv === 'mainnet' ||
          parsed.privateEnv === 'testnet'
        ) {
          this.privateEnv = parsed.privateEnv;
        }
        const envCfg = getBybitEnvConfig(this.privateEnv);
        if (parsed.executionMode === 'exchange' && envCfg.configured) {
          this.executionMode = 'exchange';
        } else if (parsed.executionMode === 'paper') {
          this.executionMode = 'paper';
        } else if (envCfg.configured) {
          this.executionMode = 'exchange';
        }
        return;
      }
    } catch {
      // ignore invalid state file
    }

    // Fresh container (e.g. Railway deploy with env vars set): auto-enable configured default env (demo by default for safety)
    const defaultCfg = getBybitEnvConfig(this.privateEnv);
    if (defaultCfg.configured) {
      this.executionMode = 'exchange';
    }
  }

  private writeStateToDiskSync() {
    try {
      const payload: PersistedBotState = {
        config: this.config,
        executionMode: this.executionMode,
        privateEnv: this.privateEnv,
        botState: this.botState,
        paperEquity: this.paperEquity,
        closedTrades: this.closedTrades.slice(0, 500),
        events: this.events.slice(0, 100),
        migratedAssets: this.migratedAssets,
        upgradedV2Execution: this.upgradedV2Execution,
        positionOpenedAtById: this.positionOpenedAtById,
        consecutiveLosses: this.consecutiveLosses,
        cooldownUntil: this.cooldownUntil,
        lastSignalBarByBase: this.lastSignalBarByBase,
        dailyLossGuardDate: this.dailyLossGuardDate,
      };
      fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(payload), 'utf-8');
    } catch {
      // ignore read-only container filesystem
    }
  }

  private schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.writeStateToDiskSync();
    }, 1000);
  }

  public flushPersistNow() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.writeStateToDiskSync();
  }

  private pushEvent(ev: Omit<BotEvent, 'id' | 'timestamp'>) {
    this.events = [
      {
        ...ev,
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: Date.now(),
      },
      ...this.events.slice(0, 99),
    ];
    this.schedulePersist();
  }

  public getPrivateEnv(): PrivateEnv {
    return this.privateEnv;
  }

  public start() {
    void this.refreshKlines();
    if (getBybitEnvConfig(this.privateEnv).configured) {
      void this.syncExchangeState();
    }

    setInterval(() => {
      void this.refreshKlines();
    }, 15000);

    setInterval(() => {
      void this.tickLoop();
    }, 2000);
  }

  private async refreshKlines() {
    if (this.isRefreshingKlines) return;
    this.isRefreshingKlines = true;
    try {
      const cfg = this.config;
      const basesToLoad = Array.from(new Set([...ALL_SCANNER_ASSETS, ...cfg.activePairs]));
      const batchSize = 6;
      let loadedCount = 0;
      let firstError: string | null = null;

      for (let i = 0; i < basesToLoad.length; i += batchSize) {
        const chunk = basesToLoad.slice(i, i + batchSize);
        await Promise.all(
          chunk.map(async (base) => {
            const { symbol, category } = formatBybitSymbol(base, cfg.marketType, cfg.quoteCurrency);
            try {
              const endpoint = `/v5/market/kline?category=${encodeURIComponent(category)}&symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(cfg.timeframe)}&limit=120`;
              const { data } = await fetchBybitJson<{ result?: { list?: string[][] } }>(endpoint, 3000);
              if (Array.isArray(data?.result?.list)) {
                const parsed = parseBybitKlines(data.result.list);
                if (parsed.length > 0) {
                  this.candlesByBase[base] = parsed;
                  loadedCount++;
                }
              }
            } catch (err) {
              if (!firstError) {
                firstError = err instanceof Error ? err.message : 'Bybit market error';
              }
            }
          })
        );
      }
      if (loadedCount > 0) {
        this.lastMarketSyncAt = Date.now();
        this.lastMarketError = null;
      } else if (firstError) {
        this.lastMarketError = firstError;
      }
    } finally {
      this.isRefreshingKlines = false;
    }
  }

  private resolveSymbolDisplay(symbol: string): {
    base: string;
    displayPair: string;
    snapshot?: SignalSnapshot;
  } {
    const bySymbol = Object.values(this.latestSignalsByBase).find((s) => s.symbol === symbol);
    if (bySymbol) {
      return { base: bySymbol.base, displayPair: bySymbol.displayPair, snapshot: bySymbol };
    }
    for (const base of ALL_SCANNER_ASSETS) {
      const formatted = formatBybitSymbol(base, this.config.marketType, this.config.quoteCurrency);
      if (formatted.symbol === symbol || symbol.startsWith(base)) {
        return {
          base,
          displayPair: symbol.endsWith('PERP')
            ? `${base}/USDC Perp`
            : symbol.endsWith('USDT')
              ? `${base}/USDT`
              : symbol.endsWith('USDC')
                ? `${base}/USDC`
                : symbol,
          snapshot: this.latestSignalsByBase[base],
        };
      }
    }
    return { base: symbol.replace(/(USDT|USDC|PERP)$/, ''), displayPair: symbol };
  }

  private recordClosedTrade(
    pos: ActivePosition,
    exitPrice: number,
    exitReason: ClosedTrade['exitReason'],
    isMakerExit: boolean
  ) {
    const cfg = this.config;
    const feeRate = (isMakerExit ? cfg.makerFeePct : cfg.takerFeePct) / 100;
    const exitFeeUsd = pos.qty * exitPrice * feeRate;
    const grossPnlUsd =
      pos.side === 'LONG'
        ? (exitPrice - pos.entryPrice) * pos.qty
        : (pos.entryPrice - exitPrice) * pos.qty;
    const totalFees = pos.entryFeeUsd + exitFeeUsd;
    const netPnlUsd = grossPnlUsd - totalFees;
    const netPnlPct = pos.notionalUsd > 0 ? (netPnlUsd / pos.notionalUsd) * 100 : 0;
    const now = Date.now();

    const closed: ClosedTrade = {
      id: pos.id,
      base: pos.base,
      symbol: pos.symbol,
      displayPair: pos.displayPair,
      side: pos.side,
      entryPrice: pos.entryPrice,
      exitPrice,
      notionalUsd: pos.notionalUsd,
      qty: pos.qty,
      leverage: pos.leverage,
      grossPnlUsd,
      feesUsd: totalFees,
      netPnlUsd,
      netPnlPct,
      isMakerEntry: pos.isMakerEntry,
      isMakerExit,
      exitReason,
      openedAt: pos.openedAt,
      closedAt: now,
      durationSec: Math.max(1, Math.round((now - pos.openedAt) / 1000)),
      zScoreAtEntry: pos.zScoreAtEntry,
      rsiAtEntry: pos.rsiAtEntry,
      adxAtEntry: pos.adxAtEntry,
    };

    if (this.executionMode === 'exchange') {
      this.exchangeClosedTrades = [closed, ...this.exchangeClosedTrades.slice(0, 4999)];
      this.lastClosedPnlSyncAt = 0;
    } else {
      this.closedTrades = [closed, ...this.closedTrades.slice(0, 499)];
      this.paperEquity += netPnlUsd;
    }

    if (netPnlUsd < 0) {
      this.consecutiveLosses += 1;
      if (this.consecutiveLosses >= cfg.maxConsecutiveLosses) {
        this.cooldownUntil = now + cfg.cooldownMinutes * 60000;
        this.consecutiveLosses = 0;
        this.pushEvent({
          category: 'WARNING',
          tag: 'COOLDOWN',
          symbol: pos.displayPair,
          message: `Osiągnięto limit ${cfg.maxConsecutiveLosses} strat z rzędu — pauza nowych wejść na ${cfg.cooldownMinutes} min.`,
        });
      }
    } else {
      this.consecutiveLosses = 0;
    }

    this.pushEvent({
      category: 'EXIT',
      tag:
        exitReason === 'TP_HIT'
          ? 'TP HIT'
          : exitReason === 'SL_HIT'
            ? 'SL HIT'
            : exitReason === 'TIME_STOP'
              ? 'TIME-STOP'
              : 'ZAMKNIĘCIE',
      symbol: pos.displayPair,
      pnlUsd: netPnlUsd,
      message: `${pos.displayPair} (${pos.side}) zamknięto po $${exitPrice.toFixed(exitPrice > 100 ? 2 : 4)} (${netPnlPct >= 0 ? '+' : ''}${netPnlPct.toFixed(2)}% netto).`,
    });
    this.schedulePersist();
  }

  public async syncExchangeState(forceClosedPnl = false): Promise<boolean> {
    const activeEnv = this.privateEnv;
    const envCfg = getBybitEnvConfig(activeEnv);
    if (!envCfg.configured) {
      const missingHint =
        activeEnv === 'mainnet'
          ? 'Brak kluczy BYBIT_LIVE_API_KEY / BYBIT_LIVE_API_SECRET w zmiennych środowiskowych.'
          : 'Brak kluczy BYBIT_DEMO_API_KEY / BYBIT_DEMO_API_SECRET (lub BYBIT_API_KEY / BYBIT_API_SECRET) w zmiennych środowiskowych.';
      this.privateAccount = {
        equity: 0,
        availableBalance: 0,
        walletBalance: 0,
        unrealizedPnl: 0,
        updatedAt: null,
        error: missingHint,
      };
      return false;
    }

    const cfg = this.config;
    const category = resolveBybitCategory(cfg.marketType);
    try {
      const [acct, state] = await Promise.all([
        fetchBybitPrivateAccount(activeEnv),
        fetchBybitPrivateState(category, activeEnv),
      ]);

      this.privateAccount = {
        equity: acct.equity,
        availableBalance: acct.availableBalance,
        walletBalance: acct.walletBalance,
        unrealizedPnl: acct.unrealizedPnl,
        updatedAt: Date.now(),
        error: null,
      };
      this.lastApiKeyErrorAlertKey = null;
      this.lastExchangeSyncAt = Date.now();

      if (this.executionMode !== 'exchange') {
        return true;
      }

      const openPosKeySet = new Set<string>(
        state.positions.map((p) => `${String(p.symbol || '')}-${String(p.side || '')}`)
      );

      // Separate resting reduceOnly Limit TP orders from entry PendingOrders
      const nextTpMap: Record<
        string,
        { orderId: string; price: number; qtyStr: string; updatedAt: number }
      > = {};
      const entryOrdersRaw = state.orders.filter((o) => {
        const isReduceOnlyLimit = Boolean(o.reduceOnly) && o.orderType === 'Limit';
        if (!isReduceOnlyLimit) return true;
        // A Sell reduceOnly order belongs to a Buy (LONG) position, and vice versa
        const posSide = o.side === 'Sell' ? 'Buy' : 'Sell';
        const posId = `${o.symbol}-${posSide}`;
        if (openPosKeySet.has(posId)) {
          const prev = this.tpOrderByPosId[posId];
          nextTpMap[posId] = {
            orderId: o.orderId,
            price: Number(o.price || 0),
            qtyStr: String(o.qty || ''),
            updatedAt: prev?.orderId === o.orderId ? prev.updatedAt : Date.now(),
          };
        } else if (!this.inFlightCancellations.has(o.orderId)) {
          // Orphaned reduceOnly TP order left after position closed -> cancel cleanly
          this.inFlightCancellations.add(o.orderId);
          void cancelBybitOrder(category, o.symbol, o.orderId, activeEnv)
            .catch(() => {})
            .finally(() => this.inFlightCancellations.delete(o.orderId));
        }
        return false;
      });
      this.tpOrderByPosId = nextTpMap;

      const nextOrders: PendingOrder[] = entryOrdersRaw.map((o) => {
        const { base, displayPair, snapshot } = this.resolveSymbolDisplay(o.symbol);
        const meta = this.orderMetaBySymbol[o.symbol];
        const limitPrice = Number(o.price || snapshot?.lastPrice || 0);
        const qty = Number(o.qty || 0);
        const createdAt = Number(o.createdTime || Date.now());
        return {
          id: o.orderId,
          base,
          symbol: o.symbol,
          displayPair,
          side: o.side === 'Buy' ? 'LONG' : 'SHORT',
          limitPrice,
          notionalUsd: limitPrice * qty,
          qty,
          leverage: cfg.leverage,
          tpPrice: Number(o.takeProfit || meta?.tpPrice || limitPrice),
          slPrice: Number(o.stopLoss || meta?.slPrice || limitPrice),
          createdAt,
          ttlSec: cfg.orderTtlSec,
          expiresAt: meta?.expiresAt ?? createdAt + cfg.orderTtlSec * 1000,
          zScoreAtEntry: meta?.zScoreAtEntry ?? snapshot?.zScore ?? 0,
          rsiAtEntry: meta?.rsiAtEntry ?? snapshot?.rsi7 ?? 50,
          adxAtEntry: meta?.adxAtEntry ?? snapshot?.adx14 ?? 20,
        };
      });

      const nextOpenIds = new Set<string>();
      const nextPositions: ActivePosition[] = state.positions.map((p) => {
        const symbol = String(p.symbol || '');
        const posId = `${symbol}-${p.side}`;
        nextOpenIds.add(posId);
        this.positionIdxById[posId] = Number(p.positionIdx || 0);
        if (p.size) {
          this.positionRawSizeById[posId] = String(p.size);
        }

        const { base, displayPair, snapshot } = this.resolveSymbolDisplay(symbol);
        const meta = this.orderMetaBySymbol[symbol];
        const entryPrice = Number(p.avgPrice || p.entryPrice || 0);
        const markPrice = Number(p.markPrice || snapshot?.lastPrice || entryPrice);
        const qty = Number(p.size || 0);
        const notionalUsd = Number(p.positionValue || qty * markPrice);
        const leverage = Number(p.leverage || cfg.leverage || 1);
        const uPnlUsd = Number(p.unrealisedPnl || 0);
        const side: 'LONG' | 'SHORT' = p.side === 'Buy' ? 'LONG' : 'SHORT';
        const rawTp = Number(p.takeProfit || 0);
        const rawSl = Number(p.stopLoss || 0);
        const restingMakerTp = this.tpOrderByPosId[posId]?.price || 0;
        const tpPrice =
          restingMakerTp > 0
            ? restingMakerTp
            : rawTp > 0
              ? rawTp
              : meta?.tpPrice && meta.tpPrice > 0
                ? meta.tpPrice
                : side === 'LONG'
                  ? entryPrice * 1.003
                  : entryPrice * 0.997;
        const slPrice =
          rawSl > 0
            ? rawSl
            : meta?.slPrice && meta.slPrice > 0
              ? meta.slPrice
              : side === 'LONG'
                ? entryPrice * 0.995
                : entryPrice * 1.005;

        // Preserve true open timestamp locally so Bybit's 8h funding settlement (updatedTime) never resets the Time-Stop clock
        let openedAt = this.positionOpenedAtById[posId];
        if (!openedAt || !Number.isFinite(openedAt) || openedAt <= 0) {
          const existingPos = this.activePositions.find((ap) => ap.id === posId);
          if (existingPos && existingPos.openedAt > 0) {
            openedAt = existingPos.openedAt;
          } else if (meta?.submittedAt && Date.now() - meta.submittedAt < 6 * 3600_000) {
            openedAt = meta.submittedAt;
          } else {
            openedAt = Number(p.updatedTime || p.createdTime || Date.now());
          }
          this.positionOpenedAtById[posId] = openedAt;
          this.schedulePersist();
        }

        return {
          id: posId,
          base,
          symbol,
          displayPair,
          side,
          entryPrice,
          markPrice,
          notionalUsd,
          qty,
          leverage,
          tpPrice,
          slPrice,
          entryFeeUsd: notionalUsd * ((cfg.postOnly ? cfg.makerFeePct : cfg.takerFeePct) / 100),
          isMakerEntry: cfg.postOnly,
          openedAt,
          timeStopMinutes: cfg.timeStopMinutes,
          zScoreAtEntry: meta?.zScoreAtEntry ?? snapshot?.zScore ?? 0,
          rsiAtEntry: meta?.rsiAtEntry ?? snapshot?.rsi7 ?? 50,
          adxAtEntry: meta?.adxAtEntry ?? snapshot?.adx14 ?? 20,
          unrealizedPnlUsd: uPnlUsd,
          unrealizedPnlPct: notionalUsd > 0 ? (uPnlUsd / notionalUsd) * 100 : 0,
        };
      });

      // Clean up tracking maps for positions that are no longer open on Bybit
      for (const trackedId of Object.keys(this.positionOpenedAtById)) {
        if (!nextOpenIds.has(trackedId)) {
          delete this.positionOpenedAtById[trackedId];
          delete this.positionIdxById[trackedId];
          delete this.positionRawSizeById[trackedId];
          delete this.closeRetryAfterById[trackedId];
          delete this.tpSyncRetryAfterByPosId[trackedId];
        }
      }

      // Detect positions closed directly on Bybit (e.g. Maker Limit TP or hardware SL hit)
      let positionDisappeared = false;
      for (const prevPos of this.activePositions) {
        const stillOpen = nextPositions.some(
          (np) => np.symbol === prevPos.symbol && np.side === prevPos.side
        );
        if (!stillOpen && !this.inFlightClosures.has(prevPos.id)) {
          positionDisappeared = true;
          const { snapshot } = this.resolveSymbolDisplay(prevPos.symbol);
          const exitPrice = snapshot?.lastPrice ?? prevPos.markPrice;
          const tpDist = Math.abs(exitPrice - prevPos.tpPrice);
          const slDist = Math.abs(exitPrice - prevPos.slPrice);
          const inferredReason: ClosedTrade['exitReason'] = tpDist <= slDist ? 'TP_HIT' : 'SL_HIT';
          const isMakerExit = inferredReason === 'TP_HIT' && cfg.makerTakeProfit;
          this.recordClosedTrade(prevPos, exitPrice, inferredReason, isMakerExit);
        }
      }

      this.pendingOrders = nextOrders;
      this.activePositions = nextPositions;

      // Sync authoritative Bybit realized closed-pnl history every 45s or right after a position closes
      if (
        category === 'linear' &&
        (forceClosedPnl || positionDisappeared || Date.now() - this.lastClosedPnlSyncAt >= 45000)
      ) {
        try {
          const rawClosed = await fetchBybitClosedPnl(35, activeEnv);
          this.lastClosedPnlSyncAt = Date.now();
          const localHints = [...this.exchangeClosedTrades];

          const mappedBybit: ClosedTrade[] = rawClosed.map((row) => {
            const { base, displayPair } = this.resolveSymbolDisplay(row.symbol);
            const side: 'LONG' | 'SHORT' = row.side === 'Sell' ? 'LONG' : 'SHORT';
            const entryPrice = Number(row.avgEntryPrice || 0);
            const exitPrice = Number(row.avgExitPrice || 0);
            const qty = Number(row.closedSize || row.qty || 0);
            const notionalUsd = Number(row.cumEntryValue || entryPrice * qty);
            const leverage = Math.max(1, Number(row.leverage || cfg.leverage || 1));
            const openFee = Math.abs(Number(row.openFee || 0));
            const closeFee = Math.abs(Number(row.closeFee || 0));
            const feesUsd = openFee + closeFee;
            const netPnlUsd = Number(row.closedPnl || 0);
            const grossPnlUsd = netPnlUsd + feesUsd;
            const netPnlPct = notionalUsd > 0 ? (netPnlUsd / notionalUsd) * 100 : 0;
            const openedAt = Number(row.createdTime || Date.now());
            const closedAt = Number(row.updatedTime || Date.now());

            const matchedLocal = localHints.find(
              (lt) =>
                lt.symbol === row.symbol &&
                Math.abs(lt.closedAt - closedAt) <= 120_000
            );

            return {
              id: `bybit-${row.orderId}-${row.updatedTime}-${row.closedSize}`,
              base,
              symbol: row.symbol,
              displayPair,
              side,
              entryPrice,
              exitPrice,
              notionalUsd,
              qty,
              leverage,
              grossPnlUsd,
              feesUsd,
              netPnlUsd,
              netPnlPct,
              isMakerEntry: matchedLocal?.isMakerEntry ?? cfg.postOnly,
              isMakerExit: matchedLocal?.isMakerExit ?? false,
              exitReason: matchedLocal?.exitReason ?? 'EXCHANGE_CLOSE',
              openedAt,
              closedAt,
              durationSec: Math.max(1, Math.round((closedAt - openedAt) / 1000)),
              zScoreAtEntry: matchedLocal?.zScoreAtEntry ?? 0,
              rsiAtEntry: matchedLocal?.rsiAtEntry ?? 50,
              adxAtEntry: matchedLocal?.adxAtEntry ?? 20,
            };
          });

          // Retain very recent local records (<45s) if Bybit closed-pnl hasn't indexed them yet
          const recentUnmatched = localHints.filter(
            (lt) =>
              !lt.id.startsWith('bybit-') &&
              Date.now() - lt.closedAt < 45_000 &&
              !mappedBybit.some(
                (bt) => bt.symbol === lt.symbol && Math.abs(bt.closedAt - lt.closedAt) <= 120_000
              )
          );

          this.exchangeClosedTrades = [...recentUnmatched, ...mappedBybit]
            .sort((a, b) => b.closedAt - a.closedAt)
            .slice(0, 5000);
        } catch {
          // keep cached exchangeClosedTrades on transient closed-pnl API error
        }
      }

      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Błąd połączenia z Bybit Private API';
      this.privateAccount = {
        ...this.privateAccount,
        error: errMsg,
      };
      const isExpired = /\b33004\b|api key has expired|key.*expired/i.test(errMsg);
      const isAuthErr =
        isExpired || /\b10003\b|\b10004\b|\b10005\b|\b10010\b|invalid api|permission denied|unmatched ip/i.test(errMsg);
      if (isAuthErr) {
        const alertKey = `${activeEnv}:${errMsg}`;
        if (this.lastApiKeyErrorAlertKey !== alertKey) {
          this.lastApiKeyErrorAlertKey = alertKey;
          const envLabel = activeEnv === 'mainnet' ? 'BYBIT REAL LIVE' : `BYBIT ${activeEnv.toUpperCase()}`;
          this.pushEvent({
            category: 'WARNING',
            tag: isExpired ? 'KLUCZ API WYGASŁ' : 'BŁĄD KLUCZA API',
            badgeText: envCfg.keyMask ?? undefined,
            message: isExpired
              ? `${envLabel}: Klucz API (${envCfg.keyMask ?? '—'}) wygasł (${errMsg}). Wymień klucz w zmiennych środowiskowych, aby wznowić handel.`
              : `${envLabel}: Problem z autoryzacją klucza API (${errMsg}).`,
          });
        }
      }
      return false;
    }
  }

  private async submitExchangeOrder(params: {
    snapshot: SignalSnapshot;
    side: 'LONG' | 'SHORT';
    limitPrice: number;
    notionalUsd: number;
    tpPrice: number;
    slPrice: number;
    isManual: boolean;
  }): Promise<{ ok: boolean; error?: string; orderId?: string }> {
    const { snapshot: s, side, limitPrice, notionalUsd, tpPrice, slPrice, isManual } = params;
    if (this.inFlightOrders.has(s.symbol)) {
      return { ok: false, error: 'Zlecenie jest już wysyłane dla tej pary.' };
    }

    const cfg = this.config;
    if (!Number.isFinite(notionalUsd) || notionalUsd < 5.5) {
      const msg = `Wartość zlecenia ($${notionalUsd.toFixed(2)}) jest poniżej bezpiecznego minimum Bybit ($5.50).`;
      this.pushEvent({
        category: 'WARNING',
        tag: 'MIN NOTIONAL',
        symbol: s.displayPair,
        message: `${s.displayPair} ${side} odrzucone: ${msg}`,
      });
      return { ok: false, error: msg };
    }

    const requiredMargin = notionalUsd / Math.max(1, cfg.leverage);
    if (
      this.privateAccount.updatedAt &&
      requiredMargin > this.privateAccount.availableBalance * 0.96
    ) {
      const msg = `Niewystarczające wolne saldo ($${this.privateAccount.availableBalance.toFixed(2)} dostępne vs $${requiredMargin.toFixed(2)} wymagany depozyt).`;
      this.pushEvent({
        category: 'WARNING',
        tag: 'BRAK DEPOZYTU',
        symbol: s.displayPair,
        message: `${s.displayPair} ${side} odrzucone: ${msg}`,
      });
      return { ok: false, error: msg };
    }

    this.inFlightOrders.add(s.symbol);
    const category = resolveBybitCategory(cfg.marketType);
    const now = Date.now();
    this.orderMetaBySymbol[s.symbol] = {
      zScoreAtEntry: s.zScore,
      rsiAtEntry: s.rsi7,
      adxAtEntry: s.adx14,
      tpPrice,
      slPrice,
      expiresAt: now + cfg.orderTtlSec * 1000,
      submittedAt: now,
    };

    try {
      const activeEnv = this.privateEnv;
      const res = await placeBybitOrder(
        {
          category,
          symbol: s.symbol,
          side: side === 'LONG' ? 'Buy' : 'Sell',
          orderType: isManual || cfg.postOnly ? 'Limit' : 'Market',
          qtyUsd: notionalUsd,
          price: limitPrice,
          postOnly: isManual ? true : cfg.postOnly,
          leverage: cfg.leverage,
          isSpotMargin: cfg.marketType === 'spot_margin',
          // When makerTakeProfit is ON, TP is managed as a resting reduceOnly Limit Post-Only order (0.02% Maker fee)
          // while hardware Stop Loss remains natively attached on Bybit for instant protection.
          tpPrice: category === 'linear' && !cfg.makerTakeProfit ? tpPrice : undefined,
          slPrice: category === 'linear' ? slPrice : undefined,
        },
        activeEnv
      );

      const envUpper = activeEnv === 'mainnet' ? 'REAL LIVE' : activeEnv.toUpperCase();
      this.pushEvent({
        category: 'SIGNAL',
        tag: isManual ? 'BYBIT RĘCZNE' : 'BYBIT SYGNAŁ',
        symbol: s.displayPair,
        badgeText: side,
        message: `${s.displayPair} Wysłano zlecenie ${side} na Bybit ${envUpper} (${res.qty} @ $${res.price}, ID: ${String(res.orderId || '').slice(-6)}).`,
      });
      await this.syncExchangeState();
      return { ok: true, orderId: res.orderId };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Błąd wysyłki zlecenia';
      this.pushEvent({
        category: 'WARNING',
        tag: 'BŁĄD BYBIT',
        symbol: s.displayPair,
        message: `${s.displayPair} ${side} odrzucone: ${errMsg}`,
      });
      return { ok: false, error: errMsg };
    } finally {
      this.inFlightOrders.delete(s.symbol);
    }
  }

  private async ensureExchangeMakerTpOrder(
    pos: ActivePosition,
    targetTpPrice: number,
    liveBid: number,
    liveAsk: number
  ): Promise<void> {
    if (this.executionMode !== 'exchange') return;
    const category = resolveBybitCategory(this.config.marketType);
    if (category !== 'linear') return;
    if (this.inFlightTpSync.has(pos.id) || this.inFlightClosures.has(pos.id)) return;

    const now = Date.now();
    if (now < (this.tpSyncRetryAfterByPosId[pos.id] || 0)) return;
    if (!Number.isFinite(targetTpPrice) || targetTpPrice <= 0) return;

    // Ensure Post-Only limit price stays strictly passive on the book
    let safeTpPrice = targetTpPrice;
    if (pos.side === 'LONG' && liveAsk > 0 && safeTpPrice <= liveAsk) {
      safeTpPrice = liveAsk * 1.0001;
    } else if (pos.side === 'SHORT' && liveBid > 0 && safeTpPrice >= liveBid) {
      safeTpPrice = liveBid * 0.9999;
    }

    const existing = this.tpOrderByPosId[pos.id];
    const exactQtyStr = this.positionRawSizeById[pos.id];
    if (existing) {
      const priceDiffPct =
        existing.price > 0 ? Math.abs(safeTpPrice - existing.price) / existing.price : 1;
      const qtyChanged = Boolean(exactQtyStr && existing.qtyStr && existing.qtyStr !== exactQtyStr);
      // Throttle amends to once per 12s and only if dynamic EMA20 shifted >= 0.05% (5 bps)
      if (!qtyChanged && (priceDiffPct < 0.0005 || now - existing.updatedAt < 12000)) {
        return;
      }
    }

    this.inFlightTpSync.add(pos.id);
    const activeEnv = this.privateEnv;
    try {
      if (existing && (!exactQtyStr || existing.qtyStr === exactQtyStr)) {
        const amended = await amendBybitOrderPrice(
          'linear',
          pos.symbol,
          existing.orderId,
          safeTpPrice,
          activeEnv
        );
        this.tpOrderByPosId[pos.id] = {
          ...existing,
          price: Number(amended.price || safeTpPrice),
          updatedAt: Date.now(),
        };
      } else {
        if (existing) {
          await cancelBybitOrder('linear', pos.symbol, existing.orderId, activeEnv).catch(() => {});
          delete this.tpOrderByPosId[pos.id];
        }
        const placed = await placeBybitOrder(
          {
            category: 'linear',
            symbol: pos.symbol,
            side: pos.side === 'LONG' ? 'Sell' : 'Buy',
            orderType: 'Limit',
            qtyBase: pos.qty,
            exactQtyStr,
            price: safeTpPrice,
            postOnly: true,
            reduceOnly: true,
            positionIdx: this.positionIdxById[pos.id] ?? 0,
          },
          activeEnv
        );
        if (placed.orderId) {
          this.tpOrderByPosId[pos.id] = {
            orderId: placed.orderId,
            price: Number(placed.price || safeTpPrice),
            qtyStr: placed.qty,
            updatedAt: Date.now(),
          };
        }
      }
    } catch {
      // Back off 10s on Post-Only rejection or transient exchange error (fallback TP check protects profit)
      this.tpSyncRetryAfterByPosId[pos.id] = Date.now() + 10000;
    } finally {
      this.inFlightTpSync.delete(pos.id);
    }
  }

  private async tickLoop() {
    if (this.isEvaluatingTick) return;
    this.isEvaluatingTick = true;

    try {
      const cfg = this.config;
      const category = resolveBybitCategory(cfg.marketType);

      // 1. Refresh public tickers
      try {
        const { data } = await fetchBybitJson<{
          result?: {
            list?: Array<{
              symbol: string;
              lastPrice: string;
              bid1Price?: string;
              ask1Price?: string;
              price24hPcnt?: string;
              turnover24h?: string;
            }>;
          };
        }>(`/v5/market/tickers?category=${encodeURIComponent(category)}`, 1500);

        for (const t of data?.result?.list ?? []) {
          const last = Number(t.lastPrice);
          if (!Number.isFinite(last) || last <= 0) continue;
          const bid = Number(t.bid1Price || last);
          const ask = Number(t.ask1Price || last);
          this.tickersBySymbol[t.symbol] = {
            symbol: t.symbol,
            lastPrice: last,
            bidPrice: bid > 0 ? bid : last,
            askPrice: ask > 0 ? ask : last,
            price24hPcnt: Number(t.price24hPcnt || 0) * 100,
            turnover24h: Number(t.turnover24h || 0),
          };
        }
      } catch {
        // continue using last known tickers if transient error
      }

      // 2. Sync exchange balance / positions / orders every 3s if in exchange mode
      const now = Date.now();
      const todayUtcKey = getUtcDayKey(now);

      // Auto-reset Daily Loss Guard pause at UTC midnight so the bot resumes cleanly on a new trading day
      if (
        this.dailyLossGuardDate &&
        this.dailyLossGuardDate !== todayUtcKey &&
        this.botState === 'PAUSED'
      ) {
        this.dailyLossGuardDate = null;
        this.botState = 'RUNNING';
        this.pushEvent({
          category: 'SYSTEM',
          tag: 'DAILY GUARD RESET',
          message: `Nowa doba handlowa (${todayUtcKey} UTC) — automatycznie odblokowano Daily Loss Guard (RUNNING).`,
        });
        this.schedulePersist();
      }

      if (this.executionMode === 'exchange' && now - this.lastExchangeSyncAt >= 3000) {
        await this.syncExchangeState();
      }

      // 3. Recompute latest indicators & signals per pair
      const signalResults: Array<{
        snapshot: SignalSnapshot;
        status: ReturnType<typeof evaluatePointSignal>['status'];
      }> = [];

      for (const base of ALL_SCANNER_ASSETS) {
        const candles = this.candlesByBase[base];
        if (!candles || candles.length === 0) continue;

        const { symbol, displayPair } = formatBybitSymbol(base, cfg.marketType, cfg.quoteCurrency);
        const ticker = this.tickersBySymbol[symbol];

        const liveCandles = candles.slice();
        const lastCandle = { ...liveCandles[liveCandles.length - 1] };
        const livePrice = ticker?.lastPrice ?? lastCandle.close;
        lastCandle.close = livePrice;
        if (livePrice > lastCandle.high) lastCandle.high = livePrice;
        if (livePrice < lastCandle.low) lastCandle.low = livePrice;
        liveCandles[liveCandles.length - 1] = lastCandle;

        // When confirmCandleClose is enabled, evaluate entry signals strictly on the last CLOSED candle
        // to eliminate mid-candle repainting and falling-knife entries (matching Backtester semantics).
        const evalCandles =
          cfg.confirmCandleClose && candles.length >= 2 ? candles.slice(0, -1) : liveCandles;
        const evalSeries: IndicatorPoint[] = buildIndicatorSeries(evalCandles, cfg);
        const latestEval = evalSeries[evalSeries.length - 1];
        if (!latestEval) continue;

        const bidPrice = ticker?.bidPrice ?? livePrice;
        const askPrice = ticker?.askPrice ?? livePrice;
        const openPos = this.activePositions.find((p) => p.base === base);
        const evalRes = evaluatePointSignal(latestEval, cfg, {
          isPausedPair: cfg.pausedPairs.includes(base),
          openSide: openPos?.side ?? null,
        });

        const snapshot: SignalSnapshot = {
          base,
          symbol,
          displayPair,
          lastPrice: livePrice,
          bidPrice,
          askPrice,
          zScore: latestEval.zScore,
          rsi7: latestEval.rsi7,
          adx14: latestEval.adx14,
          atr14: latestEval.atr14,
          ema20: latestEval.ema20,
          vwap: latestEval.vwap,
          lastBarTime: latestEval.time,
        };
        this.latestSignalsByBase[base] = snapshot;
        signalResults.push({ snapshot, status: evalRes.status });
      }

      // 4. Update active positions uPnL & ALWAYS enforce protective exits (SL, Dynamic Maker TP, Time-Stop)
      // IMPORTANT: Exits must run even when botState === 'PAUSED' (e.g. Daily Loss Guard or manual pause)
      // and even if kline signalResults is temporarily empty, so open positions are NEVER left unprotected!
      const nextPositions: ActivePosition[] = [];
      for (const pos of this.activePositions) {
        const snap = this.latestSignalsByBase[pos.base];
        const liveTicker = this.tickersBySymbol[pos.symbol];
        const markPrice = liveTicker?.lastPrice ?? snap?.lastPrice ?? pos.markPrice;

        // Dynamic Mean TP now runs consistently in BOTH Paper and Exchange modes
        let dynamicTp = pos.tpPrice;
        if (cfg.tpMode === 'mean' && snap) {
          const anchor = cfg.meanAnchor === 'vwap' ? snap.vwap : snap.ema20;
          dynamicTp =
            pos.side === 'LONG'
              ? Math.max(pos.entryPrice * 1.0015, anchor)
              : Math.min(pos.entryPrice * 0.9985, anchor);
        }

        const grossU =
          pos.side === 'LONG'
            ? (markPrice - pos.entryPrice) * pos.qty
            : (pos.entryPrice - markPrice) * pos.qty;
        // On Bybit exchange mode, entry fee is already deducted from wallet balance upon fill (unrealisedPnl is pure price delta)
        const uPnlUsd = this.executionMode === 'exchange' ? grossU : grossU - pos.entryFeeUsd;
        const uPnlPct = pos.notionalUsd > 0 ? (uPnlUsd / pos.notionalUsd) * 100 : 0;

        const elapsedMin = (now - pos.openedAt) / 60000;
        const hitSl =
          pos.slPrice > 0 &&
          ((pos.side === 'LONG' && markPrice <= pos.slPrice) ||
            (pos.side === 'SHORT' && markPrice >= pos.slPrice));
        const hitTp =
          dynamicTp > 0 &&
          ((pos.side === 'LONG' && markPrice >= dynamicTp) ||
            (pos.side === 'SHORT' && markPrice <= dynamicTp));
        const hitTimeStop = elapsedMin >= pos.timeStopMinutes;

        if (this.botState !== 'HALTED') {
          if (this.executionMode === 'paper') {
            if (hitTp) {
              this.recordClosedTrade(pos, dynamicTp, 'TP_HIT', cfg.makerTakeProfit);
              continue;
            }
            if (hitSl) {
              this.recordClosedTrade(pos, markPrice, 'SL_HIT', false);
              continue;
            }
            if (hitTimeStop) {
              this.recordClosedTrade(pos, markPrice, 'TIME_STOP', false);
              continue;
            }
          } else {
            const retryAfter = this.closeRetryAfterById[pos.id] || 0;
            const useMakerTp = category === 'linear' && cfg.makerTakeProfit;

            if (useMakerTp && !hitSl && !hitTimeStop) {
              void this.ensureExchangeMakerTpOrder(
                pos,
                dynamicTp,
                liveTicker?.bidPrice ?? markPrice,
                liveTicker?.askPrice ?? markPrice
              );
            }

            if (!this.inFlightClosures.has(pos.id) && now >= retryAfter) {
              if (hitSl) {
                void this.closePositionMarket(pos.id, 'SL_HIT');
              } else if (hitTimeStop) {
                void this.closePositionMarket(pos.id, 'TIME_STOP');
              } else if (hitTp) {
                // If Maker TP Limit is resting on Bybit, allow it to fill as Maker (0.02%) unless price overshot > 0.12% without fill
                const restingTp = this.tpOrderByPosId[pos.id];
                const overshootFallback =
                  !restingTp ||
                  (pos.side === 'LONG'
                    ? markPrice >= dynamicTp * 1.0012
                    : markPrice <= dynamicTp * 0.9988);
                if (!useMakerTp || overshootFallback) {
                  void this.closePositionMarket(pos.id, 'TP_HIT');
                }
              }
            }
          }
        }

        nextPositions.push({
          ...pos,
          markPrice,
          tpPrice: dynamicTp,
          unrealizedPnlUsd: uPnlUsd,
          unrealizedPnlPct: uPnlPct,
        });
      }
      this.activePositions = nextPositions;

      if (signalResults.length === 0) return;
      if (this.botState !== 'RUNNING') return;

      // 5. Check Daily Max Loss Guard (cancels resting limit orders, keeps SL/TP/Time-Stop active, resets at UTC midnight)
      const eq = this.getEffectiveEquity();
      const ddPct = this.getDrawdownPct();
      if (eq > 0 && Math.abs(ddPct) >= cfg.dailyMaxLossPct && ddPct < 0) {
        this.botState = 'PAUSED';
        this.dailyLossGuardDate = todayUtcKey;
        const ordersToCancel = [...this.pendingOrders];
        if (this.executionMode === 'exchange') {
          for (const ord of ordersToCancel) {
            void this.cancelPendingOrder(ord.id);
          }
        } else {
          this.pendingOrders = [];
        }
        this.pushEvent({
          category: 'WARNING',
          tag: 'DAILY LOSS GUARD',
          message: `Przekroczono dzienny limit strat (${ddPct.toFixed(2)}% >= -${cfg.dailyMaxLossPct}%). Wstrzymano nowe wejścia, anulowano ${ordersToCancel.length} zleceń Limit (auto-reset jutro 00:00 UTC).`,
        });
        this.schedulePersist();
        return;
      }

      // 6. Process pending Maker orders
      if (this.executionMode === 'paper' && this.pendingOrders.length > 0) {
        const remainingPending: PendingOrder[] = [];
        for (const ord of this.pendingOrders) {
          const snap = this.latestSignalsByBase[ord.base];
          if (!snap) {
            remainingPending.push(ord);
            continue;
          }
          const touched =
            ord.side === 'LONG'
              ? snap.bidPrice <= ord.limitPrice || snap.lastPrice <= ord.limitPrice
              : snap.askPrice >= ord.limitPrice || snap.lastPrice >= ord.limitPrice;

          if (touched) {
            const entryFeeUsd =
              ord.notionalUsd * ((cfg.postOnly ? cfg.makerFeePct : cfg.takerFeePct) / 100);
            this.activePositions.unshift({
              id: ord.id,
              base: ord.base,
              symbol: ord.symbol,
              displayPair: ord.displayPair,
              side: ord.side,
              entryPrice: ord.limitPrice,
              markPrice: snap.lastPrice,
              notionalUsd: ord.notionalUsd,
              qty: ord.qty,
              leverage: ord.leverage,
              tpPrice: ord.tpPrice,
              slPrice: ord.slPrice,
              entryFeeUsd,
              isMakerEntry: cfg.postOnly,
              openedAt: now,
              timeStopMinutes: cfg.timeStopMinutes,
              zScoreAtEntry: ord.zScoreAtEntry,
              rsiAtEntry: ord.rsiAtEntry,
              adxAtEntry: ord.adxAtEntry,
              unrealizedPnlUsd: -entryFeeUsd,
              unrealizedPnlPct: (-entryFeeUsd / ord.notionalUsd) * 100,
            });
            this.pushEvent({
              category: 'FILL',
              tag: 'FILL',
              symbol: ord.displayPair,
              badgeText: cfg.postOnly ? 'Post-Only' : 'Market',
              message: `${ord.displayPair} ${ord.side} zrealizowany po $${ord.limitPrice.toFixed(ord.limitPrice > 100 ? 2 : 4)}. Prowizja: $${entryFeeUsd.toFixed(2)}.`,
            });
          } else if (now >= ord.expiresAt) {
            this.pushEvent({
              category: 'SYSTEM',
              tag: 'TTL EXPIRED',
              symbol: ord.displayPair,
              message: `${ord.displayPair} zlecenie Post-Only wygasło po ${ord.ttlSec}s bez wypełnienia.`,
            });
          } else {
            remainingPending.push(ord);
          }
        }
        this.pendingOrders = remainingPending;
      } else if (this.executionMode === 'exchange' && this.pendingOrders.length > 0) {
        for (const ord of this.pendingOrders) {
          if (now >= ord.expiresAt && !this.inFlightCancellations.has(ord.id)) {
            void this.cancelPendingOrder(ord.id);
          }
        }
      }

      // 7. Scan active pairs for new signals
      if (now < this.cooldownUntil) return;
      const totalSlots = this.activePositions.length + this.pendingOrders.length;
      if (totalSlots >= cfg.maxConcurrentPositions) return;

      for (const base of cfg.activePairs) {
        if (cfg.pausedPairs.includes(base)) continue;
        if (this.activePositions.some((p) => p.base === base)) continue;
        if (this.pendingOrders.some((o) => o.base === base)) continue;

        const match = signalResults.find((r) => r.snapshot.base === base);
        if (!match) continue;
        const { snapshot: s, status } = match;
        if (this.inFlightOrders.has(s.symbol)) continue;

        if (status === 'BLOCKED_ADX') {
          if (this.lastAdxWarnByBase[base] !== s.lastBarTime) {
            this.lastAdxWarnByBase[base] = s.lastBarTime;
            this.pushEvent({
              category: 'WARNING',
              tag: 'BLOKADA ADX',
              symbol: s.displayPair,
              badgeText: `ADX ${s.adx14.toFixed(1)}`,
              message: `${s.displayPair} Odrzucono wejście: ADX ${s.adx14.toFixed(1)} > limit ${cfg.adxMax.toFixed(1)} (silny trend).`,
            });
          }
          continue;
        }

        if (status !== 'SIGNAL_LONG' && status !== 'SIGNAL_SHORT') continue;
        if (this.lastSignalBarByBase[base] === s.lastBarTime) continue;

        const side: 'LONG' | 'SHORT' = status === 'SIGNAL_LONG' ? 'LONG' : 'SHORT';

        // Enforce maxSameSidePositions guard to prevent correlated same-direction loss clusters
        const maxSameSide = Math.max(1, cfg.maxSameSidePositions || cfg.maxConcurrentPositions);
        const sameSideCount =
          this.activePositions.filter((p) => p.side === side).length +
          this.pendingOrders.filter((o) => o.side === side).length;
        if (sameSideCount >= maxSameSide) continue;

        this.lastSignalBarByBase[base] = s.lastBarTime;

        const activeEq = Math.max(100, eq);
        const marginAlloc =
          cfg.sizingMode === 'percent'
            ? activeEq * (cfg.positionPercent / 100)
            : Math.min(activeEq * 0.5, cfg.positionFixedUsd / Math.max(1, cfg.leverage));
        const notionalUsd = Math.max(25, marginAlloc * cfg.leverage);
        const tick = s.lastPrice * 0.0001;
        const offset = cfg.postOnly ? cfg.limitOffsetTicks * tick : 0;
        const limitPrice = side === 'LONG' ? s.bidPrice - offset : s.askPrice + offset;
        const qty = notionalUsd / limitPrice;
        const anchor = cfg.meanAnchor === 'vwap' ? s.vwap : s.ema20;
        const tpPrice =
          cfg.tpMode === 'mean'
            ? side === 'LONG'
              ? Math.max(limitPrice * 1.0015, anchor)
              : Math.min(limitPrice * 0.9985, anchor)
            : side === 'LONG'
              ? limitPrice + cfg.tpAtrMult * s.atr14
              : limitPrice - cfg.tpAtrMult * s.atr14;
        const slDist = Math.max(limitPrice * 0.0022, cfg.slAtrMult * s.atr14);
        const slPrice = side === 'LONG' ? limitPrice - slDist : limitPrice + slDist;

        if (this.executionMode === 'exchange') {
          void this.submitExchangeOrder({
            snapshot: s,
            side,
            limitPrice,
            notionalUsd,
            tpPrice,
            slPrice,
            isManual: false,
          });
          break;
        }

        const newOrder: PendingOrder = {
          id: `ORD-${Date.now().toString().slice(-5)}-${base}`,
          base,
          symbol: s.symbol,
          displayPair: s.displayPair,
          side,
          limitPrice,
          notionalUsd,
          qty,
          leverage: cfg.leverage,
          tpPrice,
          slPrice,
          createdAt: now,
          ttlSec: cfg.orderTtlSec,
          expiresAt: now + cfg.orderTtlSec * 1000,
          zScoreAtEntry: s.zScore,
          rsiAtEntry: s.rsi7,
          adxAtEntry: s.adx14,
        };
        this.pendingOrders.unshift(newOrder);
        this.pushEvent({
          category: 'SIGNAL',
          tag: 'SYGNAŁ',
          symbol: s.displayPair,
          badgeText: side,
          message: `${s.displayPair} Mean Reversion: Z ${s.zScore.toFixed(2)}σ, RSI ${s.rsi7.toFixed(1)}, ADX ${s.adx14.toFixed(1)} → Limit ${side}.`,
        });
        break;
      }
    } finally {
      this.isEvaluatingTick = false;
    }
  }

  public async forceMakerOrder(
    base: string,
    side: 'LONG' | 'SHORT'
  ): Promise<{ ok: boolean; error?: string }> {
    const snap = this.latestSignalsByBase[base];
    if (!snap) {
      return { ok: false, error: 'Brak danych rynkowych dla wybranej pary (poczekaj kilka sekund na sync).' };
    }
    if (this.activePositions.some((p) => p.base === base)) {
      return { ok: false, error: `Pozycja dla ${snap.displayPair} jest już otwarta.` };
    }

    const cfg = this.config;
    const now = Date.now();
    const activeEq = Math.max(100, this.getEffectiveEquity());
    const marginAlloc =
      cfg.sizingMode === 'percent'
        ? activeEq * (cfg.positionPercent / 100)
        : Math.min(activeEq * 0.5, cfg.positionFixedUsd / Math.max(1, cfg.leverage));
    const notionalUsd = Math.max(25, marginAlloc * cfg.leverage);
    const limitPrice = side === 'LONG' ? snap.bidPrice : snap.askPrice;
    const qty = notionalUsd / limitPrice;
    const anchor = cfg.meanAnchor === 'vwap' ? snap.vwap : snap.ema20;
    const tpPrice =
      cfg.tpMode === 'mean'
        ? side === 'LONG'
          ? Math.max(limitPrice * 1.0018, anchor)
          : Math.min(limitPrice * 0.9982, anchor)
        : side === 'LONG'
          ? limitPrice + cfg.tpAtrMult * snap.atr14
          : limitPrice - cfg.tpAtrMult * snap.atr14;
    const slDist = Math.max(limitPrice * 0.0025, cfg.slAtrMult * snap.atr14);
    const slPrice = side === 'LONG' ? limitPrice - slDist : limitPrice + slDist;

    if (this.executionMode === 'exchange') {
      return this.submitExchangeOrder({
        snapshot: snap,
        side,
        limitPrice,
        notionalUsd,
        tpPrice,
        slPrice,
        isManual: true,
      });
    }

    this.pendingOrders.unshift({
      id: `MAN-${Date.now().toString().slice(-5)}-${base}`,
      base,
      symbol: snap.symbol,
      displayPair: snap.displayPair,
      side,
      limitPrice,
      notionalUsd,
      qty,
      leverage: cfg.leverage,
      tpPrice,
      slPrice,
      createdAt: now,
      ttlSec: cfg.orderTtlSec,
      expiresAt: now + cfg.orderTtlSec * 1000,
      zScoreAtEntry: snap.zScore,
      rsiAtEntry: snap.rsi7,
      adxAtEntry: snap.adx14,
    });
    this.pushEvent({
      category: 'SIGNAL',
      tag: 'RĘCZNE MAKER',
      symbol: snap.displayPair,
      badgeText: side,
      message: `${snap.displayPair} Wymuszone zlecenie Post-Only ${side} po $${limitPrice.toFixed(limitPrice > 100 ? 2 : 4)}.`,
    });
    return { ok: true };
  }

  public async cancelPendingOrder(orderId: string): Promise<{ ok: boolean; error?: string }> {
    const ord = this.pendingOrders.find((o) => o.id === orderId);
    if (!ord) {
      return { ok: false, error: 'Zlecenie nie istnieje lub zostało już wypełnione.' };
    }

    if (this.executionMode === 'exchange') {
      if (this.inFlightCancellations.has(orderId)) {
        return { ok: false, error: 'Anulowanie tego zlecenia jest już w toku.' };
      }
      this.inFlightCancellations.add(orderId);
      const category = resolveBybitCategory(this.config.marketType);
      try {
        await cancelBybitOrder(category, ord.symbol, orderId, this.privateEnv);
        this.pendingOrders = this.pendingOrders.filter((o) => o.id !== orderId);
        this.pushEvent({
          category: 'SYSTEM',
          tag: 'BYBIT ANULOWANO',
          symbol: ord.displayPair,
          message: `Anulowano zlecenie ${ord.displayPair} na Bybit (${orderId.slice(-6)}).`,
        });
        void this.syncExchangeState();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Błąd anulowania na Bybit' };
      } finally {
        this.inFlightCancellations.delete(orderId);
      }
    }

    this.pendingOrders = this.pendingOrders.filter((o) => o.id !== orderId);
    this.pushEvent({
      category: 'SYSTEM',
      tag: 'ANULOWANO',
      symbol: ord.displayPair,
      message: `Anulowano oczekujące zlecenie Maker dla ${ord.displayPair}.`,
    });
    return { ok: true };
  }

  public async closePositionMarket(
    positionId: string,
    reason: ClosedTrade['exitReason'] = 'MANUAL_MARKET'
  ): Promise<{ ok: boolean; error?: string }> {
    const pos = this.activePositions.find((p) => p.id === positionId);
    if (!pos) return { ok: false, error: 'Pozycja nie znaleziona.' };

    const snap = this.latestSignalsByBase[pos.base];
    const exitPrice = snap?.lastPrice ?? pos.markPrice;

    if (this.executionMode === 'exchange') {
      if (this.inFlightClosures.has(positionId)) {
        return { ok: false, error: 'Zamykanie już w toku.' };
      }
      this.inFlightClosures.add(positionId);
      const category = resolveBybitCategory(this.config.marketType);
      try {
        // Cancel any resting Maker Limit TP order before sending Market close so no orphan remains
        const restingTp = this.tpOrderByPosId[positionId];
        if (restingTp) {
          await cancelBybitOrder(category, pos.symbol, restingTp.orderId, this.privateEnv).catch(
            () => {}
          );
          delete this.tpOrderByPosId[positionId];
        }

        await placeBybitOrder(
          {
            category,
            symbol: pos.symbol,
            side: pos.side === 'LONG' ? 'Sell' : 'Buy',
            orderType: 'Market',
            qtyBase: pos.qty,
            exactQtyStr: this.positionRawSizeById[positionId],
            reduceOnly: category === 'linear',
            positionIdx: category === 'linear' ? (this.positionIdxById[positionId] ?? 0) : undefined,
            isSpotMargin: this.config.marketType === 'spot_margin',
          },
          this.privateEnv
        );
        delete this.positionOpenedAtById[positionId];
        delete this.positionIdxById[positionId];
        delete this.positionRawSizeById[positionId];
        delete this.closeRetryAfterById[positionId];
        delete this.tpSyncRetryAfterByPosId[positionId];
        this.activePositions = this.activePositions.filter((p) => p.id !== positionId);
        this.recordClosedTrade(pos, exitPrice, reason, false);
        await this.syncExchangeState(true);
        return { ok: true };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Błąd zamykania pozycji na Bybit';
        this.closeRetryAfterById[positionId] = Date.now() + 15000;
        this.pushEvent({
          category: 'WARNING',
          tag: 'BŁĄD ZAMYKANIA',
          symbol: pos.displayPair,
          badgeText: reason,
          message: `${pos.displayPair} Nie udało się zamknąć pozycji (${reason}): ${errMsg}. Ponowię próbę za 15s.`,
        });
        return { ok: false, error: errMsg };
      } finally {
        this.inFlightClosures.delete(positionId);
      }
    }

    this.activePositions = this.activePositions.filter((p) => p.id !== positionId);
    this.recordClosedTrade(pos, exitPrice, reason, false);
    return { ok: true };
  }

  public updateConfig(
    nextRaw: Partial<StrategyConfig>,
    logMessage?: string
  ): { ok: boolean; error?: string } {
    const next = sanitizeStrategyConfig(nextRaw, this.config);
    if (next.marketType !== this.config.marketType && this.activePositions.length > 0) {
      return {
        ok: false,
        error: `Nie można zmienić typu rynku Bybit podczas gdy masz ${this.activePositions.length} otwartych pozycji. Najpierw zamknij pozycje.`,
      };
    }

    const tfChanged = next.timeframe !== this.config.timeframe;
    const marketChanged =
      next.marketType !== this.config.marketType || next.quoteCurrency !== this.config.quoteCurrency;
    this.config = next;
    this.pushEvent({
      category: 'SYSTEM',
      tag: 'HOT-RELOAD',
      message:
        logMessage ||
        `Zaktualizowano konfigurację strategii (Z-Score ${next.zScoreThreshold.toFixed(2)}σ, ADX max ${next.adxMax}, ${next.leverage}x).`,
    });
    this.schedulePersist();
    if (tfChanged || marketChanged) {
      void this.refreshKlines();
    }
    return { ok: true };
  }

  public async setExecutionMode(
    mode: ExecutionMode,
    targetEnv?: PrivateEnv,
    confirmLive = false
  ): Promise<{ ok: boolean; error?: string }> {
    if (mode === 'paper') {
      this.executionMode = 'paper';
      this.activePositions = [];
      this.pendingOrders = [];
      this.pushEvent({
        category: 'SYSTEM',
        tag: 'TRYB PAPER',
        message: 'Przełączono silnik 24/7 na lokalną symulację Paper Trading.',
      });
      this.schedulePersist();
      return { ok: true };
    }

    const nextEnv: PrivateEnv = targetEnv ?? this.privateEnv;
    const envCfg = getBybitEnvConfig(nextEnv);

    if (nextEnv === 'mainnet' && !confirmLive) {
      return {
        ok: false,
        error: 'Wymagane potwierdzenie uruchomienia handlu na prawdziwym koncie Bybit REAL (Mainnet).',
      };
    }

    if (!envCfg.configured) {
      const varsHint =
        nextEnv === 'mainnet'
          ? 'BYBIT_LIVE_API_KEY oraz BYBIT_LIVE_API_SECRET'
          : 'BYBIT_DEMO_API_KEY oraz BYBIT_DEMO_API_SECRET (lub BYBIT_API_KEY / BYBIT_API_SECRET)';
      const error = `Brak kluczy ${varsHint} w zmiennych środowiskowych serwera (Railway Variables).`;
      this.pushEvent({
        category: 'WARNING',
        tag: 'BRAK KLUCZY',
        message: `Próba włączenia trybu Bybit ${nextEnv === 'mainnet' ? 'REAL LIVE' : nextEnv.toUpperCase()} odrzucona — brak kluczy API na serwerze.`,
      });
      return { ok: false, error };
    }

    const envChanged = this.privateEnv !== nextEnv;
    this.privateEnv = nextEnv;
    this.executionMode = 'exchange';
    this.activePositions = [];
    this.pendingOrders = [];
    if (envChanged) {
      this.exchangeClosedTrades = [];
      this.orderMetaBySymbol = {};
      this.positionOpenedAtById = {};
      this.positionIdxById = {};
      this.positionRawSizeById = {};
      this.closeRetryAfterById = {};
      this.dailyLossGuardDate = null;
      this.lastClosedPnlSyncAt = 0;
      this.privateAccount = {
        equity: 0,
        availableBalance: 0,
        walletBalance: 0,
        unrealizedPnl: 0,
        updatedAt: null,
        error: null,
      };
    }

    const synced = await this.syncExchangeState(true);
    const label = nextEnv === 'mainnet' ? 'BYBIT REAL LIVE' : `BYBIT ${nextEnv.toUpperCase()}`;
    this.pushEvent({
      category: nextEnv === 'mainnet' ? 'WARNING' : 'SYSTEM',
      tag: label,
      badgeText: envCfg.keyMask ?? undefined,
      message: synced
        ? `Połączono silnik 24/7 z kontem ${label} (${envCfg.privateBaseUrl}).`
        : `Przełączono na ${label}, ale wystąpił błąd odczytu konta.`,
    });
    this.schedulePersist();
    return { ok: synced, error: synced ? undefined : this.privateAccount.error || undefined };
  }

  public togglePauseBot(): BotRunState {
    this.botState = this.botState === 'RUNNING' ? 'PAUSED' : 'RUNNING';
    this.dailyLossGuardDate = null;
    this.pushEvent({
      category: 'SYSTEM',
      tag: this.botState,
      message:
        this.botState === 'PAUSED'
          ? 'Silnik egzekucji 24/7 wstrzymany przez operatora.'
          : 'Wznowiono automatyczną egzekucję sygnałów 24/7.',
    });
    this.schedulePersist();
    return this.botState;
  }

  public resumeFromKillSwitch(): BotRunState {
    this.botState = 'RUNNING';
    this.dailyLossGuardDate = null;
    this.pushEvent({
      category: 'SYSTEM',
      tag: 'RUNNING',
      message: 'Zresetowano Kill Switch i wznowiono pracę silnika 24/7.',
    });
    this.schedulePersist();
    return this.botState;
  }

  public async triggerKillSwitch(): Promise<{ ok: boolean; message: string }> {
    this.botState = 'HALTED';
    this.dailyLossGuardDate = null;
    if (this.executionMode === 'exchange') {
      try {
        const res = await triggerBybitKillSwitch(this.privateEnv);
        this.pendingOrders = [];
        this.activePositions = [];
        const envLabel = this.privateEnv === 'mainnet' ? 'Bybit REAL LIVE' : `Bybit ${this.privateEnv.toUpperCase()}`;
        const msg = `Awaryjne zatrzymanie ${envLabel}! Zamknięto pozycji: ${res.closed.length}, anulowano (${res.cancelled.join(', ') || 'brak'}).`;
        this.pushEvent({
          category: 'WARNING',
          tag: 'KILL SWITCH BYBIT',
          message: msg,
        });
        await this.syncExchangeState(true);
        this.schedulePersist();
        return { ok: true, message: msg };
      } catch (err) {
        const msg = `Kill Switch błąd: ${err instanceof Error ? err.message : 'Network error'}`;
        this.pushEvent({ category: 'WARNING', tag: 'KILL SWITCH BŁĄD', message: msg });
        this.schedulePersist();
        return { ok: false, message: msg };
      }
    }

    this.pendingOrders = [];
    const toClose = [...this.activePositions];
    for (const pos of toClose) {
      const snap = this.latestSignalsByBase[pos.base];
      this.recordClosedTrade(pos, snap?.lastPrice ?? pos.markPrice, 'KILL_SWITCH', false);
    }
    this.activePositions = [];
    const msg = `Awaryjne zatrzymanie! Zamknięto ${toClose.length} pozycji i anulowano oczekujące zlecenia.`;
    this.pushEvent({ category: 'WARNING', tag: 'KILL SWITCH', message: msg });
    this.schedulePersist();
    return { ok: true, message: msg };
  }

  public resetPaperAccount() {
    if (this.executionMode === 'paper') {
      this.activePositions = [];
      this.pendingOrders = [];
    }
    this.closedTrades = [];
    this.paperEquity = DEFAULT_START_EQUITY;
    this.consecutiveLosses = 0;
    this.cooldownUntil = 0;
    this.dailyLossGuardDate = null;
    this.pushEvent({
      category: 'SYSTEM',
      tag: 'RESET KONTA',
      message: `Zresetowano konto symulacyjne do $${DEFAULT_START_EQUITY.toLocaleString('en-US')}.`,
    });
    this.schedulePersist();
  }

  public togglePausePair(base: string): boolean {
    const exists = this.config.pausedPairs.includes(base);
    this.config = {
      ...this.config,
      pausedPairs: exists
        ? this.config.pausedPairs.filter((b) => b !== base)
        : [...this.config.pausedPairs, base],
    };
    this.schedulePersist();
    return !exists;
  }

  public setPausedPairsBatch(
    bases: string[],
    paused: boolean,
    reasonLabel?: string
  ): { changed: string[]; pausedPairs: string[] } {
    const allowedSet = new Set(ALL_SCANNER_ASSETS);
    const normalized = Array.from(
      new Set(
        bases
          .filter((b): b is string => typeof b === 'string')
          .map((b) => b.trim().toUpperCase())
          .filter((b) => allowedSet.has(b))
      )
    );

    const currentSet = new Set(this.config.pausedPairs);
    const changed: string[] = [];

    for (const base of normalized) {
      if (paused) {
        if (!currentSet.has(base)) {
          currentSet.add(base);
          changed.push(base);
        }
      } else {
        if (currentSet.has(base)) {
          currentSet.delete(base);
          changed.push(base);
        }
      }
    }

    if (changed.length > 0) {
      this.config = {
        ...this.config,
        pausedPairs: Array.from(currentSet),
      };
      const label = reasonLabel ? ` (${reasonLabel})` : '';
      this.pushEvent({
        category: 'SYSTEM',
        tag: paused ? 'WSTRZYMANO PARY' : 'WZNOWIONO PARY',
        message: paused
          ? `Wstrzymano ${changed.length} par${label}: ${changed.join(', ')}. Otwarte pozycje pozostają pod ochroną SL/TP.`
          : `Włączono ponownie ${changed.length} par${label}: ${changed.join(', ')}.`,
      });
      this.schedulePersist();
    }

    return {
      changed,
      pausedPairs: [...this.config.pausedPairs],
    };
  }

  private getActiveClosedTrades(): ClosedTrade[] {
    return this.executionMode === 'exchange' ? this.exchangeClosedTrades : this.closedTrades;
  }

  private getTodayRealizedPnl(): number {
    const now = new Date();
    const utcStartOfDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    return this.getActiveClosedTrades()
      .filter((t) => t.closedAt >= utcStartOfDay)
      .reduce((acc, t) => acc + t.netPnlUsd, 0);
  }

  private getUnrealizedPnl(): number {
    if (this.executionMode === 'exchange' && this.activePositions.length === 0) {
      return this.privateAccount.unrealizedPnl;
    }
    return this.activePositions.reduce((acc, p) => acc + p.unrealizedPnlUsd, 0);
  }

  private getWalletBalance(): number {
    return this.executionMode === 'exchange' ? this.privateAccount.walletBalance : this.paperEquity;
  }

  // Consistent Total Equity (Wallet + Unrealized PnL) across BOTH Paper and Exchange modes
  private getEffectiveEquity(): number {
    if (this.executionMode === 'exchange') {
      return this.privateAccount.equity;
    }
    return this.paperEquity + this.getUnrealizedPnl();
  }

  private getDrawdownPct(): number {
    const eq = this.getWalletBalance() > 0 ? this.getWalletBalance() : this.getEffectiveEquity();
    const totalToday = this.getTodayRealizedPnl() + this.getUnrealizedPnl();
    if (totalToday >= 0 || eq <= 0) return 0;
    return (totalToday / eq) * 100;
  }

  public getSnapshot() {
    const envCfg = getBybitEnvConfig(this.privateEnv);
    const privateStatus: PrivateExchangeStatus = {
      configured: envCfg.configured,
      env: envCfg.env,
      baseUrl: envCfg.privateBaseUrl,
      keyMask: envCfg.keyMask,
      accounts: getAllBybitAccountsStatus(),
    };

    const walletBalance = this.getWalletBalance();
    const unrealizedPnl = this.getUnrealizedPnl();
    const equity = this.getEffectiveEquity();
    const totalNotional = this.activePositions.reduce((acc, p) => acc + p.notionalUsd, 0);
    const usedMargin = this.activePositions.reduce(
      (acc, p) => acc + p.notionalUsd / Math.max(1, p.leverage),
      0
    );
    const availableBalance =
      this.executionMode === 'exchange'
        ? this.privateAccount.availableBalance
        : Math.max(0, this.paperEquity - usedMargin);

    return {
      serverDaemon: true,
      startedAt: this.startedAt,
      lastMarketSyncAt: this.lastMarketSyncAt,
      marketError: this.lastMarketError,
      networkDiagnostics: getBybitNetworkDiagnostics(),
      botState: this.botState,
      dailyLossGuardDate: this.dailyLossGuardDate,
      executionMode: this.executionMode,
      config: this.config,
      walletBalance,
      equity,
      startingEquity:
        this.executionMode === 'exchange'
          ? Math.max(this.privateAccount.walletBalance || this.privateAccount.equity, 1)
          : DEFAULT_START_EQUITY,
      availableBalance,
      todayRealizedPnl: this.getTodayRealizedPnl(),
      unrealizedPnl,
      effectiveLeverage: equity > 0 ? totalNotional / equity : 0,
      drawdownPct: this.getDrawdownPct(),
      activePositions: this.activePositions,
      pendingOrders: this.pendingOrders,
      closedTrades: this.getActiveClosedTrades(),
      events: this.events,
      privateStatus,
      privateAccount: this.privateAccount,
    };
  }
}

export const serverBot = new ServerBotDaemon();
