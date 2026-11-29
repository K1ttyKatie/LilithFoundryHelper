/**
 * Pure domain model for Name Cleaner (Actors, Tokens & Journals).
 */

export function escapeRegExp(str) {
  return String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Validate a user-supplied regex pattern before compiling.
 */
export function validateCustomRegex(pattern) {
  if (!pattern) return { ok: true, regex: null };
  try {
    return { ok: true, regex: new RegExp(pattern, "g") };
  } catch (err) {
    return { ok: false, error: err?.message ?? "Invalid regular expression" };
  }
}

/**
 * Clean a single name according to the active rule options.
 */
export function cleanNameWithRules(rawName, rules = {}) {
  const {
    decodeUri = true,
    stripTokenSuffix = true,
    replaceUnderscores = true,
    titleCase = false,
    customPattern = "",
    customReplacement = ""
  } = rules;

  let cleaned = String(rawName ?? "");
  if (decodeUri) {
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      cleaned = cleaned.replace(/%20/g, " ").replace(/%/g, " ");
    }
  }
  if (stripTokenSuffix) {
    cleaned = cleaned.replace(/_token$/i, "").replace(/_token/gi, "");
  }
  if (replaceUnderscores) {
    cleaned = cleaned.replace(/[_%]/g, " ");
  }
  if (customPattern) {
    const compiled = validateCustomRegex(customPattern);
    if (compiled.ok && compiled.regex) {
      cleaned = cleaned.replace(compiled.regex, String(customReplacement ?? ""));
    }
  }
  cleaned = cleaned.replace(/\s+/g, " ").trim();

  if (titleCase && cleaned) {
    cleaned = cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  return cleaned;
}

/**
 * Build interactive rename preview rows for actors, preserving manual per-row overrides.
 */
export function buildNameCleanerPreview(actors, rules = {}, previousRows = []) {
  const prevById = new Map(previousRows.map((r) => [r.actorId, r]));
  const rows = [];

  for (const actor of actors) {
    const oldName = String(actor.name ?? "");
    const computed = cleanNameWithRules(oldName, rules);
    const prev = prevById.get(actor.id);
    const newName = prev?.customEdited ? prev.newName : computed;

    if (newName !== oldName || prev?.customEdited) {
      rows.push({
        actorId: actor.id,
        img: actor.img || "icons/svg/mystery-man.svg",
        oldName,
        newName,
        included: prev ? prev.included : Boolean(newName && newName !== oldName),
        customEdited: Boolean(prev?.customEdited),
        invalid: !newName.trim()
      });
    }
  }
  return rows;
}

/**
 * Build longest-first replacement rules so shorter names never partially clobber longer ones.
 */
export function buildLongestFirstRegexList(rows) {
  const active = rows.filter((r) => r.included && r.newName.trim() && r.newName !== r.oldName);
  return active
    .sort((a, b) => b.oldName.length - a.oldName.length)
    .map((r) => ({
      oldName: r.oldName,
      newName: r.newName.trim(),
      regex: new RegExp(escapeRegExp(r.oldName), "g")
    }));
}

/**
 * Apply all replacement rules in a single non-cascading pass (longest match wins, no double-replacement).
 */
export function applyNonCascadingReplacements(text, regexList) {
  if (!text || !regexList?.length) return text;
  const map = new Map(regexList.map((r) => [r.oldName, r.newName]));
  const combined = new RegExp(regexList.map((r) => escapeRegExp(r.oldName)).join("|"), "g");
  return text.replace(combined, (match) => map.get(match) ?? match);
}

/**
 * HTML-safe text-node replacement using DOMParser (only modifies text nodes, never tag attributes or URLs).
 */
export function replaceTextNodesInHtml(htmlString, regexList) {
  if (!htmlString || !regexList?.length) return htmlString;
  if (typeof DOMParser === "undefined") {
    // Fallback for headless Node tests without DOMParser: only replace outside <...> tags
    return htmlString.replace(/(>|^)([^<]+)/g, (_, prefix, text) => {
      return `${prefix}${applyNonCascadingReplacements(text, regexList)}`;
    });
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(`<body>${htmlString}</body>`, "text/html");
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  let modified = false;

  let node;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue;
    const updated = applyNonCascadingReplacements(text, regexList);
    if (updated !== text) {
      node.nodeValue = updated;
      modified = true;
    }
  }

  return modified ? doc.body.innerHTML : htmlString;
}
