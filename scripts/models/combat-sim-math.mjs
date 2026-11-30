/**
 * Pure Pathfinder 2e combat math primitives for Combat Encounter Simulator:
 * - Deterministic/seeded PRNG (mulberry32)
 * - Dice expression parser, roller, and analytical expected value (EV)
 * - PF2e 4 Degrees of Success (+10/-10 thresholds & Nat 1/20 degree shifts)
 * - PF2e Immunities, Weaknesses, Resistances (IWR) & Shield Block mitigation
 * - Official PF2e GM Core Elite/Weak adjustment deltas
 * - Official PF2e Encounter XP budget calculator
 */

export const DEGREE = Object.freeze({
  CRIT_FAIL: 0,
  FAIL: 1,
  SUCCESS: 2,
  CRIT_SUCCESS: 3
});

export const DEGREE_LABELS = Object.freeze({
  0: "Critical Failure",
  1: "Failure",
  2: "Success",
  3: "Critical Success"
});

const PHYSICAL_TYPES = new Set(["bludgeoning", "piercing", "slashing", "bleed"]);
const ENERGY_TYPES = new Set(["acid", "cold", "electricity", "fire", "sonic", "vitality", "void", "force", "spirit"]);

/**
 * Official PF2e Creature XP table keyed by (enemyLevel - partyLevel).
 */
export const PF2E_CREATURE_XP_BY_DELTA = Object.freeze({
  "-4": 10,
  "-3": 15,
  "-2": 20,
  "-1": 30,
  "0": 40,
  "1": 60,
  "2": 80,
  "3": 120,
  "4": 160
});

/**
 * Hash an arbitrary string or number into a 32-bit unsigned integer seed.
 */
export function normalizeSeed(seed) {
  if (seed === null || seed === undefined || seed === "") {
    return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
  }
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return (Math.floor(seed) >>> 0) || 1;
  }
  const str = String(seed).trim();
  if (/^-?\d+$/.test(str)) {
    return (Number.parseInt(str, 10) >>> 0) || 1;
  }
  // FNV-1a 32-bit hash
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

/**
 * Mulberry32 fast deterministic PRNG returning floats in [0, 1).
 */
export function createRng(seed) {
  let state = normalizeSeed(seed);
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.seed = state;
  return next;
}

/**
 * Roll a single integer die in [1, faces].
 */
export function rollDie(faces, rng = Math.random) {
  const f = Math.max(1, Math.floor(Number(faces) || 1));
  return Math.floor(rng() * f) + 1;
}

/**
 * Parse a PF2e dice formula such as "2d8+6", "1d6 + 1d4 - 1", "+2d6", or "5".
 * Strips trailing damage-type words if present (e.g. "2d8+4 slashing").
 */
export function parseDiceFormula(formula) {
  if (typeof formula === "number" && Number.isFinite(formula)) {
    const flat = Math.trunc(formula);
    return { terms: [], flat, valid: true, normalized: String(flat) };
  }
  const raw = String(formula ?? "").trim();
  if (!raw) return { terms: [], flat: 0, valid: false, normalized: "0" };

  // Strip bracketed damage tags or trailing non-math labels like "2d8+4[slashing]" or "2d8+4 fire"
  const cleaned = raw
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\{[^}]*\}/g, "")
    .replace(/[()]/g, " ")
    .trim();

  // Extract leading math segment (digits, d/D, +, -, whitespace)
  const mathSegmentMatch = cleaned.match(/^[+-]?\s*(?:\d+d\d+|\d+)(?:\s*[+-]\s*(?:\d+d\d+|\d+))*/i);
  if (!mathSegmentMatch) {
    return { terms: [], flat: 0, valid: false, normalized: "0" };
  }

  const expr = mathSegmentMatch[0].replace(/\s+/g, "");
  const tokenRegex = /([+-]?)(\d+d\d+|\d+)/gi;
  const terms = [];
  let flat = 0;
  let matchedAny = false;

  let m;
  while ((m = tokenRegex.exec(expr)) !== null) {
    matchedAny = true;
    const sign = m[1] === "-" ? -1 : 1;
    const body = m[2].toLowerCase();
    if (body.includes("d")) {
      const [cStr, fStr] = body.split("d");
      const count = parseInt(cStr, 10) * sign;
      const faces = parseInt(fStr, 10);
      if (Number.isFinite(count) && Number.isFinite(faces) && faces > 0 && count !== 0) {
        terms.push({ count, faces });
      }
    } else {
      const val = parseInt(body, 10) * sign;
      if (Number.isFinite(val)) flat += val;
    }
  }

  if (!matchedAny) return { terms: [], flat: 0, valid: false, normalized: "0" };
  return { terms, flat, valid: true, normalized: formatParsedDice({ terms, flat }) };
}

export function formatParsedDice({ terms = [], flat = 0 }) {
  const parts = [];
  for (const t of terms) {
    if (!t.count || !t.faces) continue;
    const sign = t.count < 0 ? "-" : parts.length > 0 ? "+" : "";
    parts.push(`${sign}${Math.abs(t.count)}d${t.faces}`);
  }
  if (flat !== 0 || parts.length === 0) {
    const sign = flat < 0 ? "-" : parts.length > 0 ? "+" : "";
    parts.push(`${sign}${Math.abs(flat)}`);
  }
  return parts.join("");
}

/**
 * Add a flat bonus (e.g. +2 from Elite or Rage) to a dice formula string.
 */
export function addFlatBonusToFormula(formula, bonus) {
  const delta = Math.trunc(Number(bonus) || 0);
  const parsed = parseDiceFormula(formula);
  if (!parsed.valid) return delta > 0 ? String(delta) : "0";
  return formatParsedDice({ terms: parsed.terms, flat: parsed.flat + delta });
}

/**
 * Add extra weapon dice (e.g. Vicious Swing +1/+2 dice) matching the first die term.
 */
export function addWeaponDiceToFormula(formula, extraDice) {
  const add = Math.trunc(Number(extraDice) || 0);
  const parsed = parseDiceFormula(formula);
  if (!parsed.valid || !parsed.terms.length || add === 0) return parsed.normalized;
  const terms = parsed.terms.map((t, idx) =>
    idx === 0 ? { count: Math.max(1, t.count + add), faces: t.faces } : { ...t }
  );
  return formatParsedDice({ terms, flat: parsed.flat });
}

/**
 * Roll a dice formula with optional PF2e critical rules (doubling, Deadly, Fatal) or half damage.
 */
export function rollDiceFormula(
  formula,
  rng = Math.random,
  { double = false, half = false, deadlyDie = 0, deadlyDiceCount = 1, fatalDie = 0, minResult = 0 } = {}
) {
  const parsed = typeof formula === "object" && formula?.terms ? formula : parseDiceFormula(formula);
  if (!parsed.valid) return minResult;

  let baseTotal = parsed.flat;
  for (let i = 0; i < parsed.terms.length; i++) {
    const term = parsed.terms[i];
    const faces = double && fatalDie > 0 && i === 0 ? fatalDie : term.faces;
    const absCount = Math.abs(term.count);
    const sign = term.count < 0 ? -1 : 1;
    for (let j = 0; j < absCount; j++) {
      baseTotal += sign * rollDie(faces, rng);
    }
  }

  let total = baseTotal;
  if (double) {
    total = total * 2;
    if (fatalDie > 0) {
      total += rollDie(fatalDie, rng);
    }
    if (deadlyDie > 0) {
      const count = Math.max(1, Math.floor(deadlyDiceCount || 1));
      for (let j = 0; j < count; j++) {
        total += rollDie(deadlyDie, rng);
      }
    }
  } else if (half) {
    total = Math.floor(total / 2);
  }

  return Math.max(minResult, total);
}

/**
 * Analytical expected value of a dice formula under standard, crit (double/deadly/fatal), or half rules.
 */
export function expectedDiceValue(
  formula,
  { double = false, half = false, deadlyDie = 0, deadlyDiceCount = 1, fatalDie = 0, minResult = 0 } = {}
) {
  const parsed = typeof formula === "object" && formula?.terms ? formula : parseDiceFormula(formula);
  if (!parsed.valid) return minResult;

  let baseEv = parsed.flat;
  for (let i = 0; i < parsed.terms.length; i++) {
    const term = parsed.terms[i];
    const faces = double && fatalDie > 0 && i === 0 ? fatalDie : term.faces;
    baseEv += term.count * ((faces + 1) / 2);
  }

  let ev = baseEv;
  if (double) {
    ev = ev * 2;
    if (fatalDie > 0) {
      ev += (fatalDie + 1) / 2;
    }
    if (deadlyDie > 0) {
      ev += Math.max(1, Math.floor(deadlyDiceCount || 1)) * ((deadlyDie + 1) / 2);
    }
  } else if (half) {
    ev = ev * 0.5;
  }

  return Math.max(minResult, ev);
}

/**
 * PF2e 4 Degrees of Success resolver (exact RAW):
 * - Compares total against DC +/- 10
 * - Shifts degree by +1 on Natural 20 and -1 on Natural 1 (clamped to 0..3)
 */
export function resolveDegreeOfSuccess(d20, total, dc) {
  let degree;
  if (total >= dc + 10) degree = DEGREE.CRIT_SUCCESS;
  else if (total >= dc) degree = DEGREE.SUCCESS;
  else if (total <= dc - 10) degree = DEGREE.CRIT_FAIL;
  else degree = DEGREE.FAIL;

  if (d20 === 20) degree = Math.min(DEGREE.CRIT_SUCCESS, degree + 1);
  else if (d20 === 1) degree = Math.max(DEGREE.CRIT_FAIL, degree - 1);

  return degree;
}

/**
 * Roll a PF2e d20 check (supports fortune = roll twice take higher, misfortune = take lower).
 */
export function rollCheck(modifier, dc, rng = Math.random, { fortune = false, misfortune = false } = {}) {
  let d20 = rollDie(20, rng);
  if (fortune && !misfortune) {
    d20 = Math.max(d20, rollDie(20, rng));
  } else if (misfortune && !fortune) {
    d20 = Math.min(d20, rollDie(20, rng));
  }
  const total = d20 + modifier;
  const degree = resolveDegreeOfSuccess(d20, total, dc);
  return { d20, modifier, total, dc, degree };
}

/**
 * Compute exact [pCritFail, pFail, pSuccess, pCritSuccess] probabilities over d20 in 1..20.
 */
export function computeDegreeProbabilities(modifier, dc) {
  const counts = [0, 0, 0, 0];
  for (let d20 = 1; d20 <= 20; d20++) {
    const deg = resolveDegreeOfSuccess(d20, d20 + modifier, dc);
    counts[deg]++;
  }
  return counts.map((c) => c / 20);
}

/**
 * Normalize an IWR type string for reliable comparison.
 */
function normTag(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Check whether an actor's IWR includes a specific immunity (e.g. "critical-hits", "precision", "mental", "fire").
 */
export function hasImmunity(iwr, type, { traits = [], material = null } = {}) {
  const immunities = iwr?.immunities;
  if (!Array.isArray(immunities) || immunities.length === 0) return false;
  const target = normTag(type);
  const tagSet = new Set([target, ...(traits ?? []).map(normTag), normTag(material)].filter(Boolean));
  for (const imm of immunities) {
    const immType = normTag(imm?.type ?? imm);
    if (!immType) continue;
    const matches =
      immType === target ||
      immType === "all-damage" ||
      (immType === "physical" && PHYSICAL_TYPES.has(target)) ||
      (immType === "energy" && ENERGY_TYPES.has(target));
    if (!matches) continue;
    const exceptions = (imm?.exceptions ?? []).map(normTag);
    if (exceptions.some((ex) => tagSet.has(ex))) continue;
    return true;
  }
  return false;
}

/**
 * Evaluate whether an IWR entry matches a damage instance (respecting exceptions).
 */
function iwrEntryMatches(entry, inst) {
  const entryType = normTag(entry?.type);
  if (!entryType) return false;

  const dmgType = normTag(inst.type || "untyped");
  const category = normTag(inst.category);
  const material = normTag(inst.material);
  const traits = new Set((inst.traits ?? []).map(normTag));
  if (dmgType) traits.add(dmgType);
  if (category) traits.add(category);
  if (material) traits.add(material);
  if (inst.isMagical) traits.add("magical");
  if (inst.isArea) traits.add("area-damage");
  if (inst.isSplash) traits.add("splash-damage");

  const exceptions = (entry?.exceptions ?? []).map(normTag).filter(Boolean);
  if (exceptions.length > 0) {
    for (const ex of exceptions) {
      if (traits.has(ex)) return false;
      if (ex === "non-magical" && !inst.isMagical) return false;
      if (ex === "magical" && inst.isMagical) return false;
    }
  }

  if (entryType === "all-damage") return true;
  if (entryType === dmgType) return true;
  if (entryType === category && category) return true;
  if (entryType === "physical" && PHYSICAL_TYPES.has(dmgType)) return true;
  if (entryType === "energy" && ENERGY_TYPES.has(dmgType)) return true;
  if (entryType === "area-damage" && inst.isArea) return true;
  if (entryType === "splash-damage" && inst.isSplash) return true;
  if (entryType === material && material) return true;
  if (traits.has(entryType)) return true;

  return false;
}

/**
 * Apply Pathfinder 2e Immunities, Weaknesses, and Resistances (IWR) across typed damage instances.
 * Follows PF2e RAW order: Immunity -> Weakness (highest applicable) -> Resistance (highest applicable).
 *
 * @param {Array<{amount:number, type?:string, category?:string|null, material?:string|null, traits?:string[], isMagical?:boolean, isArea?:boolean, isSplash?:boolean}>} instances
 * @param {{immunities?:Array, weaknesses?:Array, resistances?:Array}} iwr
 * @returns {{ total: number, rawTotal: number, prevented: number, bonusWeakness: number, immuneCount: number }}
 */
export function applyIWR(instances, iwr = null) {
  const safeInstances = Array.isArray(instances) ? instances : [];
  let rawTotal = 0;
  let total = 0;
  let prevented = 0;
  let bonusWeakness = 0;
  let immuneCount = 0;

  const immunities = Array.isArray(iwr?.immunities) ? iwr.immunities : [];
  const weaknesses = Array.isArray(iwr?.weaknesses) ? iwr.weaknesses : [];
  const resistances = Array.isArray(iwr?.resistances) ? iwr.resistances : [];

  for (const inst of safeInstances) {
    const amt = Math.max(0, Number(inst?.amount) || 0);
    rawTotal += amt;
    if (amt <= 0) continue;

    // 1. Immunity
    let isImmune = false;
    for (const imm of immunities) {
      const normalizedImm = typeof imm === "string" ? { type: imm, exceptions: [] } : imm;
      if (iwrEntryMatches(normalizedImm, inst)) {
        isImmune = true;
        break;
      }
    }
    if (isImmune) {
      prevented += amt;
      immuneCount++;
      continue;
    }

    // 2. Weakness (highest applicable applies once per instance)
    let maxWeak = 0;
    for (const wk of weaknesses) {
      if (iwrEntryMatches(wk, inst)) {
        maxWeak = Math.max(maxWeak, Math.max(0, Number(wk?.value) || 0));
      }
    }
    const afterWeak = amt + maxWeak;
    bonusWeakness += maxWeak;

    // 3. Resistance (highest applicable applies once per instance; supports doubleVs)
    let maxRes = 0;
    for (const res of resistances) {
      if (iwrEntryMatches(res, inst)) {
        let val = Math.max(0, Number(res?.value) || 0);
        const doubleVs = (res?.doubleVs ?? []).map(normTag);
        if (doubleVs.length > 0) {
          const instTags = new Set([
            normTag(inst.type),
            normTag(inst.category),
            ...(inst.traits ?? []).map(normTag),
            inst.isMagical ? "magical" : "non-magical"
          ]);
          if (doubleVs.some((d) => instTags.has(d))) val *= 2;
        }
        maxRes = Math.max(maxRes, val);
      }
    }

    const finalAmt = Math.max(0, afterWeak - maxRes);
    prevented += Math.min(afterWeak, maxRes);
    total += finalAmt;
  }

  return { total, rawTotal, prevented, bonusWeakness, immuneCount };
}

/**
 * Apply PF2e Shield Block reaction to incoming post-IWR physical damage.
 * RAW: Shield absorbs up to Hardness; both actor and shield take any remaining damage.
 * Mutates shieldState.currentHp / shieldState.broken in-place only if mutate=true.
 */
export function applyShieldBlock(damage, shieldState, { mutate = true } = {}) {
  const amt = Math.max(0, Math.floor(Number(damage) || 0));
  if (
    amt <= 0 ||
    !shieldState ||
    !shieldState.raised ||
    shieldState.broken ||
    shieldState.currentHp <= 0
  ) {
    return { finalDamage: amt, blocked: 0, shieldDamage: 0, brokenNow: false };
  }

  const hardness = Math.max(0, Number(shieldState.hardness) || 0);
  const blocked = Math.min(amt, hardness);
  const remaining = Math.max(0, amt - hardness);
  const nextHp = Math.max(0, shieldState.currentHp - remaining);
  const brokenThreshold = Number.isFinite(shieldState.brokenThreshold)
    ? shieldState.brokenThreshold
    : Math.floor((shieldState.maxHp || 0) / 2);
  const brokenNow = nextHp <= brokenThreshold;

  if (mutate) {
    shieldState.currentHp = nextHp;
    if (brokenNow) shieldState.broken = true;
  }

  return {
    finalDamage: remaining,
    blocked,
    shieldDamage: remaining,
    brokenNow
  };
}

/**
 * Official PF2e GM Core Elite / Weak HP delta relative to a creature's normal base level.
 */
export function getEliteWeakHpDelta(baseLevel, adjustment) {
  const lvl = Math.round(Number(baseLevel) || 0);
  if (adjustment === "elite") {
    if (lvl <= 1) return 10;
    if (lvl <= 4) return 15;
    if (lvl <= 19) return 20;
    return 30;
  }
  if (adjustment === "weak") {
    if (lvl <= 2) return -10;
    if (lvl <= 5) return -15;
    if (lvl <= 20) return -20;
    return -30;
  }
  return 0;
}

/**
 * Compute official PF2e level shift for Normal -> Elite or Normal -> Weak.
 */
export function getAdjustedLevel(baseLevel, adjustment) {
  const lvl = Math.round(Number(baseLevel) || 0);
  if (adjustment === "elite") {
    if (lvl <= -1) return 1;
    if (lvl === 0) return 1;
    return lvl + 1;
  }
  if (adjustment === "weak") {
    if (lvl === 1) return -1;
    if (lvl <= 0) return lvl - 1;
    return lvl - 1;
  }
  return lvl;
}

/**
 * Return a cloned CombatantSnapshot with Elite / Weak adjustments applied cleanly.
 * Respects snapshot.baseAdjustment ("normal"|"elite"|"weak") so actors already marked Elite/Weak
 * on their Foundry sheet are never double-adjusted.
 */
export function applyAdjustmentToSnapshot(snapshot, targetAdjustment = "normal") {
  const target = targetAdjustment === "elite" || targetAdjustment === "weak" ? targetAdjustment : "normal";
  const current =
    snapshot.baseAdjustment === "elite" || snapshot.baseAdjustment === "weak"
      ? snapshot.baseAdjustment
      : "normal";

  const copy = structuredClone(snapshot);
  copy.appliedAdjustment = target;
  if (target === current) return copy;

  // Step 1: Derive approximate normal base level if current is already elite/weak
  let normalLevel = copy.level;
  if (current === "elite") normalLevel = copy.level === 1 ? 0 : copy.level - 1;
  else if (current === "weak") normalLevel = copy.level === -1 ? 1 : copy.level + 1;

  // Step 2: Compute net stat delta & net HP delta
  const currentStatSign = current === "elite" ? 1 : current === "weak" ? -1 : 0;
  const targetStatSign = target === "elite" ? 1 : target === "weak" ? -1 : 0;
  const statDelta = (targetStatSign - currentStatSign) * 2;

  const currentHpDelta = getEliteWeakHpDelta(normalLevel, current);
  const targetHpDelta = getEliteWeakHpDelta(normalLevel, target);
  const hpDelta = targetHpDelta - currentHpDelta;

  copy.level = getAdjustedLevel(normalLevel, target);
  copy.maxHp = Math.max(1, copy.maxHp + hpDelta);
  copy.currentHp = Math.max(1, Math.min(copy.maxHp, copy.currentHp + hpDelta));
  copy.ac = Math.max(1, copy.ac + statDelta);
  copy.perception += statDelta;
  copy.initiativeMod += statDelta;

  if (copy.saves) {
    copy.saves.fortitude += statDelta;
    copy.saves.reflex += statDelta;
    copy.saves.will += statDelta;
  }
  if (copy.skills) {
    for (const key of Object.keys(copy.skills)) {
      if (typeof copy.skills[key] === "number") {
        copy.skills[key] += statDelta;
      }
    }
  }

  for (const strike of copy.strikes ?? []) {
    strike.attackMod += statDelta;
    if (Array.isArray(strike.damageInstances) && strike.damageInstances.length > 0) {
      strike.damageInstances[0].formula = addFlatBonusToFormula(strike.damageInstances[0].formula, statDelta);
    }
  }

  for (const entry of copy.spellcasting ?? []) {
    entry.spellAttack += statDelta;
    entry.spellDC += statDelta;
  }

  if (Array.isArray(copy.riders?.specialAbilities) && copy.riders.specialAbilities.length > 0) {
    for (const ab of copy.riders.specialAbilities) {
      ab.dc += statDelta;
    }
    copy.riders.breathWeapon = copy.riders.specialAbilities[0];
  } else if (copy.riders?.breathWeapon) {
    copy.riders.breathWeapon.dc += statDelta;
  }

  return copy;
}

/**
 * Official PF2e GM Core Encounter XP Budget & Severity rating.
 * @param {number[]} partyLevels - Array of party member levels (expanded by quantity)
 * @param {number[]} enemyLevels - Array of enemy levels (expanded by quantity)
 */
export function calculateEncounterBudget(partyLevels, enemyLevels) {
  const pLevels = (partyLevels ?? []).map((n) => Number(n)).filter(Number.isFinite);
  const eLevels = (enemyLevels ?? []).map((n) => Number(n)).filter(Number.isFinite);
  const partySize = pLevels.length;

  if (partySize === 0 || eLevels.length === 0) {
    return {
      totalXp: 0,
      partySize,
      enemyCount: eLevels.length,
      partyAvgLevel: partySize > 0 ? Math.round(pLevels.reduce((a, b) => a + b, 0) / partySize) : 1,
      severity: "None",
      severityKey: "none",
      thresholds: { trivial: 40, low: 60, moderate: 80, severe: 120, extreme: 160 }
    };
  }

  const partyAvgLevel = Math.round(pLevels.reduce((a, b) => a + b, 0) / partySize);
  let totalXp = 0;

  for (const eLvl of eLevels) {
    const diff = Math.round(eLvl - partyAvgLevel);
    if (diff < -4) totalXp += 5;
    else if (diff > 4) totalXp += 160 + (diff - 4) * 60;
    else totalXp += PF2E_CREATURE_XP_BY_DELTA[String(diff)] ?? 40;
  }

  const sizeDelta = partySize - 4;
  const thresholds = {
    trivial: Math.max(10, 40 + sizeDelta * 10),
    low: Math.max(15, 60 + sizeDelta * 15),
    moderate: Math.max(20, 80 + sizeDelta * 20),
    severe: Math.max(30, 120 + sizeDelta * 30),
    extreme: Math.max(40, 160 + sizeDelta * 40)
  };

  let severity = "Trivial";
  let severityKey = "trivial";
  if (totalXp > thresholds.extreme) {
    severity = "Beyond Extreme";
    severityKey = "beyond-extreme";
  } else if (totalXp >= thresholds.extreme) {
    severity = "Extreme";
    severityKey = "extreme";
  } else if (totalXp >= thresholds.severe) {
    severity = "Severe";
    severityKey = "severe";
  } else if (totalXp >= thresholds.moderate) {
    severity = "Moderate";
    severityKey = "moderate";
  } else if (totalXp >= thresholds.low) {
    severity = "Low";
    severityKey = "low";
  }

  return {
    totalXp,
    partySize,
    enemyCount: eLevels.length,
    partyAvgLevel,
    severity,
    severityKey,
    thresholds
  };
}
