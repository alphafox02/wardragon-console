# WarDragon Console

## A note

I built and maintain the open-source components in this repository. The WarDragon Pro and Elite commercial kits include additional in-house capabilities that are not detailed here and are not covered by the license of this repository.

For production evaluation or procurement, please contact [cemaxecuter.com](https://cemaxecuter.com). The open-source work in this repository remains open, and contributions are welcome.

— Aaron

---

A local web console for [WarDragon](https://github.com/alphafox02/WarDragon) drone detection kits. It runs on the kit and answers two questions: is this kit healthy, and what is it seeing right now? It also lets an operator with physical access (HDMI/keyboard, USB tether tablet, or SSH tunnel) edit a curated subset of DragonSync and DragonScope configuration without ever touching the raw files by hand.

## Current Scope

Health dashboard from ZMQ snapshots:

- `tcp://127.0.0.1:4225` `wardragon_monitor` system/GPS/DragonSDR status
- `tcp://127.0.0.1:4227` `droneid-go` health
- `tcp://127.0.0.1:4228` DragonSig health

Drone and signal summaries from DragonSync HTTP:

- `GET /status`
- `GET /drones`
- `GET /signals`

Curated read/write config editing:

- `<DragonSync>/config.ini` and `<DragonSync>/gps.ini` (INI). Schema-validated form on the Config tab; secrets masked on non-loopback listeners.
- `<DragonScope>/dragonscope.cfg` (JSON). Remote URL, license key, listen address/port on the DragonScope tab. DragonScope re-reads every ~30 s — no service restart needed after save.

Operator actions:

- Restart `dragonsync.service` from the UI (via a narrow sudoers rule).
- Upload TAK PKCS#12 / PEM / key / CA files. Stored under `<DragonSync>/certs/` mode 0700 and written into `config.ini` as absolute paths.
- Check for newer versions of WarDragon Console, droneid-go and DragonSync against the upstream GitHub repos, and optionally upgrade a stock install in place (see [Updating](#updating)).

The console does **not** subscribe to high-rate drone/signal ZMQ ports and does not query systemd for service state. It never updates code on its own; an upgrade only runs when the operator presses the button.

## Install on a kit

If you have not cloned it yet, drop the checkout next to DragonSync inside the WarDragon directory and run the installer. The directory name is **lowercase** `wardragon-console`, matching the repo name and the on-kit install path under `/opt`:

```bash
cd ~/WarDragon
git clone https://github.com/alphafox02/wardragon-console.git
cd wardragon-console
sudo packaging/install.sh
```

The installer is opinionated and built for the WarDragon kit layout. It assumes a user named `dragon`, with DragonSync at `/home/dragon/WarDragon/DragonSync`. Override with `WARDRAGON_USER=<name>` and `WARDRAGON_DRAGONSYNC_DIR=/path` if you have a different layout — or just run the installer on a TTY and it will prompt for the user. Non-default values are best-effort: DragonSync itself was built around `dragon`, so a different user means you also took on the path mapping for DragonSync. The installer exits cleanly if the chosen user does not exist.

`install.sh` is idempotent — re-run it any time you change packaging files, pull a new version, or want to refresh the systemd unit and sudoers.

What it does:

- apt-installs anything missing from `python3 python3-zmq rsync avahi-daemon avahi-utils python3-dbus python3-gi gir1.2-glib-2.0`. No pip and no virtualenv on the kit.
- Copies source to `/opt/wardragon-console` and creates a `/usr/local/bin/wardragon-console` wrapper.
- Installs `wardragon-console.service` (templated to the chosen user and DragonSync / DragonScope paths). Runs as that user, not root.
- Installs the tether-alias helper at `/usr/local/bin/wardragon-tether-alias` for the stable-URL feature (see below).
- Installs the upgrade helper at `/usr/local/bin/wardragon-upgrade` (see [Updating](#updating)).
- Installs `/etc/sudoers.d/wardragon-console` with narrow rules: the service account may run `systemctl restart dragonsync.service`, `wardragon-tether-alias add|del`, and `wardragon-upgrade start <console|droneid|dragonsync|dragonsdr>`, and nothing else.
- Publishes `wardragon.local` on the LAN via Avahi (`packaging/avahi/wardragon-console.service`) and a small CNAME publisher unit (`wardragon-avahi-alias.service`) that adds the alias over the Avahi D-Bus API — no `/etc/hostname` change.
- Pins `wardragon.local` to `127.0.0.1` in `/etc/hosts` on the kit only, so the kit's own browser always reaches loopback. Remote clients ignore this entry.
- Sets `deny-interfaces=` in `/etc/avahi/avahi-daemon.conf` to the kit's current docker bridges and veth pairs, so Avahi only announces on real interfaces. Re-run `install.sh` if you create new docker networks later.
- Auto-detects whether DragonScope lives in `dragonsdr_dji_droneid` (current convention) or `antsdr_dji_droneid` (legacy) by reading the running `dragonscope.service` unit; overrides via `WARDRAGON_DRAGONSCOPE_DIR`.
- Creates `<DragonSync>/certs` (mode 0700, owned by the service user) for TAK certificate uploads.

### Hardening trade-off

The packaged systemd unit deliberately runs the console with **`NoNewPrivileges=no`** and minimal Protect/Restrict directives (`PrivateTmp=true` and that is mostly it). Most of the obvious systemd hardening (`ProtectKernelTunables=`, `RestrictNamespaces=`, `RestrictAddressFamilies=`, `LockPersonality=`, `RestrictRealtime=`, etc.) implicitly enables `NoNewPrivileges=yes`, which would silently break sudo for both the DragonSync restart and the tether-alias claim. The kit trust model is "physical/local access = trust"; the kept directives (`User=dragon` non-root, `PrivateTmp`) still meaningfully constrain damage. If you ever need stronger isolation, the right architecture is a separate root-running helper daemon talking to the console over a Unix socket, not extra `Protect*` directives.

### Optional helper: GPS as backup time source

`packaging/setup-time-sync.sh` is a separate, operator-run helper. It is **not** invoked by `install.sh` because it touches system-wide time configuration, and that is your call. Run it once per fresh kit image:

```bash
sudo packaging/setup-time-sync.sh
```

What it does (idempotent — safe to re-run):

- apt-installs `chrony`, `gpsd`, `gpsd-clients` if missing.
- Sets `START_DAEMON="true"`, `USBAUTO="true"`, `GPSD_OPTIONS="-n"` in `/etc/default/gpsd`. Leaves `DEVICES=""` so the gpsd udev rules auto-pick a plugged-in USB GPS.
- Adds a managed `refclock SHM 0` block to `/etc/chrony/chrony.conf` so chrony reads gpsd's shared-memory time samples. Stratum 10 so internet NTP stays preferred when reachable, with offset/delay tuned for non-PPS serial GPS so chrony does not mark it as a falseticker.
- Enables and (re)starts `chrony` and `gpsd.socket`.
- Backs up the originals to `*.wardragon.bak` on first run.

When internet NTP is reachable, chrony keeps using it. When the kit goes offline, chrony falls back to GPS so the system clock keeps tracking UTC instead of free-running.

### Optional helper: SDDM login-screen status widget

`packaging/setup-sddm-status.sh` installs a small status panel into the SDDM login screen — useful on headless or shared-kit setups so anyone looking at the kit's display sees system health before logging in. Currently supports the Lubuntu base SDDM theme.

```bash
sudo packaging/setup-sddm-status.sh
```

What it does (idempotent — safe to re-run):

- Copies `/usr/share/sddm/themes/lubuntu/` to `/usr/share/sddm/themes/lubuntu-wardragon/` (preserves the original Lubuntu theme as a fallback).
- Installs `packaging/sddm-theme/Main.qml` into the copy, overlaying a bottom-right widget on the existing Lubuntu greeter scene.
- Drops `/etc/sddm.conf.d/10-wardragon-theme.conf` to select the new theme, without disturbing any existing `[Autologin]` block in `/etc/sddm.conf`.

The widget polls `http://127.0.0.1:4280/api/snapshot` every 3 s and shows:

- console reachable / unreachable
- WiFi / BLE / DJI receiver dots (filtered from droneid-go sources; UART / Sniffle are intentionally hidden)
- DragonSig SDR state, phase/mode, noise floor
- current drone and signal counts
- tablet URL — stable when the claim profile matches, dynamic for any other recognized phone tether

To see it, log out of your current session — SDDM redraws on next login. Revert with `sudo rm /etc/sddm.conf.d/10-wardragon-theme.conf && sudo systemctl restart sddm`. The widget cannot block login: an unreachable console or a parse error just leaves the panel showing "console unreachable", and the rest of the greeter stays interactive.

This is **not** invoked by `install.sh` because changing the SDDM theme is a system-wide change that can disrupt running graphical sessions, and that decision belongs to the operator.

### Optional helper: Pi-greeter login-screen status overlay

`packaging/setup-pi-status-overlay.sh` is the Pi OS Trixie counterpart to `setup-sddm-status.sh`. It installs a thin **waybar** bar at the bottom of the LightDM login screen that rotates every ~3 s through:

- WiFi / BLE / DJI receiver dots from droneid-go
- DragonSig SDR state (ok/down, phase, mode, noise floor)
- current drone and signal counts
- tablet URL (stable when the claim profile matches, dynamic otherwise, or "Tether: not connected")

```bash
sudo packaging/setup-pi-status-overlay.sh
```

What it does (idempotent — safe to re-run):

- apt-installs `waybar`, `jq`, `curl` if missing.
- Drops the rotator script at `/usr/local/bin/wardragon-status-rotator`. The script polls `http://127.0.0.1:4280/api/snapshot`, picks a frame based on wall-clock time, and prints JSON for waybar's custom-module protocol.
- Drops waybar config + CSS at `/etc/xdg/labwc-greeter/wardragon-waybar/`.
- Appends a marker-fenced `waybar …` line to `/etc/xdg/labwc-greeter/autostart` so the greeter session launches waybar alongside `pi-greeter`. Backs up the original autostart to `*.wardragon.bak` on first run; the marker block makes re-runs and removals clean.

To see it, log out (or reboot) — pi-greeter restarts and waybar comes up with it. The bar polls every 3 s; if the console is unreachable, the bar shows "WarDragon Console unreachable" instead of blank space.

Revert:
```bash
sudo cp /etc/xdg/labwc-greeter/autostart.wardragon.bak /etc/xdg/labwc-greeter/autostart
sudo rm -rf /etc/xdg/labwc-greeter/wardragon-waybar /usr/local/bin/wardragon-status-rotator
sudo systemctl restart lightdm   # only if you want it gone immediately
```

This helper bails cleanly if `/etc/xdg/labwc-greeter/` does not exist — meaning the system is using a different greeter (likely SDDM on Lubuntu, where you would use `setup-sddm-status.sh` instead).

## Updating

Idempotent re-install is the supported update path:

```bash
cd ~/WarDragon/wardragon-console
git pull
sudo packaging/install.sh
```

Each run apt-installs anything new, rsyncs source to `/opt/wardragon-console/src/` with `--delete`, re-templates the systemd unit and sudoers, and restarts `wardragon-console.service`.

### Upgrading from the Version tab

**Check for updates** compares the kit's WarDragon Console, droneid-go, DragonSync and DragonSDR checkouts with GitHub. When one is behind, an **Upgrade** button appears next to it. This is meant for stock kits: the `dragon` user, with the repos where the WarDragon image ships them under `/home/dragon/WarDragon`.

| Repo | What the upgrade does |
|------|-----------------------|
| WarDragon Console | `git pull`, then `packaging/install.sh`. The console restarts and the page reconnects. |
| droneid-go | `git pull`, then the repo's `install.sh`, which installs the matching prebuilt binary and restarts `zmq-decoder`. |
| DragonSync | `git pull`, keeping your `config.ini` and `gps.ini` settings, then restarts `dragonsync` (and `wardragon-monitor` / `drone-logger` if they are running). |
| DragonSDR | `git pull`, leaving `dragonscope.cfg` and its license key untouched, then restarts `dji-receiver` and `dragonscope` if they are running. Kits on the older `antsdr_dji_droneid` repo are moved over (see below). |

DragonSync settings are carried over key by key: anything you changed from the shipped defaults is kept, new options from upstream are added, and a timestamped backup (`config.ini.bak.<time>`) is left next to the file. If a setting you changed was also changed upstream, your value is kept and the Version tab lists it. If `requirements.txt` changed, the upgrade tells you to run `pip install -r requirements.txt` rather than installing packages itself.

The upgrade does nothing and asks you to upgrade manually when the kit is not a stock install, for example:

- the repo has local commits, is on a branch other than `main`, or points at a fork
- tracked files have local edits (other than DragonSync's `config.ini` / `gps.ini` and DragonSDR's `dragonscope.cfg`)
- the installed `wardragon-console.service` or `zmq-decoder.service` has been edited. Put local console settings in a drop-in (`sudo systemctl edit wardragon-console`) so they survive upgrades.

Progress and the full log are shown on the Version tab and kept in `/var/lib/wardragon-upgrade/`. Apart from the DragonSDR move below there is no automatic rollback; if an install step fails, the log shows the previous commit, and re-running the manual steps above recovers.

#### Moving from antsdr_dji_droneid

On a kit that still runs `antsdr_dji_droneid`, the DragonSDR **Upgrade** button downloads `dragonsdr_dji_droneid` next to it, copies `dragonscope.cfg` across, and switches `dji-receiver` and `dragonscope` to the new folder. If either does not stay up, the old services are put back. The old folder is left in place, and the old service files are kept in `/var/lib/wardragon-upgrade/antsdr-units/`. The SDR firmware is not touched.

It does nothing on kits with edited code or services, or on a receiver from before March 2026, which may still be on legacy radio firmware. Those need to be moved by hand.

The button appears after `install.sh` from a version that includes it has been run once. Set `WARDRAGON_CONSOLE_UPGRADE=0` to turn it off.

## Map tab

The **Map** tab shows what DragonSync reports, the same things it sends to TAK: drones with their flight paths, pilot and home points, ADS-B aircraft (if DragonSync is fed ADS-B), DragonSig signals (Elite) and the kit itself with range rings. Each layer and each track can be turned on and off.

- **Background map:** OpenStreetMap when the viewing device has internet; otherwise a plain grid with range rings, so the map still works offline. The tile source can be changed with `WARDRAGON_CONSOLE_MAP_TILE_URL` (an `{z}/{x}/{y}` URL). Online tiles tell the tile provider roughly which area is being viewed.
- **Live:** the last 30 minutes of each track are kept in memory from the data the console already polls. Nothing is written to disk.
- **History (off by default):** switch to **History** and open **History settings** to keep flights on the kit for 1, 7 or 30 days (500 MB cap, oldest removed first). Aircraft are only kept if you tick *Include aircraft*. History includes pilot locations when drones broadcast them. It is stored in `/var/lib/wardragon-console/`, and **Clear history** deletes it. Changing these settings needs the same permission as editing config.
- **Offline maps (optional):** under **Offline maps**, upload a raster `.mbtiles` file (PNG/JPEG/WebP tiles, up to 2 GB, at most 5 files) or copy one into `/var/lib/wardragon-console/maps/` over SSH. When online tiles do not load, the map uses it automatically; a **Map** selector appears once one is installed. Files are checked before they are accepted, read-only afterwards, and an upload is refused if it would leave less than 1 GB free. Vector maps are not supported. QGIS can export an `.mbtiles` for an area from any map you are licensed to use; bulk-downloading OpenStreetMap's own tile servers is not allowed by their usage policy.
- **Export:** CSV (spreadsheets) or KML (Google Earth, ATAK) for every flight in the chosen time range, or just the selected flight. KML tracks are time-stamped, so Google Earth's time slider replays them.

## Configuration model

Useful environment overrides (set in `packaging/wardragon-console.service` for the packaged install):

```bash
WARDRAGON_DRAGONSYNC_DIR=/path/to/DragonSync
WARDRAGON_DRAGONSYNC_URL=http://127.0.0.1:8088
WARDRAGON_DRAGONSCOPE_DIR=/path/to/dragonsdr_dji_droneid
WARDRAGON_CONSOLE_HOST=127.0.0.1
WARDRAGON_CONSOLE_PORT=4280
WARDRAGON_CONSOLE_CONFIG_WRITE=1
WARDRAGON_CONSOLE_REMOTE_CONFIG_WRITE=1
WARDRAGON_CONSOLE_REMOTE_RESTART=1
WARDRAGON_CONSOLE_TETHER_ENABLED=1
WARDRAGON_CONSOLE_TETHER_CIDRS=192.168.42.0/24,192.168.43.0/24,172.20.10.0/28
WARDRAGON_CONSOLE_TETHER_CLAIM_PROFILES=10.152.47.0/24=10.152.47.250
WARDRAGON_CONSOLE_UPDATE_CHECK=1
WARDRAGON_CONSOLE_UPSTREAM_REPO=alphafox02/wardragon-console
WARDRAGON_DRAGONSYNC_UPSTREAM_REPO=alphafox02/DragonSync
WARDRAGON_DRONEID_UPSTREAM_REPO=alphafox02/droneid-go
WARDRAGON_CONSOLE_UPGRADE=1
WARDRAGON_CONSOLE_MAP=1
WARDRAGON_CONSOLE_MAP_TILE_URL=https://tile.openstreetmap.org/{z}/{x}/{y}.png
WARDRAGON_CONSOLE_DATA_DIR=/var/lib/wardragon-console
WARDRAGON_CONSOLE_HISTORY_MAX_MB=500
WARDRAGON_CONSOLE_MAP_UPLOAD_MAX_MB=2048
WARDRAGON_HAS_DRAGONSIG=auto
```

### Kit capability detection

The console runs on two WarDragon SKUs in the same family:

- **Elite** (x86_64, second SDR): ships with DragonSig for FPV/RF signal detection.
- **Pro** (ARM/Pi, single SDR): does not ship with DragonSig.

At startup the console detects which one it is by looking for the `dragonsig.service` systemd unit file in `/etc/systemd/system/`, `/lib/systemd/system/`, `/usr/lib/systemd/system/`, or `/run/systemd/system/`. Elite kits are provisioned with that unit; Pro kits are not.

The detection result is exposed in `/api/snapshot` as `capabilities.has_dragonsig`. When it is `false`, the web UI hides the Signals tab, the Signals counter in the header, the DragonSig card on the Receivers tab, the DragonSig row on the Version tab, and any DragonSig entry in the operator notes and Overview receiver-health list — cleanly presenting only what the kit can actually do. The Pi login-screen status bar likewise skips its DragonSig frame and drops the Signals figure on Pro kits.

Override the detection with `WARDRAGON_HAS_DRAGONSIG=yes|no|auto`. Default is `auto` (filesystem check). Use `no` on an Elite kit for testing the Pro UI, or `yes` to force-show DragonSig for debugging.

Config writes are only allowed by default when the server is bound to loopback. The packaged service enables `WARDRAGON_CONSOLE_REMOTE_CONFIG_WRITE=1` and `WARDRAGON_CONSOLE_REMOTE_RESTART=1` so a tethered tablet can both edit configs and restart DragonSync. The trust model is "if you can plug into the USB tether, you have physical access." Flip either to `0` if you want to limit the tablet to read-only or to config-only.

The config UI is intentionally curated. It does not expose Kismet or ADS-B options yet. Saves are atomic and short-circuit when nothing actually changed; real changes create a single timestamped backup beside the edited file. DragonSync still needs a restart or reboot before most changes take effect; DragonScope re-reads every ~30 s automatically.

TAK certificate upload stores files under `<DragonSync>/certs/` and writes absolute paths into `config.ini`. Absolute paths are intentional even though DragonSync runs with `WorkingDirectory=<DragonSync>` — they survive future service changes and remove ambiguity.

## Run for development

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -e .
wardragon-console
```

Open `http://localhost:4280/`. No system install needed for iteration — everything reads from the working tree, and tests run with `PYTHONPATH=src python3 -m unittest discover -s tests`.

## Tablet/Tether Access

The safe default is `127.0.0.1:4280` for the kit's own browser. When `WARDRAGON_CONSOLE_TETHER_ENABLED=1`, the console watches for USB-tether-like network interfaces and starts a second HTTP listener only while one is present. The listener binds to the interface IP itself, not `0.0.0.0`, so it never accidentally exposes the console on the LAN.

### Tether interface detection

A USB interface is recognized as a tether when:

- **Driver is unambiguously phone-tether** (`rndis_host`, `cdc_ncm`, `ipheth`): trusted without further filtering. These drivers are not used by any real-world USB-Ethernet dongle, so the match is enough.
- **USB vendor is Apple (`05ac`)** regardless of driver: covers older iOS paths.
- **Driver is `cdc_ether`** (ambiguous — both phones and generic USB-Ethernet dongles use it): trusted only when either the USB vendor is a known phone maker (Samsung `04e8`, Google `18d1`, Xiaomi `2717`, OnePlus `2a70`, Huawei `12d1`, Motorola `22b8`, LG `1004`) **or** the IP lands in `WARDRAGON_CONSOLE_TETHER_CIDRS`.
- IP must be RFC1918 private.
- The AntSDR private link (`172.31.100.0/24`) is **never** treated as a tether.

The `WARDRAGON_CONSOLE_TETHER_CIDRS` default (`192.168.42.0/24`, `192.168.43.0/24`, `172.20.10.0/28`) only matters for the ambiguous `cdc_ether` case now. Modern Android (Samsung, Pixel, etc. using `rndis_host`) is recognized regardless of what subnet the phone hands out.

### Stable URL for shipped tablets

The default `WARDRAGON_CONSOLE_TETHER_CLAIM_PROFILES=10.152.47.0/24=10.152.47.250` means: when a tether comes up with an IP inside `10.152.47.0/24` (the Samsung tablet shipping convention), the console adds `10.152.47.250` as a **secondary IP** on that interface and opens a second listener bound to it. The customer URL becomes a stable `http://10.152.47.250:4280/` regardless of which DHCP lease the tablet hands out, across replugs and across reboots. The alias is added via the `wardragon-tether-alias` helper through a narrow sudoers rule; it is in-kernel state only (no NetworkManager / netplan / `/etc/network/interfaces` change) and disappears automatically when the tether interface goes away.

Format: comma-separated `network=alias_ip` pairs — e.g. `192.168.42.0/24=192.168.42.250,10.152.47.0/24=10.152.47.250`. Empty string (`WARDRAGON_CONSOLE_TETHER_CLAIM_PROFILES=`) disables the feature. iOS lands in `172.20.10.0/28` by Apple convention so no profile is needed there — Safari handles `.local` natively.

### Discovering the kit from the tablet

The reliability of each path depends on the tablet OS. **Honest summary up front**: on Android, `wardragon.local` over USB tether does **not** work — Android suppresses mDNS in the tablet→kit direction, so neither Chrome, Firefox, nor any "Service Browser"-style app sees the announce. iOS and any tablet on Wi-Fi work fine with `.local`. So:

1. **iPhone/iPad over USB tether or Wi-Fi:** Safari resolves `.local` via Bonjour natively. Open `http://wardragon.local:4280/`. Done.
2. **Android over Wi-Fi (not USB tether):** mDNS works in that direction. Use Firefox for Android (honors `.local`) or install a discovery app like *Service Browser* (Druk1) and tap *"WarDragon Console on dragon"*. Chrome on Android does not resolve `.local`.
3. **Android over USB tether (the headless-kit shipping case):** type the **stable URL** `http://10.152.47.250:4280/` directly in Chrome. This is why the static IP alias profile exists — the URL is fixed across replugs and reboots, so the customer just has it from the docs.
4. **Anywhere, mDNS fails:** the Overview and System tabs show the current tether URL (dynamic and stable) once you reach the console once. Bookmark either.

The Overview tab also shows the **stable URL** prominently in operator notes whenever a claim profile is active, so an operator reading the kit display via HDMI sees the current customer URL right there.

### Trust model

Physical access to the kit = full trust. The packaged service enables remote config writes, remote DragonSync restart **and** in-place upgrades from any tether listener; the assumption is that the operator has physical control of the USB tether path. To lock down further: unplug the internal USB cable to the tether port (which is a kit-board-level option), pad-lock the enclosure, or set `WARDRAGON_CONSOLE_REMOTE_CONFIG_WRITE=0` / `WARDRAGON_CONSOLE_REMOTE_RESTART=0` to require an SSH tunnel for those operations (upgrades follow the restart setting). Cross-origin POST/PUT is rejected by the request handler regardless of bind. Password/token fields are masked on non-loopback listeners; saving the masked placeholder preserves the existing secret, typing a new value replaces it, clearing the field clears it.

## Headless Access Strategy

For a no-screen kit, in priority order:

1. USB tether listener is auto-enabled (default in the packaged unit).
2. If the customer tablet is in your shipping bundle, the **stable URL** is the most reliable customer-facing answer. With the default claim profile and a Samsung tablet, that URL is `http://10.152.47.250:4280/`. One typed URL, no app install, no IP discovery on the tablet side. The customer gets it from the docs you ship with the kit.
3. iPad/iPhone users get `wardragon.local:4280` via Safari without doing anything.
4. Android-with-Wi-Fi users get `wardragon.local:4280` via Firefox or *Service Browser*.
5. If all else fails: HDMI/keyboard for one boot, read the URL from the Overview tab, bookmark it.

The console cannot guarantee zero-friction discovery on every phone model and every browser. The stable-URL profile is the only path that works regardless of Android's mDNS quirks.

## License

MIT — see [LICENSE](LICENSE).
