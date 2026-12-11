// Share pages: stop the extract after its length and point to the full track.
document.querySelectorAll("audio[data-preview]").forEach(audio => {
  const limit = Number(audio.dataset.preview) || 30;
  const note = audio.parentElement.querySelector("[data-preview-note]");
  audio.addEventListener("timeupdate", () => {
    if (audio.currentTime < limit) return;
    audio.pause();
    audio.currentTime = 0;
    if (note) note.textContent = "Fin de l’extrait. Connecte-toi pour écouter le morceau en entier.";
  });
});
