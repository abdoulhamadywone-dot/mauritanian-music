// Admin panels for monetisation: ad campaigns, revenue sharing, listen statistics and settings.
// Each renderer draws into a fresh `host` element and binds its own listeners to it.

const money = value => `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(value || 0)} MRU`;
const count = value => new Intl.NumberFormat("fr-FR").format(value || 0);
const currentMonth = () => new Date().toISOString().slice(0, 7);
const PAYOUT_METHODS = ["Bankily", "Masrvi", "Sedad", "Click", "BIMBANK", "Virement", "Espèces", "Autre"];
const STATUS_LABELS = { active: "En diffusion", paused: "En pause", ended: "Terminée" };

function status(host, message, kind = "") {
  const element = host.querySelector("[data-status]");
  if (element) { element.textContent = message; element.className = `mm-admin-status ${kind}`; }
}

// ---------- campaigns ----------

export async function renderAdsPanel(host, ctx) {
  const { escapeHtml, api } = ctx;
  host.innerHTML = `<div class="mm-admin-layout">
    <section class="mm-admin-card">
      <h2>Nouvelle campagne</h2>
      <form class="mm-admin-upload" data-ad-form>
        <div class="mm-admin-kind" role="radiogroup" aria-label="Type de publicité">
          <label><input type="radio" name="kind" value="audio" checked /><span><strong>Audio</strong><small>Spot joué entre les morceaux</small></span></label>
          <label><input type="radio" name="kind" value="banner" /><span><strong>Bannière</strong><small>Image en haut des pages</small></span></label>
        </div>
        <label class="mm-admin-drop" data-admin-drop>
          <input name="file" type="file" accept="audio/*" required />
          <span class="mm-admin-drop-icon" aria-hidden="true">AD</span>
          <strong data-ad-file>Choisis le fichier du spot</strong>
          <small data-ad-file-hint>Audio de moins de 15 Mo (idéalement 15 à 30 secondes)</small>
        </label>
        <div class="mm-admin-fields">
          <label class="mm-field">Annonceur<input name="advertiser" maxlength="120" required placeholder="Nom de l’entreprise" /></label>
          <label class="mm-field">Titre de la campagne<input name="title" maxlength="120" required /></label>
          <label class="mm-field mm-admin-wide">Lien de l’annonceur (facultatif)<input name="link" type="url" maxlength="300" placeholder="https://…" /></label>
          <label class="mm-field">Prix payé (MRU)<input name="price" type="number" min="0" step="1" required /></label>
          <label class="mm-field">Diffusions achetées<input name="target" type="number" min="1" step="1" required /></label>
          <label class="mm-field">Début (facultatif)<input name="starts" type="date" /></label>
          <label class="mm-field">Fin (facultatif)<input name="ends" type="date" /></label>
        </div>
        <p class="mm-admin-hint" data-ad-unit>Indique le prix et le nombre de diffusions pour voir la valeur d’une diffusion.</p>
        <div class="mm-admin-progress" hidden><span data-ad-progress></span></div>
        <button class="mm-primary" type="submit">Lancer la campagne</button>
        <p class="mm-admin-status" data-ad-form-status role="status"></p>
      </form>
    </section>
    <section class="mm-admin-card">
      <div class="mm-admin-library-head"><h2>Campagnes</h2></div>
      <p class="mm-admin-status" data-status role="status"></p>
      <div class="mm-ad-list" data-ad-list><p class="mm-admin-empty">Chargement…</p></div>
    </section>
  </div>`;

  const list = host.querySelector("[data-ad-list]");
  const form = host.querySelector("[data-ad-form]");
  let campaigns = [];

  function drawList() {
    if (!campaigns.length) {
      list.innerHTML = '<p class="mm-admin-empty">Aucune campagne pour le moment. Crée la première avec le formulaire.</p>';
      return;
    }
    list.innerHTML = campaigns.map(campaign => {
      const percent = Math.min(100, Math.round((campaign.impressions / campaign.targetImpressions) * 100));
      const preview = campaign.kind === "audio"
        ? `<audio controls preload="none" src="${escapeHtml(campaign.mediaUrl)}"></audio>`
        : `<img src="${escapeHtml(campaign.mediaUrl)}" alt="" loading="lazy" />`;
      return `<article class="mm-ad-item">
        <div class="mm-ad-item-head">
          <div><strong>${escapeHtml(campaign.title)}</strong><small>${escapeHtml(campaign.advertiser)}${campaign.linkUrl ? ` · <a href="${escapeHtml(campaign.linkUrl)}" target="_blank" rel="noopener noreferrer">lien ↗</a>` : ""}</small></div>
          <div class="mm-ad-badges"><span class="mm-admin-badge">${campaign.kind === "audio" ? "Audio" : "Bannière"}</span><span class="mm-admin-badge status-${campaign.status}">${STATUS_LABELS[campaign.status]}</span></div>
        </div>
        <div class="mm-ad-preview ${campaign.kind}">${preview}</div>
        <div class="mm-ad-meter" role="img" aria-label="${percent} % des diffusions faites"><span style="width:${percent}%"></span></div>
        <dl class="mm-ad-figures">
          <div><dt>Diffusions</dt><dd>${count(campaign.impressions)} / ${count(campaign.targetImpressions)}</dd></div>
          <div><dt>Clics</dt><dd>${count(campaign.clicks)}</dd></div>
          <div><dt>Gagné</dt><dd>${money(campaign.earnedMru)} / ${money(campaign.priceMru)}</dd></div>
          <div><dt>Période</dt><dd>${campaign.startsOn || "—"} → ${campaign.endsOn || "—"}</dd></div>
        </dl>
        <div class="mm-admin-actions mm-ad-actions">
          ${campaign.status === "active" ? `<button class="mm-secondary" type="button" data-ad-status="paused" data-id="${campaign.id}">Mettre en pause</button>` : ""}
          ${campaign.status === "paused" ? `<button class="mm-secondary" type="button" data-ad-status="active" data-id="${campaign.id}">Reprendre</button>` : ""}
          ${campaign.status !== "ended" ? `<button class="mm-secondary" type="button" data-ad-status="ended" data-id="${campaign.id}">Terminer</button>` : ""}
          ${campaign.impressions === 0 ? `<button class="mm-danger" type="button" data-ad-delete="${campaign.id}">Supprimer</button>` : ""}
        </div>
      </article>`;
    }).join("");
  }

  async function load() {
    try {
      campaigns = (await api("/api/admin/ads")).campaigns;
      drawList();
    } catch (error) {
      list.innerHTML = `<p class="mm-admin-empty">${escapeHtml(error.message)}</p>`;
    }
  }

  function updateKind() {
    const kind = form.elements.kind.value;
    const input = form.elements.file;
    input.accept = kind === "audio" ? "audio/*" : "image/png,image/jpeg,image/webp,image/gif";
    input.value = "";
    host.querySelector("[data-ad-file]").textContent = kind === "audio" ? "Choisis le fichier du spot" : "Choisis l’image de la bannière";
    host.querySelector("[data-ad-file-hint]").textContent = kind === "audio"
      ? "Audio de moins de 15 Mo (idéalement 15 à 30 secondes)"
      : "PNG, JPEG, WEBP ou GIF de moins de 2 Mo · format conseillé 1200 × 200 px";
  }

  function updateUnit() {
    const price = Number(form.elements.price.value);
    const target = Number(form.elements.target.value);
    const hint = host.querySelector("[data-ad-unit]");
    hint.textContent = price >= 0 && target > 0 && form.elements.price.value !== ""
      ? `Chaque diffusion vaut ${money(price / target)} (soit ${money((price / target) * 1000)} les 1 000 diffusions).`
      : "Indique le prix et le nombre de diffusions pour voir la valeur d’une diffusion.";
  }

  function submit() {
    const file = form.elements.file.files[0];
    if (!file) return;
    const values = Object.fromEntries(new FormData(form));
    const request = new XMLHttpRequest();
    const progress = host.querySelector(".mm-admin-progress");
    const bar = host.querySelector("[data-ad-progress]");
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    progress.hidden = false;
    bar.style.width = "0%";
    request.open("POST", "/api/admin/ads");
    request.setRequestHeader("Authorization", `Bearer ${ctx.token()}`);
    request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    request.setRequestHeader("X-Metadata-Encoding", "uri");
    request.setRequestHeader("X-Ad-Kind", values.kind);
    request.setRequestHeader("X-Ad-Advertiser", encodeURIComponent(values.advertiser.trim()));
    request.setRequestHeader("X-Ad-Title", encodeURIComponent(values.title.trim()));
    if (values.link.trim()) request.setRequestHeader("X-Ad-Link", encodeURIComponent(values.link.trim()));
    request.setRequestHeader("X-Ad-Price", String(values.price).trim());
    request.setRequestHeader("X-Ad-Target", String(values.target).trim());
    if (values.starts) request.setRequestHeader("X-Ad-Starts", values.starts);
    if (values.ends) request.setRequestHeader("X-Ad-Ends", values.ends);
    request.upload.addEventListener("progress", event => {
      if (event.lengthComputable) bar.style.width = `${Math.round((event.loaded / event.total) * 100)}%`;
    });
    const done = () => { button.disabled = false; progress.hidden = true; };
    request.addEventListener("load", () => {
      done();
      let data = {};
      try { data = JSON.parse(request.responseText); } catch { /* ignore */ }
      if (request.status === 401) { ctx.lock("Clé refusée ou expirée. Saisis-la à nouveau."); return; }
      if (request.status !== 201) { status(host, "", ""); host.querySelector("[data-ad-form-status]").textContent = data.error || "La création a échoué."; host.querySelector("[data-ad-form-status]").className = "mm-admin-status error"; return; }
      form.reset();
      updateKind();
      updateUnit();
      const message = host.querySelector("[data-ad-form-status]");
      message.textContent = `Campagne « ${data.campaign.title} » lancée.`;
      message.className = "mm-admin-status success";
      campaigns.unshift(data.campaign);
      drawList();
    });
    request.addEventListener("error", () => { done(); host.querySelector("[data-ad-form-status]").textContent = "Connexion perdue pendant l’envoi."; });
    request.send(file);
  }

  host.addEventListener("change", event => {
    if (event.target.name === "kind") updateKind();
    if (event.target.name === "file") {
      const file = event.target.files[0];
      host.querySelector("[data-ad-file]").textContent = file ? file.name : "Choisis le fichier";
    }
  });
  host.addEventListener("input", event => { if (["price", "target"].includes(event.target.name)) updateUnit(); });
  form.addEventListener("submit", event => { event.preventDefault(); submit(); });
  host.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button) return;
    try {
      if (button.dataset.adStatus) {
        const labels = { ended: "Terminer cette campagne ? Elle ne sera plus diffusée.", paused: null, active: null };
        if (labels[button.dataset.adStatus] && !window.confirm(labels[button.dataset.adStatus])) return;
        const { campaign } = await api(`/api/admin/ads/${button.dataset.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: button.dataset.adStatus }) });
        campaigns = campaigns.map(item => (item.id === campaign.id ? campaign : item));
        drawList();
        status(host, "Campagne mise à jour.", "success");
      } else if (button.dataset.adDelete) {
        if (!window.confirm("Supprimer cette campagne et son fichier ?")) return;
        await api(`/api/admin/ads/${button.dataset.adDelete}`, { method: "DELETE" });
        campaigns = campaigns.filter(item => item.id !== button.dataset.adDelete);
        drawList();
        status(host, "Campagne supprimée.", "success");
      }
    } catch (error) {
      status(host, error.message, "error");
    }
  });
  await load();
}

// ---------- revenue sharing ----------

export async function renderRevenuePanel(host, ctx, month = currentMonth()) {
  const { escapeHtml, api } = ctx;
  host.innerHTML = `<section class="mm-admin-card">
    <div class="mm-admin-library-head">
      <h2>Revenus et partage</h2>
      <div class="mm-admin-actions"><label class="mm-admin-month">Mois <input type="month" value="${escapeHtml(month)}" data-month /></label><button class="mm-secondary" type="button" data-export disabled>Exporter (CSV)</button></div>
    </div>
    <p class="mm-admin-status" data-status role="status"></p>
    <div data-report><p class="mm-admin-empty">Chargement…</p></div>
  </section>`;
  const target = host.querySelector("[data-report]");
  let report = null;
  let payingKey = "";

  function draw() {
    const totals = report.totals;
    const rows = report.artists;
    target.innerHTML = `<div class="mm-admin-stats mm-revenue-stats">
        <article><span>Revenus publicitaires</span><strong>${money(totals.grossMru)}</strong></article>
        <article><span>Part des artistes (${report.artistSharePercent} %)</span><strong>${money(totals.artistsMru)}</strong></article>
        <article><span>Part de la plateforme</span><strong>${money(totals.platformMru)}</strong></article>
        <article><span>Déjà payé aux artistes</span><strong>${money(totals.paidMru)}</strong></article>
        <article><span>Écoutes comptées</span><strong>${count(totals.listens)}</strong></article>
        <article><span>Pubs diffusées</span><strong>${count(totals.impressions)}</strong></article>
      </div>
      <p class="mm-admin-hint">Chaque pub est attribuée à l’artiste du morceau écouté à ce moment-là. ${totals.unattributedMru ? `${money(totals.unattributedMru)} (${count(totals.unattributedImpressions)} diffusions sans morceau, par exemple des bannières vues sans écoute en cours) reviennent à la plateforme.` : ""} Paiement à partir de ${money(report.payoutMinimumMru)} cumulés.</p>
      ${report.campaigns.length ? `<h3 class="mm-admin-subtitle">Par campagne</h3><div class="mm-revenue-campaigns">${report.campaigns.map(item => `<div><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.advertiser)} · ${item.kind === "audio" ? "audio" : "bannière"}</small><span>${count(item.impressions)} diffusions</span><b>${money(item.revenueMru)}</b></div>`).join("")}</div>` : ""}
      <h3 class="mm-admin-subtitle">Par artiste</h3>
      ${rows.length ? `<div class="mm-revenue-table" role="table">
        <div class="mm-revenue-row head" role="row"><span>Artiste</span><span>Écoutes</span><span>Pubs</span><span>Revenus pub</span><span>Part artiste</span><span>Payé</span><span>Reste à payer</span><span></span></div>
        ${rows.map(row => `<div class="mm-revenue-row" role="row">
          <span class="mm-revenue-name"><strong>${escapeHtml(row.artistName || "Artiste")}</strong><small>${row.artistKey.startsWith("artist:") ? "Compte Studio" : "Ajout admin"}</small></span>
          <span>${count(row.listens)}</span><span>${count(row.impressions)}</span><span>${money(row.adRevenueMru)}</span>
          <span><b>${money(row.shareMru)}</b></span><span>${money(row.paidMru)}</span>
          <span class="${row.payable ? "mm-payable" : ""}">${money(row.remainingMru)}${row.payable ? " · à payer" : ""}</span>
          <span>${row.remainingMru > 0 ? `<button class="mm-secondary" type="button" data-pay="${escapeHtml(row.artistKey)}">Payer</button>` : ""}</span>
        </div>
        ${payingKey === row.artistKey ? `<form class="mm-payout-form" data-payout-form="${escapeHtml(row.artistKey)}">
          <label class="mm-field">Montant (MRU)<input name="amount" type="number" min="0.01" step="0.01" required value="${row.remainingMru}" /></label>
          <label class="mm-field">Moyen<select name="method">${PAYOUT_METHODS.map(method => `<option>${method}</option>`).join("")}</select></label>
          <label class="mm-field">Référence de la transaction<input name="reference" maxlength="120" placeholder="Facultatif" /></label>
          <div class="mm-admin-actions"><button class="mm-primary" type="submit">Enregistrer le paiement</button><button class="mm-secondary" type="button" data-pay-cancel>Annuler</button></div>
        </form>` : ""}
        ${row.payouts.length ? `<div class="mm-payout-list">${row.payouts.map(payout => `<span>✓ ${money(payout.amountMru)} via ${escapeHtml(payout.method)}${payout.reference ? ` (${escapeHtml(payout.reference)})` : ""} le ${escapeHtml(payout.paidAt.slice(0, 10))} <button type="button" class="mm-admin-icon danger" data-payout-delete="${payout.id}" aria-label="Annuler ce paiement" title="Annuler ce paiement">✕</button></span>`).join("")}</div>` : ""}`).join("")}
      </div>` : '<p class="mm-admin-empty">Aucune écoute ni publicité ce mois-ci.</p>'}`;
    host.querySelector("[data-export]").disabled = !rows.length;
  }

  async function load() {
    try {
      report = await api(`/api/admin/revenue?month=${encodeURIComponent(month)}`);
      draw();
    } catch (error) {
      target.innerHTML = `<p class="mm-admin-empty">${escapeHtml(error.message)}</p>`;
    }
  }

  function exportCsv() {
    const header = ["Mois", "Artiste", "Type", "Écoutes", "Pubs", "Revenus pub (MRU)", `Part artiste ${report.artistSharePercent} % (MRU)`, "Payé (MRU)", "Reste (MRU)"];
    const lines = report.artists.map(row => [report.month, row.artistName, row.artistKey.startsWith("artist:") ? "Studio" : "Admin", row.listens, row.impressions, row.adRevenueMru, row.shareMru, row.paidMru, row.remainingMru]);
    const csv = [header, ...lines].map(line => line.map(value => {
      let cell = String(value ?? "");
      if (/^[=+\-@]/.test(cell)) cell = `'${cell}`; // neutralise spreadsheet formulas
      return `"${cell.replace(/"/g, '""')}"`;
    }).join(";")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
    link.download = `revenus-artistes-${report.month}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  host.addEventListener("change", event => {
    if (event.target.matches("[data-month]") && /^\d{4}-\d{2}$/.test(event.target.value)) {
      month = event.target.value;
      payingKey = "";
      load();
    }
  });
  host.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.matches("[data-export]")) exportCsv();
    else if (button.dataset.pay) { payingKey = button.dataset.pay; draw(); }
    else if (button.matches("[data-pay-cancel]")) { payingKey = ""; draw(); }
    else if (button.dataset.payoutDelete) {
      if (!window.confirm("Annuler ce paiement enregistré ?")) return;
      try { await api(`/api/admin/payouts/${button.dataset.payoutDelete}`, { method: "DELETE" }); status(host, "Paiement annulé.", "success"); await load(); }
      catch (error) { status(host, error.message, "error"); }
    }
  });
  host.addEventListener("submit", async event => {
    const form = event.target.closest("[data-payout-form]");
    if (!form) return;
    event.preventDefault();
    const row = report.artists.find(item => item.artistKey === form.dataset.payoutForm);
    const values = Object.fromEntries(new FormData(form));
    try {
      await api("/api/admin/payouts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ artistKey: row.artistKey, artistName: row.artistName || "Artiste", month: report.month, amountMru: Number(values.amount), method: values.method, reference: values.reference })
      });
      payingKey = "";
      status(host, `Paiement à ${row.artistName} enregistré.`, "success");
      await load();
    } catch (error) {
      status(host, error.message, "error");
    }
  });
  await load();
}

// ---------- payouts to artists ----------

export async function renderPayoutsPanel(host, ctx) {
  const { escapeHtml, api } = ctx;
  // The admin uses the upload key; a treasurer uses their own signed-in account.
  const treasury = ctx.mode === "treasury";
  const base = treasury ? "/api/treasury/payouts" : "/api/admin/payouts";
  host.innerHTML = `<section class="mm-admin-card">
    <div class="mm-admin-library-head">
      <h2>Paiements aux artistes</h2>
      <div class="mm-admin-actions"><button class="mm-secondary" type="button" data-export disabled>Exporter la liste (CSV)</button></div>
    </div>
    <p class="mm-admin-status" data-status role="status"></p>
    <div data-due><p class="mm-admin-empty">Chargement…</p></div>
  </section>
  ${treasury ? "" : `<section class="mm-admin-card">
    <h2>Trésoriers</h2>
    <p class="mm-admin-hint">Un trésorier peut payer les artistes avec son propre compte MrMusify, sans la clé d’administration : il ne voit que cette liste, doit saisir la référence de chaque transaction et ne peut pas payer plus que le solde dû. Il reçoit aussi la liste mensuelle et le rappel par e-mail.</p>
    <div data-treasurers><p class="mm-admin-empty">Chargement…</p></div>
    <form class="mm-admin-treasurer-form" data-treasurer-form>
      <label class="mm-field">Adresse e-mail du compte MrMusify<input name="email" type="email" maxlength="254" required placeholder="prenom@exemple.mr" /></label>
      <button class="mm-primary" type="submit">Nommer trésorier</button>
    </form>
  </section>`}`;
  const target = host.querySelector("[data-due]");
  const treasurersTarget = host.querySelector("[data-treasurers]");
  let due = null;
  let payingKey = "";

  const methodLabel = row => row.payoutMethod ? `${row.payoutMethod.providerLabel} ${row.payoutMethod.phone}` : "";

  function draw() {
    const payable = due.artists.filter(row => row.payable);
    const carried = due.artists.filter(row => !row.payable);
    const card = row => `<div class="mm-due-row ${row.payable ? "" : "carried"}">
        <div class="mm-due-main">
          <strong>${escapeHtml(row.artistName || "Artiste")}</strong>
          ${row.payoutMethod
            ? `<span class="mm-due-method">${escapeHtml(row.payoutMethod.providerLabel)} · <b>${escapeHtml(row.payoutMethod.phone)}</b> · ${escapeHtml(row.payoutMethod.holderName)}</span>${row.payoutMethod.recentlyChanged ? `<span class="mm-due-missing">⚠ Compte modifié le ${escapeHtml(String(row.payoutMethod.updatedAt).slice(0, 10))} : confirme avec l’artiste avant de payer.</span>` : ""}`
            : `<span class="mm-due-missing">${row.artistKey.startsWith("artist:") ? "Aucun moyen de paiement renseigné dans le Studio" : "Artiste ajouté par l’admin : à payer hors Studio"}</span>`}
          <small>Gagné ${money(row.earnedMru)} · déjà payé ${money(row.paidMru)}${row.lastPaidAt ? ` (dernier paiement le ${escapeHtml(String(row.lastPaidAt).slice(0, 10))})` : ""}</small>
        </div>
        <b class="mm-due-amount">${money(row.balanceMru)}</b>
        ${row.payable ? `<button class="mm-primary" type="button" data-pay="${escapeHtml(row.artistKey)}">Marquer payé</button>` : "<span class=\"mm-admin-hint\">Reporté</span>"}
      </div>
      ${payingKey === row.artistKey ? `<form class="mm-payout-form" data-payout-form="${escapeHtml(row.artistKey)}">
        <p class="mm-admin-hint">Envoie d’abord ${money(row.balanceMru)}${row.payoutMethod ? ` sur ${escapeHtml(row.payoutMethod.providerLabel)} ${escapeHtml(row.payoutMethod.phone)} et vérifie que le nom affiché est « ${escapeHtml(row.payoutMethod.holderName)} »` : ""}, puis enregistre la référence de la transaction.</p>
        <label class="mm-field">Montant envoyé (MRU)<input name="amount" type="number" min="0.01" step="0.01" max="${row.balanceMru}" required value="${row.balanceMru}" /></label>
        <label class="mm-field">Moyen<input name="method" maxlength="40" required value="${escapeHtml(methodLabel(row) || "Bankily")}" /></label>
        <label class="mm-field">Référence de la transaction<input name="reference" maxlength="120" required placeholder="Exemple : TX123456" /></label>
        <div class="mm-admin-actions"><button class="mm-primary" type="submit">Enregistrer le paiement</button><button class="mm-secondary" type="button" data-pay-cancel>Annuler</button></div>
      </form>` : ""}`;
    target.innerHTML = `<div class="mm-admin-stats mm-revenue-stats">
        <article><span>À payer maintenant</span><strong>${money(due.totals.payableMru)}</strong></article>
        <article><span>Artistes à payer</span><strong>${count(payable.length)}</strong></article>
        <article><span>Reporté (sous ${money(due.payoutMinimumMru)})</span><strong>${money(due.totals.carriedOverMru)}</strong></article>
      </div>
      <p class="mm-admin-hint">Soldes arrêtés à la fin de ${escapeHtml(due.closedMonth)} : le mois en cours n’est pas encore payable. Ne paie que l’argent déjà encaissé auprès des annonceurs. L’artiste reçoit un e-mail et voit le paiement dans son Studio.</p>
      <h3 class="mm-admin-subtitle">À payer</h3>
      ${payable.length ? `<div class="mm-due-list">${payable.map(card).join("")}</div>` : '<p class="mm-admin-empty">Personne à payer pour l’instant.</p>'}
      ${carried.length ? `<h3 class="mm-admin-subtitle">Reporté au mois prochain</h3><div class="mm-due-list">${carried.map(card).join("")}</div>` : ""}`;
    host.querySelector("[data-export]").disabled = !payable.length;
  }

  async function load() {
    try {
      due = await api(`${base}/due`);
      draw();
    } catch (error) {
      target.innerHTML = `<p class="mm-admin-empty">${escapeHtml(error.message)}</p>`;
    }
  }

  function exportCsv() {
    const header = ["Artiste", "Opérateur", "Numéro", "Titulaire", "Montant (MRU)"];
    const lines = due.artists.filter(row => row.payable).map(row => [row.artistName, row.payoutMethod?.providerLabel || "", row.payoutMethod?.phone || "", row.payoutMethod?.holderName || "", row.balanceMru]);
    const csv = [header, ...lines].map(line => line.map(value => {
      let cell = String(value ?? "");
      if (/^[=+\-@]/.test(cell)) cell = `'${cell}`; // neutralise spreadsheet formulas
      return `"${cell.replace(/"/g, '""')}"`;
    }).join(";")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
    link.download = `paiements-artistes-${due.closedMonth}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  function drawTreasurers(list) {
    if (!treasurersTarget) return;
    treasurersTarget.innerHTML = list.length
      ? `<ul class="mm-treasurer-list">${list.map(person => `<li><span><strong>${escapeHtml(person.displayName)}</strong><small>${escapeHtml(person.email)} · depuis le ${escapeHtml(String(person.grantedAt).slice(0, 10))}</small></span><button class="mm-secondary" type="button" data-treasurer-remove="${escapeHtml(person.userId)}">Retirer</button></li>`).join("")}</ul>`
      : '<p class="mm-admin-empty">Aucun trésorier pour l’instant.</p>';
  }

  async function loadTreasurers() {
    if (!treasurersTarget) return;
    try { drawTreasurers((await api("/api/admin/treasurers")).treasurers); }
    catch (error) { treasurersTarget.innerHTML = `<p class="mm-admin-empty">${escapeHtml(error.message)}</p>`; }
  }

  host.addEventListener("click", async event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.matches("[data-export]")) exportCsv();
    else if (button.dataset.pay) { payingKey = button.dataset.pay; draw(); }
    else if (button.matches("[data-pay-cancel]")) { payingKey = ""; draw(); }
    else if (button.dataset.treasurerRemove) {
      if (!window.confirm("Retirer le rôle de trésorier à cette personne ?")) return;
      try { drawTreasurers((await api(`/api/admin/treasurers/${button.dataset.treasurerRemove}`, { method: "DELETE" })).treasurers); status(host, "Trésorier retiré.", "success"); }
      catch (error) { status(host, error.message, "error"); }
    }
  });
  host.addEventListener("submit", async event => {
    const treasurerForm = event.target.closest("[data-treasurer-form]");
    if (treasurerForm) {
      event.preventDefault();
      try {
        const result = await api("/api/admin/treasurers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: treasurerForm.elements.email.value }) });
        drawTreasurers(result.treasurers);
        treasurerForm.reset();
        status(host, "Trésorier nommé.", "success");
      } catch (error) {
        status(host, error.message, "error");
      }
      return;
    }
    const form = event.target.closest("[data-payout-form]");
    if (!form) return;
    event.preventDefault();
    const row = due.artists.find(item => item.artistKey === form.dataset.payoutForm);
    const values = Object.fromEntries(new FormData(form));
    try {
      await api(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ artistKey: row.artistKey, artistName: row.artistName || "Artiste", month: due.closedMonth, amountMru: Number(values.amount), method: values.method, reference: values.reference })
      });
      payingKey = "";
      status(host, `Paiement à ${row.artistName} enregistré.`, "success");
      await load();
    } catch (error) {
      status(host, error.message, "error");
    }
  });
  await Promise.all([load(), loadTreasurers()]);
}

// ---------- listen statistics ----------

export async function renderStatsPanel(host, ctx) {
  const { escapeHtml, api, tracks } = ctx;
  host.innerHTML = '<section class="mm-admin-card"><h2>Écoutes</h2><div data-stats><p class="mm-admin-empty">Chargement…</p></div></section>';
  const target = host.querySelector("[data-stats]");
  try {
    const stats = await api("/api/admin/stats");
    const max = Math.max(1, ...stats.days.map(day => day.listens));
    const titles = new Map(tracks().map(track => [track.key, track.title]));
    target.innerHTML = `<div class="mm-admin-stats">
        <article><span>30 derniers jours</span><strong>${count(stats.last30Days)}</strong></article>
        <article><span>Depuis le début</span><strong>${count(stats.allTime)}</strong></article>
        <article><span>Moyenne par jour</span><strong>${count(Math.round(stats.last30Days / 30))}</strong></article>
      </div>
      <p class="mm-admin-hint">Une écoute compte après 30 secondes réellement écoutées, au plus 3 fois par jour et par appareil pour un même morceau.</p>
      <div class="mm-chart" role="img" aria-label="Écoutes par jour sur 30 jours">${stats.days.map(day => `<span style="height:${Math.max(2, Math.round((day.listens / max) * 100))}%" title="${escapeHtml(day.day)} : ${count(day.listens)} écoute(s)"></span>`).join("")}</div>
      <div class="mm-chart-axis"><span>${escapeHtml(stats.days[0].day)}</span><span>${escapeHtml(stats.days.at(-1).day)}</span></div>
      <h3 class="mm-admin-subtitle">Morceaux les plus écoutés (30 jours)</h3>
      ${stats.topTracks.length ? `<ol class="mm-top-tracks">${stats.topTracks.map(track => `<li><span><strong>${escapeHtml(titles.get(track.key) || track.key.split("/").pop())}</strong><small>${escapeHtml(track.artistName)}</small></span><b>${count(track.listens)}</b></li>`).join("")}</ol>` : '<p class="mm-admin-empty">Pas encore d’écoute comptée.</p>'}`;
  } catch (error) {
    target.innerHTML = `<p class="mm-admin-empty">${escapeHtml(error.message)}</p>`;
  }
}

// ---------- settings ----------

export async function renderSettingsPanel(host, ctx) {
  const { escapeHtml, api } = ctx;
  host.innerHTML = '<section class="mm-admin-card mm-admin-settings"><h2>Réglages de la monétisation</h2><div data-settings><p class="mm-admin-empty">Chargement…</p></div></section>';
  const target = host.querySelector("[data-settings]");
  let settings;
  try {
    settings = (await api("/api/admin/settings")).settings;
  } catch (error) {
    target.innerHTML = `<p class="mm-admin-empty">${escapeHtml(error.message)}</p>`;
    return;
  }
  target.innerHTML = `<form class="mm-admin-upload" data-settings-form>
    <label class="mm-switch"><input type="checkbox" name="adsEnabled" ${settings.adsEnabled ? "checked" : ""} /><span><strong>Publicités activées</strong><small>Coupe toutes les pubs d’un coup.</small></span></label>
    <label class="mm-switch"><input type="checkbox" name="bannersEnabled" ${settings.bannersEnabled ? "checked" : ""} /><span><strong>Bannières activées</strong><small>Images en haut des pages Accueil, Explorer, Artistes et Bibliothèque.</small></span></label>
    <div class="mm-admin-fields">
      <label class="mm-field">Une pub audio tous les … morceaux<input name="adEveryTracks" type="number" min="1" max="20" step="1" value="${settings.adEveryTracks}" required /></label>
      <label class="mm-field">Part reversée aux artistes (%)<input name="artistSharePercent" type="number" min="0" max="100" step="1" value="${settings.artistSharePercent}" required /></label>
      <label class="mm-field mm-admin-wide">Paiement minimum (MRU)<input name="payoutMinimumMru" type="number" min="0" step="1" value="${settings.payoutMinimumMru}" required /></label>
    </div>
    <p class="mm-admin-hint">La part artistes s’applique au calcul des revenus de chaque mois affiché. Annonce tout changement aux artistes avant de l’appliquer.</p>
    <button class="mm-primary" type="submit">Enregistrer</button>
    <p class="mm-admin-status" data-status role="status"></p>
  </form>`;
  target.querySelector("[data-settings-form]").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.target;
    const body = {
      adsEnabled: form.elements.adsEnabled.checked,
      bannersEnabled: form.elements.bannersEnabled.checked,
      adEveryTracks: Number(form.elements.adEveryTracks.value),
      artistSharePercent: Number(form.elements.artistSharePercent.value),
      payoutMinimumMru: Number(form.elements.payoutMinimumMru.value)
    };
    try {
      await api("/api/admin/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      status(host, "Réglages enregistrés.", "success");
    } catch (error) {
      status(host, error.message, "error");
    }
  });
}
