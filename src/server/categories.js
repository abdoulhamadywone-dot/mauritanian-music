// Kinds of audio on MrMusify. The creator picks one per release; each member
// can hide any of them (nothing hidden = everything is shown).
import { HttpError } from "./http.js";

export const CATEGORIES = {
  music: "Musique",
  slam: "Slam & poésie",
  podcast: "Podcast",
  humour: "Humour",
  religious: "Religieux"
};
export const DEFAULT_CATEGORY = "music";

export function isCategory(value) {
  return Object.hasOwn(CATEGORIES, value);
}

/** Validates a category coming from a request body or an upload header. */
export function category(value) {
  if (!isCategory(value)) throw new HttpError(400, "Type de contenu invalide (musique, slam, podcast, humour ou religieux).");
  return value;
}

/** A stored category, falling back to music for older or unknown values. */
export function storedCategory(value) {
  return isCategory(value) ? value : DEFAULT_CATEGORY;
}

/** "podcast,religious" -> ["podcast", "religious"], keeping only known values. */
export function parseHidden(value) {
  return [...new Set(String(value || "").split(",").filter(isCategory))];
}

/** Validates the list a member sends; returns the value to store. */
export function hiddenCategoriesValue(list) {
  if (!Array.isArray(list) || list.length > Object.keys(CATEGORIES).length || !list.every(isCategory)) {
    throw new HttpError(400, "Préférences de contenu invalides.");
  }
  return Object.keys(CATEGORIES).filter(key => list.includes(key)).join(",");
}
