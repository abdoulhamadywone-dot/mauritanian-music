// Admin panel: distribution requests sent by artists from the Studio.
// The admin checks each release, sends it to the distribution partner
// (manually for now, from the downloaded package), then records the links.

const NEXT = {
  pending: [["approved", "Valider"], ["rejected", "Refuser"]],
  approved: [["delivered", "Marquer comme envoyée"], ["rejected", "Refuser"]],
  delivered: [["live", "Marquer en ligne"], ["rejected", "Refuser"]],
  live: [],
  rejected: [],
  cancelled: []
};

function setStatus(host, message, kind = "") {
  const element = host.querySelector("[data-status]");
  if (element) { element.textContent = message; element.className = `mm-admin-status ${kind}`; }
}

async function download(path, token, filename) {
  const response = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error("Téléchargement impossible.");
  const url = URL.createObjectURL(await response.blob());
  const link = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export async function renderDistributionPanel(host, ctx) {
  const { api, escapeHtml, token } = ctx;
  let filter = "";
  let data = { requests: [], platforms: [], statuses: {} };

  const platformName = id => data.platforms.find(platform => platform.id === id)?.label || id;

  function requestMarkup(request) {
    const actions = NEXT[request.status] || [];
    const linkPlatforms = request.status === "delivered" || request.status === "live" ? request.platforms : [];
    return `<article class="mm-ad-item" data-request="${escapeHtml(request.id)}">
      <div class="mm-ad-item-head">
        <div><strong>${escapeHtml(request.releaseTitle)}</strong><small>${escapeHtml(request.artistName)} · ${request.trackCount} morceau${request.trackCount > 1 ? "x" : ""} · demandé le ${escapeHtml(String(request.createdAt).slice(0, 10))}</small></div>
        <div class="mm-ad-badges"><span class="mm-admin-badge status-${request.status === "live" ? "active" : request.status === "rejected" || request.status === "cancelled" ? "ended" : "paused"}">${escapeHtml(request.statusLabel)}</span></div>
      </div>
      <p class="mm-admin-hint">Plateformes : ${request.platforms.map(id => escapeHtml(platformName(id))).join(", ")}</p>
      ${request.note ? `<p class="mm-admin-hint">Note : ${escapeHtml(request.note)}</p>` : ""}
      ${request.status === "cancelled" ? "" : `<form class="mm-distribution-admin" data-update>
        <label class="mm-field"><span>Note pour l'artiste${actions.some(([value]) => value === "rejected") ? " (obligatoire en cas de refus)" : ""}</span><textarea name="note" rows="2" maxlength="1000">${escapeHtml(request.note)}</textarea></label>
        <label class="mm-field"><span>Référence chez le distributeur</span><input name="partnerReference" maxlength="120" value="${escapeHtml(request.partnerReference)}"></label>
        ${linkPlatforms.length ? `<div class="mm-distribution-admin-links">${linkPlatforms.map(id => `<label class="mm-field"><span>Lien ${escapeHtml(platformName(id))}</span><input name="link-${escapeHtml(id)}" type="url" placeholder="https://" value="${escapeHtml(request.links[id] || "")}"></label>`).join("")}</div>` : ""}
        <div class="mm-ad-actions mm-admin-actions">
          <button class="mm-secondary" type="button" data-package>Télécharger le dossier</button>
          <button class="mm-secondary" type="submit" data-save>Enregistrer</button>
          ${actions.map(([value, label]) => `<button class="${value === "rejected" ? "mm-danger" : "mm-primary"}" type="submit" data-next="${value}">${label}</button>`).join("")}
        </div>
      </form>`}
    </article>`;
  }

  function draw() {
    const counts = data.requests.reduce((all, request) => ({ ...all, [request.status]: (all[request.status] || 0) + 1 }), {});
    host.innerHTML = `<section class="mm-admin-card">
      <div class="mm-admin-library-head"><h2>Distribution</h2>
        <label class="mm-admin-month">Statut <select data-filter>
          <option value="">Toutes</option>
          ${Object.entries(data.statuses).map(([value, label]) => `<option value="${value}" ${value === filter ? "selected" : ""}>${escapeHtml(label)}${counts[value] && !filter ? ` (${counts[value]})` : ""}</option>`).join("")}
        </select></label>
      </div>
      <p class="mm-admin-hint">Les artistes demandent la distribution depuis leur Studio. Vérifie la pochette, les crédits et les droits, télécharge le dossier (métadonnées, pochette, fichiers audio) et envoie-le à ton distributeur. Quand la sortie est en ligne, colle les liens : l'artiste les verra dans son Studio et recevra un e-mail.</p>
      <p data-status class="mm-admin-status" role="status"></p>
      <div class="mm-ad-list">${data.requests.length ? data.requests.map(requestMarkup).join("") : '<p class="mm-admin-hint">Aucune demande pour le moment.</p>'}</div>
    </section>`;
  }

  async function load() {
    data = await api(`/api/admin/distribution${filter ? `?status=${encodeURIComponent(filter)}` : ""}`);
    draw();
  }

  host.addEventListener("change", event => {
    if (!event.target.matches("[data-filter]")) return;
    filter = event.target.value;
    load().catch(error => setStatus(host, error.message, "error"));
  });

  host.addEventListener("click", async event => {
    const button = event.target.closest("[data-package]");
    if (!button) return;
    const id = button.closest("[data-request]").dataset.request;
    const request = data.requests.find(item => item.id === id);
    button.disabled = true;
    try {
      setStatus(host, "Préparation du dossier…");
      const pack = await api(`/api/admin/distribution/${id}/package`);
      const base = `${request.artistName} - ${request.releaseTitle}`.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "sortie";
      const blob = new Blob([JSON.stringify(pack, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      Object.assign(document.createElement("a"), { href: url, download: `${base} - metadonnees.json` }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      if (pack.release.cover) await download(pack.release.cover.file, token(), `${base} - pochette.${pack.release.cover.contentType === "image/png" ? "png" : "jpg"}`);
      for (const track of pack.tracks) {
        const extension = { "audio/wav": "wav", "audio/flac": "flac" }[track.contentType] || "audio";
        await download(track.file, token(), `${base} - ${String(track.number || "").padStart(2, "0")} ${track.title}.${extension}`);
      }
      setStatus(host, "Dossier téléchargé.", "success");
    } catch (error) {
      setStatus(host, error.message, "error");
    } finally {
      button.disabled = false;
    }
  });

  host.addEventListener("submit", async event => {
    const form = event.target.closest("[data-update]");
    if (!form) return;
    event.preventDefault();
    const id = form.closest("[data-request]").dataset.request;
    const request = data.requests.find(item => item.id === id);
    const next = event.submitter?.dataset.next;
    if (next === "rejected" && !confirm("Refuser cette demande ? L'artiste recevra ta note par e-mail.")) return;
    const body = { note: form.elements.note.value, partnerReference: form.elements.partnerReference.value };
    const links = {};
    let hasLinks = false;
    for (const element of form.elements) {
      if (!element.name?.startsWith("link-")) continue;
      hasLinks = true;
      if (element.value.trim()) links[element.name.slice(5)] = element.value.trim();
    }
    if (hasLinks) body.links = links;
    if (next) body.status = next;
    form.querySelectorAll("button").forEach(button => { button.disabled = true; });
    try {
      await api(`/api/admin/distribution/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      await load();
      setStatus(host, next ? `« ${request.releaseTitle} » : ${data.statuses[next].toLowerCase()}.` : "Enregistré.", "success");
    } catch (error) {
      setStatus(host, error.message, "error");
      form.querySelectorAll("button").forEach(button => { button.disabled = false; });
    }
  });

  host.innerHTML = '<p class="mm-admin-hint">Chargement…</p>';
  try {
    await load();
  } catch (error) {
    host.innerHTML = `<p class="mm-admin-status error">${escapeHtml(error.message)}</p>`;
  }
}
