import { TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  Candle,
  InstrumentSymbol,
  LiveQuote,
  MarketDataAnomalyCode,
  MarketDataIntegrityReport,
  ProviderStatus,
  SignalSettings,
  Timeframe,
} from '../../shared/types/index.ts';
import {
  isExpectedMarketClosureGap,
  isTimestampAlignedToTimeframe,
  isValidCandle,
} from '../../shared/validators/index.ts';

const MAX_PRICE_JUMP_ATR_MULTIPLIER = 8.0;
const CRITICAL_PRICE_JUMP_ATR_MULTIPLIER = 14.0;

interface CandleIntegrityScanResult {
  validSortedCandles: Candle[];
  duplicatesRemoved: number;
  outOfOrderFixed: number;
  missingIntervalsCount: number;
  invalidCandlesCount: number;
  unalignedTimestampsCount: number;
  priceJumpCount: number;
  anomalies: Array<{
    code: MarketDataAnomalyCode;
    severity: 'warning' | 'critical';
    message: string;
  }>;
}

function scanCandleArrayIntegrity(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  candles: Candle[],
  marketOpen: boolean
): CandleIntegrityScanResult {
  const anomalies: Array<{
    code: MarketDataAnomalyCode;
    severity: 'warning' | 'critical';
    message: string;
  }> = [];

  let duplicatesRemoved = 0;
  let outOfOrderFixed = 0;
  let missingIntervalsCount = 0;
  let invalidCandlesCount = 0;
  let unalignedTimestampsCount = 0;
  let priceJumpCount = 0;

  if (candles.length === 0) {
    anomalies.push({
      code: 'INCOMPLETE_HISTORY',
      severity: 'critical',
      message: `Zero historical candles available for ${symbol} on ${timeframe}`,
    });
    return {
      validSortedCandles: [],
      duplicatesRemoved,
      outOfOrderFixed,
      missingIntervalsCount,
      invalidCandlesCount,
      unalignedTimestampsCount,
      priceJumpCount,
      anomalies,
    };
  }

  const tfSec = TIMEFRAME_SECONDS[timeframe] || 900;
  const dedupMap = new Map<number, Candle>();
  let prevRawTime = -Infinity;
  let firstValidTime: number | null = null;
  let anchorAligned = true;

  // 1. Inspect raw sequence BEFORE sorting so out-of-order & invalid bars are caught reliably
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];

    if (!isValidCandle(c)) {
      invalidCandlesCount += 1;
      if (invalidCandlesCount <= 3) {
        anomalies.push({
          code: 'INVALID_OHLC',
          severity: 'critical',
          message: `Invalid OHLC relationship at candle time ${c.time} (O:${c.open} H:${c.high} L:${c.low} C:${c.close} V:${c.volume})`,
        });
      }
      continue;
    }

    if (firstValidTime === null) {
      firstValidTime = c.time;
      anchorAligned = isTimestampAlignedToTimeframe(c.time, timeframe);
    }

    if (prevRawTime !== -Infinity && c.time < prevRawTime) {
      outOfOrderFixed += 1;
      if (outOfOrderFixed <= 3) {
        anomalies.push({
          code: 'OUT_OF_ORDER_CANDLES',
          severity: 'critical',
          message: `Out of order candle sequence at index ${i} (time ${c.time} < prev ${prevRawTime})`,
        });
      }
    }
    if (c.time > prevRawTime) {
      prevRawTime = c.time;
    }

    // Check intraday timeframe alignment
    const isGridAligned = anchorAligned
      ? isTimestampAlignedToTimeframe(c.time, timeframe)
      : timeframe !== '1M' && timeframe !== '1W' && timeframe !== '1D'
        ? (c.time - firstValidTime) % tfSec === 0
        : isTimestampAlignedToTimeframe(c.time, timeframe);
    if (!isGridAligned) {
      unalignedTimestampsCount += 1;
      if (unalignedTimestampsCount <= 3) {
        anomalies.push({
          code: 'UNALIGNED_TIMESTAMPS',
          severity: anchorAligned || (c.time - firstValidTime) % tfSec !== 0 ? 'critical' : 'warning',
          message: `Unaligned ${timeframe} candle timestamp ${c.time} at index ${i}`,
        });
      }
    }

    const existing = dedupMap.get(c.time);
    if (existing) {
      duplicatesRemoved += 1;
      if (duplicatesRemoved <= 3) {
        anomalies.push({
          code: 'DUPLICATE_CANDLES',
          severity: 'warning',
          message: `Duplicate candle timestamp detected at ${c.time}`,
        });
      }
      if (c.isClosed || !existing.isClosed) {
        dedupMap.set(c.time, c);
      }
    } else {
      dedupMap.set(c.time, c);
    }
  }

  // 2. Inspect chronologically sorted valid candles for missing intervals and ATR price jumps
  const validSortedCandles = Array.from(dedupMap.values()).sort((a, b) => a.time - b.time);
  const trWindow: number[] = [];

  for (let i = 0; i < validSortedCandles.length; i++) {
    const c = validSortedCandles[i];
    if (i > 0) {
      const prev = validSortedCandles[i - 1];
      const timeDiff = c.time - prev.time;

      if (
        timeframe !== '1M' &&
        timeDiff > tfSec * 1.5 &&
        marketOpen &&
        !isExpectedMarketClosureGap(prev.time, c.time, timeframe, symbol)
      ) {
        const missingHere = Math.max(1, Math.round(timeDiff / tfSec) - 1);
        missingIntervalsCount += missingHere;
        if (anomalies.filter((a) => a.code === 'MISSING_CANDLES').length < 3) {
          anomalies.push({
            code: 'MISSING_CANDLES',
            severity: missingHere >= 3 ? 'critical' : 'warning',
            message: `Missing ${missingHere} ${timeframe} interval(s) between ${prev.time} and ${c.time} on ${symbol}`,
          });
        }
      }

      // Compute causal rolling baseline ATR (before bar i) to detect abnormal spikes across ALL symbols
      if (trWindow.length >= 10) {
        const baselineAtr =
          trWindow.reduce((sum, v) => sum + v, 0) / trWindow.length;
        const closeJump = Math.abs(c.close - prev.close);
        const barTr = Math.max(
          c.high - c.low,
          Math.abs(c.high - prev.close),
          Math.abs(c.low - prev.close)
        );
        const barMovePct = prev.close > 0 ? closeJump / prev.close : 0;
        const atrMultiple = baselineAtr > 1e-9 ? Math.max(closeJump, barTr) / baselineAtr : 0;
        const pctThreshold = symbol === 'BTCUSDT' || symbol === 'ETHUSDT' ? 0.16 : 0.12;

        if (atrMultiple > MAX_PRICE_JUMP_ATR_MULTIPLIER || barMovePct > pctThreshold) {
          priceJumpCount += 1;
          if (priceJumpCount <= 3) {
            const isCriticalJump =
              atrMultiple >= CRITICAL_PRICE_JUMP_ATR_MULTIPLIER || barMovePct >= 0.25;
            anomalies.push({
              code: 'UNEXPECTED_PRICE_JUMP',
              severity: isCriticalJump ? 'critical' : 'warning',
              message: `Abnormal price jump (${atrMultiple.toFixed(1)}x ATR, ${(barMovePct * 100).toFixed(1)}%) at candle time ${c.time}`,
            });
          }
        }
      }

      const currentTr = Math.max(
        c.high - c.low,
        Math.abs(c.high - prev.close),
        Math.abs(c.low - prev.close)
      );
      trWindow.push(currentTr);
      if (trWindow.length > 20) trWindow.shift();
    } else {
      trWindow.push(Math.max(c.high - c.low, 0));
    }
  }

  return {
    validSortedCandles,
    duplicatesRemoved,
    outOfOrderFixed,
    missingIntervalsCount,
    invalidCandlesCount,
    unalignedTimestampsCount,
    priceJumpCount,
    anomalies,
  };
}

/**
 * Pure series-level data quality check for historical/offline S/R pipelines
 * (does not require live quote/broker connection status).
 */
export function evaluateSeriesDataQuality(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  candles: Candle[],
  nowMs = Date.now()
): MarketDataIntegrityReport {
  const scan = scanCandleArrayIntegrity(symbol, timeframe, candles, true);
  const lastCandle = candles[candles.length - 1];
  const providerEventTime = lastCandle ? lastCandle.time * 1000 : null;
  const criticalErrors = scan.anomalies.filter((a) => a.severity === 'critical');
  const blocked = criticalErrors.length > 0;
  const blockReason = blocked ? criticalErrors.map((a) => a.message).join(' | ') : null;

  return {
    symbol,
    timeframe,
    healthy: !blocked,
    blocked,
    checkedAt: nowMs,
    providerEventTime,
    receiveTime: nowMs,
    providerLatencyMs: providerEventTime !== null ? Math.max(0, nowMs - providerEventTime) : null,
    candleCount: candles.length,
    duplicatesRemoved: scan.duplicatesRemoved,
    outOfOrderFixed: scan.outOfOrderFixed,
    missingIntervalsCount: scan.missingIntervalsCount,
    invalidCandlesCount: scan.invalidCandlesCount,
    unalignedTimestampsCount: scan.unalignedTimestampsCount,
    priceJumpCount: scan.priceJumpCount,
    staleDataDetected: false,
    signalGenerationBlocked: blocked,
    blockReason,
    anomalies: scan.anomalies,
  };
}

export function evaluateMarketDataIntegrity(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  candles: Candle[],
  quote: LiveQuote | null,
  providerStatus: ProviderStatus | null,
  _settings?: SignalSettings,
  nowMs = Date.now()
): MarketDataIntegrityReport {
  const anomalies: Array<{
    code: MarketDataAnomalyCode;
    severity: 'warning' | 'critical';
    message: string;
  }> = [];

  const lastCandle = candles[candles.length - 1];
  const providerEventTime = quote?.providerTimestamp ?? (lastCandle ? lastCandle.time * 1000 : null);
  const receiveTime = quote?.lastUpdateTime ?? nowMs;
  const providerLatencyMs =
    providerEventTime !== null ? Math.max(0, receiveTime - providerEventTime) : null;

  // 1. Check Broker Disconnected / Status
  if (
    !providerStatus ||
    providerStatus.connectionStatus === 'ERROR' ||
    providerStatus.connectionStatus === 'DISCONNECTED'
  ) {
    anomalies.push({
      code: 'BROKER_DISCONNECTED',
      severity: 'critical',
      message: `Broker connection status is ${providerStatus?.connectionStatus ?? 'UNAVAILABLE'} for ${symbol}`,
    });
  }

  // 2. Check Stale Feed & Stale Tail Candle
  let staleDataDetected = false;
  if (quote && quote.stale) {
    staleDataDetected = true;
    anomalies.push({
      code: 'STALE_PROVIDER_EVENT',
      severity: 'critical',
      message: `Live quote feed for ${symbol} is flagged stale (delay: ${quote.feedDelaySeconds}s)`,
    });
  }

  if (providerEventTime !== null && nowMs - providerEventTime > 30000) {
    staleDataDetected = true;
    anomalies.push({
      code: 'STALE_CANDLE_STREAM',
      severity: 'warning',
      message: `Provider event timestamp is ${Math.round((nowMs - providerEventTime) / 1000)}s behind system clock`,
    });
  }

  // 3. Inspect Candle Array Integrity
  const scan = scanCandleArrayIntegrity(
    symbol,
    timeframe,
    candles,
    quote?.marketOpen !== false
  );
  anomalies.push(...scan.anomalies);

  const criticalErrors = anomalies.filter((a) => a.severity === 'critical');
  const healthy = criticalErrors.length === 0;
  const blocked = !healthy;
  const blockReason = blocked ? criticalErrors.map((a) => a.message).join(' | ') : null;

  return {
    symbol,
    timeframe,
    healthy,
    blocked,
    checkedAt: nowMs,
    providerEventTime,
    receiveTime,
    providerLatencyMs,
    candleCount: candles.length,
    duplicatesRemoved: scan.duplicatesRemoved,
    outOfOrderFixed: scan.outOfOrderFixed,
    missingIntervalsCount: scan.missingIntervalsCount,
    invalidCandlesCount: scan.invalidCandlesCount,
    unalignedTimestampsCount: scan.unalignedTimestampsCount,
    priceJumpCount: scan.priceJumpCount,
    staleDataDetected,
    signalGenerationBlocked: blocked,
    blockReason,
    anomalies,
  };
}
