import type {
  Candle,
  InstrumentSymbol,
  SDZone,
  SRStatus,
  SRZone,
  SessionAnchors,
  SwingPoint,
  TechnicalSettings,
  Timeframe,
  TradingSessionBox,
} from '../../shared/types/index.ts';
import {
  clusterConfluenceCandidates,
  evaluateZoneInteractionsCausal,
} from './core-engine.ts';

interface LevelCandidate {
  price: number;
  time: number;
  confirmTime: number;
  initialRole: 'support' | 'resistance' | null;
  timeframe: Timeframe;
  source: SRZone['source'];
  originFamily: string;
  label: string;
  weight: number;
}

function mapLegacySourceToConfluence(source: SRZone['source']): import('../../shared/types/index.ts').SRConfluenceSource {
  switch (source) {
    case 'pdh_pdl':
      return 'PDH/PDL';
    case 'pwh_pwl':
      return 'PWH/PWL';
    case 'pmh_pml':
      return 'PMH/PML';
    case 'pivot':
      return 'Pivot';
    case 'session_hl':
      return 'Session High/Low';
    default:
      return 'LTF Swing';
  }
}

/**
 * Volatility-adjusted Support & Resistance clustering engine.
 * Clusters confirmed swings, daily/weekly/monthly levels, pivots, and session extremes.
 */
export function detectSupportResistanceZones(
  inputCandles: Candle[],
  swings: SwingPoint[],
  anchors: SessionAnchors,
  sessions: TradingSessionBox[],
  atr: number,
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  settings: TechnicalSettings
): SRZone[] {
  const candles = inputCandles.filter((c) => c.isClosed);
  if (candles.length < 15) return [];

  const lastClosed = candles[candles.length - 1];
  const currentPrice = lastClosed.close;
  const candidates: LevelCandidate[] = [];

  // 1. Confirmed swings (strictly causal confirmation time)
  for (const s of swings) {
    if (s.confirmationStatus !== 'confirmed') continue;
    if (s.confirmationTime !== null && s.confirmationTime > lastClosed.time) continue;
    candidates.push({
      price: s.price,
      time: s.candleTime,
      confirmTime: s.confirmationTime ?? s.candleTime,
      initialRole: s.kind === 'low' ? 'support' : 'resistance',
      timeframe,
      source: 'swing_cluster',
      originFamily: 'ltf_swing',
      label: s.scope === 'external' ? 'Major Swing' : 'Swing',
      weight: s.scope === 'external' ? 25 : 14,
    });
  }

  // 2. PDH/PDL, PWH/PWL, PMH/PML
  const firstTime = candles[0].time;
  if (anchors.prevDayHigh !== null) {
    candidates.push({ price: anchors.prevDayHigh, time: firstTime, confirmTime: firstTime, initialRole: 'resistance', timeframe: '1D', source: 'pdh_pdl', originFamily: 'anchor:pdh', label: 'PDH', weight: 30 });
  }
  if (anchors.prevDayLow !== null) {
    candidates.push({ price: anchors.prevDayLow, time: firstTime, confirmTime: firstTime, initialRole: 'support', timeframe: '1D', source: 'pdh_pdl', originFamily: 'anchor:pdl', label: 'PDL', weight: 30 });
  }
  if (anchors.prevWeekHigh !== null) {
    candidates.push({ price: anchors.prevWeekHigh, time: firstTime, confirmTime: firstTime, initialRole: 'resistance', timeframe: '1W', source: 'pwh_pwl', originFamily: 'anchor:pwh', label: 'PWH', weight: 35 });
  }
  if (anchors.prevWeekLow !== null) {
    candidates.push({ price: anchors.prevWeekLow, time: firstTime, confirmTime: firstTime, initialRole: 'support', timeframe: '1W', source: 'pwh_pwl', originFamily: 'anchor:pwl', label: 'PWL', weight: 35 });
  }
  if (anchors.prevMonthHigh !== null) {
    candidates.push({ price: anchors.prevMonthHigh, time: firstTime, confirmTime: firstTime, initialRole: 'resistance', timeframe: '1M', source: 'pmh_pml', originFamily: 'anchor:pmh', label: 'PMH', weight: 40 });
  }
  if (anchors.prevMonthLow !== null) {
    candidates.push({ price: anchors.prevMonthLow, time: firstTime, confirmTime: firstTime, initialRole: 'support', timeframe: '1M', source: 'pmh_pml', originFamily: 'anchor:pml', label: 'PML', weight: 40 });
  }

  // 3. Classic Floor Pivot from previous day if available
  if (anchors.prevDayHigh !== null && anchors.prevDayLow !== null && anchors.dailyOpen !== null) {
    const pp = (anchors.prevDayHigh + anchors.prevDayLow + anchors.dailyOpen) / 3;
    const r1 = 2 * pp - anchors.prevDayLow;
    const s1 = 2 * pp - anchors.prevDayHigh;
    candidates.push({ price: pp, time: firstTime, confirmTime: firstTime, initialRole: null, timeframe: '1D', source: 'pivot', originFamily: 'pivot:pp', label: 'Daily Pivot', weight: 22 });
    candidates.push({ price: r1, time: firstTime, confirmTime: firstTime, initialRole: 'resistance', timeframe: '1D', source: 'pivot', originFamily: 'pivot:r1', label: 'Pivot R1', weight: 20 });
    candidates.push({ price: s1, time: firstTime, confirmTime: firstTime, initialRole: 'support', timeframe: '1D', source: 'pivot', originFamily: 'pivot:s1', label: 'Pivot S1', weight: 20 });
  }

  // 4. Latest completed session highs/lows
  for (const sess of sessions.filter((s) => s.endTime <= lastClosed.time).slice(-4)) {
    candidates.push({
      price: sess.highPrice,
      time: sess.startTime,
      confirmTime: sess.endTime,
      initialRole: 'resistance',
      timeframe,
      source: 'session_hl',
      originFamily: `session:${sess.session}:high`,
      label: `${sess.session} High`,
      weight: 16,
    });
    candidates.push({
      price: sess.lowPrice,
      time: sess.startTime,
      confirmTime: sess.endTime,
      initialRole: 'support',
      timeframe,
      source: 'session_hl',
      originFamily: `session:${sess.session}:low`,
      label: `${sess.session} Low`,
      weight: 16,
    });
  }

  if (candidates.length === 0) return [];

  // Deduplicate canonical structural origins BEFORE clustering and weighting
  const priceTick = Math.max(1e-6, atr * 0.08);
  const originDeduped = new Map<string, LevelCandidate>();
  for (const cand of candidates) {
    const family =
      cand.source === 'swing_cluster'
        ? 'swing'
        : cand.source === 'session_hl'
          ? 'session'
          : cand.source;
    const priceBucket = Math.round(cand.price / priceTick);
    const key =
      family === 'swing'
        ? `${family}:${cand.time}:${priceBucket}`
        : `${family}:${cand.label}:${cand.time}:${priceBucket}`;
    const existing = originDeduped.get(key);
    if (!existing || cand.weight > existing.weight) {
      originDeduped.set(key, cand);
    }
  }
  const uniqueCandidates = Array.from(originDeduped.values());

  // Adaptive volatility & origin-aware clustering
  const clustered = clusterConfluenceCandidates({
    candidates: uniqueCandidates.map((c) => ({
      ...c,
      source: mapLegacySourceToConfluence(c.source),
      rawSource: c.source,
    })),
    symbol,
    timeframe,
    currentPrice,
    atr: Math.max(1e-8, atr),
  });

  const zones: SRZone[] = [];
  const halfZone = atr * 0.18;
  const nearTol = atr * settings.zoneTouchToleranceAtr;
  const approachTol = atr * settings.zoneTouchToleranceAtr * 2.5;

  for (const cl of clustered) {
    const group = cl.items;
    const totalWeight = group.reduce((s, c) => s + c.weight, 0);
    if (group.length === 1 && totalWeight < 20) continue;

    const prices = group.map((g) => g.price);
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const midpoint = (minP + maxP) / 2;
    const lower = Math.min(minP, midpoint - halfZone);
    const upper = Math.max(maxP, midpoint + halfZone);
    const firstDetection = Math.min(...group.map((g) => g.time));
    const confirmationTime = Math.max(...group.map((g) => g.confirmTime));

    const anchorCandle = candles.find((c) => c.time >= confirmationTime) ?? candles[0];
    const weightedRoleVotes = group.reduce(
      (acc, g) => acc + (g.initialRole === 'support' ? g.weight : g.initialRole === 'resistance' ? -g.weight : 0),
      0
    );
    const initialRole: SRZone['kind'] =
      weightedRoleVotes > 0
        ? 'support'
        : weightedRoleVotes < 0
          ? 'resistance'
          : anchorCandle.close >= midpoint
            ? 'support'
            : 'resistance';

    const priceUnit = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, midpoint))) - 3);
    const stableStep = Math.max(1e-5, priceUnit * 5);
    const stableBucket = Math.round(midpoint / stableStep);
    const zoneId = `${symbol}:${timeframe}:sr:${stableBucket}`;

    const evalRes = evaluateZoneInteractionsCausal({
      zoneId,
      lower,
      upper,
      midpoint,
      originalKind: initialRole,
      confirmationTime,
      closedCandles: candles,
      atr: Math.max(1e-8, atr),
      currentPrice,
    });

    const kind: SRZone['kind'] = evalRes.kind;
    const touches = evalRes.touches;
    const rejections = evalRes.rejections;
    const breakouts = evalRes.breakouts;
    const lastTest = evalRes.lastTest;
    const lastTouchEvent = evalRes.touchEvents[evalRes.touchEvents.length - 1];
    const lastTouchPrice =
      lastTouchEvent && candles[lastTouchEvent.barIndex]
        ? candles[lastTouchEvent.barIndex].close
        : undefined;
    const touchMethod: 'wick' | 'close' | undefined =
      lastTouchEvent
        ? lastTouchEvent.interactionKind === 'body'
          ? 'close'
          : 'wick'
        : undefined;
    const distAbs =
      currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
    const distancePercent = Number(((distAbs / Math.max(1e-8, currentPrice)) * 100).toFixed(3));
    let isRetesting = false;

    let status: SRStatus = 'Active';
    if (evalRes.isInvalidated) {
      status = 'Invalidated';
    } else if (lastClosed.low <= upper && lastClosed.high >= lower) {
      if (
        (kind === 'support' && lastClosed.close < lower) ||
        (kind === 'resistance' && lastClosed.close > upper)
      ) {
        status = 'Broken';
      } else {
        const wickedRejection =
          (kind === 'support' && lastClosed.close > upper) ||
          (kind === 'resistance' && lastClosed.close < lower);
        status = wickedRejection ? 'Rejected' : 'Touched';
      }
    } else if (evalRes.isFlip) {
      status = distAbs <= nearTol ? 'Retesting' : 'Active';
    } else if (distAbs <= nearTol) {
      status = 'Near';
    } else if (distAbs <= approachTol) {
      status = 'Approaching';
    }

    if (status === 'Retesting') isRetesting = true;

    const primaryLabel =
      group.find((g) => g.rawSource !== 'swing_cluster')?.label ??
      (kind === 'support' ? 'Support Zone' : 'Resistance Zone');

    const strengthScore = Math.min(
      100,
      Math.round(totalWeight * 0.6 + touches * 7 + rejections * 9 - breakouts * 6)
    );

    zones.push({
      id: zoneId,
      symbol,
      timeframe,
      kind,
      source: group[0].rawSource,
      label: `${primaryLabel}${group.length > 1 ? ` (×${group.length})` : ''}`,
      upper,
      lower,
      midpoint,
      touches,
      rejections,
      breakouts,
      strengthScore: Math.max(15, strengthScore),
      firstDetection,
      lastTest,
      distancePercent,
      status,
      interactionState:
        status === 'Broken'
          ? 'Confirmed Breakout'
          : status === 'Touched'
            ? 'Touched'
            : status === 'Rejected'
              ? 'Rejected'
              : isRetesting
                ? 'Retesting'
                : status === 'Near'
                  ? 'Near'
                  : status === 'Approaching'
                    ? 'Approaching'
                    : status === 'Invalidated'
                      ? 'Invalidated'
                      : 'Far Away',
      touchMethod,
      lastTouchPrice,
      formationTime: firstDetection,
      confirmationTime,
      detectionTime: confirmationTime,
      invalidationTime: status === 'Invalidated' ? lastClosed.time : null,
      confirmationStatus: status === 'Invalidated' ? 'invalidated' : 'confirmed',
    });
  }

  // Enforce clean minimum distance separation and balanced Support / Resistance representation
  const minSpacing = Math.max(currentPrice * 0.0015, atr * 0.85);
  const validZones = zones
    .filter((z) => z.status !== 'Invalidated')
    .sort((a, b) => b.strengthScore - a.strengthScore || a.distancePercent - b.distancePercent);

  const separated: SRZone[] = [];
  const minEdgeGap = Math.max(currentPrice * 0.0003, atr * 0.12);
  const seenSessionLabels = new Set<string>();
  for (const z of validZones) {
    const overlapsExisting = separated.some(
      (k) =>
        Math.abs(k.midpoint - z.midpoint) < minSpacing ||
        !(z.lower > k.upper + minEdgeGap || z.upper < k.lower - minEdgeGap)
    );
    if (overlapsExisting) continue;
    if (z.source === 'session_hl') {
      const key = z.label.trim().toLowerCase();
      if (seenSessionLabels.has(key)) continue;
      seenSessionLabels.add(key);
    }
    separated.push(z);
  }

  const topSupports = separated
    .filter((z) => z.kind === 'support')
    .sort((a, b) => a.distancePercent - b.distancePercent || b.strengthScore - a.strengthScore)
    .slice(0, 6);
  const topResistances = separated
    .filter((z) => z.kind === 'resistance')
    .sort((a, b) => a.distancePercent - b.distancePercent || b.strengthScore - a.strengthScore)
    .slice(0, 6);

  return [...topSupports, ...topResistances].sort(
    (a, b) => a.distancePercent - b.distancePercent || b.strengthScore - a.strengthScore
  );
}
