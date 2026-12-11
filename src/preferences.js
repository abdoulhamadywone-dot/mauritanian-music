// "What I don't want to see": shared by the first-visit question (main.js)
// and the Studio account page. Nothing ticked means everything is shown.

export const CATEGORY_LABELS = {
  music: "Musique",
  slam: "Slam & poésie",
  podcast: "Podcasts",
  humour: "Humour",
  religious: "Contenu religieux"
};

// Short labels for one track or release.
export const CATEGORY_TAGS = {
  music: "Musique",
  slam: "Slam",
  podcast: "Podcast",
  humour: "Humour",
  religious: "Religieux"
};

export const PREFERENCES_EVENT = "mm:preferences";

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

/** The checkboxes, with the categories in `hidden` ticked. */
export function preferencesFields(hidden = []) {
  return `<fieldset class="mm-pref-fields">
    <legend>Ce que je ne veux pas voir</legend>
    ${Object.entries(CATEGORY_LABELS).map(([value, label]) => `<label class="mm-pref-option">
      <input type="checkbox" name="hide" value="${value}" ${hidden.includes(value) ? "checked" : ""}>
      <span>${escapeHtml(label)}</span>
    </label>`).join("")}
    <p class="mm-pref-hint">Rien de coché = tu vois tout. Tu peux changer d’avis à tout moment dans « Mon compte ».</p>
  </fieldset>`;
}

export function checkedCategories(form) {
  return [...form.querySelectorAll('input[name="hide"]:checked')].map(input => input.value);
}

/** Saves the choice and tells the app to filter again. Returns the saved list. */
export async function savePreferences(hiddenCategories) {
  const response = await fetch("/api/auth/preferences", {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hiddenCategories })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Impossible d’enregistrer tes préférences.");
  window.dispatchEvent(new CustomEvent(PREFERENCES_EVENT, { detail: data.hiddenCategories }));
  return data.hiddenCategories;
}

/** Tracks the member wants to see: everything when nothing is hidden. */
export function filterByPreferences(tracks, hidden = []) {
  if (!hidden.length) return tracks;
  return tracks.filter(track => !hidden.includes(track.category || "music"));
}
