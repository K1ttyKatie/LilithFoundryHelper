/**
 * Controller 9: PF2e Dynamic Shop Generator
 * Interactive stock preview with Re-roll All, Lock/Pin, Re-roll Single Row, Add/Swap, inline Qty & Price edit,
 * custom presets, safe PF2e Merchant conversion, and 1-click Rollback.
 */
import { checkBatchLimit, isAuthorizedGM } from "../../core/authority.mjs";
import { compendiumCache } from "../../core/compendium-cache.mjs";
import { OUTCOME_STATUS, PHYSICAL_ITEM_TYPES } from "../../core/constants.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getAllShopPresets } from "../../core/settings.mjs";
import {
  buildShopStockPlan,
  copperToPriceObject,
  createShopStockRow,
  filterShopCandidates,
  formatCopperPrice,
  rerollSingleShopRow,
  summarizeShopPlan
} from "../../models/shop-model.mjs";

export class ShopController {
  constructor() {
    this.id = "shop";
    this.stage = "configure"; // configure | preview | done
    this.presetId = "general";
    this.minLevel = 0;
    this.maxLevel = 4;
    this.itemCount = 20;
    this.markupPercent = 15;
    this.rarities = { common: true, uncommon: false, rare: false, unique: false };
    this.clearInventory = true;
    this.randomQuantities = true;
    this.convertToMerchant = true;

    this.candidates = [];
    this.rows = [];
    this.addSearch = "";
    this.outcomes = [];
    this.statusMessage = "";
    this.isBusy = false;
  }

  _getSelectedToken() {
    return canvas.tokens?.controlled?.[0] ?? null;
  }

  _getAllowedRaritiesSet() {
    return new Set(Object.entries(this.rarities).filter(([, on]) => on).map(([k]) => k));
  }

  /**
   * Inject a freshly generated custom item (such as a Spellbook) as a locked stock row in the shop preview.
   */
  addCustomStockItem(itemData, finalCp) {
    const safeCp = Math.max(1, Math.round(Number(finalCp) || 100));
    const syntheticId = `custom-item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const row = {
      uuid: syntheticId,
      name: itemData.name,
      img: itemData.img || "icons/svg/item-bag.svg",
      type: itemData.type || "equipment",
      level: Number(itemData.system?.level?.value ?? 0),
      rarity: itemData.system?.traits?.rarity || "common",
      baseCp: safeCp,
      finalCp: safeCp,
      pricePer: 1,
      quantity: 1,
      locked: true,
      included: true,
      isCustom: true,
      customItemData: itemData,
      basePriceLabel: formatCopperPrice(safeCp),
      finalPriceLabel: formatCopperPrice(safeCp)
    };
    this.rows = [...this.rows, row];
    this.stage = "preview";
    this.statusMessage = `Added "${row.name}" (${row.finalPriceLabel}) to shop stock preview as a pinned item.`;
    return row;
  }

  getContext() {
    const token = this._getSelectedToken();
    const actor = token?.actor ?? null;
    const presets = getAllShopPresets();
    const summary = summarizeShopPlan(this.rows);

    const existingUuids = new Set(this.rows.map((r) => r.uuid));
    const addQuery = this.addSearch.trim().toLowerCase();
    const addMatches = addQuery.length >= 2
      ? this.candidates
          .filter((c) => !existingUuids.has(c.uuid) && c.name.toLowerCase().includes(addQuery))
          .slice(0, 8)
      : [];

    return {
      stage: this.stage,
      isConfigure: this.stage === "configure",
      isPreview: this.stage === "preview",
      isDone: this.stage === "done",
      hasToken: Boolean(token && actor),
      tokenName: token?.name ?? "",
      actorType: actor?.type ?? "",
      isAlreadyLoot: actor?.type === "loot",
      presets: presets.map((p) => ({ ...p, selected: p.id === this.presetId })),
      minLevel: this.minLevel,
      maxLevel: this.maxLevel,
      itemCount: this.itemCount,
      markupPercent: this.markupPercent,
      rarities: this.rarities,
      clearInventory: this.clearInventory,
      randomQuantities: this.randomQuantities,
      convertToMerchant: this.convertToMerchant,
      candidateCount: this.candidates.length,
      rows: this.rows,
      summary,
      addSearch: this.addSearch,
      addMatches,
      outcomes: this.outcomes,
      statusMessage: this.statusMessage,
      isBusy: this.isBusy
    };
  }

  handleChange(event, target, app) {
    const field = target.dataset.field;
    if (!field) return;

    if (field === "presetId") this.presetId = target.value;
    else if (field === "minLevel") this.minLevel = Number(target.value || 0);
    else if (field === "maxLevel") this.maxLevel = Number(target.value || 0);
    else if (field === "itemCount") this.itemCount = Math.max(1, Math.floor(Number(target.value) || 15));
    else if (field === "markupPercent") this.markupPercent = Number(target.value || 0);
    else if (field.startsWith("rarity.")) {
      this.rarities[field.slice(7)] = target.checked;
    } else if (field === "clearInventory") this.clearInventory = target.checked;
    else if (field === "randomQuantities") this.randomQuantities = target.checked;
    else if (field === "convertToMerchant") this.convertToMerchant = target.checked;
    else if (field === "addSearch") {
      this.addSearch = target.value;
      app.renderWorkspace();
    } else if (field === "rowIncluded") {
      const uuid = target.dataset.uuid;
      this.rows = this.rows.map((r) => (r.uuid === uuid ? { ...r, included: target.checked } : r));
      app.renderWorkspace();
    } else if (field === "rowQty") {
      const uuid = target.dataset.uuid;
      const qty = Math.max(1, Math.floor(Number(target.value) || 1));
      this.rows = this.rows.map((r) => (r.uuid === uuid ? { ...r, quantity: qty } : r));
      app.renderWorkspace();
    } else if (field === "rowFinalCp") {
      const uuid = target.dataset.uuid;
      const cp = Math.max(1, Math.round(Number(target.value) || 1));
      this.rows = this.rows.map((r) =>
        r.uuid === uuid ? { ...r, finalCp: cp, finalPriceLabel: formatCopperPrice(cp) } : r
      );
      app.renderWorkspace();
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "generatePreview":
        return this._generatePreview(false, app);
      case "rerollAll":
        return this._generatePreview(true, app);
      case "toggleLock": {
        const uuid = target.dataset.uuid;
        this.rows = this.rows.map((r) => (r.uuid === uuid ? { ...r, locked: !r.locked } : r));
        return app.renderWorkspace();
      }
      case "rerollSingle": {
        const uuid = target.dataset.uuid;
        this.rows = rerollSingleShopRow(this.rows, uuid, this.candidates, {
          markupPercent: this.markupPercent,
          randomQuantities: this.randomQuantities
        });
        return app.renderWorkspace();
      }
      case "removeRow": {
        const uuid = target.dataset.uuid;
        this.rows = this.rows.filter((r) => r.uuid !== uuid);
        return app.renderWorkspace();
      }
      case "addCandidate": {
        const uuid = target.dataset.uuid;
        const entry = this.candidates.find((c) => c.uuid === uuid);
        if (entry && !this.rows.some((r) => r.uuid === uuid)) {
          const row = createShopStockRow(entry, {
            markupPercent: this.markupPercent,
            randomQuantities: this.randomQuantities
          });
          row.locked = true;
          this.rows = [...this.rows, row];
          this.addSearch = "";
        }
        return app.renderWorkspace();
      }
      case "backToConfigure":
        this.stage = "configure";
        return app.renderWorkspace();
      case "applyShop":
        return this._applyShop(app);
      case "openSpellbookGenerator":
        return app.selectTool("spellbook");
      case "resetShop":
        this.stage = "configure";
        this.rows = [];
        this.outcomes = [];
        this.statusMessage = "";
        return app.renderWorkspace();
    }
  }

  async _generatePreview(preserveLocks, app) {
    const token = this._getSelectedToken();
    if (!token || !token.actor) {
      ui.notifications.warn("Select a valid merchant token on the canvas first.");
      return;
    }
    const allowedRarities = this._getAllowedRaritiesSet();
    if (allowedRarities.size === 0) {
      ui.notifications.warn("Select at least one allowed rarity.");
      return;
    }

    const preset = getAllShopPresets().find((p) => p.id === this.presetId);
    if (!preset) return;

    this.isBusy = true;
    this.statusMessage = `Scanning PF2e equipment compendiums for ${preset.label}...`;
    await app.renderWorkspace();

    try {
      const allItems = await compendiumCache.getShopItems();
      this.candidates = filterShopCandidates(allItems, preset, {
        minLevel: this.minLevel,
        maxLevel: this.maxLevel,
        allowedRarities
      });

      if (this.candidates.length === 0) {
        ui.notifications.warn("No matching items found for those shop filters and level range.");
        this.statusMessage = "No items matched your filters.";
        return;
      }

      this.rows = buildShopStockPlan(
        this.candidates,
        {
          itemCount: this.itemCount,
          markupPercent: this.markupPercent,
          randomQuantities: this.randomQuantities
        },
        preserveLocks ? this.rows : []
      );
      this.stage = "preview";
      this.statusMessage = `Generated ${this.rows.length} item(s) from ${this.candidates.length} candidates. Lock, re-roll, or edit before stocking.`;
    } catch (err) {
      logger.error("Shop preview generation failed", err);
      ui.notifications.error("Failed scanning item compendiums.");
    } finally {
      this.isBusy = false;
      await app.renderWorkspace();
    }
  }

  async _applyShop(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const token = this._getSelectedToken();
    if (!token || !token.actor) {
      ui.notifications.warn("Select the merchant token on the canvas first.");
      return;
    }

    const activeRows = this.rows.filter((r) => r.included);
    const limitCheck = checkBatchLimit(activeRows.length);
    if (!limitCheck.ok) {
      ui.notifications.warn("Include at least one item to stock.");
      return;
    }

    this.isBusy = true;
    await app.renderWorkspace();

    try {
      let actor = token.actor;
      const rollbackOps = [];

      if (this.convertToMerchant) {
        if (actor.type === "loot") {
          rollbackOps.push({
            kind: "restoreFullActorSnapshot",
            actorUuid: actor.uuid,
            snapshot: actor.toObject(),
            label: `Restore loot actor "${actor.name}"`
          });
          await actor.update({
            "system.lootSheetType": "Merchant",
            "ownership.default": CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER
          });
        } else {
          const prevActorId = token.document.actorId;
          const prevActorLink = token.document.actorLink;
          const baseActor = game.actors.get(prevActorId);
          const merchantActor = await Actor.create({
            name: token.name || actor.name,
            type: "loot",
            img: actor.img,
            folder: baseActor?.folder?.id ?? null,
            ownership: { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER },
            system: { lootSheetType: "Merchant" },
            prototypeToken: {
              name: token.name || actor.name,
              texture: foundry.utils.deepClone(token.document.texture),
              actorLink: true
            }
          });
          await token.document.update({ actorId: merchantActor.id, actorLink: true });
          rollbackOps.push({
            kind: "deleteActors",
            ids: [merchantActor.id],
            label: `Delete created Merchant actor "${merchantActor.name}"`
          });
          rollbackOps.push({
            kind: "restoreSceneTokens",
            sceneId: canvas.scene.id,
            updates: [{ _id: token.id, actorId: prevActorId, actorLink: prevActorLink }],
            label: `Relink token "${token.name}" back to original actor`
          });
          actor = merchantActor;
        }
      } else {
        rollbackOps.push({
          kind: "restoreFullActorSnapshot",
          actorUuid: actor.uuid,
          snapshot: actor.toObject(),
          label: `Restore inventory of "${actor.name}"`
        });
      }

      if (this.clearInventory) {
        const idsToDelete = actor.items.filter((i) => PHYSICAL_ITEM_TYPES.includes(i.type)).map((i) => i.id);
        if (idsToDelete.length) await actor.deleteEmbeddedDocuments("Item", idsToDelete);
      }

      const fetched = await Promise.all(
        activeRows.map((r) => (r.customItemData ? Promise.resolve(null) : foundry.utils.fromUuid(r.uuid).catch(() => null)))
      );
      const itemsToCreate = [];
      const outcomes = [];

      for (let i = 0; i < activeRows.length; i++) {
        const row = activeRows[i];
        let itemData = null;
        if (row.customItemData) {
          itemData = foundry.utils.deepClone(row.customItemData);
        } else {
          const doc = fetched[i];
          if (!doc) {
            outcomes.push({ label: row.name, status: OUTCOME_STATUS.STALE, detail: "Compendium item not found" });
            continue;
          }
          itemData = doc.toObject();
        }
        delete itemData._id;
        foundry.utils.setProperty(itemData, "system.price.value", copperToPriceObject(row.finalCp));
        foundry.utils.setProperty(itemData, "system.quantity", row.quantity);
        itemsToCreate.push(itemData);
        outcomes.push({
          label: row.name,
          status: OUTCOME_STATUS.APPLIED,
          detail: `x${row.quantity} @ ${row.finalPriceLabel}`
        });
      }

      if (itemsToCreate.length > 0) {
        await actor.createEmbeddedDocuments("Item", itemsToCreate);
      }

      this.outcomes = outcomes;
      this.statusMessage = `Stocked "${token.name}" with ${itemsToCreate.length} item(s).`;
      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: "PF2e Dynamic Shop Generator",
        summary: this.statusMessage,
        operations: rollbackOps
      });

      this.stage = "done";
      ui.notifications.info(this.statusMessage);
    } catch (err) {
      logger.error("Shop generation apply failed", err);
      ui.notifications.error("Failed stocking merchant (see console).");
    } finally {
      this.isBusy = false;
      await app.renderAll();
    }
  }
}
