const byId = (id) => document.getElementById(id);
const invoke = window.__TAURI__?.core.invoke ?? (async () => null);
// One bar for all three downloads. FFmpeg is by far the largest.
const SHARE = { FFmpeg: [0, 0.9], "7-Zip": [0.9, 0.07], PAR2: [0.97, 0.03] };
const place = navigator.userAgent.includes("Windows") ? "in the taskbar, next to the clock" : "in the menu bar, at the top of the screen";

window.show = (step) => {
  if (!step) return;
  const failed = step.status === "error";
  const downloading = step.status === "download";
  const updating = step.status === "update";
  byId("title").textContent = failed ? "Tantalar could not start" : downloading ? "Downloading the video tools" : updating ? "Updating" : "Starting";
  byId("detail").textContent = failed ? step.message
    : updating ? "The new version starts in a moment."
    : downloading ? "Only the first start needs this. Your browser opens when Tantalar is ready."
    : `Your browser opens in a moment. Tantalar stays ${place}.`;
  byId("progress").hidden = !downloading;
  byId("actions").hidden = !failed;
  if (downloading) {
    const [start, share] = SHARE[step.label] ?? [0, 1];
    const percent = Math.round(start * 100 + share * step.percent);
    byId("bar").style.transform = `scaleX(${percent / 100})`;
    byId("track").setAttribute("aria-valuenow", percent);
    byId("percent").textContent = `${percent}%`;
  }
};

byId("retry").addEventListener("click", () => invoke("try_again"));
byId("log").addEventListener("click", () => invoke("open_log"));
invoke("step").then(window.show);
