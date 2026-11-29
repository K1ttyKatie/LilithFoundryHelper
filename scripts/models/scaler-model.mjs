/**
 * Pure domain model for PF2e Random NPC Level Scaler (GM Core Creature Building rules).
 */
import { PF2E_SCALE_TABLE } from "../core/constants.mjs";
import { randomInt } from "./folder-utils.mjs";

export function clampNpcLevel(lvl) {
  const n = Number(lvl);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-1, Math.min(24, Math.round(n)));
}

export function scaleDamageFormula(formula, oldLvl, newLvl) {
  if (!formula || typeof formula !== "string") return formula;
  const oldData = PF2E_SCALE_TABLE[String(clampNpcLevel(oldLvl))];
  const newData = PF2E_SCALE_TABLE[String(clampNpcLevel(newLvl))];
  if (!oldData || !newData) return formula;

  const match = formula.match(/^(\d+)d(\d+)(\s*[+-]\s*\d+)?(.*)$/i);
  if (!match) return formula;

  const origDice = parseInt(match[1], 10);
  const dieFaces = parseInt(match[2], 10);
  const origFlat = match[3] ? parseInt(match[3].replace(/\s+/g, ""), 10) : 0;
  const trailing = match[4] || "";

  const newDice = Math.max(1, origDice + (newData.dmgNum - oldData.dmgNum));
  const newFlat = origFlat + (newData.dmgMod - oldData.dmgMod);
  const flatStr = newFlat > 0 ? `+${newFlat}` : newFlat < 0 ? `${newFlat}` : "";
  return `${newDice}d${dieFaces}${flatStr}${trailing}`;
}

export function scaleDescriptionDCs(text, dcDelta) {
  if (!text || typeof text !== "string" || dcDelta === 0) return text;
  let updated = text.replace(/dc:(\d+)/gi, (_, val) => `dc:${Math.max(10, parseInt(val, 10) + dcDelta)}`);
  updated = updated.replace(/\bDC\s+(\d+)/g, (_, val) => `DC ${Math.max(10, parseInt(val, 10) + dcDelta)}`);
  return updated;
}

/**
 * Compute stat deltas and projected Actor update payload for a single NPC.
 */
export function computeNpcScaleProjection(actorSnapshot, newLvl) {
  const src = actorSnapshot.sourceSystem ?? actorSnapshot.system ?? {};
  const oldLvl = clampNpcLevel(src?.details?.level?.value ?? 1);
  const targetLvl = clampNpcLevel(newLvl);
  const oldRef = PF2E_SCALE_TABLE[String(oldLvl)];
  const newRef = PF2E_SCALE_TABLE[String(targetLvl)];

  const deltas = {
    ac: newRef.ac - oldRef.ac,
    save: newRef.save - oldRef.save,
    atk: newRef.atk - oldRef.atk,
    skill: newRef.skill - oldRef.skill,
    dc: newRef.dc - oldRef.dc
  };

  const oldMaxHp = Number(src?.attributes?.hp?.max ?? oldRef.hp);
  const hpRatio = newRef.hp / oldRef.hp;
  const newMaxHp = oldLvl === targetLvl ? oldMaxHp : Math.max(4, Math.round(oldMaxHp * hpRatio));

  const oldAc = Number(src?.attributes?.ac?.value ?? oldRef.ac);
  const newAc = oldAc + deltas.ac;

  const actorUpdate = {
    "system.details.level.value": targetLvl,
    "system.attributes.hp.max": newMaxHp,
    "system.attributes.hp.value": newMaxHp,
    "system.attributes.ac.value": newAc,
    "system.saves.fortitude.value": Number(src?.saves?.fortitude?.value ?? oldRef.save) + deltas.save,
    "system.saves.reflex.value": Number(src?.saves?.reflex?.value ?? oldRef.save) + deltas.save,
    "system.saves.will.value": Number(src?.saves?.will?.value ?? oldRef.save) + deltas.save,
    "system.perception.mod": Number(src?.perception?.mod ?? oldRef.save) + deltas.save
  };

  if (src?.skills && typeof src.skills === "object") {
    for (const [slug, skillData] of Object.entries(src.skills)) {
      if (typeof skillData?.base === "number") {
        actorUpdate[`system.skills.${slug}.base`] = skillData.base + deltas.skill;
      }
    }
  }

  return {
    oldLvl,
    newLvl: targetLvl,
    oldRef,
    newRef,
    deltas,
    oldMaxHp,
    newMaxHp,
    oldAc,
    newAc,
    changed: oldLvl !== targetLvl,
    actorUpdate
  };
}

/**
 * Build embedded Item updates (melee strikes, lore, spellcasting entries, inline description DCs).
 */
export function buildScaledItemUpdates(items, oldLvl, newLvl, deltas) {
  const oldRef = PF2E_SCALE_TABLE[String(clampNpcLevel(oldLvl))];
  const updates = [];

  for (const item of items) {
    const src = item._source?.system ?? item.system ?? {};
    const iUpdate = { _id: item.id };
    let changed = false;

    if (item.type === "melee") {
      const oldBonus = Number(src?.bonus?.value ?? oldRef.atk);
      iUpdate["system.bonus.value"] = oldBonus + deltas.atk;
      changed = true;

      if (src?.damageRolls && typeof src.damageRolls === "object") {
        const cloned = structuredClone(src.damageRolls);
        for (const rollObj of Object.values(cloned)) {
          if (rollObj?.damage) {
            rollObj.damage = scaleDamageFormula(rollObj.damage, oldLvl, newLvl);
          }
        }
        iUpdate["system.damageRolls"] = cloned;
      }
    }

    if (item.type === "lore") {
      const oldMod = Number(src?.mod?.value ?? oldRef.skill);
      iUpdate["system.mod.value"] = oldMod + deltas.skill;
      changed = true;
    }

    if (item.type === "spellcastingEntry") {
      const oldSpellAtk = Number(src?.spelldc?.value ?? oldRef.atk);
      const oldSpellDc = Number(src?.spelldc?.dc ?? oldRef.dc);
      iUpdate["system.spelldc.value"] = oldSpellAtk + deltas.atk;
      iUpdate["system.spelldc.dc"] = oldSpellDc + deltas.dc;
      changed = true;
    }

    const desc = src?.description?.value;
    if (desc) {
      const newDesc = scaleDescriptionDCs(desc, deltas.dc);
      if (newDesc !== desc) {
        iUpdate["system.description.value"] = newDesc;
        changed = true;
      }
    }

    if (changed) updates.push(iUpdate);
  }

  return updates;
}

/**
 * Generate or regenerate an interactive scaling plan, preserving locked rows.
 */
export function buildScalerPlan(actors, config, previousRows = [], rng = Math.random) {
  const prevById = new Map(previousRows.map((r) => [r.actorId, r]));
  const minVal = Math.min(config.minVal, config.maxVal);
  const maxVal = Math.max(config.minVal, config.maxVal);

  return actors.map((actor) => {
    const prev = prevById.get(actor.id);
    const oldLvl = clampNpcLevel(actor.sourceSystem?.details?.level?.value ?? actor.system?.details?.level?.value ?? 1);
    let proposedLvl;

    if (prev?.locked) {
      proposedLvl = clampNpcLevel(prev.newLvl);
    } else {
      const raw = config.mode === "delta" ? oldLvl + randomInt(minVal, maxVal, rng) : randomInt(minVal, maxVal, rng);
      proposedLvl = clampNpcLevel(raw);
    }

    const proj = computeNpcScaleProjection(actor, proposedLvl);
    return {
      actorId: actor.id,
      name: actor.name,
      img: actor.img || "icons/svg/mystery-man.svg",
      adjustment: actor.adjustment || null,
      unlinkedTokenCount: actor.unlinkedTokenCount ?? 0,
      included: prev ? prev.included : true,
      locked: Boolean(prev?.locked),
      oldLvl: proj.oldLvl,
      newLvl: proj.newLvl,
      levelDelta: proj.newLvl - proj.oldLvl,
      oldMaxHp: proj.oldMaxHp,
      newMaxHp: proj.newMaxHp,
      oldAc: proj.oldAc,
      newAc: proj.newAc,
      atkDelta: proj.deltas.atk,
      dcDelta: proj.deltas.dc,
      changed: proj.changed
    };
  });
}

/**
 * Update a single row's target level (manual override or single-row re-roll).
 */
export function updateScalerRowLevel(rows, actorSnapshot, actorId, targetLevel) {
  const proj = computeNpcScaleProjection(actorSnapshot, targetLevel);
  return rows.map((row) => {
    if (row.actorId !== actorId) return row;
    return {
      ...row,
      oldLvl: proj.oldLvl,
      newLvl: proj.newLvl,
      levelDelta: proj.newLvl - proj.oldLvl,
      oldMaxHp: proj.oldMaxHp,
      newMaxHp: proj.newMaxHp,
      oldAc: proj.oldAc,
      newAc: proj.newAc,
      atkDelta: proj.deltas.atk,
      dcDelta: proj.deltas.dc,
      changed: proj.changed
    };
  });
}
