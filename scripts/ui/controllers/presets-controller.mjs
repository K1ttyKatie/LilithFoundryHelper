/**
 * Controller 12: Persistent Custom Presets Manager (Shop Specializations & Name Cleaner Rules)
 */
import { isAuthorizedGM } from "../../core/authority.mjs";
import { PHYSICAL_ITEM_TYPES } from "../../core/constants.mjs";
import {
  deleteCustomNamePreset,
  deleteCustomShopPreset,
  getAllNamePresets,
  getAllShopPresets,
  saveCustomNamePreset,
  saveCustomShopPreset
} from "../../core/settings.mjs";
import { validateCustomRegex } from "../../models/name-cleaner-model.mjs";

export class PresetsController {
  constructor() {
    this.id = "presets";
    this.shopDraft = {
      label: "",
      types: new Set(["equipment", "consumable"]),
      requireTraitsText: "",
      excludeTraitsText: ""
    };
    this.nameDraft = {
      label: "",
      decodeUri: true,
      stripTokenSuffix: true,
      replaceUnderscores: true,
      titleCase: false,
      customPattern: "",
      customReplacement: ""
    };
    this.statusMessage = "";
  }

  getContext() {
    return {
      shopPresets: getAllShopPresets(),
      namePresets: getAllNamePresets(),
      itemTypes: PHYSICAL_ITEM_TYPES.map((t) => ({
        key: t,
        checked: this.shopDraft.types.has(t)
      })),
      shopDraft: this.shopDraft,
      nameDraft: this.nameDraft,
      statusMessage: this.statusMessage
    };
  }

  handleChange(event, target) {
    const field = target.dataset.field;
    if (!field) return;

    if (field === "shop.label") this.shopDraft.label = target.value;
    else if (field === "shop.requireTraitsText") this.shopDraft.requireTraitsText = target.value;
    else if (field === "shop.excludeTraitsText") this.shopDraft.excludeTraitsText = target.value;
    else if (field === "shop.type") {
      if (target.checked) this.shopDraft.types.add(target.value);
      else this.shopDraft.types.delete(target.value);
    } else if (field.startsWith("name.")) {
      const key = field.slice(5);
      this.nameDraft[key] = target.type === "checkbox" ? target.checked : target.value;
    }
  }

  async handleAction(action, _event, target, app) {
    if (!isAuthorizedGM()) return;

    if (action === "saveShopPreset") {
      const label = this.shopDraft.label.trim();
      if (!label) {
        ui.notifications.warn("Enter a Shop Preset name.");
        return;
      }
      if (this.shopDraft.types.size === 0) {
        ui.notifications.warn("Select at least one item type.");
        return;
      }
      await saveCustomShopPreset({
        label,
        types: [...this.shopDraft.types],
        requireTraits: this.shopDraft.requireTraitsText.split(",").map((s) => s.trim()).filter(Boolean),
        excludeTraits: this.shopDraft.excludeTraitsText.split(",").map((s) => s.trim()).filter(Boolean)
      });
      this.shopDraft = { label: "", types: new Set(["equipment", "consumable"]), requireTraitsText: "", excludeTraitsText: "" };
      this.statusMessage = `Saved custom shop preset "${label}".`;
      ui.notifications.info(this.statusMessage);
      return app.renderWorkspace();
    }

    if (action === "deleteShopPreset") {
      await deleteCustomShopPreset(target.dataset.presetId);
      this.statusMessage = "Deleted custom shop preset.";
      return app.renderWorkspace();
    }

    if (action === "saveNamePreset") {
      const label = this.nameDraft.label.trim();
      if (!label) {
        ui.notifications.warn("Enter a Name Rule Preset name.");
        return;
      }
      const check = validateCustomRegex(this.nameDraft.customPattern);
      if (!check.ok) {
        ui.notifications.error(`Invalid regex: ${check.error}`);
        return;
      }
      await saveCustomNamePreset(this.nameDraft);
      this.nameDraft = {
        label: "", decodeUri: true, stripTokenSuffix: true, replaceUnderscores: true,
        titleCase: false, customPattern: "", customReplacement: ""
      };
      this.statusMessage = `Saved custom name rule preset "${label}".`;
      ui.notifications.info(this.statusMessage);
      return app.renderWorkspace();
    }

    if (action === "deleteNamePreset") {
      await deleteCustomNamePreset(target.dataset.presetId);
      this.statusMessage = "Deleted custom name rule preset.";
      return app.renderWorkspace();
    }
  }
}
