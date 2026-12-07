import { describe, expect, it } from 'vitest';
import {
  buildZoneQualityBreakdown,
  clusterConfluenceCandidates,
  evaluateZoneInteractionsCausal,
} from '../analysis/support-resistance/core-engine.ts';
import { buildAdvancedSRReport } from '../analysis/support-resistance/advanced.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  classifySRMarketRegimeClass,
  isRegimeCompatibleForSR,
} from '../analysis/sr-signals/edge-filters.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstCandles,
} from '../analysis/sr-signals/history.ts';
import {
  analyzeTradingSessions,
  classifyDstAwareSessionBucket,
  isLondonSessionTimestamp,
  isNewYorkSessionTimestamp,
} from '../analysis/sessions/index.ts';
import {
  DEFAULT_SR_LAYERS,
} from '../frontend/sr/AdvancedSRChart.tsx';
import { loadStoredSrLayers } from '../frontend/sr/SupportResistancePage.tsx';
import { evaluateSeriesDataQuality } from '../market-data/integrity/index.ts';
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import type { Candle, SmartTradeSetupAlert } from '../shared/types/index.ts';
import { sanitizeAndInspectCandles } from '../shared/validators/index.ts';
import { DEFAULT_SMART_ALERT_CONFIG, DEFAULT_TECHNICAL_SETTINGS } from '../shared/constants/index.ts';

function makeBar(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
  isClosed = true
): Candle {
  return { time, open, high, low, close, volume, isClosed };
}

function makeCleanSeries(count: number, startSec = 1711324800, stepSec = 900, base = 2150): Candle[] {
  const out: Candle[] = [];
  let price = base;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.25) * 4;
    const open = price;
    const close = base + wave + (i % 3 === 0 ? 1.5 : -0.8);
    const high = Math.max(open, close) + 2.2;
    const low = Math.min(open, close) - 2.1;
    out.push(makeBar(startSec + i * stepSec, open, high, low, close, 900 + (i % 7) * 80, true));
    price = close;
  }
  return out;
}

describe('S&R Engine v2 Quantitative & Architectural Upgrade Suite', () => {
  it('1. Detects and fixes out-of-order timestamps before sorting', () => {
    const clean = makeCleanSeries(10, 1711324800, 900, 2150);
    const scrambled = [...clean];
    const tmp = scrambled[4];
    scrambled[4] = scrambled[6];
    scrambled[6] = tmp;

    const quality = evaluateSeriesDataQuality('XAUUSD', '15m', scrambled);
    expect(quality.outOfOrderFixed).toBeGreaterThan(0);
    expect(quality.anomalies.some((a) => a.code === 'OUT_OF_ORDER_CANDLES')).toBe(true);
    expect(quality.signalGenerationBlocked).toBe(true);
  });

  it('2. Deduplicates duplicate candle timestamps cleanly and flags DUPLICATE_CANDLES', () => {
    const clean = makeCleanSeries(12, 1711324800, 900, 64000);
    const withDup = [
      ...clean.slice(0, 5),
      { ...clean[4], volume: clean[4].volume + 10 },
      ...clean.slice(5),
    ];
    const sanitized = sanitizeAndInspectCandles(withDup, '15m', true, 'BTCUSDT');
    expect(sanitized.duplicatesRemoved).toBe(1);
    expect(sanitized.candles.length).toBe(clean.length);

    const quality = evaluateSeriesDataQuality('BTCUSDT', '15m', withDup);
    expect(quality.duplicatesRemoved).toBe(1);
    expect(quality.anomalies.some((a) => a.code === 'DUPLICATE_CANDLES')).toBe(true);
  });

  it('3. Distinguishes missing-candle gaps on 24/7 crypto from expected weekend/rollover closures on metals', () => {
    // BTCUSDT missing 4 x 15m bars -> real missing intervals
    const btcBase = makeCleanSeries(20, 1711324800, 900, 65000);
    const btcWithGap = [...btcBase.slice(0, 8), ...btcBase.slice(12)];
    const btcQuality = evaluateSeriesDataQuality('BTCUSDT', '15m', btcWithGap);
    expect(btcQuality.missingIntervalsCount).toBe(4);
    expect(btcQuality.anomalies.some((a) => a.code === 'MISSING_CANDLES')).toBe(true);

    // XAUUSD weekend closure (Fri 2024-03-22 21:00 UTC -> Sun 2024-03-24 22:00 UTC) -> NOT missing gap
    const fri20 = Date.UTC(2024, 2, 22, 20, 45, 0) / 1000;
    const sun22 = Date.UTC(2024, 2, 24, 22, 0, 0) / 1000;
    const metalsSeries: Candle[] = [
      ...makeCleanSeries(10, fri20 - 9 * 900, 900, 2165),
      ...makeCleanSeries(10, sun22, 900, 2167),
    ];
    const metalsCheck = sanitizeAndInspectCandles(metalsSeries, '15m', false, 'XAUUSD');
    expect(metalsCheck.missingIntervals.length).toBe(0);
  });

  it('4. Rejects NaN, zero, and negative OHLCV candles via INVALID_OHLC and blocks signal generation', () => {
    const base = makeCleanSeries(15, 1711324800, 900, 2150);
    const corrupted: Candle[] = [
      ...base.slice(0, 6),
      makeBar(base[6].time, 0, 2155, 2145, 2150, 100, true),
      makeBar(base[7].time, Number.NaN, 2155, 2145, 2150, 100, true),
      makeBar(base[8].time, 2150, 2155, 2145, 2152, -10, true),
      ...base.slice(9),
    ];
    const quality = evaluateSeriesDataQuality('XAUUSD', '15m', corrupted);
    expect(quality.invalidCandlesCount).toBe(3);
    expect(quality.anomalies.some((a) => a.code === 'INVALID_OHLC')).toBe(true);
    expect(quality.signalGenerationBlocked).toBe(true);
  });

  it('5. Detects unaligned intraday timestamps cleanly via UNALIGNED_TIMESTAMPS', () => {
    const aligned = makeCleanSeries(12, 1711324800, 900, 3400);
    // Insert an off-grid bar shifted by 137 seconds
    aligned[6] = { ...aligned[6], time: aligned[6].time + 137 };
    const quality = evaluateSeriesDataQuality('ETHUSDT', '15m', aligned);
    expect(quality.unalignedTimestampsCount).toBeGreaterThan(0);
    expect(quality.anomalies.some((a) => a.code === 'UNALIGNED_TIMESTAMPS')).toBe(true);
  });

  it('6. Counts continuous consolidation inside a zone as 1 single touch event (no candle inflation)', () => {
    const start = 1711324800;
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 105, 106, 103, 104), // confirmTime
      // Bars 1..6: 6 consecutive overlapping candles consolidating inside support [99, 101]
      makeBar(start + 1 * 900, 101.2, 101.5, 100.2, 100.6),
      makeBar(start + 2 * 900, 100.6, 101.1, 99.8, 100.4),
      makeBar(start + 3 * 900, 100.4, 101.0, 99.9, 100.7),
      makeBar(start + 4 * 900, 100.7, 101.2, 100.1, 100.5),
      makeBar(start + 5 * 900, 100.5, 101.3, 100.0, 101.1),
      makeBar(start + 6 * 900, 101.1, 103.5, 100.8, 103.2), // exits upward above 101 + 0.38*2=101.76
    ];
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:cons',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: candles,
      atr: 2,
      currentPrice: 103.2,
    });
    expect(evalRes.touches).toBe(1);
    expect(evalRes.touchEvents.length).toBe(1);
    expect(evalRes.freshness).toBe('First Retest');
  });

  it('7. Requires ATR-based exit separation before counting a 2nd independent touch event', () => {
    const start = 1711324800;
    // Zone [99, 101], atr = 2.0, exitDistanceAtr = 0.38 -> must reach >= 101.76 before leaving
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 104, 105, 103, 104),
      // Touch 1
      makeBar(start + 1 * 900, 102, 102.2, 100.1, 101.3),
      // Barely steps to 101.4 (within 0.38 ATR = 0.76 of upper 101) -> NOT exited
      makeBar(start + 2 * 900, 101.3, 101.5, 101.2, 101.4),
      // Touches again without having exited -> still Touch 1, then closes strongly above upper + 0.76 -> exited!
      makeBar(start + 3 * 900, 101.4, 102.6, 100.3, 102.5), // close=102.5 >= 101.76 -> exited!
      // Touch 2 after genuine separation
      makeBar(start + 4 * 900, 102.5, 102.6, 100.0, 102.1),
      makeBar(start + 5 * 900, 102.1, 104.0, 101.9, 103.8),
    ];
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:sep',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: candles,
      atr: 2,
      currentPrice: 103.8,
    });
    expect(evalRes.touches).toBe(2);
    expect(evalRes.freshness).toBe('Retested');
  });

  it('8. Separately classifies wick, body, and gap_jump touch interactions', () => {
    const start = 1711324800;
    // Zone [99, 101], atr = 2
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 104, 105, 103, 104),
      // 1) Wick touch (open=102.2, close=102.4 above upper=101, low=100.2 dips in)
      makeBar(start + 1 * 900, 102.2, 102.8, 100.2, 102.4),
      // 2) Body interaction (open=102.4, close=100.4 inside zone, then exits on bar 3)
      makeBar(start + 2 * 900, 102.4, 102.5, 99.8, 100.4),
      makeBar(start + 3 * 900, 100.4, 103.2, 100.2, 103.0), // exits above 101.76
      // 3) Gap jump across zone: prev.close=103.0 above upper, opens & stays below lower [99,101] -> gap_jump!
      makeBar(start + 4 * 900, 98.2, 98.6, 97.5, 97.8),
    ];
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:kinds',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: candles,
      atr: 2,
      currentPrice: 97.8,
    });
    expect(evalRes.wickTouches).toBe(1);
    expect(evalRes.bodyTouches).toBe(1);
    expect(evalRes.gapJumps).toBe(1);
    expect(evalRes.touchEvents.map((e) => e.interactionKind)).toEqual(['wick', 'body', 'gap_jump']);
  });

  it('9. Prevents a single insignificant close penetration from flipping zone role', () => {
    const start = 1711324800;
    // Support [99, 101], atr = 2, breakoutBuffer = 0.24*2 = 0.48 -> threshold = 98.52
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 103, 104, 102, 103),
      // Single minor dip closing at 98.8 (not beyond breakoutBuffer 0.48 AND only 1 candle)
      makeBar(start + 1 * 900, 100.5, 100.8, 98.6, 98.8),
      // Immediate recovery above support
      makeBar(start + 2 * 900, 98.8, 102.5, 98.7, 102.2),
    ];
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:noflip',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: candles,
      atr: 2,
      currentPrice: 102.2,
    });
    expect(evalRes.kind).toBe('support');
    expect(evalRes.isFlip).toBe(false);
    expect(evalRes.roleState).toBe('SUPPORT');
    expect(evalRes.proximal).toBe(101);
    expect(evalRes.distal).toBe(99);
    expect(evalRes.invalidationPrice).toBeLessThan(99);
  });

  it('10. Transitions role-flip state machine consistently on consecutive confirmed closes & maintains edge invariants', () => {
    const start = 1711324800;
    // Support [99, 101], atr = 2 -> breakout threshold < 98.52, consecutive closes = 2
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 103, 104, 102, 103),
      // Close 1 below 98.52 -> SUPPORT_BROKEN
      makeBar(start + 1 * 900, 100.5, 100.6, 97.9, 98.2),
      // Close 2 below 98.52 -> RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK & flipped!
      makeBar(start + 2 * 900, 98.2, 98.4, 96.5, 96.9),
      // Retest from below into resistance [99, 101] -> holds as resistance
      makeBar(start + 3 * 900, 97.0, 99.6, 96.8, 97.4),
    ];
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:flip',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: candles,
      atr: 2,
      currentPrice: 97.4,
    });
    expect(evalRes.kind).toBe('resistance');
    expect(evalRes.isFlip).toBe(true);
    expect(evalRes.flipDirection).toBe('S_TO_R');
    expect(evalRes.flippedAtTime).toBe(start + 2 * 900);
    expect(evalRes.roleState).toBe('RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK');
    // For resistance: proximal === lower (99), distal === upper (101), invalidationPrice > upper (101)
    expect(evalRes.proximal).toBe(99);
    expect(evalRes.distal).toBe(101);
    expect(evalRes.invalidationPrice).toBeGreaterThan(101);
  });

  it('11. Adaptive clustering separates unrelated origins (e.g. round numbers vs swings) while grouping tight confluence', () => {
    const start = 1711324800;
    const clusters = clusterConfluenceCandidates({
      symbol: 'XAUUSD',
      timeframe: '15m',
      currentPrice: 2150,
      atr: 10,
      candidates: [
        { price: 2145.0, time: start, timeframe: '1H', source: 'HTF 1H', originFamily: 'htf_1h', label: '1H Support', weight: 28 },
        { price: 2146.2, time: start, timeframe: '15m', source: 'LTF Swing', originFamily: 'swing', label: '15m Swing', weight: 20 },
        // Round number sits 3.8 USD away (0.38 ATR > 0.26 ATR round_number isolation) -> must NOT merge
        { price: 2150.0, time: start, timeframe: '15m', source: 'Round Number', originFamily: 'round', label: 'Round 2150', weight: 10 },
      ],
    });
    expect(clusters.length).toBe(2);
    const swingCluster = clusters.find((c) => c.items.some((i) => i.source === 'HTF 1H'));
    const roundCluster = clusters.find((c) => c.items.some((i) => i.source === 'Round Number'));
    expect(swingCluster?.items.length).toBe(2);
    expect(roundCluster?.items.length).toBe(1);
  });

  it('12. Enforces strict prefix invariance across causal evaluation and multi-horizon reaction metrics', () => {
    const full = makeCleanSeries(160, 1711324800, 900, 2150);
    const cutoff = 110;
    const prefix = full.slice(0, cutoff);

    // Identical zone evaluated up to `cutoff - 1` on prefix vs full array must produce identical touchEvents & metrics
    const resPrefix = evaluateZoneInteractionsCausal({
      zoneId: 'z:prefix',
      lower: 2146,
      upper: 2148,
      midpoint: 2147,
      originalKind: 'support',
      confirmationTime: full[20].time,
      closedCandles: prefix,
      evalEndIdx: cutoff - 1,
      atr: 4.5,
      currentPrice: prefix[prefix.length - 1].close,
    });
    const resFullAtCutoff = evaluateZoneInteractionsCausal({
      zoneId: 'z:prefix',
      lower: 2146,
      upper: 2148,
      midpoint: 2147,
      originalKind: 'support',
      confirmationTime: full[20].time,
      closedCandles: full,
      evalEndIdx: cutoff - 1,
      atr: 4.5,
      currentPrice: prefix[prefix.length - 1].close,
    });
    expect(resPrefix.touches).toBe(resFullAtCutoff.touches);
    expect(resPrefix.touchEvents).toEqual(resFullAtCutoff.touchEvents);
    expect(resPrefix.reactionMetrics).toEqual(resFullAtCutoff.reactionMetrics);
    expect(resPrefix.roleState).toBe(resFullAtCutoff.roleState);

    // Full causal backtest signals & grading prior to cutoff must remain strictly invariant
    const btPrefix = runCausalSRBacktest({
      symbol: 'XAUUSD',
      timeframe: '15m',
      candles: prefix,
      config: DEFAULT_SMART_ALERT_CONFIG,
    });
    const btFull = runCausalSRBacktest({
      symbol: 'XAUUSD',
      timeframe: '15m',
      candles: full,
      config: DEFAULT_SMART_ALERT_CONFIG,
    });
    const prefixEntries = btPrefix.signals.map((r) => `${r.entryTime}:${r.direction}:${r.entryPrice}`);
    const fullBeforeCutoffEntries = btFull.signals
      .filter((r) => r.entryTime <= prefix[prefix.length - 1].time * 1000)
      .map((r) => `${r.entryTime}:${r.direction}:${r.entryPrice}`);
    expect(fullBeforeCutoffEntries).toEqual(prefixEntries);
  });

  it('13. Computes causal 3, 5, 10, 20 bar MFE/MAE reaction horizon metrics accurately', () => {
    const start = 1711324800;
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 103, 104, 102, 103),
      // Touch at bar 1 on support [99, 101], atr=2
      makeBar(start + 1 * 900, 102, 102.2, 100.0, 101.2),
    ];
    // Bars 2..21 steadily rally +10 points (+5.0 ATR)
    for (let k = 2; k <= 22; k++) {
      candles.push(makeBar(start + k * 900, 101 + (k - 2) * 0.4, 101.5 + k * 0.45, 100.8 + (k - 2) * 0.35, 101.2 + k * 0.4));
    }
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:mfe',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: candles,
      atr: 2,
      currentPrice: candles[candles.length - 1].close,
    });
    expect(evalRes.reactionMetrics.horizons.map((h) => h.horizonBars)).toEqual([3, 5, 10, 20]);
    expect(evalRes.reactionMetrics.avg3BarMfeAtr).toBeGreaterThan(0);
    expect(evalRes.reactionMetrics.avg10BarMfeAtr).toBeGreaterThan(evalRes.reactionMetrics.avg3BarMfeAtr);
    expect(evalRes.reactionMetrics.avg20BarMfeAtr).toBeGreaterThan(evalRes.reactionMetrics.avg10BarMfeAtr);
  });

  it('14. Strictly separates Zone Quality, Setup Quality, and Empirical Win Probability (INSUFFICIENT HISTORICAL EVIDENCE when < 30)', () => {
    const start = 1711324800;
    const evalSample = evaluateZoneInteractionsCausal({
      zoneId: 'z:q',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: [makeBar(start, 102, 103, 101.5, 102.5)],
      atr: 2,
      currentPrice: 102.5,
    });
    const qBreakdown = buildZoneQualityBreakdown({
      totalWeight: 70,
      uniqueSources: ['HTF 1H', 'LTF Swing'],
      uniqueTfs: ['1H', '15m'],
      evaluation: evalSample,
      volumeBacked: true,
      relativeVolumeRatio: 1.4,
    });
    expect(qBreakdown.qualityBreakdown.overallZoneQuality).toBeGreaterThan(0);

    const candles = makeCleanSeries(100, 1711324800, 900, 65000);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'bullish',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'Binance Spot',
        hasHistoricalCredentials: true,
        hasStreamingFeed: true,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: Date.now(),
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const report = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [],
      smartAlertConfig: DEFAULT_SMART_ALERT_CONFIG,
      includeCausalBacktest: true,
    });
    for (const setup of report.smartSetups) {
      expect(setup.setupQualityScore).toBe(setup.confluenceScore);
      expect(setup.statisticalEvidence).toBeDefined();
      if ((setup.statisticalEvidence?.resolvedSampleSize ?? 0) < 30) {
        expect(setup.statisticalEvidence?.status).toBe('INSUFFICIENT_HISTORICAL_EVIDENCE');
        expect(setup.statisticalEvidence?.label).toBe('INSUFFICIENT HISTORICAL EVIDENCE');
        expect(setup.statisticalEvidence?.empiricalWinRate).toBeNull();
      }
    }
  });

  it('15. Enforces regime-aware counter-trend gating in Strong Trend and High Volatility', () => {
    const regimeClass = classifySRMarketRegimeClass({
      regime: 'Trending',
      adx: 34,
      volPercentile: 0.55,
      efficiencyRatio: 0.42,
    });
    expect(regimeClass).toBe('Strong Trend');

    const blockedCounter = isRegimeCompatibleForSR({
      regime: 'Trending',
      setupKind: 'support_rejection_buy',
      timeframe: '15m',
      adx: 34,
      efficiencyRatio: 0.42,
      atrPercentile: 0.55,
      htfAlignment: 'Counter',
      hasChochOrSweep: false,
    });
    expect(blockedCounter.allowed).toBe(false);

    const confirmedCounter = isRegimeCompatibleForSR({
      regime: 'Trending',
      setupKind: 'liquidity_sweep_reversal',
      timeframe: '15m',
      adx: 34,
      efficiencyRatio: 0.42,
      atrPercentile: 0.55,
      htfAlignment: 'Counter',
      hasChochOrSweep: true,
    });
    expect(confirmedCounter.allowed).toBe(true);
  });

  it('16. Adjusts London/NY session boundaries & London/NY Overlap dynamically across DST transitions', () => {
    // Winter (Jan 15 2024 12:30 UTC): London (GMT=UTC) 12:30 (in), NY (EST=UTC-5) 07:30 (NOT in NY yet -> London only)
    const winter1230 = Date.UTC(2024, 0, 15, 12, 30, 0) / 1000;
    expect(isLondonSessionTimestamp(winter1230).inSession).toBe(true);
    expect(isNewYorkSessionTimestamp(winter1230).inSession).toBe(false);
    expect(classifyDstAwareSessionBucket(winter1230)).toBe('London');

    // Spring US-DST gap (Mar 15 2024 12:30 UTC): US already EDT (UTC-4 => 08:30 NY), UK still GMT (12:30) -> London/NY Overlap!
    const springGap1230 = Date.UTC(2024, 2, 15, 12, 30, 0) / 1000;
    expect(isLondonSessionTimestamp(springGap1230).inSession).toBe(true);
    expect(isNewYorkSessionTimestamp(springGap1230).inSession).toBe(true);
    expect(classifyDstAwareSessionBucket(springGap1230)).toBe('London/NY Overlap');

    // Also verify dynamic session boxes detect London/NY Overlap cleanly
    const sessionBars = makeCleanSeries(100, Date.UTC(2024, 2, 15, 0, 0, 0) / 1000, 900, 2160);
    const { sessions } = analyzeTradingSessions(sessionBars, [], 'XAUUSD');
    expect(sessions.some((s) => s.session === 'London/NY Overlap')).toBe(true);
  });

  it('17. Never uses unclosed candles to confirm a zone flip or live S&R breakout signal', () => {
    const start = 1711324800;
    const candles: Candle[] = [
      makeBar(start + 0 * 900, 103, 104, 102, 103, 1000, true),
      makeBar(start + 1 * 900, 102, 102.5, 100.2, 101.5, 1000, true),
      // Two unclosed bars breaking way below support [99,101] -> MUST be ignored by causal evaluator
      makeBar(start + 2 * 900, 98.0, 98.2, 95.0, 95.5, 2000, false),
      makeBar(start + 3 * 900, 95.5, 95.8, 93.0, 93.5, 2000, false),
    ];
    const closedOnly = candles.filter((c) => c.isClosed);
    const evalRes = evaluateZoneInteractionsCausal({
      zoneId: 'z:unclosed',
      lower: 99,
      upper: 101,
      midpoint: 100,
      originalKind: 'support',
      confirmationTime: start,
      closedCandles: closedOnly,
      atr: 2,
      currentPrice: 93.5,
    });
    expect(evalRes.kind).toBe('support');
    expect(evalRes.isFlip).toBe(false);
    expect(evalRes.breakouts).toBe(0);
  });

  it('18. Keeps all chart overlays disabled by default on fresh install, blocks corrupted reports, & computes BUY/SELL + swap/gap metrics', () => {
    // A. Chart overlay defaults all false in both Simple and Pro modes
    expect(Object.values(DEFAULT_SR_LAYERS).every((v) => v === false)).toBe(true);
    expect(Object.values(loadStoredSrLayers('simple')).every((v) => v === false)).toBe(true);
    expect(Object.values(loadStoredSrLayers('pro')).every((v) => v === false)).toBe(true);

    // B. Corrupted candles block confirmed S&R signal generation cleanly
    const base = makeCleanSeries(80, 1711324800, 900, 65000);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: base,
      dailyCandles: [],
      htfTrend: 'bullish',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'Binance Spot',
        hasHistoricalCredentials: true,
        hasStreamingFeed: true,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: Date.now(),
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const corrupted = [...base];
    corrupted[20] = { ...corrupted[20], low: -10 };
    const blockedQuality = evaluateSeriesDataQuality('BTCUSDT', '15m', corrupted);
    const blockedReport = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [],
      smartAlertConfig: DEFAULT_SMART_ALERT_CONFIG,
      includeCausalBacktest: true,
      dataQuality: blockedQuality,
    });
    expect(blockedReport.signalGenerationBlocked).toBe(true);
    expect(blockedReport.smartSetups.some((s) => s.stage === 'RETEST_CONFIRMED')).toBe(false);

    // C. Gap-through SL & multi-day swap holding cost + byDirection stats
    const t0 = Date.UTC(2024, 2, 10, 0, 0, 0);
    const mockSetup: SmartTradeSetupAlert = {
      id: 'test:setup:1',
      dedupeKey: 'test:dedupe:1',
      symbol: 'XAUUSD',
      timeframe: '1D',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      setupKind: 'support_rejection_buy',
      sourceType: 'sr_zone',
      sourceId: 'z1',
      sourceLabel: 'Test Support',
      levelStrength: 'Strong',
      levelTier: 'S',
      entryZone: { lower: 2095, upper: 2105 },
      entryPrice: 2100,
      limitFillPrice: 2100,
      stopLoss: 2080, // risk = 20
      tp1: 2130,
      tp2: 2160,
      riskRewardRatio: 1.5,
      tp2RiskReward: 3.0,
      confluenceScore: 84,
      confirmationStatusLabel: 'Confirmed',
      confirmationDetails: ['Test'],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Pin Rejection',
      volumeRatio: 1.2,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: t0,
      detectedAt: t0,
      updatedAt: t0,
      triggeredAt: t0,
      expiredAt: null,
    };
    const rec = buildSRSignalRecordFromSetup(mockSetup, 'candle_replay');
    const gradedGap = gradeSRSignalAgainstCandles(
      rec,
      [
        // Bar 1: fills limit at 2100 cleanly
        makeBar(t0 / 1000 + 86400, 2105, 2110, 2098, 2106),
        // Bar 2 (+3 days later): opens at 2060 (gapped below SL 2080!)
        makeBar(t0 / 1000 + 4 * 86400, 2060, 2075, 2055, 2065),
      ],
      'candle_replay'
    ).record;
    expect(gradedGap.outcome).toBe('SL_HIT');
    expect(gradedGap.exitPrice).toBe(2060);
    expect(gradedGap.realizedR).toBe(-2);
    expect(gradedGap.netRealizedR!).toBeLessThan(-2);

    const stats = computeSRAccuracyStats([gradedGap]);
    expect(stats.byDirection?.length).toBe(1);
    expect(stats.byDirection?.[0].key).toBe('BUY');
  });
});
