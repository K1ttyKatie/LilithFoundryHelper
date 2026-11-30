/**
 * Pure Pathfinder 2e Combat Rules Math Kernel (`schemaVersion: "2.0.0"`):
 * - Deterministic root seed, independent per-trial seed derivation, and event-keyed RNG streams
 * - Bounded, safe dice AST/token parser (rejecting unsafe/unhandled roll expressions)
 * - Exact discrete convolution probability distributions & nonlinear post-IWR expected value
 * - Phased PF2e 4 Degrees of Success (+10/-10, Nat 1/20 first, then Evasion/Incapacitation adjustments)
 * - PF2e Flat Checks (no modifiers; DC <= 1 auto-success, DC >= 21 auto-fail)
 * - Typed modifier ledger stacking (item, status, circumstance, untyped) & 400-pair Fortune/Misfortune
 * - Remaster (Player Core p.408 + Fall 2024 Errata) & PF2e per-instance IWR mitigation pipelines
 * - Physical Shield Block (BT & destruction) and Shield cantrip Block (Hardness scaling & 10-min lockout)
 * - Monster Core Elite/Weak adjustments (±2 standard, ±4 limited-use damage, canonical reversal)
 * - Official GM Core Encounter XP Budget (non-extrapolating out-of-range detection & 4-PC XP reward)
 * - Wilson 95% confidence intervals and empirical quantiles
 */

export const SIM_SCHEMA_VERSION = "2.0.0";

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

export const MODIFIER_TYPES = Object.freeze({
  ITEM: "item",
  STATUS: "status",
  CIRCUMSTANCE: "circumstance",
  UNTYPED: "untyped"
});

export const PHYSICAL_TYPES = new Set(["bludgeoning", "piercing", "slashing", "bleed"]);
export const ENERGY_TYPES = new Set([
  "acid",
  "cold",
  "electricity",
  "fire",
  "sonic",
  "vitality",
  "void",
  "force",
  "spirit"
]);

const KNOWN_DAMAGE_LABEL_WORDS = new Set([
  "bludgeoning",
  "piercing",
  "slashing",
  "bleed",
  "acid",
  "cold",
  "electricity",
  "fire",
  "sonic",
  "vitality",
  "void",
  "positive",
  "negative",
  "force",
  "spirit",
  "mental",
  "poison",
  "untyped",
  "precision",
  "persistent",
  "splash",
  "damage",
  "healing",
  "nonlethal",
  "magical",
  "silver",
  "cold-iron",
  "adamantine",
  "holy",
  "unholy"
]);

const CATEGORY_RESISTANCE_TYPES = new Set([
  "all-damage",
  "all",
  "physical",
  "energy",
  "spells",
  "spell",
  "area-damage",
  "splash-damage",
  "critical-hits",
  "non-magical",
  "magical",
  "protean-anatomy",
  "ghost-touch"
]);

const ROLL_WIDE_WEAKNESS_TYPES = new Set([
  "holy",
  "unholy",
  "magical",
  "non-magical",
  "spells",
  "spell",
  "area-damage",
  "splash-damage",
  "critical-hits",
  "weapons",
  "unarmed-attacks",
  "personal-antithesis",
  "mortal-weakness"
]);

/**
 * Official PF2e GM Core Creature XP table keyed by (enemyLevel - referencePartyLevel).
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

const MAX_FORMULA_LENGTH = 160;
const MAX_DICE_TERMS = 16;
const MAX_DICE_COUNT = 100;
const MAX_DIE_FACES = 1000;
const MAX_ABS_CONSTANT = 100000;
const MAX_CONVOLUTION_DICE = 28;

const DIST_CACHE = new Map();
const DIST_CACHE_LIMIT = 512;
const PARSE_CACHE = new Map();
const PARSE_CACHE_LIMIT = 512;

/**
 * Hash an arbitrary string or number into a non-zero 32-bit unsigned integer seed.
 */
export function normalizeSeed(seed) {
  if (seed === null || seed === undefined || seed === "") {
    return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
  }
  if (typeof seed === "number" && Number.isFinite(seed)) {
    return (Math.trunc(seed) >>> 0) || 1;
  }
  const str = String(seed).trim();
  if (!str) return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
  if (/^-?\d+$/.test(str)) {
    return (Number.parseInt(str, 10) >>> 0) || 1;
  }
  return fnv1a32(str) || 1;
}

export function fnv1a32(str) {
  let h = 2166136261 >>> 0;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mix32(x) {
  let z = (x + 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

/**
 * Derive an isolated, deterministic 32-bit seed for trial `trialIndex` from `rootSeed`.
 * Guarantees identical trial outcomes regardless of batch chunk size, workers, or cancellation.
 */
export function deriveTrialSeed(rootSeed, trialIndex) {
  const base = normalizeSeed(rootSeed);
  const idx = Math.max(0, Math.trunc(Number(trialIndex) || 0));
  const mixed = mix32((base ^ Math.imul(idx + 1, 0x9e3779b1)) >>> 0);
  return mixed || 1;
}

/**
 * Derive an event-keyed deterministic PRNG stream for paired A/B comparisons.
 */
export function deriveEventStreamRng(trialSeed, eventKey) {
  const keyHash = fnv1a32(`${trialSeed >>> 0}:${String(eventKey ?? "")}`);
  return createRng(mix32(keyHash) || 1);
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
 * Bounded, safe PF2e dice expression parser.
 * Supports signed dice (`2d8`), signed flat integers (`+6`, `-2`), parenthesized grouping with
 * integer multipliers (`(1d8+4)*2`), and bracketed or trailing PF2e damage tags (`2d6[fire]`, `2d8+6 slashing`).
 * Strictly rejects `@` references, Roll functions (`ceil`, `kh`, `kl`, `r<`), unbalanced parens, and out-of-bound pools.
 */
export function parseDiceFormula(formula) {
  if (typeof formula === "number") {
    if (!Number.isFinite(formula) || Math.abs(formula) > MAX_ABS_CONSTANT) {
      return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Out-of-bounds numeric constant" };
    }
    const flat = Math.trunc(formula);
    return { terms: [], flat, tags: [], valid: true, normalized: String(flat), error: null };
  }

  if (typeof formula !== "string") {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Formula must be string or number" };
  }

  const raw = formula.trim();
  if (!raw) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Empty formula" };
  }
  if (PARSE_CACHE.has(raw)) {
    return PARSE_CACHE.get(raw);
  }
  if (raw.length > MAX_FORMULA_LENGTH) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Formula exceeds max length" };
  }

  // Reject unresolved Foundry roll data (@actor...) or unsafe JS/macro tokens immediately
  if (/[@$;`\\]|=>|\b(?:eval|Function|Math|window|globalThis|ceil|floor|round|min|max)\b/i.test(raw)) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Unsupported or unsafe roll expression" };
  }

  // Extract bracketed tags like [fire] or [persistent,bleed]
  const tags = [];
  let withoutTags = raw.replace(/\[([^\]]*)\]/g, (_m, inner) => {
    for (const part of inner.split(/[,\s]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean) tags.push(clean);
    }
    return " ";
  });

  // Unwrap outer PF2e damage-set braces ONLY if there is a single expression (reject multi-comma sets here)
  if (withoutTags.includes("{") || withoutTags.includes("}")) {
    if (withoutTags.includes(",")) {
      return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Compound brace roll sets require extraction split" };
    }
    withoutTags = withoutTags.replace(/[{}]/g, " ");
  }

  // Strip known trailing PF2e damage label words (e.g. "2d8+6 slashing" or "1d6 persistent fire")
  let working = withoutTags.trim();
  const trailingWordsMatch = working.match(/\s+([a-z][a-z-\s]*)$/i);
  if (trailingWordsMatch) {
    const words = trailingWordsMatch[1].trim().toLowerCase().split(/\s+/);
    if (words.every((w) => KNOWN_DAMAGE_LABEL_WORDS.has(w))) {
      tags.push(...words);
      working = working.slice(0, trailingWordsMatch.index).trim();
    } else {
      return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: `Unknown trailing syntax "${trailingWordsMatch[1].trim()}"` };
    }
  }

  // Reject dice modifier suffixes such as 2d20kh1, 4d6dl1, 1d8r<2, 1d20cs>=19
  if (/\d+d\d+[a-z<>!=]/i.test(working)) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Unsupported Foundry die modifier suffix" };
  }

  // Tokenize bounded grammar: +, -, *, (, ), XdY, dY, integer
  const compact = working.replace(/\s+/g, "");
  if (!compact) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "No math expression found" };
  }

  const tokens = [];
  let pos = 0;
  while (pos < compact.length) {
    const ch = compact[pos];
    if (ch === "+" || ch === "-" || ch === "*" || ch === "(" || ch === ")") {
      tokens.push({ type: ch, value: ch });
      pos += 1;
      continue;
    }
    const diceMatch = compact.slice(pos).match(/^(\d*)d(\d+)/i);
    if (diceMatch) {
      const count = diceMatch[1] === "" ? 1 : Number.parseInt(diceMatch[1], 10);
      const faces = Number.parseInt(diceMatch[2], 10);
      if (!Number.isFinite(count) || count < 0 || count > MAX_DICE_COUNT) {
        return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Dice count out of bounds" };
      }
      if (!Number.isFinite(faces) || faces < 1 || faces > MAX_DIE_FACES) {
        return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Die faces out of bounds" };
      }
      tokens.push({ type: "dice", count, faces });
      pos += diceMatch[0].length;
      continue;
    }
    const intMatch = compact.slice(pos).match(/^\d+/);
    if (intMatch) {
      const value = Number.parseInt(intMatch[0], 10);
      if (!Number.isFinite(value) || value > MAX_ABS_CONSTANT) {
        return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Integer constant out of bounds" };
      }
      tokens.push({ type: "int", value });
      pos += intMatch[0].length;
      continue;
    }
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: `Unexpected character "${ch}"` };
  }

  // Recursive-descent AST evaluator into linear { terms: [{count, faces}], flat }
  let cursor = 0;
  const peek = () => tokens[cursor] ?? null;
  const consume = () => tokens[cursor++] ?? null;

  function scaleLinear(lin, factor) {
    return {
      terms: lin.terms
        .map((t) => ({ count: t.count * factor, faces: t.faces }))
        .filter((t) => t.count !== 0),
      flat: lin.flat * factor
    };
  }

  function addLinear(a, b, sign = 1) {
    return {
      terms: [
        ...a.terms,
        ...b.terms.map((t) => ({ count: t.count * sign, faces: t.faces })).filter((t) => t.count !== 0)
      ],
      flat: a.flat + b.flat * sign
    };
  }

  function parseExpr() {
    let left = parseTerm();
    if (!left) return null;
    while (peek() && (peek().type === "+" || peek().type === "-")) {
      const op = consume().type;
      const right = parseTerm();
      if (!right) return null;
      left = addLinear(left, right, op === "-" ? -1 : 1);
    }
    return left;
  }

  function parseTerm() {
    let left = parseUnary();
    if (!left) return null;
    while (peek() && peek().type === "*") {
      consume();
      const right = parseUnary();
      if (!right) return null;
      // Only allow multiplying by a deterministic constant (no dice * dice)
      if (left.terms.length === 0) {
        left = scaleLinear(right, left.flat);
      } else if (right.terms.length === 0) {
        left = scaleLinear(left, right.flat);
      } else {
        return null;
      }
    }
    return left;
  }

  function parseUnary() {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === "+" || tok.type === "-") {
      consume();
      const inner = parseUnary();
      if (!inner) return null;
      return tok.type === "-" ? scaleLinear(inner, -1) : inner;
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === "(") {
      consume();
      const inner = parseExpr();
      if (!inner || !peek() || peek().type !== ")") return null;
      consume();
      return inner;
    }
    if (tok.type === "dice") {
      consume();
      return {
        terms: tok.count === 0 ? [] : [{ count: tok.count, faces: tok.faces }],
        flat: 0
      };
    }
    if (tok.type === "int") {
      consume();
      return { terms: [], flat: tok.value };
    }
    return null;
  }

  const result = parseExpr();
  if (!result || cursor !== tokens.length) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Malformed dice expression" };
  }

  if (result.terms.length > MAX_DICE_TERMS) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Too many dice terms" };
  }
  const totalDiceCount = result.terms.reduce((acc, t) => acc + Math.abs(t.count), 0);
  if (totalDiceCount > MAX_DICE_COUNT || Math.abs(result.flat) > MAX_ABS_CONSTANT) {
    return { terms: [], flat: 0, tags: [], valid: false, normalized: "0", error: "Evaluated dice pool exceeds safety bounds" };
  }

  const parsedOut = {
    terms: result.terms,
    flat: result.flat,
    tags,
    valid: true,
    normalized: formatParsedDice(result),
    error: null
  };
  if (PARSE_CACHE.size >= PARSE_CACHE_LIMIT) {
    PARSE_CACHE.delete(PARSE_CACHE.keys().next().value);
  }
  PARSE_CACHE.set(raw, parsedOut);
  return parsedOut;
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
 * Add extra weapon dice (e.g. Vicious Swing +1/+2/+3 dice) matching the first die term only,
 * preserving flat modifiers and leaving any subsequent dice untouched.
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
 * Roll a dice formula with optional PF2e critical rules:
 * - `double`: doubles base roll (`* 2`)
 * - `critExtrasOnly`: when target is immune to critical hits (`critical-hits`), base damage is NOT doubled,
 *   but `deadly` and `fatal` extra critical dice/upgrades still apply per Player Core p.408!
 * - `half`: halves damage (`Math.floor(total / 2)`) for basic save success
 */
export function rollDiceFormula(
  formula,
  rng = Math.random,
  {
    double = false,
    critExtrasOnly = false,
    half = false,
    deadlyDie = 0,
    deadlyDiceCount = 1,
    fatalDie = 0,
    minResult = 0
  } = {}
) {
  const parsed = typeof formula === "object" && formula?.terms ? formula : parseDiceFormula(formula);
  if (!parsed.valid) return minResult;

  const applyCritTraits = double || critExtrasOnly;
  let baseTotal = parsed.flat;
  for (let i = 0; i < parsed.terms.length; i++) {
    const term = parsed.terms[i];
    const faces = applyCritTraits && fatalDie > 0 && i === 0 ? fatalDie : term.faces;
    const absCount = Math.abs(term.count);
    const sign = term.count < 0 ? -1 : 1;
    for (let j = 0; j < absCount; j++) {
      baseTotal += sign * rollDie(faces, rng);
    }
  }

  let total = baseTotal;
  if (double) {
    total = total * 2;
  }
  if (applyCritTraits) {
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
 * Compute exact discrete probability distribution `Array<[value, probability]>` for a dice expression
 * via dynamic programming convolution (with bounded normal moment fallback for huge pools > 28 dice).
 */
export function computeDiceDistribution(
  formula,
  {
    double = false,
    critExtrasOnly = false,
    half = false,
    deadlyDie = 0,
    deadlyDiceCount = 1,
    fatalDie = 0,
    minResult = 0
  } = {}
) {
  const parsed = typeof formula === "object" && formula?.terms ? formula : parseDiceFormula(formula);
  if (!parsed.valid) {
    return { pmf: [[minResult, 1]], approximated: false };
  }

  const cacheKey = `${parsed.normalized}|d:${double ? 1 : 0}|ce:${critExtrasOnly ? 1 : 0}|h:${half ? 1 : 0}|dd:${deadlyDie}x${deadlyDiceCount}|fd:${fatalDie}|m:${minResult}`;
  if (DIST_CACHE.has(cacheKey)) {
    return DIST_CACHE.get(cacheKey);
  }

  const applyCritTraits = double || critExtrasOnly;
  const baseDiceList = [];
  for (let i = 0; i < parsed.terms.length; i++) {
    const t = parsed.terms[i];
    const faces = applyCritTraits && fatalDie > 0 && i === 0 ? fatalDie : t.faces;
    const sign = t.count < 0 ? -1 : 1;
    const count = Math.abs(t.count);
    for (let j = 0; j < count; j++) {
      baseDiceList.push({ faces, sign });
    }
  }

  const extraCritDice = [];
  if (applyCritTraits) {
    if (fatalDie > 0) extraCritDice.push({ faces: fatalDie, sign: 1 });
    if (deadlyDie > 0) {
      const cnt = Math.max(1, Math.floor(deadlyDiceCount || 1));
      for (let j = 0; j < cnt; j++) extraCritDice.push({ faces: deadlyDie, sign: 1 });
    }
  }

  const totalDice = baseDiceList.length + extraCritDice.length;
  let distResult;

  if (totalDice <= MAX_CONVOLUTION_DICE) {
    let baseMap = new Map([[parsed.flat, 1]]);
    for (const die of baseDiceList) {
      const next = new Map();
      const inv = 1 / die.faces;
      for (const [sum, p] of baseMap.entries()) {
        for (let face = 1; face <= die.faces; face++) {
          const v = sum + die.sign * face;
          next.set(v, (next.get(v) || 0) + p * inv);
        }
      }
      baseMap = next;
    }

    // Apply doubling or halving BEFORE adding critical-only extra dice
    let transformedMap = new Map();
    for (const [sum, p] of baseMap.entries()) {
      let v = sum;
      if (double) v = v * 2;
      else if (half && !applyCritTraits) v = Math.floor(v / 2);
      transformedMap.set(v, (transformedMap.get(v) || 0) + p);
    }

    for (const die of extraCritDice) {
      const next = new Map();
      const inv = 1 / die.faces;
      for (const [sum, p] of transformedMap.entries()) {
        for (let face = 1; face <= die.faces; face++) {
          const v = sum + die.sign * face;
          next.set(v, (next.get(v) || 0) + p * inv);
        }
      }
      transformedMap = next;
    }

    const clampedMap = new Map();
    for (const [sum, p] of transformedMap.entries()) {
      const v = Math.max(minResult, sum);
      clampedMap.set(v, (clampedMap.get(v) || 0) + p);
    }

    const pmf = [...clampedMap.entries()].sort((a, b) => a[0] - b[0]);
    distResult = { pmf, approximated: false };
  } else {
    // Bounded Gaussian 31-point quadrature fallback for extreme dice pools (> 28 dice)
    let mean = parsed.flat;
    let variance = 0;
    for (const die of baseDiceList) {
      mean += die.sign * ((die.faces + 1) / 2);
      variance += (die.faces * die.faces - 1) / 12;
    }
    if (double) {
      mean *= 2;
      variance *= 4;
    } else if (half && !applyCritTraits) {
      mean *= 0.5;
      variance *= 0.25;
    }
    for (const die of extraCritDice) {
      mean += (die.faces + 1) / 2;
      variance += (die.faces * die.faces - 1) / 12;
    }
    const sd = Math.sqrt(Math.max(1e-6, variance));
    const bucketMap = new Map();
    let weightSum = 0;
    for (let k = -15; k <= 15; k++) {
      const z = k * 0.25;
      const w = Math.exp(-0.5 * z * z);
      weightSum += w;
      const val = Math.max(minResult, Math.round(mean + z * sd));
      bucketMap.set(val, (bucketMap.get(val) || 0) + w);
    }
    const pmf = [...bucketMap.entries()]
      .map(([v, w]) => [v, w / weightSum])
      .sort((a, b) => a[0] - b[0]);
    distResult = { pmf, approximated: true };
  }

  if (DIST_CACHE.size >= DIST_CACHE_LIMIT) {
    const oldest = DIST_CACHE.keys().next().value;
    DIST_CACHE.delete(oldest);
  }
  DIST_CACHE.set(cacheKey, distResult);
  return distResult;
}

/**
 * Analytical expected value of a dice formula under standard, crit (double/deadly/fatal), or half rules.
 * Uses exact discrete distribution so floor(half) and minResult clamping are nonlinearly exact.
 */
export function expectedDiceValue(
  formula,
  {
    double = false,
    critExtrasOnly = false,
    half = false,
    deadlyDie = 0,
    deadlyDiceCount = 1,
    fatalDie = 0,
    minResult = 0
  } = {}
) {
  const parsed = typeof formula === "object" && formula?.terms ? formula : parseDiceFormula(formula);
  if (!parsed.valid) return minResult;

  // Fast exact linearity shortcut when no floor(half) or minResult clamping can truncate outcomes
  if (!half && minResult <= 0) {
    const applyCritTraits = double || critExtrasOnly;
    let baseEv = parsed.flat;
    for (let i = 0; i < parsed.terms.length; i++) {
      const term = parsed.terms[i];
      const faces = applyCritTraits && fatalDie > 0 && i === 0 ? fatalDie : term.faces;
      baseEv += term.count * ((faces + 1) / 2);
    }
    let ev = double ? baseEv * 2 : baseEv;
    if (applyCritTraits) {
      if (fatalDie > 0) ev += (fatalDie + 1) / 2;
      if (deadlyDie > 0) ev += Math.max(1, Math.floor(deadlyDiceCount || 1)) * ((deadlyDie + 1) / 2);
    }
    if (ev >= minResult && parsed.terms.every((t) => t.count > 0) && parsed.flat >= 0) {
      return ev;
    }
  }

  const { pmf } = computeDiceDistribution(parsed, {
    double,
    critExtrasOnly,
    half,
    deadlyDie,
    deadlyDiceCount,
    fatalDie,
    minResult
  });
  let ev = 0;
  for (const [val, p] of pmf) ev += val * p;
  return ev;
}

/**
 * Stack PF2e typed modifiers (`item`, `status`, `circumstance`, `untyped`).
 * Highest positive bonus per typed category and most negative penalty per typed category apply;
 * all untyped modifiers sum unconditionally.
 */
export function stackTypedModifiers(modifiers = []) {
  const bestBonus = { item: null, status: null, circumstance: null };
  const worstPenalty = { item: null, status: null, circumstance: null };
  const applied = [];
  const suppressed = [];
  let untypedTotal = 0;

  for (const mod of modifiers) {
    if (!mod || mod.enabled === false) continue;
    const val = Math.trunc(Number(mod.value) || 0);
    if (val === 0) continue;
    const rawType = String(mod.type || "untyped").toLowerCase();
    const type =
      rawType === "item" || rawType === "status" || rawType === "circumstance"
        ? rawType
        : "untyped";

    if (type === "untyped") {
      untypedTotal += val;
      applied.push({ ...mod, value: val, type });
      continue;
    }

    if (val > 0) {
      if (!bestBonus[type] || val > bestBonus[type].value) {
        if (bestBonus[type]) suppressed.push(bestBonus[type]);
        bestBonus[type] = { ...mod, value: val, type };
      } else {
        suppressed.push({ ...mod, value: val, type });
      }
    } else {
      if (!worstPenalty[type] || val < worstPenalty[type].value) {
        if (worstPenalty[type]) suppressed.push(worstPenalty[type]);
        worstPenalty[type] = { ...mod, value: val, type };
      } else {
        suppressed.push({ ...mod, value: val, type });
      }
    }
  }

  let typedTotal = 0;
  for (const k of ["item", "status", "circumstance"]) {
    if (bestBonus[k]) {
      typedTotal += bestBonus[k].value;
      applied.push(bestBonus[k]);
    }
    if (worstPenalty[k]) {
      typedTotal += worstPenalty[k].value;
      applied.push(worstPenalty[k]);
    }
  }

  return {
    total: typedTotal + untypedTotal,
    applied,
    suppressed,
    breakdown: {
      itemBonus: bestBonus.item?.value ?? 0,
      itemPenalty: worstPenalty.item?.value ?? 0,
      statusBonus: bestBonus.status?.value ?? 0,
      statusPenalty: worstPenalty.status?.value ?? 0,
      circumstanceBonus: bestBonus.circumstance?.value ?? 0,
      circumstancePenalty: worstPenalty.circumstance?.value ?? 0,
      untyped: untypedTotal
    }
  };
}

/**
 * PF2e 4 Degrees of Success resolver (exact Player Core p.404 phased order):
 * 1. Numerical comparison against DC +/- 10
 * 2. Natural 20 (+1 step) / Natural 1 (-1 step)
 * 3. Specific degree adjustments (e.g. Evasion success->critSuccess, Incapacitation +1 save / -1 attack)
 */
export function resolveDegreeOfSuccess(
  d20,
  total,
  dc,
  { degreeAdjustments = [], incapacitationDelta = 0 } = {}
) {
  let degree;
  if (total >= dc + 10) degree = DEGREE.CRIT_SUCCESS;
  else if (total >= dc) degree = DEGREE.SUCCESS;
  else if (total <= dc - 10) degree = DEGREE.CRIT_FAIL;
  else degree = DEGREE.FAIL;

  if (d20 === 20) degree = Math.min(DEGREE.CRIT_SUCCESS, degree + 1);
  else if (d20 === 1) degree = Math.max(DEGREE.CRIT_FAIL, degree - 1);

  if (Array.isArray(degreeAdjustments) && degreeAdjustments.length > 0) {
    for (const adj of degreeAdjustments) {
      if (!adj) continue;
      if (adj.from === "all" || adj.from === undefined || adj.from === degree) {
        degree = Math.max(DEGREE.CRIT_FAIL, Math.min(DEGREE.CRIT_SUCCESS, degree + Math.trunc(adj.delta || 0)));
      }
    }
  }

  if (incapacitationDelta !== 0) {
    degree = Math.max(
      DEGREE.CRIT_FAIL,
      Math.min(DEGREE.CRIT_SUCCESS, degree + Math.trunc(incapacitationDelta))
    );
  }

  return degree;
}

/**
 * PF2e Flat Check resolver (Player Core p.402):
 * - Never includes modifiers, bonuses, or penalties.
 * - DC <= 1 automatically succeeds without rolling.
 * - DC >= 21 automatically fails without rolling (a natural 20 cannot pass DC 21+).
 */
export function resolveFlatCheck(dc, rng = Math.random) {
  const targetDc = Math.trunc(Number(dc) || 0);
  if (targetDc <= 1) {
    return {
      d20: null,
      dc: targetDc,
      degree: DEGREE.SUCCESS,
      passed: true,
      autoOutcome: "auto-success"
    };
  }
  if (targetDc >= 21) {
    return {
      d20: null,
      dc: targetDc,
      degree: DEGREE.FAIL,
      passed: false,
      autoOutcome: "auto-fail"
    };
  }
  const d20 = rollDie(20, rng);
  const degree = resolveDegreeOfSuccess(d20, d20, targetDc);
  return {
    d20,
    dc: targetDc,
    degree,
    passed: degree >= DEGREE.SUCCESS,
    autoOutcome: null
  };
}

/**
 * Roll a PF2e d20 check with typed modifier ledger, Fortune/Misfortune cancellation, optional reroll,
 * and post-natural degree adjustments.
 */
export function rollCheck(
  modifier,
  dc,
  rng = Math.random,
  {
    fortune = false,
    misfortune = false,
    modifiers = null,
    degreeAdjustments = [],
    incapacitationDelta = 0,
    rerollOnAtMost = null
  } = {}
) {
  const ledger = Array.isArray(modifiers) ? stackTypedModifiers(modifiers) : null;
  const effModifier = Math.trunc(Number(modifier) || 0) + (ledger ? ledger.total : 0);

  const rolls = [];
  let d20 = rollDie(20, rng);
  rolls.push(d20);

  // Fortune and misfortune cancel each other out cleanly with no extra roll
  if (fortune && !misfortune) {
    const d2 = rollDie(20, rng);
    rolls.push(d2);
    d20 = Math.max(d20, d2);
  } else if (misfortune && !fortune) {
    const d2 = rollDie(20, rng);
    rolls.push(d2);
    d20 = Math.min(d20, d2);
  }

  let total = d20 + effModifier;
  let degree = resolveDegreeOfSuccess(d20, total, dc, { degreeAdjustments, incapacitationDelta });
  let rerolled = false;

  // Optional fortune reroll (e.g. Hero Point): only if no misfortune and no prior fortune roll
  if (rerollOnAtMost !== null && !fortune && !misfortune && degree <= rerollOnAtMost) {
    const secondDie = rollDie(20, rng);
    rolls.push(secondDie);
    d20 = secondDie;
    total = d20 + effModifier;
    degree = resolveDegreeOfSuccess(d20, total, dc, { degreeAdjustments, incapacitationDelta });
    rerolled = true;
  }

  return {
    d20,
    rolls,
    rerolled,
    modifier: effModifier,
    ledger,
    total,
    dc,
    degree
  };
}

/**
 * Compute exact [pCritFail, pFail, pSuccess, pCritSuccess] probabilities.
 * Enumerates 20 faces for normal checks (or cancelled fortune+misfortune) and all 400 ordered pairs
 * `(d1, d2)` for Fortune or Misfortune.
 */
export function computeDegreeProbabilities(
  modifier,
  dc,
  { fortune = false, misfortune = false, degreeAdjustments = [], incapacitationDelta = 0 } = {}
) {
  const counts = [0, 0, 0, 0];
  const opts = { degreeAdjustments, incapacitationDelta };

  if (fortune && !misfortune) {
    for (let d1 = 1; d1 <= 20; d1++) {
      for (let d2 = 1; d2 <= 20; d2++) {
        const d20 = Math.max(d1, d2);
        counts[resolveDegreeOfSuccess(d20, d20 + modifier, dc, opts)]++;
      }
    }
    return counts.map((c) => c / 400);
  }

  if (misfortune && !fortune) {
    for (let d1 = 1; d1 <= 20; d1++) {
      for (let d2 = 1; d2 <= 20; d2++) {
        const d20 = Math.min(d1, d2);
        counts[resolveDegreeOfSuccess(d20, d20 + modifier, dc, opts)]++;
      }
    }
    return counts.map((c) => c / 400);
  }

  for (let d20 = 1; d20 <= 20; d20++) {
    counts[resolveDegreeOfSuccess(d20, d20 + modifier, dc, opts)]++;
  }
  return counts.map((c) => c / 20);
}

function normTag(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Check whether an actor's IWR includes a specific immunity (e.g. "critical-hits", "precision", "mental", "fire").
 */
export function hasImmunity(iwr, type, { traits = [], material = null, isMagical = false } = {}) {
  const immunities = iwr?.immunities;
  if (!Array.isArray(immunities) || immunities.length === 0) return false;
  const target = normTag(type);
  const tagSet = new Set([
    target,
    ...(traits ?? []).map(normTag),
    normTag(material),
    isMagical ? "magical" : "non-magical"
  ].filter(Boolean));

  for (const imm of immunities) {
    const immType = normTag(imm?.type ?? imm);
    if (!immType) continue;
    const matches =
      immType === target ||
      immType === "all-damage" ||
      (immType === "physical" && PHYSICAL_TYPES.has(target)) ||
      (immType === "energy" && ENERGY_TYPES.has(target));
    if (!matches) continue;
    const exceptions = (imm?.exceptions ?? []).map(normTag).filter(Boolean);
    if (exceptions.some((ex) => tagSet.has(ex))) continue;
    return true;
  }
  return false;
}

function buildInstanceTagSet(inst) {
  const dmgType = normTag(inst.type || "untyped");
  const category = normTag(inst.category);
  const material = normTag(inst.material);
  const traits = new Set((inst.traits ?? []).map(normTag).filter(Boolean));
  if (dmgType) traits.add(dmgType);
  if (category) traits.add(category);
  if (material) traits.add(material);
  if (inst.isMagical) traits.add("magical");
  else traits.add("non-magical");
  if (inst.isArea) traits.add("area-damage");
  if (inst.isSplash || category === "splash") traits.add("splash-damage");
  if (inst.isSpell) {
    traits.add("spells");
    traits.add("spell");
  }
  if (inst.isCritical) traits.add("critical-hits");
  return { dmgType, category, material, traits };
}

function iwrEntryMatches(entry, inst) {
  const entryType = normTag(entry?.type ?? entry);
  if (!entryType) return false;

  const { dmgType, category, material, traits } = buildInstanceTagSet(inst);
  const exceptions = (entry?.exceptions ?? []).map(normTag).filter(Boolean);
  for (const ex of exceptions) {
    if (traits.has(ex)) return false;
  }

  if (entryType === "all-damage" || entryType === "all") return true;
  if (entryType === dmgType) return true;
  if (entryType === category && category) return true;
  if (entryType === "physical" && PHYSICAL_TYPES.has(dmgType)) return true;
  if (entryType === "energy" && ENERGY_TYPES.has(dmgType)) return true;
  if (entryType === "area-damage" && (inst.isArea || traits.has("area-damage"))) return true;
  if (entryType === "splash-damage" && (inst.isSplash || category === "splash")) return true;
  if ((entryType === "spells" || entryType === "spell") && (inst.isSpell || traits.has("spells") || traits.has("spell"))) return true;
  if (entryType === "critical-hits" && inst.isCritical) return true;
  if (entryType === "non-magical" && !inst.isMagical) return true;
  if (entryType === "magical" && Boolean(inst.isMagical)) return true;
  if (entryType === material && material) return true;
  if (traits.has(entryType)) return true;

  return false;
}

function effectiveResistanceValue(res, inst) {
  let val = Math.max(0, Number(res?.value) || 0);
  const doubleVs = (res?.doubleVs ?? []).map(normTag).filter(Boolean);
  if (doubleVs.length > 0) {
    const { traits } = buildInstanceTagSet(inst);
    if (doubleVs.some((d) => traits.has(d))) val *= 2;
  }
  return val;
}

/**
 * Strip component-level immunities (e.g. `precision` or `splash` or `nonlethal`) and merge same-type
 * instant damage components into unified typed buckets per PF2e Strike/Spell damage rules.
 */
export function mergeDamageInstances(instances, iwr = null, { isSpell = false, isCritical = false } = {}) {
  const safeInstances = Array.isArray(instances) ? instances : [];
  const immunities = Array.isArray(iwr?.immunities) ? iwr.immunities : [];

  let rawTotal = 0;
  let prevented = 0;
  let immuneCount = 0;
  const bucketByKey = new Map();

  for (const rawInst of safeInstances) {
    const amt = Math.max(0, Number(rawInst?.amount) || 0);
    rawTotal += amt;
    if (amt <= 0) continue;

    const inst = {
      ...rawInst,
      amount: amt,
      type: normTag(rawInst?.type || "untyped"),
      category: rawInst?.category ? normTag(rawInst.category) : null,
      material: rawInst?.material ? normTag(rawInst.material) : null,
      isMagical: Boolean(rawInst?.isMagical),
      isArea: Boolean(rawInst?.isArea),
      isSplash: Boolean(rawInst?.isSplash || rawInst?.category === "splash"),
      isSpell: Boolean(rawInst?.isSpell || isSpell),
      isCritical: Boolean(rawInst?.isCritical || isCritical),
      traits: Array.isArray(rawInst?.traits) ? [...rawInst.traits] : []
    };

    // Check component immunity BEFORE merging (so precision immunity strips Sneak Attack without stripping sword slashing)
    let componentImmune = false;
    for (const rawImm of immunities) {
      const imm = typeof rawImm === "string" ? { type: rawImm, exceptions: [] } : rawImm;
      if (iwrEntryMatches(imm, inst)) {
        componentImmune = true;
        break;
      }
    }

    if (componentImmune) {
      prevented += amt;
      immuneCount += 1;
      continue;
    }

    // Persistent damage and splash stay separate from main combined strike damage
    const mergeGroup =
      inst.category === "persistent"
        ? `persistent:${inst.type}`
        : inst.isSplash
          ? `splash:${inst.type}`
          : `instant:${inst.type}`;

    const existing = bucketByKey.get(mergeGroup);
    if (existing) {
      existing.amount += amt;
      if (inst.material && !existing.material) existing.material = inst.material;
      existing.isMagical = existing.isMagical || inst.isMagical;
      existing.isArea = existing.isArea || inst.isArea;
      existing.isSpell = existing.isSpell || inst.isSpell;
      existing.isCritical = existing.isCritical || inst.isCritical;
      const mergedTraits = new Set([...existing.traits, ...inst.traits]);
      if (inst.category) mergedTraits.add(inst.category);
      existing.traits = [...mergedTraits];
    } else {
      const initTraits = new Set(inst.traits);
      if (inst.category) initTraits.add(inst.category);
      bucketByKey.set(mergeGroup, {
        ...inst,
        category: inst.category === "precision" ? null : inst.category,
        traits: [...initTraits]
      });
    }
  }

  return {
    buckets: [...bucketByKey.values()],
    rawTotal,
    prevented,
    immuneCount
  };
}

/**
 * Apply Pathfinder 2e Immunities, Weaknesses, and Resistances (IWR) across typed damage instances.
 *
 * Modes:
 * - `"remaster"` (Default — Player Core p.408 + Fall 2024 Errata):
 *   1. Component immunities strip immune sub-parts (e.g. `precision`), then same-type instant damage merges.
 *   2. Each distinct matching weakness on the defender triggers ONCE across the effect.
 *   3. Specific damage-type resistances apply to their matching bucket; broad category resistances
 *      (`all-damage`, `physical`, `energy`, `spells`) apply ONCE to the single eligible damage type chosen
 *      to maximize prevented damage.
 * - `"pf2e-per-instance"` (Classic per-instance compatibility mode):
 *   1. Same-type instant components still merge after stripping immune sub-parts.
 *   2. Each damage-type bucket takes only its single highest matching weakness (roll-wide weaknesses like `holy` apply at most once).
 *   3. Every bucket independently takes its highest matching specific or category resistance (`all-damage` applies per damage type).
 */
export function applyIWR(
  instances,
  iwr = null,
  { mode = "remaster", isSpell = false, isCritical = false } = {}
) {
  const merged = mergeDamageInstances(instances, iwr, { isSpell, isCritical });
  const buckets = merged.buckets;
  let prevented = merged.prevented;
  let bonusWeakness = 0;
  const immuneCount = merged.immuneCount;

  if (buckets.length === 0) {
    return { total: 0, rawTotal: merged.rawTotal, prevented, bonusWeakness: 0, immuneCount };
  }

  const weaknesses = Array.isArray(iwr?.weaknesses) ? iwr.weaknesses : [];
  const resistances = Array.isArray(iwr?.resistances) ? iwr.resistances : [];

  const afterWeakAmounts = buckets.map((b) => b.amount);

  if (mode === "pf2e-per-instance") {
    const usedRollWideWeaknesses = new Set();
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      let maxWeak = 0;
      let chosenRollWideKey = null;
      for (let wIdx = 0; wIdx < weaknesses.length; wIdx++) {
        const wk = weaknesses[wIdx];
        const wType = normTag(wk?.type);
        const isRollWide = Boolean(wk?.applyOnce) || ROLL_WIDE_WEAKNESS_TYPES.has(wType);
        if (isRollWide && usedRollWideWeaknesses.has(wIdx)) continue;
        if (iwrEntryMatches(wk, b)) {
          const val = Math.max(0, Number(wk?.value) || 0);
          if (val > maxWeak) {
            maxWeak = val;
            chosenRollWideKey = isRollWide ? wIdx : null;
          }
        }
      }
      if (chosenRollWideKey !== null) usedRollWideWeaknesses.add(chosenRollWideKey);
      afterWeakAmounts[i] += maxWeak;
      bonusWeakness += maxWeak;
    }

    let total = 0;
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i];
      let maxRes = 0;
      for (const res of resistances) {
        if (iwrEntryMatches(res, b)) {
          maxRes = Math.max(maxRes, effectiveResistanceValue(res, b));
        }
      }
      const finalAmt = Math.max(0, afterWeakAmounts[i] - maxRes);
      prevented += Math.min(afterWeakAmounts[i], maxRes);
      total += finalAmt;
    }

    return { total, rawTotal: merged.rawTotal, prevented, bonusWeakness, immuneCount };
  }

  // Default: Remaster (Player Core p.408 + Fall 2024 Official Errata)
  // Step 2: Each distinct applicable weakness activates ONCE across the effect
  const seenWeaknessTypes = new Set();
  for (const wk of weaknesses) {
    const wType = normTag(wk?.type);
    const val = Math.max(0, Number(wk?.value) || 0);
    if (!wType || val <= 0 || seenWeaknessTypes.has(wType)) continue;
    const matchIdx = buckets.findIndex((b) => iwrEntryMatches(wk, b));
    if (matchIdx !== -1) {
      seenWeaknessTypes.add(wType);
      afterWeakAmounts[matchIdx] += val;
      bonusWeakness += val;
    }
  }

  // Step 3A: Specific damage-type resistances apply to their matching damage-type bucket
  const appliedRes = new Array(buckets.length).fill(0);
  const categoryResistances = [];

  for (const res of resistances) {
    const rType = normTag(res?.type);
    if (!rType) continue;
    if (CATEGORY_RESISTANCE_TYPES.has(rType)) {
      categoryResistances.push(res);
    } else {
      for (let i = 0; i < buckets.length; i++) {
        if (iwrEntryMatches(res, buckets[i])) {
          appliedRes[i] = Math.max(appliedRes[i], effectiveResistanceValue(res, buckets[i]));
        }
      }
    }
  }

  // Step 3B: Category resistances (all-damage, physical, energy, spells) apply ONCE to the single
  // eligible damage type that maximizes prevented damage (Player Core Errata defender choice)
  const sortedCatRes = [...categoryResistances].sort(
    (a, b) => (Number(b?.value) || 0) - (Number(a?.value) || 0)
  );
  for (const catRes of sortedCatRes) {
    let bestBucketIdx = -1;
    let bestMarginalSaved = 0;
    for (let i = 0; i < buckets.length; i++) {
      if (!iwrEntryMatches(catRes, buckets[i])) continue;
      const val = effectiveResistanceValue(catRes, buckets[i]);
      const currentSaved = Math.min(afterWeakAmounts[i], appliedRes[i]);
      const candidateSaved = Math.min(afterWeakAmounts[i], Math.max(appliedRes[i], val));
      const marginal = candidateSaved - currentSaved;
      if (marginal > bestMarginalSaved) {
        bestMarginalSaved = marginal;
        bestBucketIdx = i;
      }
    }
    if (bestBucketIdx !== -1) {
      appliedRes[bestBucketIdx] = Math.max(
        appliedRes[bestBucketIdx],
        effectiveResistanceValue(catRes, buckets[bestBucketIdx])
      );
    }
  }

  let total = 0;
  for (let i = 0; i < buckets.length; i++) {
    const finalAmt = Math.max(0, afterWeakAmounts[i] - appliedRes[i]);
    prevented += Math.min(afterWeakAmounts[i], appliedRes[i]);
    total += finalAmt;
  }

  return { total, rawTotal: merged.rawTotal, prevented, bonusWeakness, immuneCount };
}

/**
 * Compute exact nonlinear expected post-IWR damage for a set of formula damage instances.
 * Unlike `applyIWR(E[damage])`, uses discrete convolution distributions so `1d6` vs `resistance 3`
 * yields exact `1.0` instead of `0.5`.
 */
export function expectedMitigatedDamage(
  formulaInstances,
  iwr = null,
  {
    mode = "remaster",
    double = false,
    critExtrasOnly = false,
    half = false,
    deadlyDie = 0,
    deadlyDiceCount = 1,
    fatalDie = 0,
    minResult = 1,
    isSpell = false,
    isCritical = false
  } = {}
) {
  const safe = Array.isArray(formulaInstances) ? formulaInstances : [];
  if (safe.length === 0) return { expected: 0, approximated: false };

  // Fast exact path when defender has zero IWR entries
  const hasAnyIwr =
    Boolean(iwr) &&
    ((Array.isArray(iwr.immunities) && iwr.immunities.length > 0) ||
      (Array.isArray(iwr.weaknesses) && iwr.weaknesses.length > 0) ||
      (Array.isArray(iwr.resistances) && iwr.resistances.length > 0));

  if (!hasAnyIwr) {
    let sumEv = 0;
    for (let idx = 0; idx < safe.length; idx++) {
      const isPrimary = idx === 0;
      sumEv += expectedDiceValue(safe[idx].formula, {
        double,
        critExtrasOnly,
        half,
        deadlyDie: isPrimary ? deadlyDie : 0,
        deadlyDiceCount: isPrimary ? deadlyDiceCount : 1,
        fatalDie: isPrimary ? fatalDie : 0,
        minResult
      });
    }
    return { expected: sumEv, approximated: false };
  }

  // Build per-component distributions
  const compDists = safe.map((inst, idx) => {
    const isPrimary = idx === 0;
    const dist = computeDiceDistribution(inst.formula, {
      double,
      critExtrasOnly,
      half,
      deadlyDie: isPrimary ? deadlyDie : 0,
      deadlyDiceCount: isPrimary ? deadlyDiceCount : 1,
      fatalDie: isPrimary ? fatalDie : 0,
      minResult
    });
    return { inst, pmf: dist.pmf, approximated: dist.approximated };
  });

  // Fast path: 1 component -> exact evaluation over its PMF
  if (compDists.length === 1) {
    const { inst, pmf, approximated } = compDists[0];
    let expected = 0;
    for (const [amt, p] of pmf) {
      const mitigated = applyIWR([{ ...inst, amount: amt }], iwr, { mode, isSpell, isCritical }).total;
      expected += mitigated * p;
    }
    return { expected, approximated };
  }

  // Group components by merged instant damage type so same-type dice convolve before IWR
  const totalStateCount = compDists.reduce((prod, c) => prod * c.pmf.length, 1);
  if (totalStateCount <= 900) {
    let expected = 0;
    const current = new Array(compDists.length);
    const walk = (depth, probAcc) => {
      if (depth === compDists.length) {
        const total = applyIWR(current, iwr, { mode, isSpell, isCritical }).total;
        expected += total * probAcc;
        return;
      }
      const { inst, pmf } = compDists[depth];
      for (const [amt, p] of pmf) {
        current[depth] = { ...inst, amount: amt };
        walk(depth + 1, probAcc * p);
      }
    };
    walk(0, 1);
    return {
      expected,
      approximated: compDists.some((c) => c.approximated)
    };
  }

  // Multi-bucket fallback (> 900 joint states): compress each component's PMF to 7 quantile points
  const compressed = compDists.map(({ inst, pmf }) => {
    if (pmf.length <= 7) return { inst, pmf };
    const step = Math.ceil(pmf.length / 7);
    const reduced = [];
    for (let i = 0; i < pmf.length; i += step) {
      const slice = pmf.slice(i, i + step);
      const pSum = slice.reduce((a, x) => a + x[1], 0);
      if (pSum > 0) {
        const meanVal = slice.reduce((a, x) => a + x[0] * x[1], 0) / pSum;
        reduced.push([Math.round(meanVal), pSum]);
      }
    }
    return { inst, pmf: reduced };
  }).slice(0, 4);

  let expected = 0;
  const current = new Array(compressed.length);
  const walkCompressed = (depth, probAcc) => {
    if (depth === compressed.length) {
      expected += applyIWR(current, iwr, { mode, isSpell, isCritical }).total * probAcc;
      return;
    }
    const { inst, pmf } = compressed[depth];
    for (const [amt, p] of pmf) {
      current[depth] = { ...inst, amount: amt };
      walkCompressed(depth + 1, probAcc * p);
    }
  };
  walkCompressed(0, 1);

  return { expected, approximated: true };
}

/**
 * Apply PF2e physical Shield Block reaction to incoming post-IWR damage.
 * RAW (Player Core p.262, 276): Shield absorbs up to Hardness; BOTH creature and shield take remaining damage.
 * At `currentHp <= brokenThreshold`, shield becomes Broken (losing AC bonus and future Raise/Block).
 * At `currentHp === 0`, shield is Destroyed.
 */
export function applyShieldBlock(damage, shieldState, { mutate = true } = {}) {
  const amt = Math.max(0, Math.floor(Number(damage) || 0));
  if (
    amt <= 0 ||
    !shieldState ||
    !shieldState.raised ||
    shieldState.broken ||
    shieldState.destroyed ||
    shieldState.currentHp <= 0
  ) {
    return { finalDamage: amt, blocked: 0, shieldDamage: 0, brokenNow: false, destroyedNow: false };
  }

  const hardness = Math.max(0, Number(shieldState.hardness) || 0);
  const blocked = Math.min(amt, hardness);
  const remaining = Math.max(0, amt - hardness);
  const nextHp = Math.max(0, shieldState.currentHp - remaining);
  const brokenThreshold = Number.isFinite(shieldState.brokenThreshold)
    ? shieldState.brokenThreshold
    : Math.floor((shieldState.maxHp || 0) / 2);
  const destroyedNow = nextHp <= 0;
  const brokenNow = destroyedNow || nextHp <= brokenThreshold;

  if (mutate) {
    shieldState.currentHp = nextHp;
    if (brokenNow) {
      shieldState.broken = true;
      shieldState.raised = false;
    }
    if (destroyedNow) {
      shieldState.destroyed = true;
    }
  }

  return {
    finalDamage: remaining,
    blocked,
    shieldDamage: remaining,
    brokenNow,
    destroyedNow
  };
}

/**
 * Apply PF2e `Shield` cantrip Shield Block reaction (Player Core p.360):
 * Hardness = `5 + 5 * floor((rank - 1) / 2)`. Absorbs up to Hardness, terminates spell immediately,
 * deals no self-shield HP damage, and prevents recasting `Shield` for 10 minutes.
 */
export function applyShieldCantripBlock(damage, castRank = 1) {
  const amt = Math.max(0, Math.floor(Number(damage) || 0));
  const rank = Math.max(1, Math.trunc(Number(castRank) || 1));
  const hardness = 5 + 5 * Math.floor((rank - 1) / 2);
  const blocked = Math.min(amt, hardness);
  return {
    finalDamage: Math.max(0, amt - hardness),
    blocked,
    hardness,
    lockedOut: true
  };
}

/**
 * Official PF2e Monster Core Elite / Weak HP delta relative to a creature's normal base level.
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
 * Compute official PF2e Monster Core level shift for Normal -> Elite or Normal -> Weak.
 */
export function getAdjustedLevel(baseLevel, adjustment) {
  const lvl = Math.round(Number(baseLevel) || 0);
  if (adjustment === "elite") {
    if (lvl <= 0) return 1;
    return lvl + 1;
  }
  if (adjustment === "weak") {
    if (lvl === 1) return -1;
    return lvl - 1;
  }
  return lvl;
}

/**
 * Return a cloned CombatantSnapshot with Monster Core Elite / Weak adjustments applied cleanly:
 * - Preserves `canonicalBase` so repeated toggles (`normal -> elite -> weak -> normal`) never drift.
 * - Applies `±2` to AC, saves, perception, initiative, skills, strike attack/damage, and DCs.
 * - Applies `±4` to limited-use offensive abilities and offensive slotted/innate spells (Monster Core p.6–7).
 * - Rejects PC adjustment by default unless `allowPcHypothetical: true` is passed.
 */
export function applyAdjustmentToSnapshot(
  snapshot,
  targetAdjustment = "normal",
  { allowPcHypothetical = false } = {}
) {
  const target =
    targetAdjustment === "elite" || targetAdjustment === "weak" ? targetAdjustment : "normal";

  // PCs do not use NPC Elite/Weak templates unless explicitly requested as a hypothetical override
  if (snapshot.isPC && target !== "normal" && !allowPcHypothetical) {
    const pcCopy = structuredClone(snapshot);
    pcCopy.appliedAdjustment = "normal";
    return pcCopy;
  }

  const hasMatchingCanonical =
    Boolean(snapshot.canonicalBase) &&
    (snapshot.baseAdjustment || "normal") === (snapshot.canonicalBase.baseAdjustment || "normal");

  const cleanCanonical = hasMatchingCanonical
    ? structuredClone(snapshot.canonicalBase)
    : structuredClone({ ...snapshot, canonicalBase: undefined });

  const copy = structuredClone(cleanCanonical);
  copy.canonicalBase = cleanCanonical;

  const current =
    copy.baseAdjustment === "elite" || copy.baseAdjustment === "weak"
      ? copy.baseAdjustment
      : "normal";

  copy.appliedAdjustment = target;
  if (snapshot.isPC && target !== "normal") {
    copy.hypotheticalPcAdjustment = true;
  }
  if (target === current) return copy;

  let normalLevel = Number.isFinite(copy.canonicalNormalLevel) ? copy.canonicalNormalLevel : copy.level;
  if (!Number.isFinite(copy.canonicalNormalLevel)) {
    if (current === "elite") normalLevel = copy.level === 1 ? 0 : copy.level - 1;
    else if (current === "weak") normalLevel = copy.level === -1 ? 1 : copy.level + 1;
  }

  const currentStatSign = current === "elite" ? 1 : current === "weak" ? -1 : 0;
  const targetStatSign = target === "elite" ? 1 : target === "weak" ? -1 : 0;
  const netSign = targetStatSign - currentStatSign;
  const statDelta = netSign * 2;
  const limitedUseDmgDelta = netSign * 4;

  const currentHpDelta = getEliteWeakHpDelta(normalLevel, current);
  const targetHpDelta = getEliteWeakHpDelta(normalLevel, target);
  const hpDelta = targetHpDelta - currentHpDelta;

  copy.level = getAdjustedLevel(normalLevel, target);
  copy.maxHp = Math.max(1, copy.maxHp + hpDelta);
  copy.currentHp = Math.max(1, Math.min(copy.maxHp, (copy.currentHp ?? copy.maxHp) + hpDelta));
  copy.ac = Math.max(1, copy.ac + statDelta);
  copy.perception += statDelta;
  copy.initiativeMod += statDelta;
  if (typeof copy.classDC === "number") copy.classDC += statDelta;

  if (copy.saves) {
    copy.saves.fortitude += statDelta;
    copy.saves.reflex += statDelta;
    copy.saves.will += statDelta;
  }

  if (copy.skills) {
    for (const key of Object.keys(copy.skills)) {
      const sk = copy.skills[key];
      if (typeof sk === "number") {
        copy.skills[key] = sk + statDelta;
      } else if (sk && typeof sk === "object" && typeof sk.mod === "number") {
        sk.mod += statDelta;
      }
    }
  }

  // Repeatable Strikes receive ±2 attack and ±2 damage on primary damage component only
  for (const strike of copy.strikes ?? []) {
    strike.attackMod += statDelta;
    if (Array.isArray(strike.damageInstances) && strike.damageInstances.length > 0) {
      strike.damageInstances[0].formula = addFlatBonusToFormula(
        strike.damageInstances[0].formula,
        statDelta
      );
    }
  }

  for (const entry of copy.spellcasting ?? []) {
    entry.spellAttack += statDelta;
    entry.spellDC += statDelta;
  }

  // Offensive spells: limited-use slotted/focus/daily-innate spells receive ±4 damage; at-will/cantrips receive ±2
  for (const sp of copy.spells ?? []) {
    if (Array.isArray(sp.damageInstances) && sp.damageInstances.length > 0) {
      const isUnlimited = Boolean(sp.isCantrip || sp.isInnateAtWill);
      const spDmgDelta = isUnlimited ? statDelta : limitedUseDmgDelta;
      sp.damageInstances[0].formula = addFlatBonusToFormula(
        sp.damageInstances[0].formula,
        spDmgDelta
      );
    }
  }

  // Monster special abilities: ±2 DC and ±4 damage if limited-use/recharge (else ±2)
  if (Array.isArray(copy.riders?.specialAbilities) && copy.riders.specialAbilities.length > 0) {
    for (const ab of copy.riders.specialAbilities) {
      ab.dc += statDelta;
      if (ab.formula) {
        const isLimited = Boolean(ab.rechargeDice || (ab.usesMax !== null && ab.usesMax !== undefined));
        ab.formula = addFlatBonusToFormula(ab.formula, isLimited ? limitedUseDmgDelta : statDelta);
      }
    }
    copy.riders.breathWeapon = copy.riders.specialAbilities[0];
  } else if (copy.riders?.breathWeapon) {
    copy.riders.breathWeapon.dc += statDelta;
    if (copy.riders.breathWeapon.formula) {
      copy.riders.breathWeapon.formula = addFlatBonusToFormula(
        copy.riders.breathWeapon.formula,
        limitedUseDmgDelta
      );
    }
  }

  return copy;
}

/**
 * Official PF2e GM Core Encounter XP Budget & Threat Severity calculator (Rules ID=2716).
 * - Never invents/extrapolates XP for creatures outside [-4, +4] relative to reference party level;
 *   instead marks `isComplete: false` and reports `belowRangeCount` / `aboveRangeCount`.
 * - Supports user-selected `referencePartyLevel` alongside mixed-party-level detection.
 * - Reports party-size-adjusted difficulty thresholds AND standard 4-PC XP reward (`awardedXp`).
 */
export function calculateEncounterBudget(
  partyLevels,
  enemyLevels,
  { referencePartyLevel = null, isHypothetical = false } = {}
) {
  const pLevels = (partyLevels ?? []).map((n) => Number(n)).filter(Number.isFinite);
  const eLevels = (enemyLevels ?? []).map((n) => Number(n)).filter(Number.isFinite);
  const partySize = pLevels.length;

  const distinctPartyLevels = new Set(pLevels.map((l) => Math.round(l)));
  const hasMixedPartyLevels = distinctPartyLevels.size > 1;
  const computedAvgLevel =
    partySize > 0 ? Math.round(pLevels.reduce((a, b) => a + b, 0) / partySize) : 1;
  const partyAvgLevel =
    referencePartyLevel !== null &&
    referencePartyLevel !== undefined &&
    referencePartyLevel !== "" &&
    Number.isFinite(Number(referencePartyLevel))
      ? Math.round(Number(referencePartyLevel))
      : computedAvgLevel;

  if (partySize === 0 || eLevels.length === 0) {
    return {
      totalXp: 0,
      awardedXp: 0,
      partySize,
      enemyCount: eLevels.length,
      partyAvgLevel,
      computedAvgLevel,
      hasMixedPartyLevels,
      isComplete: true,
      belowRangeCount: 0,
      aboveRangeCount: 0,
      isHypothetical,
      severity: "None",
      severityKey: "none",
      classificationNote: "Requires at least one combatant on each side.",
      thresholds: { trivial: 40, low: 60, moderate: 80, severe: 120, extreme: 160 }
    };
  }

  let totalXp = 0;
  let belowRangeCount = 0;
  let aboveRangeCount = 0;

  for (const eLvl of eLevels) {
    const diff = Math.round(eLvl - partyAvgLevel);
    if (diff < -4) {
      belowRangeCount += 1;
    } else if (diff > 4) {
      aboveRangeCount += 1;
    } else {
      totalXp += PF2E_CREATURE_XP_BY_DELTA[String(diff)] ?? 40;
    }
  }

  const isComplete = belowRangeCount === 0 && aboveRangeCount === 0;
  const sizeDelta = partySize - 4;
  const thresholds = {
    trivial: Math.max(10, 40 + sizeDelta * 10),
    low: Math.max(15, 60 + sizeDelta * 15),
    moderate: Math.max(20, 80 + sizeDelta * 20),
    severe: Math.max(30, 120 + sizeDelta * 30),
    extreme: Math.max(40, 160 + sizeDelta * 40)
  };

  // GM Core p.75: XP awarded per character corresponds to the 4-character equivalent encounter value
  const awardedXp = Math.round((totalXp * 4) / Math.max(1, partySize));

  let severity = "Trivial";
  let severityKey = "trivial";
  if (aboveRangeCount > 0 || totalXp > thresholds.extreme) {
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

  const warnings = [];
  if (hasMixedPartyLevels && (referencePartyLevel === null || referencePartyLevel === "")) {
    warnings.push(
      `Mixed party levels (${[...distinctPartyLevels].sort((a, b) => a - b).join(", ")}); using rounded average Lvl ${partyAvgLevel}.`
    );
  }
  if (belowRangeCount > 0) {
    warnings.push(
      `${belowRangeCount} creature(s) are below Party Lvl - 4 (0 official XP table value; excluded from known subtotal).`
    );
  }
  if (aboveRangeCount > 0) {
    warnings.push(
      `${aboveRangeCount} creature(s) exceed Party Lvl + 4 (off official XP table; budget subtotal is incomplete).`
    );
  }
  if (isHypothetical) {
    warnings.push("Hypothetical non-standard party roster.");
  }

  return {
    totalXp,
    awardedXp,
    partySize,
    enemyCount: eLevels.length,
    partyAvgLevel,
    computedAvgLevel,
    hasMixedPartyLevels,
    isComplete,
    belowRangeCount,
    aboveRangeCount,
    isHypothetical,
    severity,
    severityKey,
    warnings,
    classificationNote: "Lower-threshold band convention (official XP budgets define target points).",
    thresholds
  };
}

/**
 * Compute exact Wilson score 95% confidence interval (in percentage points `[0, 100]`)
 * for binomial proportion `k / n`. Properly handles `k = 0` and `k = n` without zero-width collapse.
 */
export function computeWilsonInterval(successes, totalTrials, z = 1.959963984540054) {
  const n = Math.max(0, Math.trunc(Number(totalTrials) || 0));
  if (n <= 0) return { low: 0, high: 0, margin: 0 };
  const k = Math.max(0, Math.min(n, Math.trunc(Number(successes) || 0)));
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  const low = Number((Math.max(0, center - halfWidth) * 100).toFixed(1));
  const high = Number((Math.min(1, center + halfWidth) * 100).toFixed(1));
  const margin = Number(((high - low) / 2).toFixed(1));
  return { low, high, margin };
}

/**
 * Compute empirical distribution summary (`mean`, `sd`, `min`, `p10`, `p25`, `median`, `p75`, `p90`, `max`).
 */
export function computeQuantiles(values = []) {
  const nums = (values ?? []).map((v) => Number(v)).filter(Number.isFinite);
  if (nums.length === 0) {
    return { mean: 0, sd: 0, min: 0, p10: 0, p25: 0, median: 0, p75: 0, p90: 0, max: 0 };
  }
  const sorted = [...nums].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((a, b) => a + b, 0) / n;
  const variance = sorted.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / n;

  const q = (p) => {
    if (n === 1) return sorted[0];
    const idx = p * (n - 1);
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    const w = idx - lo;
    return sorted[lo] * (1 - w) + sorted[hi] * w;
  };

  return {
    mean: Number(mean.toFixed(2)),
    sd: Number(Math.sqrt(variance).toFixed(2)),
    min: Number(sorted[0].toFixed(2)),
    p10: Number(q(0.1).toFixed(2)),
    p25: Number(q(0.25).toFixed(2)),
    median: Number(q(0.5).toFixed(2)),
    p75: Number(q(0.75).toFixed(2)),
    p90: Number(q(0.9).toFixed(2)),
    max: Number(sorted[n - 1].toFixed(2))
  };
}
