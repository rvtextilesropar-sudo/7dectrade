import type {
  AdvancedSRRoleStatus,
  AdvancedSRZone,
  Candle,
  InstrumentSymbol,
  SRConfluenceSource,
  SRReactionHorizonMetric,
  SRReactionMetrics,
  SRReactionType,
  SRRoleState,
  SRTouchEvent,
  SRTouchInteractionKind,
  SRTouchOutcome,
  SRZoneFreshness,
  SRZoneQualityBreakdown,
  SRZoneRole,
  SRZoneScoreComponents,
  SRZoneTier,
  Timeframe,
} from '../../shared/types/index.ts';
import { classifyDstAwareSessionBucket } from '../sessions/index.ts';

export interface CoreLevelCandidate {
  price: number;
  lower?: number;
  upper?: number;
  time: number;
  confirmTime?: number;
  initialRole?: 'support' | 'resistance' | null;
  timeframe: Timeframe;
  source: SRConfluenceSource;
  originFamily?: string;
  label: string;
  weight: number;
}

export interface SRInteractionConfig {
  exitDistanceAtr: number;
  breakoutBufferAtr: number;
  breakoutConfirmCloses: number;
  sweepMinAtr: number;
}

export const DEFAULT_SR_INTERACTION_CONFIG: SRInteractionConfig = {
  exitDistanceAtr: 0.38,
  breakoutBufferAtr: 0.24,
  breakoutConfirmCloses: 2,
  sweepMinAtr: 0.05,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function getOriginCategory(cand: CoreLevelCandidate): string {
  const fam = (cand.originFamily ?? cand.source).toLowerCase();
  if (fam.includes('round')) return 'round_number';
  if (fam.includes('session')) return 'session';
  if (fam.includes('pivot')) return 'pivot';
  if (fam.includes('smc:')) return 'smc';
  if (fam.includes('volume') || fam.includes('hvn') || fam.includes('poc') || fam.includes('va')) {
    return 'volume';
  }
  if (fam.includes('anchor:')) return 'macro_anchor';
  if (fam.includes('fib') || fam.includes('golden')) return 'fib';
  if (fam.includes('avwap')) return 'avwap';
  if (fam.includes('htf')) return 'htf_swing';
  return 'ltf_swing';
}

/**
 * Adaptive volatility- and structure-aware clustering.
 * Replaces naive fixed-percentage radius with ATR, instrument class, timeframe,
 * dispersion bounds, and origin-family compatibility checks.
 */
export function clusterConfluenceCandidates<T extends CoreLevelCandidate>(params: {
  candidates: T[];
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  currentPrice: number;
  atr: number;
  volExpansionRatio?: number;
}): Array<{ seedPrice: number; items: T[]; clusterSpreadAtr: number }> {
  const { candidates, symbol, timeframe, currentPrice, atr, volExpansionRatio = 1 } = params;
  if (candidates.length === 0) return [];

  const safePrice = Math.max(1e-6, currentPrice);
  const safeAtr = Math.max(safePrice * 0.0008, atr);

  const isCrypto = symbol === 'BTCUSDT' || symbol === 'ETHUSDT';
  const assetFactor = isCrypto ? 1.05 : 0.96;
  const tfFactor =
    timeframe === '1m' || timeframe === '3m' || timeframe === '5m'
      ? 0.9
      : timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H'
        ? 1.0
        : 1.12;
  const volFactor = clamp(volExpansionRatio, 0.82, 1.25);

  const adaptiveRadius = clamp(
    safeAtr * 0.52 * assetFactor * tfFactor * volFactor,
    safePrice * 0.0006,
    safeAtr * 0.85
  );
  const maxClusterDispersion = safeAtr * 0.82 * tfFactor;

  const sorted = [...candidates].sort((a, b) => b.weight - a.weight || a.price - b.price);
  const clusters: Array<{
    seedPrice: number;
    seedCategory: string;
    minPrice: number;
    maxPrice: number;
    items: T[];
  }> = [];

  for (const cand of sorted) {
    const candCategory = getOriginCategory(cand);
    let bestCluster: (typeof clusters)[number] | null = null;
    let bestDist = Infinity;

    for (const cl of clusters) {
      const dist = Math.abs(cand.price - cl.seedPrice);
      if (dist > adaptiveRadius) continue;

      const nextMin = Math.min(cl.minPrice, cand.price);
      const nextMax = Math.max(cl.maxPrice, cand.price);
      if (nextMax - nextMin > maxClusterDispersion) continue;

      // Origin-family compatibility: do not blindly merge unrelated structural origins
      // unless they sit very tightly together on price.
      if (candCategory === 'round_number' && dist > safeAtr * 0.26) continue;
      if (
        candCategory === 'session' &&
        cl.seedCategory === 'session' &&
        cl.items[0].initialRole &&
        cand.initialRole &&
        cl.items[0].initialRole !== cand.initialRole &&
        dist > safeAtr * 0.2
      ) {
        continue;
      }
      if (
        candCategory === 'pivot' &&
        cl.seedCategory === 'pivot' &&
        cl.items[0].initialRole &&
        cand.initialRole &&
        cl.items[0].initialRole !== cand.initialRole &&
        dist > safeAtr * 0.22
      ) {
        continue;
      }

      if (dist < bestDist) {
        bestDist = dist;
        bestCluster = cl;
      }
    }

    if (bestCluster) {
      bestCluster.items.push(cand);
      bestCluster.minPrice = Math.min(bestCluster.minPrice, cand.price);
      bestCluster.maxPrice = Math.max(bestCluster.maxPrice, cand.price);
    } else {
      clusters.push({
        seedPrice: cand.price,
        seedCategory: candCategory,
        minPrice: cand.price,
        maxPrice: cand.price,
        items: [cand],
      });
    }
  }

  return clusters.map((cl) => ({
    seedPrice: cl.seedPrice,
    items: cl.items,
    clusterSpreadAtr: Number(((cl.maxPrice - cl.minPrice) / safeAtr).toFixed(3)),
  }));
}

export interface ZoneEvaluationResult {
  kind: 'support' | 'resistance';
  originalKind: 'support' | 'resistance';
  roleState: SRRoleState;
  isFlip: boolean;
  flipDirection: 'S_TO_R' | 'R_TO_S' | null;
  flippedAtTime: number | null;
  proximal: number;
  distal: number;
  invalidationPrice: number;
  touches: number;
  rejections: number;
  breakouts: number;
  sweeps: number;
  postFlipRetests: number;
  wickTouches: number;
  bodyTouches: number;
  gapJumps: number;
  absorptionCount: number;
  touchEvents: SRTouchEvent[];
  touchTimes: number[];
  rejectionTimes: number[];
  breakoutTimes: number[];
  sweepTimes: number[];
  touchVolRatios: number[];
  reactionMetrics: SRReactionMetrics;
  avgReactionAtr: number;
  holdRatePercent: number;
  lastReactionType: SRReactionType;
  lastTest: number | null;
  freshness: SRZoneFreshness;
  isInvalidated: boolean;
  causalInvalidationTime: number | null;
  status: AdvancedSRRoleStatus;
}

/**
 * Authoritative causal interaction, role-flip state machine, freshness, and
 * multi-horizon reaction metric evaluator.
 * Strictly processes closed candles up to `evalEndIdx` with zero future leakage.
 */
export function evaluateZoneInteractionsCausal(params: {
  zoneId: string;
  lower: number;
  upper: number;
  midpoint: number;
  originalKind: 'support' | 'resistance';
  confirmationTime: number;
  closedCandles: Candle[];
  evalEndIdx?: number;
  atr: number;
  currentPrice: number;
  relVolByIdx?: number[];
  opposingZonePrice?: number | null;
  config?: Partial<SRInteractionConfig>;
}): ZoneEvaluationResult {
  const {
    zoneId,
    lower,
    upper,
    midpoint,
    originalKind,
    confirmationTime,
    closedCandles,
    atr,
    currentPrice,
    relVolByIdx,
    opposingZonePrice = null,
  } = params;

  const cfg: SRInteractionConfig = {
    ...DEFAULT_SR_INTERACTION_CONFIG,
    ...params.config,
  };
  const evalEndIdx = Math.min(
    closedCandles.length - 1,
    params.evalEndIdx ?? closedCandles.length - 1
  );
  const safeAtr = Math.max(1e-6, atr);
  const exitDist = safeAtr * cfg.exitDistanceAtr;
  const breakBuf = safeAtr * cfg.breakoutBufferAtr;
  const sweepBuf = safeAtr * cfg.sweepMinAtr;

  let roleState: SRRoleState = originalKind === 'support' ? 'SUPPORT' : 'RESISTANCE';
  const getRoleState = (): SRRoleState => roleState;
  let activeRole: 'support' | 'resistance' = originalKind;
  let flippedAtTime: number | null = null;
  let postFlipRetests = 0;

  let touches = 0;
  let rejections = 0;
  let breakouts = 0;
  let sweeps = 0;
  let wickTouches = 0;
  let bodyTouches = 0;
  let gapJumps = 0;
  let absorptionCount = 0;
  let lastTest: number | null = null;
  let lastReactionType: SRReactionType = 'Untested';
  let causalInvalidationTime: number | null = null;

  const touchTimes: number[] = [];
  const rejectionTimes: number[] = [];
  const breakoutTimes: number[] = [];
  const sweepTimes: number[] = [];
  const touchVolRatios: number[] = [];
  const touchEvents: SRTouchEvent[] = [];

  // Continuous-interaction & exit-distance tracking
  let insideInteraction = false;
  let minAwaySinceLastTouch = Infinity; // first interaction is always ready
  let lastTouchBarIdx = -1;
  let activeTouchEvent: SRTouchEvent | null = null;
  const touchBarExpectDirection: Array<'support' | 'resistance'> = [];

  // Breakout confirmation streak tracking
  let breakConfirmStreak = 0;
  let pendingBreakDir: 'below' | 'above' | null = null;
  let reclaimConfirmStreak = 0;
  let flipCycles = 0;

  const startIdx = (() => {
    for (let idx = 0; idx <= evalEndIdx; idx++) {
      if (closedCandles[idx].time >= confirmationTime) return idx;
    }
    return evalEndIdx + 1;
  })();

  const confirmBreakout = (
    dir: 'below' | 'above',
    c: Candle,
    barIdx: number,
    viaGapJump: boolean
  ) => {
    breakouts++;
    breakoutTimes.push(c.time);
    lastReactionType = 'Impulsive Break';
    breakConfirmStreak = 0;
    pendingBreakDir = null;
    reclaimConfirmStreak = 0;

    if (dir === 'below') {
      if (roleState === 'RESISTANCE_BROKEN') {
        // Broke back below a previously broken resistance => failed flip
        flipCycles++;
        roleState = flipCycles >= 2 ? 'INVALIDATED' : 'RESISTANCE';
        activeRole = 'resistance';
        if (flipCycles >= 2 && causalInvalidationTime === null) {
          causalInvalidationTime = c.time;
        }
      } else if (
        roleState === 'SUPPORT' ||
        roleState === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK'
      ) {
        if (roleState === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK') flipCycles++;
        roleState = flipCycles >= 2 ? 'INVALIDATED' : 'SUPPORT_BROKEN';
        activeRole = 'resistance';
        if (flippedAtTime === null) flippedAtTime = c.time;
        if (flipCycles >= 2 && causalInvalidationTime === null) {
          causalInvalidationTime = c.time;
        }
      }
    } else {
      if (roleState === 'SUPPORT_BROKEN') {
        flipCycles++;
        roleState = flipCycles >= 2 ? 'INVALIDATED' : 'SUPPORT';
        activeRole = 'support';
        if (flipCycles >= 2 && causalInvalidationTime === null) {
          causalInvalidationTime = c.time;
        }
      } else if (
        roleState === 'RESISTANCE' ||
        roleState === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK'
      ) {
        if (roleState === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK') flipCycles++;
        roleState = flipCycles >= 2 ? 'INVALIDATED' : 'RESISTANCE_BROKEN';
        activeRole = 'support';
        if (flippedAtTime === null) flippedAtTime = c.time;
        if (flipCycles >= 2 && causalInvalidationTime === null) {
          causalInvalidationTime = c.time;
        }
      }
    }

    if (viaGapJump && activeTouchEvent) {
      activeTouchEvent.outcome = 'broken';
    } else if (activeTouchEvent) {
      activeTouchEvent.outcome = 'broken';
    }

    // Track bar index only on breakout event
    void barIdx;
  };

  for (let i = startIdx; i <= evalEndIdx; i++) {
    const c = closedCandles[i];
    if (!c.isClosed) continue;

    const range = Math.max(1e-8, c.high - c.low);
    const body = Math.abs(c.close - c.open);
    const bodyRatio = body / range;
    const relVol = relVolByIdx?.[i] ?? 1;

    // 1. Gap-jump detection across the entire zone between bar i-1 and bar i
    const prev = i > startIdx ? closedCandles[i - 1] : null;
    const gappedDownAcross =
      prev !== null && (prev.low > upper || prev.close > upper) && c.open < lower && c.high < lower;
    const gappedUpAcross =
      prev !== null && (prev.high < lower || prev.close < lower) && c.open > upper && c.low > upper;
    const gapJumped = gappedDownAcross || gappedUpAcross;

    if (gapJumped) {
      gapJumps++;
      touches++;
      lastTest = c.time;
      touchTimes.push(c.time);
      touchVolRatios.push(relVol);
      const ev: SRTouchEvent = {
        id: `${zoneId}:touch:${c.time}`,
        time: c.time,
        barIndex: i,
        interactionKind: 'gap_jump',
        sequenceRole:
          touchEvents.length === 0 ? 'first_test' : touchEvents.length === 1 ? 'retest' : 'repeated',
        outcome: 'crossed',
        penetrationDepthAtr: Number(
          (
            Math.max(
              gappedDownAcross ? lower - c.close : c.close - upper,
              upper - lower
            ) / safeAtr
          ).toFixed(2)
        ),
        rejectionWickRatio: 0,
        barsSincePreviousTouch: lastTouchBarIdx >= 0 ? i - lastTouchBarIdx : null,
        hadExitBetweenTouches: true,
      };
      touchEvents.push(ev);
      touchBarExpectDirection.push(activeRole);
      activeTouchEvent = ev;
      lastTouchBarIdx = i;
      insideInteraction = false;
      minAwaySinceLastTouch = Math.max(
        exitDist,
        gappedDownAcross ? lower - c.high : c.low - upper
      );

      if (activeRole === 'support' && gappedDownAcross) {
        confirmBreakout('below', c, i, true);
      } else if (activeRole === 'resistance' && gappedUpAcross) {
        confirmBreakout('above', c, i, true);
      }
      continue;
    }

    // 2. Normal bar overlap with zone [lower, upper]
    const overlaps = c.low <= upper && c.high >= lower;
    const distOutside = c.low > upper ? c.low - upper : c.high < lower ? lower - c.high : 0;

    if (overlaps) {
      const bodyHi = Math.max(c.open, c.close);
      const bodyLo = Math.min(c.open, c.close);
      const bodyInside = bodyHi >= lower && bodyLo <= upper;
      const interactionKind: SRTouchInteractionKind = bodyInside ? 'body' : 'wick';

      const penDepthAtr = Number(
        (
          (activeRole === 'support'
            ? Math.max(0, upper - c.low)
            : Math.max(0, c.high - lower)) / safeAtr
        ).toFixed(2)
      );
      const rejectionWick =
        activeRole === 'support' ? Math.min(c.open, c.close) - c.low : c.high - Math.max(c.open, c.close);
      const rejectionWickRatio = Number((rejectionWick / range).toFixed(2));

      const startsNewTouch =
        touchEvents.length === 0 || (!insideInteraction && minAwaySinceLastTouch >= exitDist);

      if (startsNewTouch) {
        touches++;
        lastTest = c.time;
        touchTimes.push(c.time);
        touchVolRatios.push(relVol);
        if (interactionKind === 'body') bodyTouches++;
        else wickTouches++;

        const ev: SRTouchEvent = {
          id: `${zoneId}:touch:${c.time}`,
          time: c.time,
          barIndex: i,
          interactionKind,
          sequenceRole:
            touchEvents.length === 0
              ? 'first_test'
              : touchEvents.length === 1
                ? 'retest'
                : 'repeated',
          outcome: 'absorbed',
          penetrationDepthAtr: penDepthAtr,
          rejectionWickRatio,
          barsSincePreviousTouch: lastTouchBarIdx >= 0 ? i - lastTouchBarIdx : null,
          hadExitBetweenTouches: touchEvents.length === 0 ? true : minAwaySinceLastTouch >= exitDist,
        };
        touchEvents.push(ev);
        touchBarExpectDirection.push(activeRole);
        activeTouchEvent = ev;
        lastTouchBarIdx = i;
      } else if (activeTouchEvent) {
        // Ongoing continuous interaction: refine depth/kind without inflating touch count
        if (interactionKind === 'body' && activeTouchEvent.interactionKind === 'wick') {
          activeTouchEvent.interactionKind = 'body';
          bodyTouches++;
          wickTouches = Math.max(0, wickTouches - 1);
        }
        activeTouchEvent.penetrationDepthAtr = Math.max(
          activeTouchEvent.penetrationDepthAtr,
          penDepthAtr
        );
        activeTouchEvent.rejectionWickRatio = Math.max(
          activeTouchEvent.rejectionWickRatio,
          rejectionWickRatio
        );
      }

      insideInteraction = true;
      minAwaySinceLastTouch = 0;

      // Reaction & role-flip evaluation for this bar
      const stateNow = getRoleState();
      if (activeRole === 'support') {
        const sweptBelowAndReclaimed = c.low < lower - sweepBuf && c.close > lower;
        const rejectedAbove = c.close > upper;
        const strongSingleBreak =
          c.close < lower - Math.max(breakBuf * 2.3, safeAtr * 0.85) && bodyRatio >= 0.55;
        const closesBelowBreak = c.close < lower - breakBuf;

        if (sweptBelowAndReclaimed) {
          if (!activeTouchEvent || activeTouchEvent.outcome !== 'swept') {
            sweeps++;
            if (!activeTouchEvent || activeTouchEvent.outcome !== 'rejected') {
              rejections++;
            }
            sweepTimes.push(c.time);
            rejectionTimes.push(c.time);
          }
          lastReactionType =
            stateNow === 'RESISTANCE_BROKEN' ? 'Flip Retest' : 'Sweep & Reclaim';
          breakConfirmStreak = 0;
          pendingBreakDir = null;
          if (activeTouchEvent) activeTouchEvent.outcome = 'swept';
          if (stateNow === 'RESISTANCE_BROKEN') {
            roleState = 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK';
            postFlipRetests++;
          } else if (stateNow === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK') {
            postFlipRetests++;
          }
        } else if (rejectedAbove) {
          if (!activeTouchEvent || (activeTouchEvent.outcome !== 'rejected' && activeTouchEvent.outcome !== 'swept')) {
            rejections++;
            rejectionTimes.push(c.time);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            if (lowerWick < body * 1.1 && flippedAtTime === null) absorptionCount++;
          }
          const lowerWick = Math.min(c.open, c.close) - c.low;
          lastReactionType =
            stateNow === 'RESISTANCE_BROKEN' ||
            stateNow === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK'
              ? 'Flip Retest'
              : lowerWick >= body * 1.1
                ? 'Pin Rejection'
                : 'Absorption';
          breakConfirmStreak = 0;
          pendingBreakDir = null;
          if (activeTouchEvent) activeTouchEvent.outcome = 'rejected';
          if (stateNow === 'RESISTANCE_BROKEN') {
            roleState = 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK';
            postFlipRetests++;
          } else if (stateNow === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK') {
            postFlipRetests++;
          }
        } else if (closesBelowBreak) {
          pendingBreakDir = 'below';
          breakConfirmStreak++;
          if (breakConfirmStreak >= cfg.breakoutConfirmCloses || strongSingleBreak) {
            confirmBreakout('below', c, i, false);
          }
        } else {
          breakConfirmStreak = 0;
          pendingBreakDir = null;
        }
      } else {
        // activeRole === 'resistance'
        const sweptAboveAndReclaimed = c.high > upper + sweepBuf && c.close < upper;
        const rejectedBelow = c.close < lower;
        const strongSingleBreak =
          c.close > upper + Math.max(breakBuf * 2.3, safeAtr * 0.85) && bodyRatio >= 0.55;
        const closesAboveBreak = c.close > upper + breakBuf;

        if (sweptAboveAndReclaimed) {
          if (!activeTouchEvent || activeTouchEvent.outcome !== 'swept') {
            sweeps++;
            if (!activeTouchEvent || activeTouchEvent.outcome !== 'rejected') {
              rejections++;
            }
            sweepTimes.push(c.time);
            rejectionTimes.push(c.time);
          }
          lastReactionType =
            stateNow === 'SUPPORT_BROKEN' ? 'Flip Retest' : 'Sweep & Reclaim';
          breakConfirmStreak = 0;
          pendingBreakDir = null;
          if (activeTouchEvent) activeTouchEvent.outcome = 'swept';
          if (stateNow === 'SUPPORT_BROKEN') {
            roleState = 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK';
            postFlipRetests++;
          } else if (stateNow === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK') {
            postFlipRetests++;
          }
        } else if (rejectedBelow) {
          if (!activeTouchEvent || (activeTouchEvent.outcome !== 'rejected' && activeTouchEvent.outcome !== 'swept')) {
            rejections++;
            rejectionTimes.push(c.time);
            const upperWick = c.high - Math.max(c.open, c.close);
            if (upperWick < body * 1.1 && flippedAtTime === null) absorptionCount++;
          }
          const upperWick = c.high - Math.max(c.open, c.close);
          lastReactionType =
            stateNow === 'SUPPORT_BROKEN' ||
            stateNow === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK'
              ? 'Flip Retest'
              : upperWick >= body * 1.1
                ? 'Pin Rejection'
                : 'Absorption';
          breakConfirmStreak = 0;
          pendingBreakDir = null;
          if (activeTouchEvent) activeTouchEvent.outcome = 'rejected';
          if (stateNow === 'SUPPORT_BROKEN') {
            roleState = 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK';
            postFlipRetests++;
          } else if (stateNow === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK') {
            postFlipRetests++;
          }
        } else if (closesAboveBreak) {
          pendingBreakDir = 'above';
          breakConfirmStreak++;
          if (breakConfirmStreak >= cfg.breakoutConfirmCloses || strongSingleBreak) {
            confirmBreakout('above', c, i, false);
          }
        } else {
          breakConfirmStreak = 0;
          pendingBreakDir = null;
        }
      }

      // If this rejection candle closed strongly away on the rejection side by >= exitDist,
      // price has cleanly separated by bar close so a later return initiates an independent retest.
      const closeExitDist =
        activeRole === 'support' ? Math.max(0, c.close - upper) : Math.max(0, lower - c.close);
      if (closeExitDist >= exitDist) {
        insideInteraction = false;
        minAwaySinceLastTouch = closeExitDist;
      }
    } else {
      // Price did not overlap zone on this bar
      insideInteraction = false;
      minAwaySinceLastTouch = Math.max(minAwaySinceLastTouch, distOutside);

      if (activeRole === 'support') {
        if (c.close < lower - breakBuf) {
          const strongSingleBreak =
            c.close < lower - Math.max(breakBuf * 2.3, safeAtr * 0.85) && bodyRatio >= 0.55;
          pendingBreakDir = pendingBreakDir === 'below' ? 'below' : 'below';
          breakConfirmStreak++;
          if (breakConfirmStreak >= cfg.breakoutConfirmCloses || strongSingleBreak) {
            confirmBreakout('below', c, i, false);
          }
        } else {
          breakConfirmStreak = 0;
          pendingBreakDir = null;
          reclaimConfirmStreak = 0;
        }
      } else {
        if (c.close > upper + breakBuf) {
          const strongSingleBreak =
            c.close > upper + Math.max(breakBuf * 2.3, safeAtr * 0.85) && bodyRatio >= 0.55;
          pendingBreakDir = 'above';
          breakConfirmStreak++;
          if (breakConfirmStreak >= cfg.breakoutConfirmCloses || strongSingleBreak) {
            confirmBreakout('above', c, i, false);
          }
        } else {
          breakConfirmStreak = 0;
          pendingBreakDir = null;
          reclaimConfirmStreak = 0;
        }
      }
    }

    if (causalInvalidationTime === null) {
      const runningTotal = rejections + breakouts;
      const runningHold = runningTotal > 0 ? Math.round((rejections / runningTotal) * 100) : 100;
      const runningFlip = flippedAtTime !== null && activeRole !== originalKind;
      if (
        getRoleState() === 'INVALIDATED' ||
        (breakouts >= 4 && rejections === 0) ||
        (breakouts >= 3 && runningHold < 35 && (!runningFlip || postFlipRetests === 0))
      ) {
        causalInvalidationTime = c.time;
        roleState = 'INVALIDATED';
      }
    }
    void reclaimConfirmStreak;
  }

  // Authoritative role resolution — NEVER overwrite from raw currentPrice >= midpoint!
  const kind: 'support' | 'resistance' = activeRole;
  const proximal = kind === 'support' ? upper : lower;
  const distal = kind === 'support' ? lower : upper;
  const invalidationPrice =
    kind === 'support' ? distal - safeAtr * 0.25 : distal + safeAtr * 0.25;

  const finalStateBeforeInv = getRoleState();
  const isFlip =
    finalStateBeforeInv === 'SUPPORT_BROKEN' ||
    finalStateBeforeInv === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK' ||
    finalStateBeforeInv === 'RESISTANCE_BROKEN' ||
    finalStateBeforeInv === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK' ||
    (flippedAtTime !== null && kind !== originalKind);

  const flipDirection: 'S_TO_R' | 'R_TO_S' | null = isFlip
    ? originalKind === 'support' && kind === 'resistance'
      ? 'S_TO_R'
      : originalKind === 'resistance' && kind === 'support'
        ? 'R_TO_S'
        : null
    : null;

  // Compute causal multi-horizon reaction metrics (3, 5, 10, 20 bars) strictly <= evalEndIdx
  const horizonsList: Array<3 | 5 | 10 | 20> = [3, 5, 10, 20];
  const horizonBuckets = new Map<
    3 | 5 | 10 | 20,
    { mfes: number[]; maes: number[]; holds: number }
  >();
  for (const h of horizonsList) {
    horizonBuckets.set(h, { mfes: [], maes: [], holds: 0 });
  }

  const peakExcursionsAtr: number[] = [];
  const barsToPeakList: number[] = [];
  let opposingReachedCount = 0;
  let opposingEvaluatedCount = 0;

  for (let tIdx = 0; tIdx < touchEvents.length; tIdx++) {
    const ev = touchEvents[tIdx];
    const expectRole = touchBarExpectDirection[tIdx] ?? kind;
    const entryBarIdx = ev.barIndex;
    const refEdge = expectRole === 'support' ? upper : lower;
    const distalEdge = expectRole === 'support' ? lower : upper;

    for (const h of horizonsList) {
      if (entryBarIdx + h > evalEndIdx) continue;
      let maxFav = 0;
      let maxAdv = 0;
      let held = true;
      for (let b = entryBarIdx + 1; b <= entryBarIdx + h; b++) {
        const bar = closedCandles[b];
        if (!bar.isClosed) continue;
        if (expectRole === 'support') {
          maxFav = Math.max(maxFav, Math.max(0, bar.high - refEdge) / safeAtr);
          maxAdv = Math.max(maxAdv, Math.max(0, distalEdge - bar.low) / safeAtr);
          if (bar.close < distalEdge - breakBuf) held = false;
        } else {
          maxFav = Math.max(maxFav, Math.max(0, refEdge - bar.low) / safeAtr);
          maxAdv = Math.max(maxAdv, Math.max(0, bar.high - distalEdge) / safeAtr);
          if (bar.close > distalEdge + breakBuf) held = false;
        }
      }
      const bucket = horizonBuckets.get(h)!;
      bucket.mfes.push(maxFav);
      bucket.maes.push(maxAdv);
      if (held && maxFav >= 0.35) bucket.holds++;
    }

    // Immediate/medium 10-bar window (strictly bounded by evalEndIdx) for overall reaction displacement
    const lookEnd = Math.min(evalEndIdx, entryBarIdx + 12);
    if (lookEnd > entryBarIdx) {
      let bestFav = 0;
      let bestBarOffset = 1;
      let reachedOpposing = false;
      for (let b = entryBarIdx + 1; b <= lookEnd; b++) {
        const bar = closedCandles[b];
        if (!bar.isClosed) continue;
        const fav =
          expectRole === 'support'
            ? Math.max(0, bar.high - refEdge) / safeAtr
            : Math.max(0, refEdge - bar.low) / safeAtr;
        if (fav > bestFav) {
          bestFav = fav;
          bestBarOffset = b - entryBarIdx;
        }
        if (
          opposingZonePrice !== null &&
          ((expectRole === 'support' && bar.high >= opposingZonePrice) ||
            (expectRole === 'resistance' && bar.low <= opposingZonePrice))
        ) {
          reachedOpposing = true;
        }
      }
      if (bestFav > 0) {
        peakExcursionsAtr.push(bestFav);
        barsToPeakList.push(bestBarOffset);
      }
      if (opposingZonePrice !== null) {
        opposingEvaluatedCount++;
        if (reachedOpposing) opposingReachedCount++;
      }
    }
  }

  const horizons: SRReactionHorizonMetric[] = horizonsList.map((h) => {
    const b = horizonBuckets.get(h)!;
    const n = b.mfes.length;
    return {
      horizonBars: h,
      sampleCount: n,
      avgMfeAtr:
        n > 0 ? Number((b.mfes.reduce((s, v) => s + v, 0) / n).toFixed(2)) : 0,
      avgMaeAtr:
        n > 0 ? Number((b.maes.reduce((s, v) => s + v, 0) / n).toFixed(2)) : 0,
      maxMfeAtr: n > 0 ? Number(Math.max(...b.mfes).toFixed(2)) : 0,
      holdRatePercent: n > 0 ? Math.round((b.holds / n) * 100) : 0,
    };
  });

  const avgReactionAtr =
    peakExcursionsAtr.length > 0
      ? Number(
          (
            peakExcursionsAtr.reduce((s, v) => s + v, 0) / peakExcursionsAtr.length
          ).toFixed(2)
        )
      : 0;
  const maxReactionAtr =
    peakExcursionsAtr.length > 0
      ? Number(Math.max(...peakExcursionsAtr).toFixed(2))
      : 0;
  const avgPenetrationAtr =
    touchEvents.length > 0
      ? Number(
          (
            touchEvents.reduce((s, ev) => s + ev.penetrationDepthAtr, 0) /
            touchEvents.length
          ).toFixed(2)
        )
      : 0;
  const avgBarsToPeak =
    barsToPeakList.length > 0
      ? Number(
          (barsToPeakList.reduce((s, v) => s + v, 0) / barsToPeakList.length).toFixed(1)
        )
      : null;

  const holdRatePercent =
    rejections + breakouts > 0
      ? Math.round((rejections / (rejections + breakouts)) * 100)
      : 100;
  const breakoutFailureRatePercent =
    breakouts + sweeps > 0 ? Math.round((sweeps / (breakouts + sweeps)) * 100) : 0;

  const horizonAvg = (bars: 3 | 5 | 10 | 20): number =>
    horizons.find((h) => h.horizonBars === bars)?.avgMfeAtr ?? 0;

  const reactionMetrics: SRReactionMetrics = {
    sampleCount: touchEvents.length,
    avgReactionAtr,
    maxReactionAtr,
    avgPenetrationAtr,
    avgBarsToPeak,
    opposingZoneReachRatePercent:
      opposingEvaluatedCount > 0
        ? Math.round((opposingReachedCount / opposingEvaluatedCount) * 100)
        : null,
    holdRatePercent,
    breakoutFailureRatePercent,
    avg3BarMfeAtr: horizonAvg(3),
    avg5BarMfeAtr: horizonAvg(5),
    avg10BarMfeAtr: horizonAvg(10),
    avg20BarMfeAtr: horizonAvg(20),
    horizons,
  };

  const isInvalidated =
    getRoleState() === 'INVALIDATED' ||
    causalInvalidationTime !== null ||
    (breakouts >= 4 && rejections === 0) ||
    (breakouts >= 3 && holdRatePercent < 35 && (!isFlip || postFlipRetests === 0));

  if (isInvalidated) {
    roleState = 'INVALIDATED';
  }

  // Evidence-based freshness classification (does NOT automatically mark every multi-touch zone exhausted)
  const freshness: SRZoneFreshness = (() => {
    if (isInvalidated) return 'Invalidated';
    if (touches === 0) return 'Fresh';
    if (touches === 1) return 'First Retest';
    if (touches === 2) return 'Retested';
    if (touches === 3) {
      return holdRatePercent >= 65 && avgPenetrationAtr <= 0.65 ? 'Retested' : 'Frequently Tested';
    }
    if (touches <= 5) {
      if (holdRatePercent >= 55 && breakouts <= 1 && avgPenetrationAtr <= 0.72) {
        return 'Frequently Tested';
      }
      return 'Exhausted';
    }
    // 6+ independent touches
    if (holdRatePercent >= 75 && breakouts === 0 && avgReactionAtr >= 1.1) {
      return 'Frequently Tested';
    }
    return 'Exhausted';
  })();

  const distAbs =
    currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
  const nearTol = safeAtr * 0.55;
  const approachTol = safeAtr * 1.4;
  const lastClosed = evalEndIdx >= 0 ? closedCandles[evalEndIdx] : undefined;

  let status: AdvancedSRRoleStatus = 'Active';
  if (isInvalidated) {
    status = 'Invalidated';
  } else if (lastClosed && lastClosed.low <= upper && lastClosed.high >= lower) {
    if (
      (kind === 'support' && lastClosed.low < lower && lastClosed.close > lower) ||
      (kind === 'resistance' && lastClosed.high > upper && lastClosed.close < upper)
    ) {
      status = 'Swept & Reclaimed';
    } else if (
      (kind === 'support' && lastClosed.close > upper) ||
      (kind === 'resistance' && lastClosed.close < lower)
    ) {
      status = 'Rejected';
    } else if (
      (kind === 'support' && lastClosed.close < lower - safeAtr * 0.2) ||
      (kind === 'resistance' && lastClosed.close > upper + safeAtr * 0.2)
    ) {
      status = 'Broken';
    } else {
      status = 'Touched';
    }
  } else if (
    finalStateBeforeInv === 'SUPPORT_BROKEN' ||
    finalStateBeforeInv === 'RESISTANCE_BROKEN' ||
    finalStateBeforeInv === 'RESISTANCE_CONFIRMED_AFTER_SUPPORT_BREAK' ||
    finalStateBeforeInv === 'SUPPORT_CONFIRMED_AFTER_RESISTANCE_BREAK'
  ) {
    status = distAbs <= nearTol ? 'Retesting' : 'Flip Confirmed';
  } else if (distAbs <= nearTol) {
    status = 'Near';
  } else if (distAbs <= approachTol) {
    status = 'Approaching';
  }

  return {
    kind,
    originalKind,
    roleState,
    isFlip,
    flipDirection,
    flippedAtTime,
    proximal,
    distal,
    invalidationPrice,
    touches,
    rejections,
    breakouts,
    sweeps,
    postFlipRetests,
    wickTouches,
    bodyTouches,
    gapJumps,
    absorptionCount,
    touchEvents,
    touchTimes,
    rejectionTimes,
    breakoutTimes,
    sweepTimes,
    touchVolRatios,
    reactionMetrics,
    avgReactionAtr,
    holdRatePercent,
    lastReactionType,
    lastTest,
    freshness,
    isInvalidated,
    causalInvalidationTime,
    status,
  };
}

export function getFreshnessWeightBonus(freshness: SRZoneFreshness): number {
  switch (freshness) {
    case 'Fresh':
      return 6;
    case 'First Retest':
    case '1st Retest':
      return 5;
    case 'Retested':
    case 'Tested':
      return 2;
    case 'Frequently Tested':
      return 0;
    case 'Exhausted':
      return -10;
    case 'Invalidated':
      return -18;
  }
}

export function buildZoneQualityBreakdown(params: {
  totalWeight: number;
  uniqueSources: SRConfluenceSource[];
  uniqueTfs: Timeframe[];
  evaluation: ZoneEvaluationResult;
  volumeBacked: boolean;
  relativeVolumeRatio: number;
}): {
  strengthScore: number;
  tier: SRZoneTier;
  zoneRole: SRZoneRole;
  scoreComponents: SRZoneScoreComponents;
  qualityBreakdown: SRZoneQualityBreakdown;
} {
  const {
    totalWeight,
    uniqueSources,
    uniqueTfs,
    evaluation,
    volumeBacked,
    relativeVolumeRatio,
  } = params;

  const hasMajorAuthority = uniqueSources.some(
    (src) =>
      src === 'HTF 1M' ||
      src === 'HTF 1W' ||
      src === 'HTF 1D' ||
      src === 'HTF 4H' ||
      src === 'PWH/PWL' ||
      src === 'PMH/PML' ||
      src === 'PDH/PDL' ||
      src === 'Naked POC'
  );
  const freshnessBonus = getFreshnessWeightBonus(evaluation.freshness);
  const originAuthorityComp = Math.min(
    32,
    Math.round(totalWeight * 0.3) + (hasMajorAuthority ? 5 : 0)
  );
  const sourceSynergyComp = Math.min(14, uniqueSources.length * 3.5);
  const htfConfluenceComp = Math.min(16, Math.max(0, uniqueTfs.length - 1) * 8);
  const reactionQualityComp = Math.min(
    18,
    evaluation.rejections * 4 +
      (evaluation.avgReactionAtr >= 1.2 ? 3 : evaluation.avgReactionAtr >= 0.7 ? 1 : 0) +
      (evaluation.isFlip && evaluation.postFlipRetests > 0
        ? 6
        : evaluation.isFlip
          ? 3
          : 0)
  );
  const volumeLiquidityComp = Math.min(
    16,
    (volumeBacked ? 6 : 0) +
      Math.min(6, evaluation.sweeps * 3) +
      (relativeVolumeRatio >= 1.25 ? 4 : 0)
  );
  const penaltyComp =
    Math.max(0, evaluation.breakouts - 1) * 7 +
    (evaluation.rejections + evaluation.breakouts >= 2 && evaluation.holdRatePercent < 50
      ? 10
      : 0);

  const rawStrength =
    originAuthorityComp +
    sourceSynergyComp +
    htfConfluenceComp +
    reactionQualityComp +
    freshnessBonus +
    volumeLiquidityComp -
    penaltyComp;

  const strengthScore = Math.max(20, Math.min(100, Math.round(rawStrength)));
  const rawTier: SRZoneTier =
    strengthScore >= 82 ? 'S' : strengthScore >= 68 ? 'A' : strengthScore >= 52 ? 'B' : 'C';
  const tier: SRZoneTier =
    (evaluation.freshness === 'Exhausted' || evaluation.freshness === 'Invalidated') &&
    rawTier === 'S'
      ? 'A'
      : rawTier;

  const zoneRole: SRZoneRole =
    hasMajorAuthority ||
    (strengthScore >= 72 &&
      (uniqueSources.length >= 2 || evaluation.rejections >= 2 || evaluation.sweeps >= 1)) ||
    tier === 'S'
      ? 'major'
      : 'minor';

  const scoreComponents: SRZoneScoreComponents = {
    originAuthority: originAuthorityComp + Math.round(sourceSynergyComp),
    htfConfluence: htfConfluenceComp,
    reactionQuality: reactionQualityComp,
    freshnessWeight: freshnessBonus,
    volumeLiquidity: volumeLiquidityComp,
    penalty: -penaltyComp,
  };

  // Transparent normalized (0..100) sub-dimensions for UI breakdown (explicitly NOT win probability)
  const structuralQuality = Math.round(
    clamp(((originAuthorityComp + sourceSynergyComp + htfConfluenceComp) / 58) * 100, 15, 100)
  );
  const reactionQualityNorm =
    evaluation.touches === 0
      ? 50
      : Math.round(
          clamp(
            evaluation.holdRatePercent * 0.6 +
              Math.min(40, evaluation.avgReactionAtr * 18),
            10,
            100
          )
        );
  const freshnessScore =
    evaluation.freshness === 'Fresh'
      ? 96
      : evaluation.freshness === 'First Retest' || evaluation.freshness === '1st Retest'
        ? 88
        : evaluation.freshness === 'Retested' || evaluation.freshness === 'Tested'
          ? 70
          : evaluation.freshness === 'Frequently Tested'
            ? 54
            : evaluation.freshness === 'Exhausted'
              ? 28
              : 10;

  const reactionSamples = evaluation.reactionMetrics.sampleCount;
  const historicalEffectiveness =
    reactionSamples >= 3
      ? Math.round(
          clamp(
            evaluation.holdRatePercent * 0.7 +
              Math.min(30, evaluation.avgReactionAtr * 15),
            0,
            100
          )
        )
      : null;

  const regimeSuitability = Math.round(
    clamp(
      55 +
        (evaluation.isFlip ? 20 : 0) +
        (evaluation.sweeps > 0 ? 15 : 0) +
        (uniqueTfs.length > 1 ? 10 : 0) -
        (evaluation.isInvalidated ? 40 : 0),
      15,
      100
    )
  );

  const explanations: string[] = [
    `Origins: ${uniqueSources.slice(0, 3).join(' + ')} (${uniqueTfs.join('/')})`,
    `Role State: ${evaluation.roleState} · Freshness: ${evaluation.freshness}`,
    reactionSamples > 0
      ? `${reactionSamples} independent touch(es) (${evaluation.wickTouches}W/${evaluation.bodyTouches}B${evaluation.gapJumps > 0 ? `/${evaluation.gapJumps}G` : ''}) · ${evaluation.holdRatePercent}% hold · avg ${evaluation.avgReactionAtr.toFixed(2)} ATR`
      : 'Untested structural zone (0 independent touches)',
  ];

  const qualityBreakdown: SRZoneQualityBreakdown = {
    structuralQuality,
    reactionQuality: reactionQualityNorm,
    freshnessScore,
    historicalEffectiveness,
    regimeSuitability,
    overallZoneQuality: strengthScore,
    evidenceStatus: reactionSamples >= 5 ? 'PROVISIONAL' : 'INSUFFICIENT_HISTORICAL_EVIDENCE',
    explanations,
  };

  return {
    strengthScore,
    tier,
    zoneRole,
    scoreComponents,
    qualityBreakdown,
  };
}

export function isDstSparseAsianThickness(firstCandleTimeSec: number): boolean {
  const bucket = classifyDstAwareSessionBucket(firstCandleTimeSec);
  return bucket === 'Asian' || bucket === 'Off-Hours';
}

export function buildZoneDisplayLabel(params: {
  group: CoreLevelCandidate[];
  uniqueSources: SRConfluenceSource[];
  isFlip: boolean;
  flipDirection: 'S_TO_R' | 'R_TO_S' | null;
}): string {
  const { group, uniqueSources, isFlip, flipDirection } = params;
  const leadCandidate = group.find((g) => g.source !== 'LTF Swing') ?? group[0];
  const baseName = isFlip
    ? `${flipDirection === 'R_TO_S' ? 'R→S Flip' : 'S→R Flip'} · ${leadCandidate.label}`
    : leadCandidate.label;
  return uniqueSources.length > 1
    ? `${baseName} (+${uniqueSources.length - 1})`
    : baseName;
}

export function mapZoneSummaryFields(
  zone: AdvancedSRZone
): { qualityScore: number; holdRatePercent: number; avgReactionAtr: number } {
  return {
    qualityScore: zone.qualityBreakdown?.overallZoneQuality ?? zone.strengthScore,
    holdRatePercent: zone.holdRatePercent,
    avgReactionAtr: zone.avgReactionAtr,
  };
}
