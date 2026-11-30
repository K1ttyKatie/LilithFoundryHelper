/**
 * Pure Spatial & Tactical Geometry Engine for PF2e Combat Encounter Simulator.
 * Supports two explicit, deterministic modes without touching Foundry's live `canvas`:
 * 1. `"grid-2d"` (Default): Compact 5-ft square synthetic battlefield (`44 x 26` cells = `220 x 130 ft`)
 *    with token size footprints (`1x1`..`4x4`), non-overlapping occupancy, PF2e 5-10-5 diagonal distance,
 *    exact opposite-edge/opposite-corner PF2e flanking ray geometry (Player Core p.431),
 *    threatened-square exit detection for Reactive Strike (Stride vs Step), and Burst/Emanation/Cone/Line AoEs.
 * 2. `"lane-1d"`: Fast theater-of-the-mind 1D distance axis with disclosed engagement & clustering approximations.
 */
import { SIZE_METRICS } from "./combat-sim-registry.mjs";

export const ARENA_COLS = 44; // 220 ft
export const ARENA_ROWS = 26; // 130 ft

const CLUSTERING_STEP_SQUARES = Object.freeze({
  tight: 1,
  normal: 2,
  spread: 3
});

const CLUSTERING_MULT_1D = Object.freeze({
  tight: 1.0,
  normal: 0.75,
  spread: 0.5
});

export function getUnitSquares(unit) {
  return SIZE_METRICS[unit?.size]?.squares ?? 1;
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function isUnitOccupyingCell(unit, gx, gy) {
  const s = getUnitSquares(unit);
  return gx >= unit.gx && gx < unit.gx + s && gy >= unit.gy && gy < unit.gy + s;
}

export function footprintsOverlap(gxA, gyA, sizeA, gxB, gyB, sizeB) {
  return gxA < gxB + sizeB && gxA + sizeA > gxB && gyA < gyB + sizeB && gyA + sizeA > gyB;
}

export function isFootprintLegal(gx, gy, squares, allUnits, ignoreRuntimeId = null) {
  if (gx < 0 || gy < 0 || gx + squares > ARENA_COLS || gy + squares > ARENA_ROWS) {
    return false;
  }
  for (const u of allUnits) {
    if (u.dead || u.runtimeId === ignoreRuntimeId) continue;
    // Unconscious/prone creatures can have spaces shared only when ending move if Tiny or forced,
    // per PF2e Player Core p.424 you cannot end a move in an unconscious Medium+ creature's space
    if (footprintsOverlap(gx, gy, squares, u.gx, u.gy, getUnitSquares(u))) {
      return false;
    }
  }
  return true;
}

/**
 * Deterministic initial formation placement for both `"grid-2d"` and `"lane-1d"`.
 * At `startingDistance = 0`, frontlines start in legal adjacent squares (`5 ft` apart), never overlapping.
 */
export function placeInitialFormation(partyUnits, enemyUnits, options = {}) {
  const startDistFt = Math.max(0, Number(options.startingDistance ?? 30));
  const clustering = options.clustering || "normal";
  const rowStep = CLUSTERING_STEP_SQUARES[clustering] ?? 2;
  const gapSquares = Math.max(1, Math.round(startDistFt / 5));

  const centerCol = Math.floor(ARENA_COLS / 2);
  const centerRow = Math.floor(ARENA_ROWS / 2);

  const partyFrontCol = clamp(centerCol - Math.floor(gapSquares / 2) - 1, 3, ARENA_COLS - 8);
  const enemyFrontCol = clamp(partyFrontCol + gapSquares, partyFrontCol + 1, ARENA_COLS - 5);

  const placed = [];

  const placeSide = (units, side) => {
    const frontline = units.filter((u) => !u.isRangedRole);
    const backline = units.filter((u) => u.isRangedRole);
    const ordered = [...frontline, ...backline];

    let frontIdx = 0;
    let backIdx = 0;

    for (const u of ordered) {
      const sq = getUnitSquares(u);
      const isBack = Boolean(u.isRangedRole && frontline.length > 0);
      const rankIdx = isBack ? backIdx++ : frontIdx++;

      // Alternate rows around centerRow: 0, +step, -step, +2*step, -2*step...
      const offsetMult = rankIdx === 0 ? 0 : Math.ceil(rankIdx / 2) * (rankIdx % 2 === 1 ? 1 : -1);
      const desiredRow = clamp(centerRow + offsetMult * rowStep, 1, ARENA_ROWS - sq - 1);

      let desiredCol;
      if (side === "party") {
        desiredCol = isBack ? Math.max(0, partyFrontCol - 2 - (sq - 1)) : Math.max(0, partyFrontCol - (sq - 1));
      } else {
        desiredCol = isBack ? Math.min(ARENA_COLS - sq, enemyFrontCol + 2) : enemyFrontCol;
      }

      // Spiral-search nearest non-overlapping square if large creatures collide
      let chosen = null;
      for (let radius = 0; radius <= 12 && !chosen; radius++) {
        for (let dy = -radius; dy <= radius && !chosen; dy++) {
          for (let dx = -radius; dx <= radius && !chosen; dx++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
            // Keep side separation at radius search
            const cx = desiredCol + (side === "party" ? -Math.abs(dx) : Math.abs(dx));
            const cy = desiredRow + dy;
            if (isFootprintLegal(cx, cy, sq, placed)) {
              chosen = { gx: cx, gy: cy };
            }
          }
        }
      }
      if (!chosen) {
        // Fallback unrestricted spiral
        for (let radius = 0; radius <= 20 && !chosen; radius++) {
          for (let dy = -radius; dy <= radius && !chosen; dy++) {
            for (let dx = -radius; dx <= radius && !chosen; dx++) {
              const cx = desiredCol + dx;
              const cy = desiredRow + dy;
              if (isFootprintLegal(cx, cy, sq, placed)) {
                chosen = { gx: cx, gy: cy };
              }
            }
          }
        }
      }

      u.gx = chosen ? chosen.gx : desiredCol;
      u.gy = chosen ? chosen.gy : desiredRow;

      // Also populate 1D lane coordinate (`pos` in feet)
      if (startDistFt === 0) {
        u.pos = side === "party" ? (isBack ? -10 : 0) : (isBack ? 15 : 5);
      } else {
        u.pos = side === "party" ? (isBack ? -10 : 0) : (isBack ? startDistFt + 10 : startDistFt);
      }

      placed.push(u);
    }
  };

  placeSide(partyUnits, "party");
  placeSide(enemyUnits, "enemy");
}

/**
 * Compute minimum cell-to-cell `(dx, dy)` gap in 5-ft squares between two footprints (`0` = overlapping, `1` = adjacent).
 */
export function getFootprintSquareGap(gxA, gyA, sqA, gxB, gyB, sqB) {
  const dx = gxA + sqA <= gxB ? gxB - (gxA + sqA) + 1 : gxB + sqB <= gxA ? gxA - (gxB + sqB) + 1 : 0;
  const dy = gyA + sqA <= gyB ? gyB - (gyA + sqA) + 1 : gyB + sqB <= gyA ? gyA - (gyB + sqB) + 1 : 0;
  return { dx, dy };
}

/**
 * Official PF2e 5-10-5 grid distance in feet between two footprints or combatant units.
 */
export function measureGridDistanceFt(gxA, gyA, sqA, gxB, gyB, sqB) {
  const { dx, dy } = getFootprintSquareGap(gxA, gyA, sqA, gxB, gyB, sqB);
  const diag = Math.min(dx, dy);
  const straight = Math.abs(dx - dy);
  const diagFeet = Math.floor(diag * 1.5) * 5;
  return straight * 5 + diagFeet;
}

export function getDistanceFt(a, b, options = {}) {
  if (options.spatialMode === "lane-1d") {
    return Math.abs((a?.pos ?? 0) - (b?.pos ?? 0));
  }
  return measureGridDistanceFt(
    a?.gx ?? 0,
    a?.gy ?? 0,
    getUnitSquares(a),
    b?.gx ?? 0,
    b?.gy ?? 0,
    getUnitSquares(b)
  );
}

/**
 * PF2e Reach check (Player Core p.429):
 * Unlike normal distance measurement, 10-ft reach reaches 2 squares diagonally (`max(dx, dy) <= 2`).
 */
export function isWithinMeleeReach(attacker, target, reachFt = 5, options = {}) {
  const effReach = Math.max(5, Number(reachFt) || 5);
  if (options.spatialMode === "lane-1d") {
    return Math.abs((attacker?.pos ?? 0) - (target?.pos ?? 0)) <= effReach;
  }
  const sqA = getUnitSquares(attacker);
  const sqB = getUnitSquares(target);
  const { dx, dy } = getFootprintSquareGap(attacker.gx, attacker.gy, sqA, target.gx, target.gy, sqB);
  if (dx === 0 && dy === 0) return true;
  if (effReach === 10) {
    return Math.max(dx, dy) <= 2;
  }
  return measureGridDistanceFt(attacker.gx, attacker.gy, sqA, target.gx, target.gy, sqB) <= effReach;
}

export function isSquareThreatenedByFoe(gx, gy, sqUnit, foe) {
  if (!foe || foe.dead || foe.unconscious || foe.paralyzed || foe.stunned > 0 || !foe.reactionAvailable || !foe.tactics?.reactiveStrike) {
    return false;
  }
  const meleeStrike = foe.strikes?.find((s) => !s.isRanged && s.isHeld !== false);
  if (!meleeStrike) return false;
  const reach = meleeStrike.reach || 5;
  const sqFoe = getUnitSquares(foe);
  const { dx, dy } = getFootprintSquareGap(gx, gy, sqUnit, foe.gx, foe.gy, sqFoe);
  if (reach === 10) return Math.max(dx, dy) <= 2;
  return measureGridDistanceFt(gx, gy, sqUnit, foe.gx, foe.gy, sqFoe) <= reach;
}

/**
 * Exact 2D PF2e Flanking Line-of-Centers Test (Player Core p.431):
 * Returns true iff the line segment from center of `attacker` to center of `ally` passes through
 * opposite sides (Left+Right or Top+Bottom) or opposite corners of `target`'s footprint.
 */
export function passesOppositeSidesOrCorners(ax, ay, asq, bx, by, bsq, tx, ty, tsq) {
  const x1 = ax + asq * 0.5;
  const y1 = ay + asq * 0.5;
  const x2 = bx + bsq * 0.5;
  const y2 = by + bsq * 0.5;

  const left = tx;
  const right = tx + tsq;
  const top = ty;
  const bottom = ty + tsq;
  const eps = 1e-6;

  const segHitsVertical = (xEdge) => {
    const dx = x2 - x1;
    if (Math.abs(dx) < eps) return false;
    const t = (xEdge - x1) / dx;
    if (t < -eps || t > 1 + eps) return false;
    const y = y1 + t * (y2 - y1);
    return y >= top - eps && y <= bottom + eps;
  };

  const segHitsHorizontal = (yEdge) => {
    const dy = y2 - y1;
    if (Math.abs(dy) < eps) return false;
    const t = (yEdge - y1) / dy;
    if (t < -eps || t > 1 + eps) return false;
    const x = x1 + t * (x2 - x1);
    return x >= left - eps && x <= right + eps;
  };

  const pointOnSeg = (px, py) => {
    const cross = (px - x1) * (y2 - y1) - (py - y1) * (x2 - x1);
    if (Math.abs(cross) > 1e-5) return false;
    const minX = Math.min(x1, x2) - eps;
    const maxX = Math.max(x1, x2) + eps;
    const minY = Math.min(y1, y2) - eps;
    const maxY = Math.max(y1, y2) + eps;
    return px >= minX && px <= maxX && py >= minY && py <= maxY;
  };

  const hitsLeft = segHitsVertical(left);
  const hitsRight = segHitsVertical(right);
  if (hitsLeft && hitsRight) return true;

  const hitsTop = segHitsHorizontal(top);
  const hitsBottom = segHitsHorizontal(bottom);
  if (hitsTop && hitsBottom) return true;

  // Opposite corners check
  if (pointOnSeg(left, top) && pointOnSeg(right, bottom)) return true;
  if (pointOnSeg(right, top) && pointOnSeg(left, bottom)) return true;

  return false;
}

function canUnitProvideFlank(unit, target, options) {
  if (!unit || unit.dead || unit.unconscious || unit.paralyzed || unit.restrained || unit.stunned > 0) {
    return false;
  }
  const melee = unit.strikes?.find((s) => !s.isRanged && s.isHeld !== false);
  if (!melee) return false;
  return isWithinMeleeReach(unit, target, melee.reach || 5, options);
}

/**
 * Determine whether `target` is flanked by `attacker` and at least one eligible ally.
 * Note: Flanking makes `target` off-guard ONLY to the flanking pair, not to ranged bystanders.
 */
export function checkFlanking(attacker, target, strike, allUnits, options = {}) {
  if (!attacker?.tactics?.flanking || strike?.isRanged) return false;
  if (hasAllAroundVision(target)) return false;
  if (options.flankingMode === "never") return false;
  if (options.flankingMode === "always") return true;

  const reqReach = strike?.reach || 5;
  if (!isWithinMeleeReach(attacker, target, reqReach, options)) return false;

  if (options.spatialMode === "lane-1d") {
    // Disclosed 1D engagement approximation: requires another active melee ally actually within THEIR reach of target
    for (const ally of allUnits) {
      if (ally.runtimeId === attacker.runtimeId || ally.side !== attacker.side) continue;
      if (canUnitProvideFlank(ally, target, options)) {
        return true;
      }
    }
    return false;
  }

  // Exact 2D grid opposite-side / opposite-corner PF2e geometry
  const sqAtk = getUnitSquares(attacker);
  const sqTgt = getUnitSquares(target);
  for (const ally of allUnits) {
    if (ally.runtimeId === attacker.runtimeId || ally.side !== attacker.side) continue;
    if (!canUnitProvideFlank(ally, target, options)) continue;
    if (
      passesOppositeSidesOrCorners(
        attacker.gx,
        attacker.gy,
        sqAtk,
        ally.gx,
        ally.gy,
        getUnitSquares(ally),
        target.gx,
        target.gy,
        sqTgt
      )
    ) {
      return true;
    }
  }
  return false;
}

function hasAllAroundVision(unit) {
  return Boolean(unit?.traits?.includes("all-around-vision"));
}

/**
 * Plan a 1..3 action movement (`Step` or `Stride`) in 2D grid or 1D lane to bring `target` within `requiredRangeFt`
 * (optionally preferring a flanking square for melee attackers when reachable within the same action cost).
 * Returns `{ reachable, actionsNeeded, moveKind: "none"|"step"|"stride", destGx, destGy, destPos, grantsFlank, provokesFromIds }`.
 */
export function planApproachMove(
  unit,
  target,
  requiredRangeFt,
  allUnits,
  options = {},
  { maxActions = 3, preferFlank = false, strike = null } = {}
) {
  const speedFt = Math.max(0, Number(unit.speed) ?? 25);
  const isMelee = requiredRangeFt <= 20 && (!strike || !strike.isRanged);

  const checkInRangeNow = isMelee
    ? isWithinMeleeReach(unit, target, requiredRangeFt, options)
    : getDistanceFt(unit, target, options) <= requiredRangeFt;

  const currentlyFlanking =
    checkInRangeNow && isMelee ? checkFlanking(unit, target, strike, allUnits, options) : false;

  if (checkInRangeNow && (!preferFlank || currentlyFlanking || speedFt <= 0 || maxActions <= 0)) {
    return {
      reachable: true,
      actionsNeeded: 0,
      moveKind: "none",
      destGx: unit.gx,
      destGy: unit.gy,
      destPos: unit.pos,
      grantsFlank: currentlyFlanking,
      provokesFromIds: []
    };
  }

  if (speedFt <= 0 || maxActions <= 0 || unit.immobilized || unit.grabbed || unit.restrained) {
    return {
      reachable: checkInRangeNow,
      actionsNeeded: 0,
      moveKind: "none",
      destGx: unit.gx,
      destGy: unit.gy,
      destPos: unit.pos,
      grantsFlank: currentlyFlanking,
      provokesFromIds: []
    };
  }

  // --- 1D Lane Mode ---
  if (options.spatialMode === "lane-1d") {
    const dist = Math.abs(unit.pos - target.pos);
    if (dist <= requiredRangeFt) {
      return {
        reachable: true,
        actionsNeeded: 0,
        moveKind: "none",
        destGx: unit.gx,
        destGy: unit.gy,
        destPos: unit.pos,
        grantsFlank: currentlyFlanking,
        provokesFromIds: []
      };
    }
    const gap = dist - requiredRangeFt;
    if (gap <= 5 && maxActions >= 1) {
      const destPos = unit.pos + Math.sign(target.pos - unit.pos) * gap;
      return {
        reachable: true,
        actionsNeeded: 1,
        moveKind: "step",
        destGx: unit.gx,
        destGy: unit.gy,
        destPos,
        grantsFlank: false,
        provokesFromIds: []
      };
    }
    const strides = Math.ceil(gap / Math.max(5, speedFt));
    if (strides > maxActions) {
      return {
        reachable: false,
        actionsNeeded: strides,
        moveKind: "stride",
        destGx: unit.gx,
        destGy: unit.gy,
        destPos: unit.pos + Math.sign(target.pos - unit.pos) * Math.min(gap, maxActions * speedFt),
        grantsFlank: false,
        provokesFromIds: []
      };
    }
    const destPos = unit.pos + Math.sign(target.pos - unit.pos) * gap;
    const foesThreateningStart = allUnits
      .filter((f) => f.side !== unit.side && isWithinMeleeReach(f, unit, f.strikes?.find((s) => !s.isRanged)?.reach || 5, options) && f.reactionAvailable && f.tactics?.reactiveStrike)
      .map((f) => f.runtimeId);
    return {
      reachable: true,
      actionsNeeded: strides,
      moveKind: "stride",
      destGx: unit.gx,
      destGy: unit.gy,
      destPos,
      grantsFlank: isMelee && allUnits.some((a) => a.side === unit.side && a.runtimeId !== unit.runtimeId && canUnitProvideFlank(a, target, options)),
      provokesFromIds: foesThreateningStart
    };
  }

  // --- 2D Tactical Grid Mode ---
  const sqUnit = getUnitSquares(unit);
  const sqTgt = getUnitSquares(target);
  const threateningFoes = allUnits.filter(
    (f) =>
      f.side !== unit.side &&
      !f.dead &&
      !f.unconscious &&
      !f.paralyzed &&
      f.stunned <= 0 &&
      f.reactionAvailable &&
      f.tactics?.reactiveStrike &&
      f.strikes?.some((s) => !s.isRanged && s.isHeld !== false)
  );

  const savedGx = unit.gx;
  const savedGy = unit.gy;

  // Check if a 5-ft Step (`1A`, never triggers Reactive Strike!) reaches target (or flanking spot)
  if (maxActions >= 1) {
    let bestStep = null;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = savedGx + dx;
        const ny = savedGy + dy;
        if (!isFootprintLegal(nx, ny, sqUnit, allUnits, unit.runtimeId)) continue;
        unit.gx = nx;
        unit.gy = ny;
        const inRange = isMelee
          ? isWithinMeleeReach(unit, target, requiredRangeFt, options)
          : measureGridDistanceFt(nx, ny, sqUnit, target.gx, target.gy, sqTgt) <= requiredRangeFt;
        const flanks = inRange && isMelee ? checkFlanking(unit, target, strike, allUnits, options) : false;
        unit.gx = savedGx;
        unit.gy = savedGy;
        if (!inRange) continue;
        if (!bestStep || (flanks && !bestStep.grantsFlank)) {
          bestStep = {
            reachable: true,
            actionsNeeded: 1,
            moveKind: "step",
            destGx: nx,
            destGy: ny,
            destPos: unit.pos,
            grantsFlank: flanks,
            provokesFromIds: []
          };
        }
      }
    }
    if (bestStep && (!checkInRangeNow || (preferFlank && bestStep.grantsFlank))) {
      return bestStep;
    }
  }

  // Enumerate candidate destination cells around target within `requiredRangeFt`
  const maxReachSquares = Math.max(1, Math.ceil(requiredRangeFt / 5));
  const maxTravelSquares = Math.ceil((maxActions * speedFt) / 5);
  let bestCand = null;

  const minSearchX = isMelee
    ? Math.max(0, target.gx - maxReachSquares - sqUnit + 1)
    : Math.max(0, savedGx - maxTravelSquares);
  const maxSearchX = isMelee
    ? Math.min(ARENA_COLS - sqUnit, target.gx + sqTgt + maxReachSquares - 1)
    : Math.min(ARENA_COLS - sqUnit, savedGx + maxTravelSquares);
  const minSearchY = isMelee
    ? Math.max(0, target.gy - maxReachSquares - sqUnit + 1)
    : Math.max(0, Math.min(savedGy, target.gy) - 2);
  const maxSearchY = isMelee
    ? Math.min(ARENA_ROWS - sqUnit, target.gy + sqTgt + maxReachSquares - 1)
    : Math.min(ARENA_ROWS - sqUnit, Math.max(savedGy, target.gy) + 2);

  const startThreatenedBy = threateningFoes
    .filter((foe) => isSquareThreatenedByFoe(savedGx, savedGy, sqUnit, foe))
    .map((foe) => foe.runtimeId);

  for (let cy = minSearchY; cy <= maxSearchY; cy++) {
    for (let cx = minSearchX; cx <= maxSearchX; cx++) {
      if (cx === savedGx && cy === savedGy) continue;

      const adx = Math.abs(cx - savedGx);
      const ady = Math.abs(cy - savedGy);
      const travelFt = Math.abs(adx - ady) * 5 + Math.floor(Math.min(adx, ady) * 1.5) * 5;
      const strides = Math.max(1, Math.ceil(travelFt / Math.max(5, speedFt)));
      if (strides > maxActions) continue;

      if (!isFootprintLegal(cx, cy, sqUnit, allUnits, unit.runtimeId)) continue;

      unit.gx = cx;
      unit.gy = cy;
      const inRange = isMelee
        ? isWithinMeleeReach(unit, target, requiredRangeFt, options)
        : measureGridDistanceFt(cx, cy, sqUnit, target.gx, target.gy, sqTgt) <= requiredRangeFt;
      const flanks = inRange && isMelee && preferFlank ? checkFlanking(unit, target, strike, allUnits, options) : false;
      unit.gx = savedGx;
      unit.gy = savedGy;
      if (!inRange) continue;

      let provokesCount = startThreatenedBy.length;
      let provokesList = startThreatenedBy;
      if (threateningFoes.length > 0 && Math.max(adx, ady) > 1) {
        const provokesSet = new Set(startThreatenedBy);
        const stepsCount = Math.max(adx, ady);
        for (let s = 1; s < stepsCount; s++) {
          const ix = Math.round(savedGx + ((cx - savedGx) * s) / stepsCount);
          const iy = Math.round(savedGy + ((cy - savedGy) * s) / stepsCount);
          for (const foe of threateningFoes) {
            if (isSquareThreatenedByFoe(ix, iy, sqUnit, foe)) {
              provokesSet.add(foe.runtimeId);
            }
          }
        }
        provokesCount = provokesSet.size;
        provokesList = provokesCount === startThreatenedBy.length ? startThreatenedBy : [...provokesSet];
      }

      const candRank =
        -strides * 100 +
        (flanks ? 35 : 0) -
        provokesCount * 28 -
        travelFt * 0.1;

      if (!bestCand || candRank > bestCand.candRank) {
        bestCand = {
          reachable: true,
          actionsNeeded: strides,
          moveKind: "stride",
          destGx: cx,
          destGy: cy,
          destPos: target.pos,
          grantsFlank: flanks,
          provokesFromIds: provokesList,
          candRank,
          moveDistFt: travelFt
        };
      }
    }
  }

  if (bestCand) {
    return bestCand;
  }

  if (checkInRangeNow) {
    return {
      reachable: true,
      actionsNeeded: 0,
      moveKind: "none",
      destGx: unit.gx,
      destGy: unit.gy,
      destPos: unit.pos,
      grantsFlank: currentlyFlanking,
      provokesFromIds: []
    };
  }

  // Partial advance toward target when unreachable this turn (1 Stride closer)
  const stepBudget = Math.max(1, Math.floor(speedFt / 5));
  let partialBest = null;
  let partialBestDist = measureGridDistanceFt(unit.gx, unit.gy, sqUnit, target.gx, target.gy, sqTgt);

  for (let dy = -stepBudget; dy <= stepBudget; dy++) {
    for (let dx = -stepBudget; dx <= stepBudget; dx++) {
      const adx = Math.abs(dx);
      const ady = Math.abs(dy);
      const travelFt = Math.abs(adx - ady) * 5 + Math.floor(Math.min(adx, ady) * 1.5) * 5;
      if (travelFt === 0 || travelFt > speedFt) continue;
      const nx = unit.gx + dx;
      const ny = unit.gy + dy;
      if (!isFootprintLegal(nx, ny, sqUnit, allUnits, unit.runtimeId)) continue;
      const dAfter = measureGridDistanceFt(nx, ny, sqUnit, target.gx, target.gy, sqTgt);
      if (dAfter < partialBestDist) {
        partialBestDist = dAfter;
        partialBest = { gx: nx, gy: ny };
      }
    }
  }

  return {
    reachable: false,
    actionsNeeded: 1,
    moveKind: "stride",
    destGx: partialBest ? partialBest.gx : unit.gx,
    destGy: partialBest ? partialBest.gy : unit.gy,
    destPos: unit.pos + Math.sign(target.pos - unit.pos) * speedFt,
    grantsFlank: false,
    provokesFromIds: startThreatenedBy
  };
}

/**
 * Commit a planned move to `unit`'s coordinates.
 */
export function commitPlannedMove(unit, movePlan) {
  if (!movePlan || movePlan.moveKind === "none") return;
  if (typeof movePlan.destGx === "number") unit.gx = movePlan.destGx;
  if (typeof movePlan.destGy === "number") unit.gy = movePlan.destGy;
  if (typeof movePlan.destPos === "number") unit.pos = movePlan.destPos;
}

/**
 * Select targets affected by a multi-target or Area-of-Effect (`burst`, `emanation`, `cone`, `line`) ability.
 * In `"grid-2d"`, places legal burst/cone/line templates to maximize enemy hits while avoiding friendly fire!
 */
export function selectAreaOrMultiTargets(
  caster,
  spec,
  prioritizedEnemies,
  livingAllies,
  options = {},
  { avoidFriendlyFire = true } = {}
) {
  if (prioritizedEnemies.length === 0) return { enemies: [], alliesHit: [] };

  const maxTargets = Math.max(1, Number(spec.maxTargets) || 1);
  const areaSize = Math.max(0, Number(spec.areaSize) || 0);
  const areaType = spec.areaType ? String(spec.areaType).toLowerCase() : null;
  const rangeFt = Math.max(0, Number(spec.rangeFt) || 30);

  // Single-target or explicit multi-target (non-area, e.g. Electric Arc 1 or 2 creatures within range)
  if (areaSize <= 0 || !areaType) {
    const inRange = prioritizedEnemies.filter((e) => getDistanceFt(caster, e, options) <= Math.max(5, rangeFt));
    const pool = inRange.length > 0 ? inRange : [prioritizedEnemies[0]];
    return { enemies: pool.slice(0, maxTargets), alliesHit: [] };
  }

  // 1D Lane approximation
  if (options.spatialMode === "lane-1d") {
    const mult = CLUSTERING_MULT_1D[options.clustering] ?? 0.75;
    const count = clamp(Math.ceil(maxTargets * mult), 1, prioritizedEnemies.length);
    return { enemies: prioritizedEnemies.slice(0, count), alliesHit: [] };
  }

  // 2D Grid AoE Geometry
  // 1. Emanation centered on caster (e.g. 3A Heal 30-ft emanation, Bless, Dirge of Doom)
  if (areaType === "emanation") {
    const enemies = prioritizedEnemies.filter((e) => getDistanceFt(caster, e, options) <= areaSize);
    const allies = livingAllies.filter(
      (a) => a.runtimeId !== caster.runtimeId && getDistanceFt(caster, a, options) <= areaSize
    );
    return { enemies, alliesHit: allies };
  }

  // 2. Burst centered at grid point within `rangeFt` (e.g. Fireball 20-ft burst)
  if (areaType === "burst") {
    let best = { enemies: [prioritizedEnemies[0]], alliesHit: [], score: -999 };
    // Candidate burst centers around each enemy (plus offsets to exclude adjacent melee allies!)
    const candidateCenters = [];
    for (const e of prioritizedEnemies) {
      for (const [ox, oy] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2], [3, 0], [-3, 0]]) {
        const bx = clamp(e.gx + ox, 0, ARENA_COLS - 1);
        const by = clamp(e.gy + oy, 0, ARENA_ROWS - 1);
        if (measureGridDistanceFt(caster.gx, caster.gy, getUnitSquares(caster), bx, by, 1) <= Math.max(areaSize, rangeFt)) {
          candidateCenters.push([bx, by]);
        }
      }
    }

    for (const [bx, by] of candidateCenters) {
      const hitE = prioritizedEnemies.filter(
        (e) => measureGridDistanceFt(bx, by, 1, e.gx, e.gy, getUnitSquares(e)) <= areaSize
      );
      if (hitE.length === 0) continue;
      const hitA = livingAllies.filter(
        (a) => measureGridDistanceFt(bx, by, 1, a.gx, a.gy, getUnitSquares(a)) <= areaSize
      );
      if (avoidFriendlyFire && hitA.length > 0) continue;
      const score = hitE.length * 10 - hitA.length * 25;
      if (score > best.score) {
        best = { enemies: hitE, alliesHit: hitA, score };
      }
    }

    if (best.score > -999) return { enemies: best.enemies, alliesHit: best.alliesHit };
    return { enemies: [prioritizedEnemies[0]], alliesHit: [] };
  }

  // 3. Cone or Line originating from caster across 8 compass directions
  const cx = caster.gx + getUnitSquares(caster) * 0.5;
  const cy = caster.gy + getUnitSquares(caster) * 0.5;
  const dirs = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [Math.SQRT1_2, Math.SQRT1_2],
    [Math.SQRT1_2, -Math.SQRT1_2],
    [-Math.SQRT1_2, Math.SQRT1_2],
    [-Math.SQRT1_2, -Math.SQRT1_2]
  ];
  const halfAngleCos = areaType === "cone" ? Math.cos(Math.PI / 4 + 0.05) : Math.cos(0.2);

  let bestDir = { enemies: [], alliesHit: [], score: -999 };
  for (const [ux, uy] of dirs) {
    const inTemplate = (target) => {
      const dist = getDistanceFt(caster, target, options);
      if (dist > areaSize || dist === 0) return false;
      const tx = target.gx + getUnitSquares(target) * 0.5 - cx;
      const ty = target.gy + getUnitSquares(target) * 0.5 - cy;
      const len = Math.hypot(tx, ty);
      if (len < 1e-6) return false;
      if (areaType === "line") {
        const proj = tx * ux + ty * uy;
        if (proj <= 0 || proj * 5 > areaSize + 5) return false;
        const perp = Math.abs(tx * uy - ty * ux);
        return perp <= 0.85;
      }
      const cos = (tx * ux + ty * uy) / len;
      return cos >= halfAngleCos;
    };

    const hitE = prioritizedEnemies.filter(inTemplate);
    if (hitE.length === 0) continue;
    const hitA = livingAllies.filter((a) => a.runtimeId !== caster.runtimeId && inTemplate(a));
    if (avoidFriendlyFire && hitA.length > 0) continue;
    const score = hitE.length * 10 - hitA.length * 25;
    if (score > bestDir.score) {
      bestDir = { enemies: hitE, alliesHit: hitA, score };
    }
  }

  if (bestDir.score > -999) {
    return { enemies: bestDir.enemies, alliesHit: bestDir.alliesHit };
  }
  const inConeFallback = prioritizedEnemies.filter((e) => getDistanceFt(caster, e, options) <= areaSize);
  return {
    enemies: inConeFallback.length > 0 ? [inConeFallback[0]] : [],
    alliesHit: []
  };
}
