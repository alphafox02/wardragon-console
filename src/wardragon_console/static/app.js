const state = {
  snapshot: null,
  config: null,
  dragonscope: null,
  writeMode: false,
  restartNeeded: false,
};

const compactViewportQuery = window.matchMedia("(max-width: 520px), (max-height: 480px), (max-width: 760px) and (max-height: 560px)");

function updateViewportMode() {
  document.documentElement.classList.toggle("compact-screen", compactViewportQuery.matches);
}

if (compactViewportQuery.addEventListener) {
  compactViewportQuery.addEventListener("change", updateViewportMode);
} else {
  compactViewportQuery.addListener(updateViewportMode);
}
updateViewportMode();

const fmt = {
  number(value, digits = 1) {
    const num = Number(value);
    return Number.isFinite(num) ? num.toFixed(digits) : "N/A";
  },
  bytes(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return "N/A";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let scaled = num;
    let idx = 0;
    while (scaled >= 1024 && idx < units.length - 1) {
      scaled /= 1024;
      idx += 1;
    }
    return `${scaled.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
  },
  age(seconds) {
    const num = Number(seconds);
    if (!Number.isFinite(num)) return "never";
    if (num < 1) return "now";
    if (num < 60) return `${Math.round(num)}s ago`;
    if (num < 3600) return `${Math.round(num / 60)}m ago`;
    return `${Math.round(num / 3600)}h ago`;
  },
  time(seconds) {
    const num = Number(seconds);
    if (!Number.isFinite(num)) return "N/A";
    const hours = Math.floor(num / 3600);
    const minutes = Math.floor((num % 3600) / 60);
    const secs = Math.floor(num % 60);
    if (hours) return `${hours}h ${minutes}m`;
    if (minutes) return `${minutes}m ${secs}s`;
    return `${secs}s`;
  },
};

document.querySelectorAll(".tab").forEach((button) => {
  button.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((tab) => tab.classList.remove("active"));
    document.querySelectorAll(".panel").forEach((panel) => panel.classList.remove("active"));
    button.classList.add("active");
    document.getElementById(button.dataset.tab).classList.add("active");
    if (button.dataset.tab === "map") openMap();
    else window.WardragonMap?.close();
    if (button.dataset.tab === "config") loadConfig();
    if (button.dataset.tab === "dragonscope") loadDragonscope();
    if (button.dataset.tab === "about") loadFirmware();
  });
});

document.getElementById("write-toggle").addEventListener("click", () => {
  state.writeMode = !state.writeMode;
  renderConfig();
});

document.getElementById("restart-dragonsync").addEventListener("click", restartDragonSync);
document.getElementById("upload-cert").addEventListener("click", uploadCertificate);
document.getElementById("check-updates").addEventListener("click", checkForUpdates);
document.getElementById("dragonscope-save").addEventListener("click", saveDragonscope);
document.getElementById("dragonscope-check-license").addEventListener("click", checkDragonscopeLicense);
document.addEventListener("click", (event) => {
  const button = event.target.closest("[data-reveal]");
  if (!button) return;
  const input = document.getElementById(button.dataset.reveal);
  if (!input) return;
  input.type = input.type === "password" ? "text" : "password";
  button.textContent = input.type === "password" ? "Show" : "Hide";
});

let mapLoading = null;

function loadAsset(tag, attrs) {
  return new Promise((resolve, reject) => {
    const el = document.createElement(tag);
    Object.assign(el, attrs);
    el.onload = resolve;
    el.onerror = () => reject(new Error(`could not load ${attrs.src || attrs.href}`));
    document.head.appendChild(el);
  });
}

async function openMap() {
  const hasDragonSig = state.snapshot?.capabilities?.has_dragonsig !== false;
  if (!mapLoading) {
    mapLoading = Promise.all([
      loadAsset("link", { rel: "stylesheet", href: "/static/vendor/leaflet/leaflet.css" }),
      loadAsset("script", { src: "/static/vendor/leaflet/leaflet.js" }),
    ]).then(() => loadAsset("script", { src: "/static/map.js" }));
  }
  try {
    await mapLoading;
  } catch (error) {
    mapLoading = null;
    document.getElementById("map-note").textContent = error.message;
    return;
  }
  if (document.querySelector(".tab.active")?.dataset.tab === "map") {
    window.WardragonMap.open({ hasDragonSig });
  }
}

async function loadSnapshot() {
  try {
    const response = await fetch("/api/snapshot", { cache: "no-store" });
    state.snapshot = await response.json();
    renderSnapshot();
  } catch (error) {
    setOverall("ERROR");
  }
}

async function loadConfig() {
  loadKitIdOverride();
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    state.config = await response.json();
    renderConfig();
  } catch (error) {
    const notice = document.getElementById("config-status");
    notice.className = "notice error";
    notice.textContent = `Config unavailable: ${error}`;
  }
}

async function loadDragonscope() {
  const notice = document.getElementById("dragonscope-status");
  try {
    const response = await fetch("/api/dragonscope/config", { cache: "no-store" });
    state.dragonscope = await response.json();
    renderDragonscope();
  } catch (error) {
    notice.className = "notice error";
    notice.textContent = `DragonScope config unavailable: ${error}`;
  }
  // If a previous license check is cached in the snapshot, re-render it so the
  // card is visible when the operator opens the tab again.
  const cached = state.snapshot?.dragonscope_license;
  if (cached && (cached.ok !== undefined || cached.error)) {
    renderDragonscopeLicense(cached);
  }
}

async function checkDragonscopeLicense() {
  const button = document.getElementById("dragonscope-check-license");
  const card = document.getElementById("dragonscope-license-card");
  const content = document.getElementById("dragonscope-license-content");
  if (button.dataset.busy === "1") return;
  button.dataset.busy = "1";
  button.disabled = true;
  card.hidden = false;
  content.innerHTML = `<div class="subtle">Checking license…</div>`;
  try {
    const response = await fetch("/api/dragonscope/license/check", { method: "POST" });
    const payload = await response.json();
    renderDragonscopeLicense(payload);
  } catch (error) {
    renderDragonscopeLicense({ ok: false, error: String(error.message || error) });
  } finally {
    delete button.dataset.busy;
    button.disabled = false;
  }
}

function renderDragonscopeLicense(payload) {
  const card = document.getElementById("dragonscope-license-card");
  const content = document.getElementById("dragonscope-license-content");
  card.hidden = false;
  if (!payload || !payload.ok) {
    const msg = payload?.error || "unknown error";
    content.innerHTML = `
      <div class="license-header">
        <h3>License</h3>
        <span class="license-badge license-badge-error"><span class="status-dot state-error"></span> Error</span>
      </div>
      <div class="notice error">${escapeHtml(msg)}</div>`;
    return;
  }
  const d = payload.data || {};
  const active = d.active === true;
  const badge = active
    ? `<span class="license-badge license-badge-ok"><span class="status-dot state-healthy"></span> Active</span>`
    : `<span class="license-badge license-badge-error"><span class="status-dot state-error"></span> Inactive</span>`;
  const expiry = d.expires_in_days == null
    ? "no expiry"
    : `${d.expires_in_days} day${d.expires_in_days === 1 ? "" : "s"}`;
  const usage = (used, quota, label) => {
    const u = Number(used ?? 0);
    if (quota === -1 || quota == null) {
      return `<div class="license-usage-row"><span>${label}</span><span>${u} · unlimited</span></div>`;
    }
    const q = Number(quota);
    const pct = q > 0 ? Math.min(100, Math.round((u / q) * 100)) : 0;
    return `
      <div class="license-usage-row"><span>${label}</span><span>${u} / ${q}</span></div>
      <div class="license-usage-bar"><div class="license-usage-fill" style="width:${pct}%"></div></div>`;
  };
  const checkedAt = payload.checked_at
    ? new Date(payload.checked_at * 1000).toLocaleTimeString()
    : "";
  const drones = d.drones_seen_30d ?? 0;
  const month = d.month || "";
  content.innerHTML = `
    <div class="license-header">
      <h3>License</h3>
      ${badge}
    </div>
    <dl class="license-body">
      <dt>Owner</dt><dd>${escapeHtml(d.owner || "—")}</dd>
      <dt>Tier</dt><dd>${escapeHtml(d.tier || "—")}</dd>
      <dt>Billing</dt><dd>${escapeHtml(d.billing_status || "—")}</dd>
      <dt>Expires</dt><dd>${escapeHtml(expiry)}</dd>
      ${d.bound ? "<dt>Device</dt><dd>bound</dd>" : ""}
    </dl>
    <div class="license-usage">
      ${usage(d.cryp_used, d.cryp_quota, "CRYP")}
      ${usage(d.infp_used, d.infp_quota, "INFP")}
    </div>
    <div class="license-footer subtle">
      ${drones} drone${drones === 1 ? "" : "s"} seen in 30d${month ? " · " + escapeHtml(month) : ""}${checkedAt ? " · checked " + escapeHtml(checkedAt) : ""}
    </div>`;
}

function renderDragonscope() {
  const ds = state.dragonscope;
  if (!ds) return;
  const notice = document.getElementById("dragonscope-status");
  const saveButton = document.getElementById("dragonscope-save");
  saveButton.disabled = !ds.write_allowed;
  document.getElementById("dragonscope-path").textContent = ds.path || "";

  if (ds.error) {
    notice.className = "notice error";
    notice.textContent = `Existing file: ${ds.error}`;
  } else if (!ds.exists) {
    notice.className = "notice";
    notice.textContent = `${ds.path} does not exist yet. Save will create it.`;
  } else if (!ds.write_allowed) {
    notice.className = "notice";
    notice.textContent = "Read-only: config writes are disabled for this bind mode.";
  } else {
    notice.className = "notice";
    notice.textContent = `DragonScope re-reads this file every ~${ds.auto_reload_seconds || 30}s. No restart needed.`;
  }

  const form = ds.form || { groups: [] };
  document.getElementById("dragonscope-form").innerHTML = form.groups
    .map((group) => renderConfigGroup("dragonscope.cfg", group, ds.write_allowed))
    .join("");
}

async function saveDragonscope() {
  const button = document.getElementById("dragonscope-save");
  const notice = document.getElementById("dragonscope-status");
  if (button.dataset.busy === "1") return;
  button.dataset.busy = "1";
  button.disabled = true;
  const values = {};
  document.querySelectorAll('[data-config-file="dragonscope.cfg"]').forEach((input) => {
    if (input.type === "checkbox") {
      values[input.dataset.key] = input.checked;
    } else {
      values[input.dataset.key] = input.value;
    }
  });
  try {
    const response = await fetch("/api/dragonscope/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || response.statusText);
    notice.className = "notice ok";
    if (payload.unchanged) {
      notice.textContent = "dragonscope.cfg: no changes to save";
    } else {
      notice.textContent = `Saved ${payload.path}${payload.backup_path ? ` · backup ${payload.backup_path}` : ""} · DragonScope will pick it up within 30s`;
    }
    await loadDragonscope();
  } catch (error) {
    notice.className = "notice error";
    notice.textContent = `Save failed: ${error.message || error}`;
  } finally {
    delete button.dataset.busy;
    button.disabled = false;
  }
}

// The Kit ID is read-only here. If a kit-id-override file already exists it
// keeps working; we only say so, so support can see why the id is not the
// hardware serial.
async function loadKitIdOverride() {
  const notice = document.getElementById("kit-identity-override");
  try {
    const response = await fetch("/api/kit-id-override", { cache: "no-store" });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || response.statusText);
    if (payload.exists && payload.value) {
      notice.textContent = `This kit uses a custom Kit ID suffix "${payload.value}" from ${payload.path}, set before the Kit ID became fixed. It stays in effect.`;
      notice.hidden = false;
    } else {
      notice.textContent = "";
      notice.hidden = true;
    }
  } catch (error) {
    notice.textContent = "";
    notice.hidden = true;
  }
}

function kitLabel(summary, fallback) {
  const kitId = summary.kit_id || fallback;
  const callsign = summary.callsign;
  return callsign && kitId && callsign !== kitId ? `${callsign} (${kitId})` : (kitId || callsign || "");
}

function renderSnapshot() {
  const snap = state.snapshot;
  if (!snap) return;
  document.getElementById("tab-map").hidden = !snap.access?.map_enabled;
  const monitor = snap.monitor.payload || {};
  const gps = monitor.gps_data || {};
  const stats = monitor.system_stats || {};
  const dsStatus = snap.dragonsync.status.payload || {};
  const drones = (snap.dragonsync.drones.payload || {}).drones || [];
  const signals = (snap.dragonsync.signals.payload || {}).signals || [];
  const hasDragonSig = snap.capabilities?.has_dragonsig !== false;
  applyDragonSigVisibility(hasDragonSig);

  document.getElementById("kit-id").textContent = kitLabel(snap.summary, dsStatus.uid) || snap.console.hostname || "Kit unavailable";
  document.getElementById("drone-count").textContent = drones.length;
  if (hasDragonSig) {
    document.getElementById("signal-count").textContent = signals.length;
  }
  setOverall(overallState(snap.services, hasDragonSig));

  renderDl("kit-summary", {
    Hostname: snap.console.hostname,
    "Kit ID": snap.summary.kit_id || "N/A",
    Callsign: snap.summary.callsign || "N/A",
    "Tablet URL": snap.access?.tether?.url || "No tether detected",
    "GPS fix": snap.summary.gps_fix ? "yes" : "no",
    "Console uptime": fmt.time(snap.console.uptime_seconds),
  });
  const activity = {
    "Current drones": drones.length,
  };
  if (hasDragonSig) activity["Current signals"] = signals.length;
  activity["GPS source"] = gps.time_source ?? dsStatus.time_source ?? "N/A";
  activity["DragonSync API"] = serviceError(snap.dragonsync.status);
  activity["Drone snapshot"] = fmt.age(ageFromSeen(snap.dragonsync.drones.seen_at, snap.generated_at));
  if (hasDragonSig) activity["Signal snapshot"] = fmt.age(ageFromSeen(snap.dragonsync.signals.seen_at, snap.generated_at));
  renderDl("activity-summary", activity);
  renderServiceList(snap.services);
  renderOperatorNotes(snap);
  renderDl("gps-position", {
    Fix: gps.gps_fix ?? dsStatus.gps_fix ?? false,
    Latitude: gps.latitude ?? dsStatus.lat ?? "N/A",
    Longitude: gps.longitude ?? dsStatus.lon ?? "N/A",
    Altitude: valueWithUnit(gps.altitude ?? dsStatus.alt, "m"),
    Speed: valueWithUnit(gps.speed ?? dsStatus.speed, "m/s"),
    Track: valueWithUnit(gps.track ?? dsStatus.track, "deg"),
    Source: gps.time_source ?? dsStatus.time_source ?? "N/A",
  });
  renderDl("system-stats", {
    CPU: valueWithUnit(stats.cpu_usage ?? dsStatus.cpu_usage, "%"),
    Memory: memoryLine(stats.memory, dsStatus),
    Disk: diskLine(stats.disk, dsStatus),
    Temperature: valueWithUnit(stats.temperature ?? dsStatus.temperature, "C"),
    Uptime: fmt.time(stats.uptime ?? dsStatus.uptime),
    "DragonSDR": dragonSdrLine(monitor.ant_sdr_temps, dsStatus),
  });
  renderDl("network-stats", networkValues(snap.console.interfaces || [], snap.access));
  renderDroneid(snap.droneid.payload);
  renderDragonsig(snap.dragonsig.payload, snap.services.dragonsig);
  renderDrones(drones);
  renderSignals(signals);
  const versionInfo = {
    Console: snap.console.version || "0.1.0",
    Hostname: snap.console.hostname,
    "Kit ID": snap.summary.kit_id || "N/A",
    Callsign: snap.summary.callsign || "N/A",
    "droneid-go": snap.droneid.payload?.version || "N/A",
  };
  renderDl("kit-identity-details", {
    "Kit ID": snap.summary.kit_id || "N/A",
    Callsign: snap.summary.callsign || "N/A",
  });
  if (hasDragonSig) {
    versionInfo.DragonSig = snap.dragonsig.payload?.version || "N/A";
  }
  versionInfo["DragonSync API"] = snap.dragonsync.status.error || "OK";
  versionInfo.Generated = new Date(snap.generated_at * 1000).toLocaleString();
  renderDl("version-info", versionInfo);
  renderUpdates(snap.updates || {});
  resumeUpgradeStatus();
}

const UPDATE_REPOS = [
  ["console", "WarDragon Console"],
  ["droneid", "droneid-go"],
  ["dragonsync", "DragonSync"],
  ["dragonsdr", "DragonSDR"],
];
const UPGRADE_CONFIRM = {
  console: "Upgrade WarDragon Console?\n\nThe console restarts during the upgrade; this page reconnects on its own.",
  droneid: "Upgrade droneid-go?\n\nDetection pauses for a few seconds while zmq-decoder restarts.",
  dragonsync: "Upgrade DragonSync?\n\nYour config.ini and gps.ini settings are carried over and a backup copy is kept. DragonSync restarts afterwards.",
  dragonsdr: "Upgrade DragonSDR?\n\nYour DragonScope license and settings are left as they are. DJI detection pauses for a few seconds while the services restart.",
};
const MOVE_DRAGONSDR_CONFIRM = "Move this kit to the new DragonSDR software?\n\nIt downloads dragonsdr_dji_droneid, copies your DragonScope license and settings over, and switches the services to it. The radio itself is not changed. If the new version does not start, the kit goes back to the old one. DJI detection pauses for a few seconds and the console restarts.";
const UPGRADE_TERMINAL = new Set(["completed", "completed_with_warnings", "failed", "refused", "up_to_date", "interrupted"]);

function renderUpdates(updates) {
  const target = document.getElementById("update-info");
  if (!updates.checked_at) {
    target.innerHTML = `<div class="subtle">Click "Check for updates" to query GitHub.</div>`;
    return;
  }
  const access = state.snapshot?.access || {};
  const busy = Boolean(state.upgrade && !state.upgrade.done) || firmwareBusy();
  let offeredUpgrade = false;
  let needsHelper = false;
  const sections = UPDATE_REPOS.map(([key, repoLabel]) => {
    const info = updates[key];
    if (!info) return "";
    const repoLink = info.repo ? `<a href="https://github.com/${escapeAttr(info.repo)}" target="_blank" rel="noopener">${escapeHtml(info.repo)}</a>` : "";
    const rows = {};
    if (info.local_version) rows["Local version"] = info.local_version;
    if (info.local_sha) rows["Local commit"] = info.local_sha;
    if (info.upstream_sha) rows[`Upstream ${info.upstream_branch || "main"}`] = info.upstream_sha;
    if (info.latest_release_tag) {
      rows["Latest release"] = info.latest_release_url
        ? `<a href="${escapeAttr(info.latest_release_url)}" target="_blank" rel="noopener">${escapeHtml(info.latest_release_tag)}</a>`
        : info.latest_release_tag;
    }
    if (info.error) rows["Status"] = `error: ${info.error}`;
    else if (info.replaces) rows["Status"] = `this kit uses the older ${escapeHtml(info.replaces)}; Upgrade moves it to the new one`;
    else if (info.update_available) {
      const link = info.compare_url || (info.latest_release_url || (info.repo ? `https://github.com/${info.repo}/releases` : ""));
      rows["Status"] = link
        ? `update available — <a href="${escapeAttr(link)}" target="_blank" rel="noopener">view changes</a>`
        : "update available";
    } else if (info.upstream_sha || info.latest_release_tag) {
      rows["Status"] = "up to date";
    }
    const items = Object.entries(rows).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join("");
    let action = "";
    if (info.update_available && !info.error && access.upgrade_allowed) {
      if (access.upgrade_helper_installed) {
        offeredUpgrade = true;
        action = `<button class="secondary upgrade-btn" type="button" data-target="${escapeAttr(key)}"${busy ? " disabled" : ""}>Upgrade</button>`;
      } else {
        needsHelper = true;
      }
    }
    return `<div class="update-row"><div class="config-header"><h3>${escapeHtml(repoLabel)}</h3>${action}</div><div class="update-repo subtle">${repoLink}</div><dl>${items}</dl></div>`;
  }).join("");
  const checked = new Date(updates.checked_at * 1000).toLocaleString();
  let notice = "";
  if (offeredUpgrade) {
    notice = `<div class="notice warn">Upgrade is for stock WarDragon installs. It pulls the latest code from GitHub and reinstalls; your DragonSync and DragonScope settings are kept. Kits with local code changes or customized services are left untouched and should be upgraded manually.</div>`;
  } else if (needsHelper) {
    notice = `<div class="notice">To upgrade from this page, run <code>sudo packaging/install.sh</code> once from the wardragon-console folder.</div>`;
  }
  target.innerHTML = `${notice}${sections}<div class="subtle update-checked">Checked ${escapeHtml(checked)}</div>`;
}

document.getElementById("update-info").addEventListener("click", (event) => {
  const button = event.target.closest(".upgrade-btn");
  if (button) startUpgrade(button.dataset.target);
});

async function startUpgrade(target) {
  if (state.upgrade && !state.upgrade.done) return;
  if (firmwareBusy()) {
    window.alert("A firmware installation is in progress. Start the upgrade after it completes.");
    return;
  }
  const moving = target === "dragonsdr" && state.snapshot?.updates?.dragonsdr?.replaces;
  const question = moving ? MOVE_DRAGONSDR_CONFIRM : UPGRADE_CONFIRM[target];
  if (!question || !window.confirm(question)) return;
  state.upgrade = { target, requestedAt: null, done: false };
  renderUpgradeProgress({ state: "starting", message: "Starting upgrade…" }, "");
  try {
    const response = await fetch(`/api/upgrade/${encodeURIComponent(target)}`, { method: "POST" });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || response.statusText);
    state.upgrade.requestedAt = payload.requested_at;
  } catch (error) {
    state.upgrade.done = true;
    renderUpgradeProgress({ state: "failed", message: error.message || String(error) }, "");
    return;
  }
  pollUpgrade();
}

async function pollUpgrade() {
  const upgrade = state.upgrade;
  if (!upgrade || upgrade.done) return;
  try {
    const response = await fetch(`/api/upgrade/${encodeURIComponent(upgrade.target)}`, { cache: "no-store" });
    const payload = await response.json();
    const status = payload.status;
    const current = status && (!upgrade.requestedAt || (status.started_at || 0) >= upgrade.requestedAt - 5);
    if (current) {
      renderUpgradeProgress(status, payload.log || "");
      if (UPGRADE_TERMINAL.has(status.state)) {
        finishUpgrade(status);
        return;
      }
    }
  } catch (error) {
    if (upgrade.target === "console") {
      renderUpgradeProgress({ state: "running", message: "Console is restarting…" }, null);
    }
  }
  setTimeout(pollUpgrade, 2000);
}

function finishUpgrade(status) {
  state.upgrade.done = true;
  const changed = status.state === "completed" || status.state === "completed_with_warnings";
  if (changed && state.upgrade.target === "console") {
    const panel = document.getElementById("upgrade-progress");
    panel.insertAdjacentHTML("beforeend", `<div class="notice ok">Reloading the page to load the new console…</div>`);
    setTimeout(() => window.location.reload(), 3000);
    return;
  }
  if (changed) checkForUpdates();
}

function renderUpgradeProgress(status, log) {
  const panel = document.getElementById("upgrade-progress");
  const label = Object.fromEntries(UPDATE_REPOS)[state.upgrade?.target] || "Upgrade";
  const tone = {
    completed: "ok",
    up_to_date: "ok",
    completed_with_warnings: "warn",
    refused: "warn",
    interrupted: "error",
    failed: "error",
  }[status.state] || "";
  const list = (items, cls) => (items && items.length)
    ? `<ul class="upgrade-list ${cls}">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`
    : "";
  const existingLog = panel.querySelector(".upgrade-log");
  const logText = log === null && existingLog ? existingLog.textContent : (log || "");
  const wasOpen = panel.querySelector("details")?.open;
  panel.innerHTML = `
    <div class="upgrade-panel">
      <h3>${escapeHtml(label)} upgrade</h3>
      <div class="notice ${tone}">${escapeHtml(status.message || status.state.replace(/_/g, " "))}</div>
      ${list(status.warnings, "warn")}
      ${list(status.notes, "")}
      ${logText ? `<details${wasOpen ? " open" : ""}><summary>Log</summary><pre class="upgrade-log">${escapeHtml(logText)}</pre></details>` : ""}
    </div>`;
  const pre = panel.querySelector(".upgrade-log");
  if (pre) pre.scrollTop = pre.scrollHeight;
}

async function resumeUpgradeStatus() {
  if (state.upgradeResumeChecked) return;
  state.upgradeResumeChecked = true;
  const access = state.snapshot?.access || {};
  if (!access.upgrade_allowed || !access.upgrade_helper_installed) return;
  for (const [target] of UPDATE_REPOS) {
    try {
      const response = await fetch(`/api/upgrade/${encodeURIComponent(target)}`, { cache: "no-store" });
      const payload = await response.json();
      const status = payload.status;
      if (!status) continue;
      const recent = status.finished_at && Date.now() / 1000 - status.finished_at < 600;
      if (status.state === "running" || recent) {
        state.upgrade = { target, requestedAt: null, done: status.state !== "running" };
        renderUpgradeProgress(status, payload.log || "");
        if (status.state === "running") pollUpgrade();
        return;
      }
    } catch (error) {
      return;
    }
  }
}

async function checkForUpdates() {
  const button = document.getElementById("check-updates");
  const target = document.getElementById("update-info");
  if (button.dataset.busy === "1") return;
  button.dataset.busy = "1";
  button.disabled = true;
  const previous = target.innerHTML;
  target.innerHTML = `<div class="subtle">Checking GitHub…</div>`;
  try {
    const response = await fetch("/api/updates/check", { method: "POST" });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || response.statusText);
    state.snapshot = state.snapshot || {};
    state.snapshot.updates = payload;
    renderUpdates(payload);
  } catch (error) {
    target.innerHTML = `<div class="notice error">Update check failed: ${escapeHtml(error.message || String(error))}</div>${previous}`;
  } finally {
    delete button.dataset.busy;
    button.disabled = false;
  }
}

function renderServiceList(services) {
  const labels = { monitor: "wardragon_monitor", droneid: "droneid-go", dragonsig: "DragonSig" };
  const hasDragonSig = state.snapshot?.capabilities?.has_dragonsig !== false;
  document.getElementById("service-list").innerHTML = Object.entries(services)
    .filter(([key]) => hasDragonSig || key !== "dragonsig")
    .map(([key, service]) => `
    <div class="status-row">
      <span class="status-dot ${stateClass(service.state)}"></span>
      <strong>${labels[key] || key}</strong>
      <span class="pill">${service.state.replace("_", " ")} · ${fmt.age(service.age_seconds)}</span>
    </div>
  `).join("");
}

function renderOperatorNotes(snap) {
  const hasDragonSig = snap.capabilities?.has_dragonsig !== false;
  const notes = [];
  if (snap.access?.tether?.stable_url) {
    notes.push(`Tablet stable URL: ${snap.access.tether.stable_url} (preferred for shipped tablets)`);
  } else if (snap.access?.tether?.url) {
    notes.push(`Tablet tether access is available at ${snap.access.tether.url}`);
  } else if (snap.access?.tether?.enabled) {
    notes.push("No USB tether detected. Use the local display at http://localhost:4280/ or try wardragon.local after tethering.");
  }
  if (!snap.summary.gps_fix) {
    notes.push("No live GPS fix reported. Check the GPS tab for static position or gpsd state.");
  }
  const serviceStates = Object.entries(snap.services || {})
    .filter(([key]) => hasDragonSig || key !== "dragonsig")
    .filter(([, value]) => value.state === "DEGRADED" || value.state === "NOT_PRESENT");
  serviceStates.forEach(([name, value]) => {
    notes.push(`${name} is ${value.state.replace("_", " ").toLowerCase()}.`);
  });
  UPDATE_REPOS.forEach(([key, label]) => {
    if (snap.updates?.[key]?.update_available) {
      notes.push(`${label} update available — see Version tab.`);
    }
  });
  if (!notes.length) {
    notes.push("No operator action flagged by the console.");
  }
  document.getElementById("operator-notes").innerHTML = notes.map((note) => `<div class="note">${escapeHtml(note)}</div>`).join("");
}

// Receivers shown on the Receivers tab and their operator-facing labels.
// Newer WarDragon kits do not ship UART or Sniffle sources, and their
// presence in the UI has been confusing operators — so we filter to just
// the three receivers that are relevant. Keys match droneid-go's source
// names (lowercase). Order controls display order.
const RECEIVER_LABELS = { wifi: "WiFi", ble: "BLE", dji: "DragonSDR" };
const RECEIVER_ORDER = ["wifi", "ble", "dji"];

function renderDroneid(health) {
  const target = document.getElementById("droneid-sources");
  if (!health || !health.sources) {
    target.innerHTML = `<div class="subtle">No health snapshot</div>`;
    return;
  }
  const rows = Object.entries(health.sources)
    .filter(([key]) => key.toLowerCase() in RECEIVER_LABELS)
    .sort(([a], [b]) => RECEIVER_ORDER.indexOf(a.toLowerCase()) - RECEIVER_ORDER.indexOf(b.toLowerCase()))
    .map(([key, source]) => {
    // Prefer state_str for the running-vs-disabled decision. Observed in the
    // field: droneid-go can leave `enabled: false` even when a receiver is
    // clearly running (state_str=connected, messages flowing). Trusting
    // state_str first avoids showing "disabled" for a receiver we can see
    // is decoding traffic. Only fall back to the enabled flag when state_str
    // is empty; only report "disabled" when nothing indicates activity.
    const state = (source.state_str || "").toLowerCase();
    const activeStates = new Set(["connected", "connecting", "reconnecting"]);
    const isActive = activeStates.has(state) || (source.enabled && state !== "disabled");
    const label = isActive ? (source.state_str || "unknown") : (source.state_str || "disabled");
    const displayName = RECEIVER_LABELS[key.toLowerCase()] || source.name || key;
    return `
    <div class="receiver-row">
      <span class="status-dot ${isActive ? sourceStateClass(source.state_str) : ""}"></span>
      <div>
        <strong>${escapeHtml(displayName)}</strong>
        <div class="subtle">${escapeHtml(label)}</div>
      </div>
      <span class="pill">${fmt.number(source.messages_per_sec || 0, 2)}/s · ${source.messages_total || 0}</span>
    </div>`;
    }).join("");
  target.innerHTML = rows || `<div class="subtle">No receivers to display</div>`;
}

function renderDragonsig(health, service) {
  if (!health) {
    renderDl("dragonsig-health", { State: service.state, "Last health": fmt.age(service.age_seconds) });
    return;
  }
  renderDl("dragonsig-health", {
    State: service.state,
    Phase: health.phase || "N/A",
    Mode: health.mode || "N/A",
    "SDR OK": health.sdr_ok ?? "N/A",
    "Noise floor": valueWithUnit(health.noise_floor_db, "dB"),
    Gain: valueWithUnit(health.gain_db, "dB"),
    FPV: health.fpv_detections ?? 0,
    SIK: health.sik_detections ?? 0,
    Version: health.version || "N/A",
  });
}

function renderDrones(drones) {
  if (!drones.length) {
    document.getElementById("drones-table").innerHTML = `<div class="subtle">No current drones</div>`;
    return;
  }
  document.getElementById("drones-table").innerHTML = table(["ID", "Type", "Transport", "RSSI", "Frequency", "Updated"],
    drones.map((drone) => [
      drone.id || "N/A",
      drone.ua_type_name || drone.description || "N/A",
      drone.transport || "N/A",
      drone.rssi ?? "N/A",
      drone.freq || "N/A",
      drone.last_update_time ? new Date(drone.last_update_time * 1000).toLocaleTimeString() : (drone.observed_at || "N/A"),
    ]));
}

function renderSignals(signals) {
  if (!signals.length) {
    document.getElementById("signals-table").innerHTML = `<div class="subtle">No current signals</div>`;
    return;
  }
  // Contact first: source says how a detection was confirmed, which every
  // contact of a kind shares. The callsign names which link it actually is.
  document.getElementById("signals-table").innerHTML = table(["Contact", "Source", "Frequency", "RSSI", "Type", "Updated"],
    signals.map((signal) => [
      signal.callsign || signal.alert_id || signal.uid || "N/A",
      signal.source || signal.seen_by || "N/A",
      signal.freq || signal.frequency || signal.center_hz || "N/A",
      signal.rssi ?? "N/A",
      signal.track_type || signal.signal_type || signal.type || "signal",
      signal.last_update_time ? new Date(signal.last_update_time * 1000).toLocaleTimeString() : (signal.timestamp || "N/A"),
    ]));
}

function renderConfig() {
  const config = state.config;
  const toggle = document.getElementById("write-toggle");
  const notice = document.getElementById("config-status");
  if (!config) return;

  toggle.classList.toggle("active", state.writeMode);
  toggle.disabled = !config.write_allowed;
  const restartButton = document.getElementById("restart-dragonsync");
  restartButton.disabled = !config.restart_allowed;
  restartButton.title = config.restart_allowed ? "Restart DragonSync from this console" : "Restart is only available on the local console";
  notice.className = "notice";
  notice.textContent = config.write_allowed
    ? (state.writeMode ? "Read/write mode" : (state.restartNeeded ? "DragonSync restart recommended" : "Read-only mode"))
    : "Config writes disabled for this server bind";
  document.getElementById("cert-upload").style.display = state.writeMode && config.write_allowed ? "block" : "none";

  document.getElementById("config-files").innerHTML = config.forms.map((form) => {
    if (!form.exists) {
      return `<article class="config-editor"><div class="config-header"><div><h2>${form.name}</h2><div class="config-path">${form.path}</div></div></div><div class="notice error">Missing</div></article>`;
    }
    return `<article class="config-editor">
      <div class="config-header">
        <div><h2>${form.name}</h2><div class="config-path">${form.path}</div></div>
        <button type="button" data-save="${form.name}" ${state.writeMode && config.write_allowed ? "" : "disabled"}>Save</button>
      </div>
      ${form.groups.map((group) => renderConfigGroup(form.name, group, state.writeMode && config.write_allowed)).join("")}
    </article>`;
  }).join("");

  document.querySelectorAll("[data-save]").forEach((button) => {
    button.addEventListener("click", () => saveConfig(button.dataset.save));
  });
}

async function saveConfig(name) {
  const notice = document.getElementById("config-status");
  const button = document.querySelector(`[data-save="${CSS.escape(name)}"]`);
  if (button && button.dataset.busy === "1") return;
  if (button) {
    button.dataset.busy = "1";
    button.disabled = true;
  }
  const values = {};
  document.querySelectorAll(`[data-config-file="${CSS.escape(name)}"]`).forEach((input) => {
    if (input.type === "checkbox") {
      values[input.dataset.key] = input.checked;
    } else {
      values[input.dataset.key] = input.value;
    }
  });
  try {
    const response = await fetch(`/api/config/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values),
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || response.statusText);
    notice.className = "notice ok";
    if (payload.unchanged) {
      notice.textContent = `${name}: no changes to save`;
    } else {
      notice.textContent = `Saved ${name}; DragonSync restart required${payload.backup_path ? ` · backup ${payload.backup_path}` : ""}`;
      state.restartNeeded = true;
    }
    await loadConfig();
  } catch (error) {
    notice.className = "notice error";
    notice.textContent = `Save failed: ${error.message || error}`;
  } finally {
    if (button) {
      delete button.dataset.busy;
      button.disabled = false;
    }
  }
}

async function uploadCertificate() {
  const notice = document.getElementById("config-status");
  const fileInput = document.getElementById("cert-file");
  const file = fileInput.files[0];
  if (!file) {
    notice.className = "notice error";
    notice.textContent = "Choose a certificate file first.";
    return;
  }
  try {
    const headers = {
      "Content-Type": "application/octet-stream",
      "X-Cert-Role": document.getElementById("cert-role").value,
      "X-Filename": file.name,
    };
    const password = document.getElementById("cert-password").value;
    if (password) headers["X-P12-Password"] = password;
    const response = await fetch("/api/certs/tak", {
      method: "POST",
      headers,
      body: await file.arrayBuffer(),
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || response.statusText);
    state.restartNeeded = true;
    notice.className = "notice ok";
    notice.textContent = `Uploaded certificate to ${payload.path}; DragonSync restart required`;
    fileInput.value = "";
    await loadConfig();
  } catch (error) {
    notice.className = "notice error";
    notice.textContent = `Upload failed: ${error.message || error}`;
  }
}

async function restartDragonSync() {
  const notice = document.getElementById("config-status");
  notice.className = "notice";
  notice.textContent = "Restarting DragonSync...";
  try {
    const response = await fetch("/api/actions/restart-dragonsync", { method: "POST" });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.stderr || payload.error || response.statusText);
    state.restartNeeded = false;
    notice.className = "notice ok";
    notice.textContent = "DragonSync restart requested.";
  } catch (error) {
    notice.className = "notice error";
    notice.textContent = `Restart failed: ${error.message || error}`;
  }
}

function renderConfigGroup(fileName, group, enabled) {
  return `<div class="config-group">
    <h3>${escapeHtml(group.title)}</h3>
    <div class="config-grid">
      ${group.fields.map((field) => renderConfigField(fileName, field, enabled)).join("")}
    </div>
  </div>`;
}

function renderConfigField(fileName, field, enabled) {
  const attrs = `data-config-file="${escapeAttr(fileName)}" data-key="${escapeAttr(field.key)}" ${enabled ? "" : "disabled"}`;
  const title = field.help ? ` title="${escapeAttr(field.help)}"` : "";
  const help = field.help ? `<small>${escapeHtml(field.help)}</small>` : "";
  if (field.kind === "bool") {
    const checked = ["true", "1", "yes", "on"].includes(String(field.value).toLowerCase()) ? "checked" : "";
    return `<label class="form-check"${title}><input type="checkbox" ${attrs} ${checked}> <span>${escapeHtml(field.label)}</span>${help}</label>`;
  }
  if (field.kind === "select") {
    return `<label class="form-field"${title}><span>${escapeHtml(field.label)}</span><select ${attrs}>${
      field.options.map((option) => `<option value="${escapeAttr(option)}" ${String(field.value).toUpperCase() === option ? "selected" : ""}>${escapeHtml(option || "Disabled")}</option>`).join("")
    }</select>${help}</label>`;
  }
  const type = field.kind === "password" ? "password" : (field.kind === "int" || field.kind === "float" ? "number" : "text");
  const step = field.kind === "float" ? "any" : "1";
  if (field.kind === "password") {
    const id = `secret-${fileName}-${field.key}`.replace(/[^A-Za-z0-9_-]/g, "_");
    return `<label class="form-field"${title}><span>${escapeHtml(field.label)}</span><div class="password-wrap"><input id="${id}" type="password" step="${step}" value="${escapeAttr(field.value)}" ${attrs}><button type="button" data-reveal="${id}">Show</button></div>${help}</label>`;
  }
  return `<label class="form-field"${title}><span>${escapeHtml(field.label)}</span><input type="${type}" step="${step}" value="${escapeAttr(field.value)}" ${attrs}>${help}</label>`;
}

function renderDl(id, values) {
  document.getElementById(id).innerHTML = Object.entries(values).map(([key, value]) => `
    <dt>${escapeHtml(key)}</dt><dd>${escapeHtml(display(value))}</dd>
  `).join("");
}

function table(headers, rows) {
  return `<table><thead><tr>${headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead><tbody>${
    rows.map((row) => `<tr>${row.map((cell, index) => `<td data-label="${escapeAttr(headers[index] || "")}">${escapeHtml(display(cell))}</td>`).join("")}</tr>`).join("")
  }</tbody></table>`;
}

function setOverall(value) {
  const normalized = value.toLowerCase();
  document.getElementById("overall-state").textContent = value.replace("_", " ");
  document.getElementById("overall-dot").className = `status-dot ${stateClass(normalized)}`;
}

function overallState(services, hasDragonSig = true) {
  const entries = Object.entries(services).filter(([key]) => hasDragonSig || key !== "dragonsig");
  const values = entries.map(([, item]) => item.state);
  if (values.includes("DEGRADED")) return "DEGRADED";
  if (values.includes("STARTING")) return "STARTING";
  if (values.includes("HEALTHY")) return "HEALTHY";
  return "NOT_PRESENT";
}

function applyDragonSigVisibility(hasDragonSig) {
  const dragonsigCard = document.getElementById("card-dragonsig");
  const signalsTab = document.getElementById("tab-signals");
  const signalsMetric = document.getElementById("metric-signals");
  const receiversGrid = document.getElementById("receivers-grid");
  const show = hasDragonSig ? "" : "none";
  if (dragonsigCard) dragonsigCard.style.display = show;
  if (signalsTab) signalsTab.style.display = show;
  if (signalsMetric) signalsMetric.style.display = hasDragonSig ? "" : "none";
  // If DragonSig is hidden, expand droneid-go to fill the row rather than
  // leaving a big empty second column on the Receivers tab.
  if (receiversGrid) receiversGrid.classList.toggle("one", !hasDragonSig);
  // If the user is currently viewing the Signals tab and DragonSig has just
  // been reported as unavailable, redirect them to Overview.
  if (!hasDragonSig && signalsTab) {
    const activeTab = document.querySelector(".tab.active");
    if (activeTab && activeTab.dataset.tab === "signals") {
      document.querySelector('.tab[data-tab="overview"]').click();
    }
  }
}

function stateClass(value) {
  return `state-${String(value || "").toLowerCase()}`;
}

function sourceStateClass(value) {
  if (value === "connected") return "state-healthy";
  if (value === "connecting" || value === "reconnecting") return "state-starting";
  if (value === "error" || value === "dead") return "state-error";
  return "";
}

function valueWithUnit(value, unit) {
  if (value === undefined || value === null || value === "N/A") return "N/A";
  return `${value} ${unit}`;
}

function memoryLine(memory, status) {
  if (memory && memory.total) return `${fmt.bytes(memory.used)} / ${fmt.bytes(memory.total)} (${fmt.number(memory.percent)}%)`;
  if (status.memory_total) return `${fmt.bytes(status.memory_total - status.memory_available)} / ${fmt.bytes(status.memory_total)}`;
  return "N/A";
}

function diskLine(disk, status) {
  if (disk && disk.total) return `${fmt.bytes(disk.used)} / ${fmt.bytes(disk.total)} (${fmt.number(disk.percent)}%)`;
  if (status.disk_total) return `${fmt.bytes(status.disk_used)} / ${fmt.bytes(status.disk_total)}`;
  return "N/A";
}

function dragonSdrLine(temps, status) {
  const pluto = temps?.pluto_temp ?? status.pluto_temp;
  const zynq = temps?.zynq_temp ?? status.zynq_temp;
  if (pluto === undefined && zynq === undefined) return "N/A";
  return `RF ${display(pluto)} C · Zynq ${display(zynq)} C`;
}

function networkValues(interfaces, access) {
  const values = {
    "Local URL": access?.local_url || "http://127.0.0.1:4280/",
    "Tablet URL": access?.tether?.url || "No tether detected",
  };
  if (access?.tether?.stable_url) {
    values["Stable tablet URL"] = access.tether.stable_url;
  }
  interfaces.forEach((iface) => {
    values[iface.name] = `${iface.ipv4}${iface.tether_kind ? ` · ${iface.tether_kind}` : ""}`;
  });
  return values;
}

function tetherInterfaceLine(iface) {
  if (!iface) return "N/A";
  return `${iface.name} ${iface.ipv4}${iface.tether_kind ? ` (${iface.tether_kind})` : ""}`;
}

function ageFromSeen(seenAt, now) {
  if (!seenAt) return null;
  return now - seenAt;
}

function serviceError(entry) {
  return entry.error || (entry.seen_at ? "OK" : "No snapshot");
}

function display(value) {
  if (value === true) return "yes";
  if (value === false) return "no";
  if (value === null || value === undefined || value === "") return "N/A";
  return String(value);
}

function escapeHtml(value) {
  return display(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  }[char]));
}

// For HTML attribute values: preserves empty strings as-is. escapeHtml routes
// through display() which turns "" into "N/A" — fine for table cells, fatal
// for <option value="">, <input value="">, etc.
function escapeAttr(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return text.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  }[char]));
}

loadSnapshot();
setInterval(loadSnapshot, 2000);

// ---------------------------------------------------------------------------
// Firmware Upgrades: BLE dongle firmware from a WarDragon package (.wdpkg).
// droneid-go (through the root wardragon-firmware helper) does every check
// that keeps a dongle safe; this card uploads, shows the check, and follows
// the install.

const FIRMWARE_TERMINAL = new Set(["completed", "completed_with_warnings", "failed", "interrupted"]);
const FIRMWARE_STEPS = { erase: "Erasing", write: "Writing", verify: "Verifying" };

state.firmware = { devices: null, loading: false, port: null, check: null, job: null, error: null };

function firmwareBusy() {
  return Boolean(state.firmware.job && !state.firmware.job.done);
}

function firmwareAccess() {
  const access = state.snapshot?.access || {};
  if (!access.upgrade_allowed) return "Firmware installation is disabled for this connection.";
  if (!access.firmware_helper_installed) return "To install firmware from this page, run <code>sudo packaging/install.sh</code> once from the wardragon-console folder.";
  return "";
}

async function loadFirmware() {
  const fw = state.firmware;
  if (!state.snapshot) {
    // Permissions arrive with the first snapshot.
    setTimeout(loadFirmware, 500);
    return;
  }
  const blocked = firmwareAccess();
  if (blocked) {
    fw.devices = null;
    fw.error = blocked;
    renderFirmware();
    return;
  }
  if (fw.loading) return;
  fw.loading = true;
  fw.error = null;
  renderFirmware();
  try {
    const response = await fetch("/api/firmware/devices", { method: "POST" });
    const payload = await response.json();
    if (!payload.ok) throw new Error(payload.error || response.statusText);
    fw.devices = payload.devices || [];
    const updatable = fw.devices.filter((d) => d.can_flash);
    if (!updatable.some((d) => d.port === fw.port)) fw.port = updatable.length ? updatable[0].port : null;
  } catch (error) {
    fw.devices = null;
    fw.error = escapeHtml(error.message || String(error));
  } finally {
    fw.loading = false;
  }
  renderFirmware();
  if (!fw.job) resumeFirmwareStatus();
}

function firmwareLabel(d) {
  if (d.firmware) return `Sniffle ${d.firmware}${d.firmware_plus ? "+" : ""}`;
  return "";
}

function renderFirmware() {
  const fw = state.firmware;
  const list = document.getElementById("firmware-devices");
  const pick = document.getElementById("firmware-pick");
  const updatable = (fw.devices || []).filter((d) => d.can_flash);
  pick.hidden = !fw.devices || !updatable.length;
  pick.disabled = firmwareBusy() || fw.checking || Boolean(state.upgrade && !state.upgrade.done);
  if (fw.loading && !fw.devices) {
    list.innerHTML = `<div class="subtle">Detecting BLE dongles…</div>`;
    return;
  }
  if (fw.error) {
    list.innerHTML = `<div class="notice">${fw.error}</div>`;
    return;
  }
  if (!fw.devices) {
    list.innerHTML = "";
    return;
  }
  if (!fw.devices.length) {
    list.innerHTML = `<div class="subtle">No supported BLE dongle detected.</div>`;
    return;
  }
  const choose = updatable.length > 1 && !fw.check && !firmwareBusy();
  list.innerHTML = fw.devices.map((d) => {
    const chip = d.expected_chip ? ` · ${escapeHtml(d.expected_chip)} chip` : "";
    // Child processes can inherit the port, so list each service once.
    const users = [...new Set((d.in_use_by || []).map((u) => u.unit || u.name))];
    const detail = d.can_flash
      ? `BLE receiver · ${escapeHtml(d.port)}${chip}${users.length ? ` · in use by ${escapeHtml(users.join(", "))}` : ""}`
      : `${escapeHtml(d.port)} · firmware installation is not supported for this dongle`;
    const busyHere = firmwareBusy() && fw.job.port === d.port;
    const label = busyHere ? "Installing…" : firmwareLabel(d);
    const pill = label ? `<span class="pill ok">${escapeHtml(label)}</span>` : "";
    const radio = choose && d.can_flash
      ? `<input type="radio" name="firmware-port" value="${escapeAttr(d.port)}"${d.port === fw.port ? " checked" : ""}>`
      : "";
    return `<div class="fw-device"><label>${radio}<span><strong>${escapeHtml(d.name)}</strong><div class="subtle">${detail}</div></span></label>${pill}</div>`;
  }).join("");
}

document.getElementById("firmware-devices").addEventListener("change", (event) => {
  if (event.target.name === "firmware-port") state.firmware.port = event.target.value;
});

document.getElementById("firmware-pick").addEventListener("click", () => {
  if (firmwareBusy()) return;
  document.getElementById("firmware-file").click();
});

document.getElementById("firmware-file").addEventListener("change", async (event) => {
  const input = event.target;
  const file = input.files && input.files[0];
  input.value = "";
  if (!file) return;
  const fw = state.firmware;
  const port = fw.port;
  if (!port) return;
  fw.check = null;
  fw.checking = true;
  renderFirmware();
  const panel = document.getElementById("firmware-panel");
  panel.innerHTML = `<div class="fw-box"><div class="subtle">Verifying ${escapeHtml(file.name)} for this dongle…</div></div>`;
  try {
    const response = await fetch("/api/firmware/check", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Port": port },
      body: file,
    });
    const payload = await response.json();
    if (!payload.ok) throw new Error(payload.error || response.statusText);
    fw.check = { ...payload, fileName: file.name };
    renderFirmwareCheck();
  } catch (error) {
    panel.innerHTML = `<div class="fw-box"><h3>${escapeHtml(file.name)}</h3><div class="notice error">This package cannot be installed: ${escapeHtml(error.message || String(error))}</div></div>`;
  } finally {
    fw.checking = false;
    renderFirmware();
  }
});

function renderFirmwareCheck() {
  const c = state.firmware.check;
  const panel = document.getElementById("firmware-panel");
  if (!c) {
    panel.innerHTML = "";
    return;
  }
  const pkg = c.package || {};
  const dev = c.device || {};
  const plat = c.platform || {};
  const rows = {
    Package: `${escapeHtml(c.fileName)} · version ${escapeHtml(pkg.version || "?")}`,
    "For this dongle": `${escapeHtml(plat.name || "?")} <span class="pill ok">Verified for this board and chip</span>`,
  };
  if (pkg.notes) rows.Notes = escapeHtml(pkg.notes);
  const items = Object.entries(rows).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join("");
  const upgrading = Boolean(state.upgrade && !state.upgrade.done);
  panel.innerHTML = `
    <div class="fw-box">
      <h3>${escapeHtml(pkg.name || "Firmware package")}</h3>
      <dl>${items}</dl>
      <div class="fw-actions">
        <button class="fw-install" type="button" id="firmware-install"${upgrading ? " disabled" : ""}>Install on the ${escapeHtml(dev.name || "dongle")}</button>
        <button type="button" id="firmware-cancel">Cancel</button>
      </div>
      <div class="subtle" style="margin-top:6px">${upgrading ? "A software upgrade is in progress. Install the firmware after it completes." : "Installation takes about 30 seconds. BLE detection is paused during installation; WiFi and DJI detection continue."}</div>
    </div>`;
  document.getElementById("firmware-cancel").addEventListener("click", () => {
    state.firmware.check = null;
    renderFirmwareCheck();
    renderFirmware();
  });
  document.getElementById("firmware-install").addEventListener("click", startFirmwareInstall);
}

async function startFirmwareInstall() {
  const fw = state.firmware;
  const c = fw.check;
  if (!c || firmwareBusy()) return;
  const dev = c.device || {};
  const question = `Install ${c.package?.name || "this firmware"} (${c.platform?.name || ""}) on the ${dev.name || "dongle"} at ${c.port}?\n\nBLE detection will be paused for about 30 seconds. Do not disconnect the dongle during installation.`;
  if (!window.confirm(question)) return;
  fw.job = { port: c.port, requestedAt: null, done: false };
  fw.check = null;
  renderFirmware();
  renderFirmwareJob({ state: "running", message: "Starting installation…", package: c.package, build: c.platform?.name }, "");
  try {
    const response = await fetch("/api/firmware/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ port: c.port }),
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || response.statusText);
    fw.job.requestedAt = payload.requested_at;
  } catch (error) {
    fw.job.done = true;
    renderFirmwareJob({ state: "failed", message: error.message || String(error) }, "");
    renderFirmware();
    return;
  }
  pollFirmware();
}

async function pollFirmware() {
  const job = state.firmware.job;
  if (!job || job.done) return;
  try {
    const response = await fetch("/api/firmware/status", { cache: "no-store" });
    const payload = await response.json();
    const status = payload.status;
    const current = status && (!job.requestedAt || (status.started_at || 0) >= job.requestedAt - 5);
    if (current) {
      renderFirmwareJob(status, payload.log || "");
      if (FIRMWARE_TERMINAL.has(status.state)) {
        job.done = true;
        renderFirmware();
        setTimeout(loadFirmware, 1500);
        return;
      }
    }
  } catch (error) {
    // keep polling; the console may be busy
  }
  setTimeout(pollFirmware, 1000);
}

function renderFirmwareJob(status, log) {
  const panel = document.getElementById("firmware-panel");
  const pkg = status.package || {};
  const title = pkg.name ? `${pkg.name}${pkg.version ? ` ${pkg.version}` : ""}` : "Firmware install";
  const tone = { completed: "ok", completed_with_warnings: "warn", failed: "error", interrupted: "error" }[status.state] || "";
  const running = status.state === "running";
  let bar = "";
  const p = status.progress;
  if (running && p && p.total > 0) {
    const pct = p.stage === "write" ? Math.round((p.done / p.total) * 100) : p.stage === "verify" ? 100 : 0;
    bar = `<div class="subtle">${escapeHtml(FIRMWARE_STEPS[p.stage] || p.stage)}${p.stage === "write" ? ` ${pct}%` : "…"}</div><div class="fw-bar"><div style="width:${pct}%"></div></div>`;
  }
  const result = status.result || {};
  const rows = {};
  if (!running && status.state.startsWith("completed")) {
    rows.Written = `${escapeHtml(status.build || result.platform || "")}${result.chip?.part ? ` to a ${escapeHtml(result.chip.part)}` : ""}`;
    rows.Verified = "Full flash checksum matches";
    rows["Radio check"] = `${escapeHtml(result.heard_packets ?? 0)} Bluetooth packets received in 3 seconds`;
    if (result.backup) rows["Previous firmware"] = `Saved to ${escapeHtml(result.backup)}`;
  }
  const items = Object.keys(rows).length
    ? `<dl>${Object.entries(rows).map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join("")}</dl>`
    : "";
  const warnings = (status.warnings || []).length
    ? `<ul class="upgrade-list warn">${status.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`
    : "";
  const message = running
    ? escapeHtml(status.message || "Installing…")
    : escapeHtml(status.state === "completed" || status.state === "completed_with_warnings" ? "Firmware installed and verified." : status.message || status.state);
  const wasOpen = panel.querySelector("details")?.open;
  panel.innerHTML = `
    <div class="fw-box">
      <h3>${running ? "Installing " : ""}${escapeHtml(title)}</h3>
      ${bar}
      <div class="notice ${tone}">${message}</div>
      ${running ? `<div class="subtle">Do not disconnect the dongle during installation. If the installation fails, it can be safely repeated.</div>` : ""}
      ${warnings}
      ${items}
      ${log ? `<details${wasOpen ? " open" : ""}><summary>Log</summary><pre class="upgrade-log">${escapeHtml(log)}</pre></details>` : ""}
    </div>`;
  const pre = panel.querySelector(".upgrade-log");
  if (pre) pre.scrollTop = pre.scrollHeight;
}

async function resumeFirmwareStatus() {
  try {
    const response = await fetch("/api/firmware/status", { cache: "no-store" });
    const payload = await response.json();
    const status = payload.status;
    if (!status || state.firmware.job) return;
    const recent = status.finished_at && Date.now() / 1000 - status.finished_at < 600;
    if (status.state === "running" || recent) {
      state.firmware.job = { port: status.port, requestedAt: null, done: status.state !== "running" };
      renderFirmwareJob(status, payload.log || "");
      renderFirmware();
      if (status.state === "running") pollFirmware();
    }
  } catch (error) {
    // nothing to resume
  }
}
