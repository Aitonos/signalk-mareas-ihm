# AnchorWatch Pro: full guide

The short version is in the [README](../README.md). Esta es la guía completa; el resumen está en el [README](../README.md).

**A complete anchor watch and marine safety webapp for Signal K.**
Intelligent anchor monitoring, voice alarms, AIS anti-collision with cross-session cache, shelter forecast, on-board wave measurement and IHM Spain tides — running on your OpenPlotter / Raspberry Pi.

**User-friendly UI designed for fingers in sunlight** — from the bridge Pi to the phone in the cockpit, the whole viewer adapts to your screen, keeping comfortable controls and readable text.

🇬🇧 [English](#english) · 🇪🇸 [Español](#español)

---

## English

### What you get

A single Signal K plugin that turns your boat computer into a serious **anchor watch manager** with everything a cruiser actually needs:

- ⚓ **Smart anchor watch** with predictive swing radius (tide + weather over the next 12 h) and automatic disarm when you leave under engine.
- 🚢 **AIS anti-collision system** with cross-session cache, list filterable by name/MMSI, configurable radius slider, cross-device favorites, vesselfinder integration and drag detection on neighbouring boats.
- 🌐 **Real-time multi-device sync** via SSE — phone, tablet and chartplotter all show the same state.
- 🎙️ **Voice alarms** for drift, AIS collision and grounding (natural OGG voices, not synth).
- 🏔️ **Shelter forecast** — 16-sector wind rose with automatic detection from OSM coastline + breakwaters, A-F grade + 0-100% protection score, 12 h strip, real-time downgrade from on-board vane/IMU.
- 🌊 **On-board wave measurement** — 24 h history from your IMU (intensity, period, height by 5-minute bins).
- 📊 **Anchoring calculator** — chain, scope, depth, swing prediction.
- 🗺️ **Multi-layer chart viewer** — Esri Satellite + OpenStreetMap + OpenSeaMap seamarks + offline MBTiles + Signal K registered charts, all with adjustable transparency. Plus **configurable national hydrographic chart layers** via a backend tile proxy (CORS + 30-day disk cache):
  - **Free, ready to use (preconfigured)**: 🇪🇸 Spain (IHM ENC S-52), 🇫🇷 France (IGN Cartes littorales), 🇺🇸 USA (NOAA ENC), 🇳🇴 Norway (Kartverket), 🇫🇮 Finland (Traficom Merikarttasarja) and 🇨🇦 Canada (CHS NONNA bathymetry).
  - **Restricted, bring your own URL / API key**: 🇵🇹 Portugal (IH ENC — free registration required) and 🇫🇷 France SHOM RASTER (paid subscription + INSPIRE key). The config modal in the app shows a hint per service explaining where to request the URL and links the official portal.
- 🌧️ **Live rain radar** — RainViewer overlay with animated timeline (~2 h of past frames + ~30 min nowcast, play/pause + slider), adjustable opacity, no API key. Enabling radar temporarily extends the map's min-zoom so you can zoom out enough to see a continent-wide cloud pattern.
- 🔍 **Worldwide port search** — sidebar button opens a search modal (OpenStreetMap Nominatim, prioritises marina / harbour / dock / bay); one click flies to the port and disables the boat auto-follow so the camera stays where you sent it.
- 🌅 **Multi-source worldwide tides** with automatic engine selection by proximity: IHM Spain official (>70 stations) → [`signalk-tides`](https://github.com/openwatersio/signalk-tides) if installed → **NEAPS** harmonic-constants engine embedded (~7600 stations NOAA + TICON-4) → Open-Meteo as last resort.
- 🌤️ **Weather forecast** via Open-Meteo (ICON, GFS, ECMWF, Arome, GEM, JMA).
- 🌀 **Built-in shortcuts** to Windy, Windregatta.com, KIP, SK Freeboard.
- 📱 **Works on any screen** — from a phone in hand to the big bridge monitor. The viewer reorders itself and buttons stay the right size for finger-touch use.
- 🇬🇧 🇪🇸 **Fully bilingual UI** (English / Spanish) — switch live from the menu.
- 👥 **Multi-user PIN control** — protect boat actions (drop/lift anchor, alarms, settings) with a master PIN + optional guest PINs (charter crew, family, etc.) with per-user notes and optional expiry. Read stays open.
- 🔗 **Standard SignalK vocabulary** — publishes canonical `navigation.anchor.*` in parallel to our own paths, so any anchor watch app in your SK environment sees and reacts to our anchor state. The alarms go out on the standard notification paths only (`notifications.navigation.anchor`, `notifications.navigation.collisionRisk`, `notifications.environment.depth.belowKeel`, `notifications.navigation.gnss`), so every app shows each alarm once. Native iOS/iPadOS push works out of the box in apps that honour it (all critical alarms carry `method:["push"]`).
- 🚢 **Online AIS engine** (aishub.net + aisfriends.com + aiscatcher.org) — independent optional feeds to combine as you like when you have no VHF AIS receiver, or to extend its coverage, each with its own request limits kept across restarts. Your own receiver always wins. Every accepted target is republished to the SignalK `vessels.*` tree so any app sees them alongside your VHF ones. Boats brought in by the Open Waters network (signalk-aiscast) or signalk-p2p-plugin are labelled as such, never as your own AIS. aisstream.io closes on 31 Dec 2026 and is switched off from then on.
- 🌊 **Shy tide provider** — auto-yields the `/signalk/v2/api/resources/tides` path if another tide plugin (opentide, signalk-tides, tidal-currents) is enabled on your server, so you can install this alongside them without conflicts. Configurable per user preference (auto / always publish / never publish).

Runs on **Raspberry Pi** (OpenPlotter), **any Linux box** or **macOS / Windows** with Signal K Server.

### ⭐ Why this plugin

Most anchor watch apps are paid, closed source, single-device and tied to a vendor's hardware. This one:

- Is **free and open source** (Apache 2.0).
- Runs **on your existing Signal K server** — no extra hardware.
- Shows the **same alarm on every device** (phone, tablet, chartplotter, Pi screen).
- Uses your **boat's real sensors** (anemometer, depth, IMU) when available; falls back to forecast when not.
- Has a **user-friendly UI** that scales from the phone to a 4K bridge monitor — readable text, finger-sized controls, no clutter.
- Handles **edge cases** real cruisers hit: cross-session AIS data loss, anchor drag false positives when motoring out, GPS dropout, audio autoplay blocks, multiple AIS targets in zone, snooze + un-snooze, etc.

### Key features in detail

#### Anchor watch
- **Predictive swing radius** combining depth, chain deployed and tide cycle for the actual swing area over the next 12 h — not a static circle.
- **Two chain calculation methods**: classic ratio and the Vicente method (15 + 2 × depth).
- **Drag detection** with audible siren that bypasses user mute for safety.
- **Auto-disarm when leaving**: outside the alarm circle and moving bow first (course over ground within 45° of the heading) above 0.5 kt for 15 s, the watch disarms automatically, under engine or sail, even if the drag alarm already went off: no need to tap "lift". A dragging boat never moves bow first (it goes beam-on or astern); at anchor a boat sometimes does, but without leaving the circle, so inside the circle it never disarms. Without heading or course data: above 3 kt for 60 s. Leaving in reverse: lift in the app.
- **GPS track** with time-gradient colouring so you can see exactly where the boat has been.
- **Favourite anchorages** saved with a custom name (or auto-named from geolocation), synced across all your devices via the backend.

#### AIS anti-collision system
- **Persistent vessel database** for the last 72 h — name, length, beam, type, callsign, IMO. Boats appearing in the viewer already have their data filled in, no waiting for the next AIS static packet (which can take up to 6 minutes).
- **Vessel names for every Signal K app** (2.13.0) — missing names, callsigns and IMOs are filled into the Signal K `vessels.*` tree from that database, so Freeboard-SK, KIP, collision-alert plugins and other clients show names instead of raw MMSIs right after a server restart.
- **5-minute ghost cache** — when a target loses VHF reception briefly, it stays visible on the map with a discrete X mark indicating "estimated data".
- **Configurable radius slider** (0.5–50 km) controls what you see on the map and in the list.
- **5-criteria sorting**: by distance, name, favourites first, MMSI or vessel type.
- **Filter box** by name/MMSI with "no results" feedback.
- **★ Favourites** persisted in the backend, synced across devices.
- **🔍 vesselfinder button** per row — opens vesselfinder.com in a new tab with IMO + MMSI.
- **Voice alarm** when a target enters your swing zone; 30 s grace before voice starts.
- **Per-target ACK** with timestamp; silencing one boat doesn't disable the alarm for others.
- **An ACK lasts the whole anchorage** — it silences that boat until you lift the anchor. It drops only if the boat gets 15 m closer to your anchor than your own boat has meanwhile: a neighbour dragging towards you. A friend rafted alongside, or a neighbour swinging with you, moves like your boat and never sets it off.
- **Swing-circle intrusion, not CPA/TCPA** — the alarm needs a boat to stay in your circle for a minute, so passing traffic does not set it off. For collision risk from course and speed, use `@signalk/collision-alerts`.
- **Click-to-focus**: click any target → the map centres on it, auto-follows it and displays its distance next to the blue selection ring. Click the X on the ring to release.
- **Vessel-type emoji**: list and popup show ⛵ sailing / 📦 cargo / 🛢️ tanker / 🛳️ passenger etc. at a glance.
- **Where other boats are anchored** — the ⚓ and swing circle of each boat at anchor ("Anchorages" switch in the AIS panel). With [`signalk-anchor-mapper`](https://www.npmjs.com/package/signalk-anchor-mapper) installed (recommended), its estimates are used: it fits a circle to each track and uses headings, which places the anchor far better. Without it, the viewer estimates from the last 3 h of positions. A grey dotted ring means "not estimated yet". If anchor-mapper's own alerts are on too, a neighbour in your circle can raise both plugins' alarms: keep the alerts of one. Tap a boat's circle and press **Track** to see where it has been in this anchorage: its track, the area it has swung over, and a time bar that moves the boat and shows your own wind at each moment (from the Signal K tracks plugin, or the plugin's own last 3 h).

#### Shelter forecasting
- **16-sector wind rose** with automatic open/sheltered detection from OpenStreetMap coastline + man-made breakwaters/piers/groynes.
- **A–F grade** + **0–100 % protection score** computed from forecast wind in exposed sectors.
- **12 h strip** with per-hour grade and peak wind.
- **24 h wave history** from on-board IMU (5-minute bins, autoscaling vertical axis up to 2 m).
- **Real-time downgrade**: if the measured wind on the anemometer is higher than the forecast in an exposed sector, the grade is downgraded automatically.

#### Tides
- **Automatic multi-source engine** chosen by proximity to the boat, with graceful fallback:
  1. **IHM Spain official** (>70 harbours) — highest priority when within Spanish waters.
  2. **[`signalk-tides`](https://github.com/openwatersio/signalk-tides)** — if the openwatersio plugin is installed we call it as a bridge, so its own datum and station catalogue win.
  3. **NEAPS harmonic-constants engine** *(embedded, ~7 600 stations)* — [openwatersio/neaps](https://github.com/openwatersio/neaps) + `@neaps/tide-database` (NOAA ~3 400 US + TICON-4 ~4 200 worldwide). Sub-minute time resolution, mm-level height accuracy, all computed locally (no network needed). Extremes are rebased to LAT (Lowest Astronomical Tide) computed over 365 d so heights match the harbour's "zero" as published by IHM/NOAA.
  4. **Open-Meteo global** (FES2014) — last-resort fallback when no NEAPS station is within 80 km.
- **Setup wizard** with Auto / Manual mode picker and **city-search** station selector: type "Sydney" or "San Francisco" and the wizard geocodes it, finds the nearest predictable NEAPS station and shows the distance; if no station is within 100 km it offers Open-Meteo automatically.
- **Manual station override** persists across restarts; the backend serves as the single source of truth.
- **Interactive tide curve** with cursor, peaks and 2-month offline cache.
- **No API key required** for any tide source.

#### Weather forecast
- **Open-Meteo** integrated (free, no API key, no rate limit issues).
- **Multiple models**: ICON (DWD), GFS (NOAA), ECMWF, Météo-France Arome, GEM, JMA.
- **Sea temperature, wave height, period and direction** when available.
- **48 h hourly table** + collapsible plain-language summary.

#### Audio & alarms
- **Per-language voice clips (OGG)** — natural, no robotic synth.
- **Snooze 5 min** for AIS (anchor drag is never snoozable for safety).
- **60 s user-mute window** — if you mute manually, even anchor drag cannot override for 60 s.
- **Visibility-aware**: when phone screen wakes from sleep, the audio context resumes automatically.
- **Vibration fallback** on Android when autoplay policy blocks audio.
- **Telegram alerts** — anchor drag, AIS and grounding reach your phone when you are off the boat. The setup wizard walks you through it: create the bot in @BotFather, paste the token (checked with Telegram), tap Start in your bot and you get a test message. With [`signalk-alert-center`](https://www.npmjs.com/package/signalk-alert-center) installed (recommended) and a working Telegram service in its default policy, Alert Center sends them instead, with one setup for every plugin on the boat. If Alert Center stops working, or would not send an alarm because of its minimum severity, this plugin sends it again.

#### Charts & layers
- **Base layers**: Esri Satellite, Bing Hybrid, Esri Clarity, Google Satellite, OpenStreetMap.
- **OpenSeaMap** seamarks always available.
- **National hydrographic charts by country** (configurable panel, WMS / WMTS / XYZ, backend proxy with 30-day disk cache):
  - ✅ **Free & preconfigured** (green ✓ badge, one-click enable): 🇪🇸 Spain IHM ENC S-52, 🇫🇷 France IGN "Cartes littorales", 🇺🇸 USA NOAA ENC, 🇳🇴 Norway Kartverket, 🇫🇮 Finland Traficom Merikarttasarja A public, 🇨🇦 Canada CHS NONNA 10 bathymetry.
  - ⚠ **Restricted / bring your own URL** (warning badge, click the ⚙ to configure): 🇵🇹 Portugal IH ENC (free registration with the Portuguese Hydrographic Institute) and 🇫🇷 France SHOM RASTER MARINE (paid subscription + INSPIRE key). The config modal in the app shows a bilingual hint per service — where to request access, what URL format is expected, whether an API key is needed, and links to the official portal.
  - Each activated country layer routes through the plugin's own tile proxy that resolves CORS, caches tiles on disk for 30 days and normalises WMS 1.1.x / 1.3.x quirks.
- **🌧 Live rain radar** — RainViewer overlay (past + nowcast frames) with adjustable opacity, no API key required.
- **MBTiles offline** — drop your `.mbtiles` files in a folder and they show up automatically, sub-folders included.
- **External tile layer** *(advanced, opt-in)* — in the offline charts settings, paste a JSON description of a tile service you are entitled to use (optional token request, headers and a `{z}/{x}/{y}` template). It shows as *External layer* in the layers panel, off by default. Nothing is preconfigured. To see it in Freeboard or KIP too *(2.20.1)*, add it in Charts Provider Simple as an online chart by URL, `http://localhost:3000/signalk-mareas-ihm/navtiles/{z}/{x}/{y}.png?layer=1` (use your own port, and `layer=` if your recipe has more than one), and tick *keep offline* so the server fetches it, not each screen.
- **Signal K registered charts** — any chart you've registered with Signal K appears as a layer.
- **Per-layer opacity slider** with default values you can tweak.
- **🔍 Worldwide port search** from the sidebar (OpenStreetMap Nominatim, prioritises marina / harbour / dock / bay), one click flies the map to the port and disables auto-follow so you stay put.

#### Home Automation / KIP / Freeboard
- **KIP buttons** for drop/lift and toggle alarms — open Freeboard-SK with one tap from the side bar.
- **REST endpoints** for Alexa, Google Home, Node-RED, MQTT bridges, custom dashboards.
- **`/toggle` endpoint** for single-button remote controls.

#### User control (multi-user PIN, new in 2.4.0)
- **Master + Guests** model. First PIN created becomes the master (manages the layer + everyday use). The master can add guest PINs at any time.
- **Public read stays open**. Only mutating actions (drop/lift anchor, alarms, settings, PIN management) require a valid PIN. Anyone browsing the map or tides sees the same data as before.
- **Optional expiry per guest** with quick-buttons: no expiry, +1 day, +7, +30, +90, +1 year. Charter crew gets a PIN that dies on Sunday, family gets a permanent one.
- **Notes** and **guest PIN visible to the master** — the master opens a guest card and sees that guest's PIN. The master's own PIN is never stored in plain text nor shown (since 2.18.0).
- **One PIN list for the boat (since 2.18.0)** — shared with [PyPilot New-UI](https://github.com/Aitonos/signalk-pypilot-newui) in `~/.signalk/plugin-config-data/boat-pins.json`: the same master and guest PINs work in both apps, and deleting or changing a PIN in either closes its sessions in both. Each app keeps its own on/off switch and its own sessions. Five wrong PINs block entry for five minutes.
- **Users with a level in PyPilot New-UI (since 2.18.1)** — a user marked *admin* there (steer and its technical area) works here as any guest. One session per screen: a PIN typed on a screen that already holds one replaces it.
- **Active users list** shows each open session with device (OS · browser), IP and remaining minutes/hours/days. The master can revoke any guest session remotely.
- **Master session persistent** (1 year cookie TTL) — the owner does not have to re-enter PIN every 30 minutes. Guest sessions match the PIN's expiry.
- **Signal K security is respected**. Without security in Signal K, nothing to set up. If Signal K security is on, changing anything (drop/lift, alarms, settings) also needs a Signal K login with a read/write or admin user in that browser; the viewer offers to open the login.

### URLs

| URL | What it does |
|-----|----------|
| `/anchorwatchpro` | The viewer, short address |
| `/signalk-mareas-ihm/` | The viewer, full address |
| `/signalk-mareas-ihm/mareas` | Tides view (direct) |
| `/signalk-mareas-ihm/visorfondeo` | Anchor Watch viewer (direct) |
| `/signalk-mareas-ihm/mobile` | Mobile-first viewer (recommended on phones) |

### Home Automation — REST endpoints

```bash
# One-button drop or lift (auto detects current anchor state)
curl -X POST http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/toggle

# Drop anchor at current GPS
curl -X POST http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/drop

# Lift anchor
curl -X POST http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/lift

# Simple JSON status (for monitoring / dashboards)
curl http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/simple
```

### Minimum requirements

The plugin is ESM-only and uses modern features. Older stacks will not load it (`ERR_REQUIRE_ESM`).

| Component | Minimum | Notes |
|---|---|---|
| **OpenPlotter** | **V4** | V3 ships SK 1.x, which cannot load ESM plugins. |
| **Signal K Server** | **≥ 2.0** | 1.x uses `require()` for plugins → `ERR_REQUIRE_ESM`. |
| **Node.js** | **≥ 20** | LTS. |
| **System locale** | **UTF-8 (e.g. `es_ES.UTF-8`)** | A non-UTF-8 locale causes RTIMULib/pypilot to misparse gyro values and returns spurious 10-15° roll noise (breaks wave engine). Verify with `locale`. |
| Emoji font (opt.) | `fonts-noto-color-emoji` | Without it, buttons show empty squares on Chromium/Pi. `sudo apt install fonts-noto-color-emoji`. |
| Voice engine | `espeak` | Mandatory for voice alarms. Usually already installed on OpenPlotter. |

⚠ **Do NOT enable `@signalk/set-system-time`** (ships with Signal K, sometimes on by default in OpenPlotter with internet). It runs `date -u -s` every 60 s with 1 s resolution and corrupts the IMU Kalman filter → phantom "strong" waves in port and jerky attitude. Disable in **SK → Server → Plugin Config → Set System Time → OFF**.

### Quick install

From the **Signal K Appstore**: search `signalk-mareas-ihm` and click install.

Or from the command line:

```bash
cd ~/.signalk
npm install signalk-mareas-ihm@latest --save
sudo systemctl restart signalk
```

Then open: `http://localhost:3000/anchorwatchpro`

### Tested on

- Raspberry Pi 4 / 5 with OpenPlotter V4 — primary target.
- Linux x64, macOS, Windows 11.
- Firefox, Chrome, Safari on iOS / Android.

### Disclaimer

This is a navigation aid, **not** a replacement for proper anchor watch with eyes on the boat. The author takes no responsibility for dragging, collision, grounding or any other incident. Use at your own risk.

### Contributing & support

Issues, PRs and feature requests welcome at the [GitHub repo](https://github.com/Aitonos/signalk-mareas-ihm).

### Acknowledgements

- **[@jeyrb](https://github.com/jeyrb)** — reported that other anchor watch apps in the SignalK ecosystem share the canonical vocabulary `navigation.anchor.*` and `notifications.navigation.anchor`, and that this plugin was living in its own custom namespace. That report drove the 2.8.0 interop work: canonical anchor paths are now published in parallel, notifications are auto-mirrored to standard SK paths, and every critical alarm carries `method:["push"]` for native iOS/iPadOS push. Thank you.
- **[@andmayfi92](https://github.com/andmayfi92)** — reported that when running outside our tide coverage area we were silently overwriting the `/signalk/v2/api/resources/tides` output of other tide plugins (opentide etc.) with our own empty response. That drove the 2.9.0 "shy provider" behaviour: we now detect other tide providers on the server and yield by default. Thank you.
- **[@s991116](https://github.com/s991116)** — reported that Telegram push messages were hardcoded in Spanish regardless of the language setting, and delivered [PR #26](https://github.com/Aitonos/signalk-mareas-ihm/pull/26) with the fix: `sendTelegram` / `formatTelegramMessage` extracted to `src/telegram.ts` so the POST stays language-agnostic and the copy follows boat-global `_currentLang` (ES/EN), plus characterization tests. Landed in 2.10.1. Thank you.
- **[@ABS0lute-1](https://github.com/ABS0lute-1)** — reported [issue #27](https://github.com/Aitonos/signalk-mareas-ihm/issues/27): the wave direction arrow on the overview page always pointed from the North even though the Shelter forecast popup showed the correct direction; Ctrl+F5 rendered it right for about half a second before snapping back. The precise "half a second correct, then wrong" observation pointed straight at a polling callback overwriting a good value. Root cause was a missing type check that let `null` from the on-board wave engine (when it rejects due to no motion) silently overwrite the Open-Meteo forecast. Fixed in 2.10.4 by extracting a single `_effectiveWaveDirDeg` helper used by both the overview map overlay and the Shelter popup, so the two views stay coherent by construction. Thank you.
- **Pablo** (OpenPlotter testing partner) — two reports on consecutive days, both diagnosed with precision that pointed straight at the culprit:
  1. `navigation.anchor.position` was being re-emitted as `null` every ~6 s while the boat was not anchored, causing `@meri-imperiumi/signalk-autostate` (and any other subscriber) to interpret each null delta as an "anchor just lifted" event and flip the boat state from "moored" to "underway" continuously. Fixed in 2.10.2: canonical anchor paths only emitted on state transitions (drop/lift), then silence.
  2. Follow-up: 2.10.2 still emitted a single `null` at plugin startup (our state flag was `null` on boot and got treated as needing a clear), and Pablo also reported that `environment.tide.tendency` had unexpectedly switched from `"Subiendo"` to `"Rising"` — the value tracked the UI language of the webapp instead of being a stable SK canonical enum. Both fixed in 2.10.3: startup silent on the canonical bus, and tide paths (`tendency`, `flow.strength`, `flow.direction`) publish canonical enums (`rising`/`falling`/`slack`, `gentle`/`moderate`/`strong`, `flood`/`ebb`/`slack`) with new `*Localized` sibling paths for dashboards that want the human string. Thank you.

### License

Apache 2.0. Derived from `signalk-tides` (Brandon Keepers, Joachim Bakke, Scott Bender and contributors).

---

## Español

Plugin de Signal K que convierte tu OpenPlotter / Raspberry Pi en un **gestor avanzado de fondeo y seguridad marina**: vigilancia inteligente del ancla, alarmas de voz, sistema AIS anti-colisión con cache persistente entre sesiones, previsión de abrigo, medición de olas a bordo y mareas oficiales del IHM de España.

**Interfaz user-friendly diseñada para usar con dedos a la luz del sol** — del Pi del puente al móvil en la bañera, todo el visor se adapta a tu pantalla manteniendo controles cómodos y textos legibles.

### Qué te llevas

Un único plugin de Signal K que convierte el ordenador del barco en un **gestor avanzado de fondeo** con todo lo que un navegante de verdad necesita:

- ⚓ **Vigilancia inteligente del ancla** con radio de borneo predictivo (marea + meteo en próximas 12 h) y auto-desarme al salir a motor.
- 🚢 **Sistema AIS anti-colisión** con cache persistente entre sesiones, lista filtrable por nombre/MMSI, slider de radio configurable, favoritos cross-device, integración vesselfinder y detección de garreo en barcos vecinos.
- 🌐 **Sincronización multi-dispositivo en tiempo real** vía SSE — móvil, tablet y chartplotter muestran el mismo estado.
- 🎙️ **Alarmas de voz** para garreo, colisión AIS y varada (voces naturales OGG, no sintéticas).
- 🏔️ **Previsión de abrigo** — rosa de 16 sectores con auto-detección desde costa OSM + escolleras, grado A-F + 0-100% protección, strip 12 h, degradación en tiempo real por veleta/IMU.
- 🌊 **Medición de olas a bordo** — historial 24 h desde el IMU (intensidad/período/altura por bin de 5 min).
- 📊 **Calculadora de fondeo** — cadena, scope, sonda, predicción de borneo.
- 🗺️ **Visor de cartas multicapa** — Batimetría mundial + Esri Satélite + OpenStreetMap + OpenSeaMap señalización marítima + MBTiles offline + cartas registradas en Signal K, con transparencias ajustables. Además **capas hidrográficas nacionales configurables** vía proxy backend (CORS + caché 30 días en disco):
  - **Libres, listas para usar (preconfiguradas)**: 🇪🇸 España (IHM ENC S-52), 🇫🇷 Francia (IGN Cartes littorales), 🇺🇸 EE.UU. (NOAA ENC), 🇳🇴 Noruega (Kartverket), 🇫🇮 Finlandia (Traficom Merikarttasarja) y 🇨🇦 Canadá (CHS batimetría NONNA).
  - **Restringidas, tú traes URL / clave API**: 🇵🇹 Portugal (IH ENC — registro gratuito requerido) y 🇫🇷 Francia SHOM RASTER (suscripción de pago + clave INSPIRE). El modal de configuración de la app incluye una pista por servicio explicando dónde solicitar la URL y enlaza al portal oficial.
- 🌧️ **Radar de lluvia en vivo** — overlay RainViewer con timeline animado (~2 h de frames pasados + ~30 min de previsión, play/pause + slider), opacidad ajustable, sin API key. Al activar el radar el min-zoom del mapa se extiende temporalmente para poder alejar lo suficiente y ver un patrón de nubes a escala continental.
- 🔍 **Búsqueda mundial de puertos** — botón en la sidebar que abre un modal (OpenStreetMap Nominatim, prioriza marina / harbour / dock / bay); un clic vuela al puerto y desactiva el auto-follow del barco para que la cámara no rebote de vuelta.
- 🌅 **Mareas mundiales multi-fuente** con selección automática de motor por proximidad: IHM España oficial (>70 estaciones) → [`signalk-tides`](https://github.com/openwatersio/signalk-tides) si está instalado → motor de **NEAPS** por constantes armónicas embebido (~7600 estaciones NOAA + TICON-4) → Open-Meteo como último recurso.
- 🌤️ **Previsión meteo** Open-Meteo (ICON, GFS, ECMWF, Arome, GEM, JMA).
- 🌀 **Atajos integrados** a Windy, Windregatta.com, KIP, SK Freeboard.
- 📱 **Versátil en cualquier pantalla** — desde el móvil en mano hasta el monitor grande del puente. El visor se reordena solo y los botones se mantienen del tamaño adecuado para tocar sin equivocarte.
- 🇬🇧 🇪🇸 **UI bilingüe** con cambio en vivo desde el menú.
- 👥 **Control de usuarios por PIN** — protege las acciones del barco (echar/levar, alarmas, configuración) con un PIN maestro + PINs de invitado opcionales (tripulación de charter, familia, etc.) con notas y caducidad opcional. La lectura queda abierta.
- 🔗 **Vocabulario estándar de SignalK** — publica los paths canónicos `navigation.anchor.*` en paralelo a los nuestros propios, para que cualquier app de anchor watch de tu entorno SK vea y reaccione a nuestro estado de fondeo. Las alarmas salen solo por las rutas de notificación estándar (`notifications.navigation.anchor`, `notifications.navigation.collisionRisk`, `notifications.environment.depth.belowKeel`, `notifications.navigation.gnss`), así que cada app enseña cada alarma una vez. El push nativo iOS/iPadOS funciona directamente en las apps que lo respetan (todas las alarmas críticas llevan `method:["push"]`).
- 🚢 **Motor AIS por internet** (aishub.net + aisfriends.com + aiscatcher.org) — fuentes independientes opcionales para combinar como quieras cuando no tienes receptor AIS por VHF, o para ampliar su alcance, cada una con sus límites de consultas, que se mantienen tras reiniciar. Tu receptor siempre manda. Cada barco aceptado se republica al árbol `vessels.*` de SignalK para que cualquier app lo vea junto a los del VHF. Los barcos que traen la red Open Waters (signalk-aiscast) o signalk-p2p-plugin llevan su etiqueta, nunca la de AIS propio. aisstream.io cierra el 31-12-2026 y deja de usarse desde entonces.
- 🌊 **Proveedor de mareas "tímido"** — cede automáticamente el path `/signalk/v2/api/resources/tides` si hay otro plugin de mareas (opentide, signalk-tides, tidal-currents) activo en tu server, para que puedas instalarlo junto a ellos sin conflictos. Configurable por preferencia del usuario (auto / siempre publicar / nunca publicar).

Funciona en **Raspberry Pi** (OpenPlotter), **cualquier Linux** o **macOS / Windows** con Signal K Server.

### ⭐ Por qué este plugin

La mayoría de apps de anchor watch son de pago, código cerrado, un solo dispositivo y atadas al hardware del fabricante. Esta:

- Es **libre y open source** (Apache 2.0).
- Corre en tu **Signal K Server existente** — sin hardware extra.
- Muestra la **misma alarma en todos los dispositivos** (móvil, tablet, plotter, pantalla del Pi).
- Usa los **sensores reales del barco** (veleta, sonda, IMU) cuando están; cae a previsión si no.
- Tiene **UI user-friendly** que escala del móvil al monitor 4K del puente — textos legibles, controles del tamaño del dedo, sin desorden visual.
- Maneja los **casos límite** que sufre el navegante real: pérdida de datos AIS entre sesiones, falso positivo de garreo al salir motorizado, caída de GPS, bloqueo de autoplay del navegador, múltiples targets AIS en zona, snooze + un-snooze, etc.

### Funcionalidades en detalle

#### Vigilancia de fondeo
- **Radio de borneo predictivo**: combina sonda, cadena largada y ciclo de marea para predecir el área real de borneo en las próximas 12 h — no un círculo estático.
- **Dos métodos de cálculo de cadena**: ratio clásico y método Vicente (15 + 2 × sonda).
- **Detección de garreo** con sirena audible que bypassa el mute del usuario por seguridad.
- **Auto-desarme al salir**: fuera del círculo de alarma y avanzando de proa (rumbo sobre el fondo a menos de 45° de la proa) a más de 0,5 kn durante 15 s, la vigilancia se desarma sola, a motor o a vela, aunque ya haya saltado la alarma de garreo: no hace falta pulsar levar. Un barco que garrea nunca avanza de proa (va de costado o de popa); fondeado a veces sí, pero sin salir del círculo, así que dentro del círculo nunca se desarma. Sin datos de rumbo: a más de 3 kn durante 60 s. Si sales marcha atrás, leva en la app.
- **Track GPS** con coloreado por gradiente temporal para ver exactamente por dónde ha pasado el barco.
- **Fondeos favoritos** guardados con nombre personalizado (o auto-nombrados por geolocalización), sincronizados entre todos tus dispositivos vía backend.

#### Sistema AIS anti-colisión
- **Base de datos persistente de barcos** durante las últimas 72 h — nombre, eslora, manga, tipo, callsign, IMO. Los barcos aparecen ya con sus datos sin esperar al próximo paquete AIS estático (que tarda hasta 6 minutos).
- **Nombres de barcos para todas las apps de Signal K** (2.13.0) — los nombres, indicativos e IMO que faltan se rellenan en el árbol `vessels.*` de Signal K desde esa base de datos, así que Freeboard-SK, KIP, los plugins de alertas de colisión y el resto de clientes muestran nombres en vez de MMSI justo después de reiniciar el servidor.
- **Cache fantasma de 5 minutos** — cuando un target pierde recepción VHF brevemente, sigue visible en el mapa con una X discreta indicando "datos estimados".
- **Slider de radio configurable** (0.5–50 km) controla qué barcos ves en mapa y en lista.
- **5 criterios de ordenación**: distancia, nombre, favoritos primero, MMSI o tipo de barco.
- **Caja de filtro** por nombre/MMSI con feedback "Sin resultados".
- **★ Favoritos** persistidos en el backend, sincronizados entre dispositivos.
- **🔍 Botón vesselfinder** por fila — abre vesselfinder.com en una pestaña nueva con IMO + MMSI.
- **Alarma de voz** cuando un target entra en tu zona de borneo; 30 s de gracia antes de que arranque la voz.
- **ACK por target** con timestamp; silenciar un barco no desactiva la alarma para otros.
- **El ACK dura todo el fondeo** — silencia ese barco hasta que levas. Solo se pierde si el barco se acerca a tu ancla 15 m más de lo que se ha acercado tu propio barco: un vecino que garrea hacia ti. Un amigo abarloado, o un vecino que bornea contigo, se mueve como tu barco y nunca la dispara.
- **Intrusión en el círculo de borneo, no CPA/TCPA** — la alarma pide que el barco se quede un minuto en tu círculo, para no sonar con el tráfico que pasa. Para el riesgo de colisión por rumbo y velocidad, usa `@signalk/collision-alerts`.
- **Click-to-focus**: click en cualquier target → el mapa lo centra, lo sigue y muestra su distancia junto al aro azul de selección. Click en la X del aro para soltar.
- **Emoji por tipo**: lista y popup muestran ⛵ velero / 📦 carga / 🛢️ tanque / 🛳️ pasaje, etc. a primera vista.
- **Dónde están fondeados los otros barcos** — el ⚓ y el círculo de borneo de cada barco fondeado (interruptor "Fondeos" del panel AIS). Con [`signalk-anchor-mapper`](https://www.npmjs.com/package/signalk-anchor-mapper) instalado (recomendado) se usan sus estimaciones: ajusta un círculo a cada track y usa el rumbo, así que sitúa el ancla mucho mejor. Sin él, el visor estima con las posiciones de las últimas 3 h. Un aro gris de puntos significa "sin estimar todavía". Si también tienes activas las alertas de anchor-mapper, un vecino en tu círculo puede hacer saltar las alarmas de los dos plugins: deja las de uno. Toca el círculo de un barco y pulsa **Recorrido** para ver por dónde ha andado en este fondeo: su recorrido, la zona por la que ha borneado y una barra de tiempo que mueve el barco y muestra tu viento de cada momento (del plugin de tracks de Signal K, o de las últimas 3 h del propio plugin).

#### Previsión de abrigo
- **Rosa de 16 sectores** con detección automática abierto/abrigado desde la línea de costa de OpenStreetMap + escolleras/muelles man-made.
- **Grado A-F** + **% de protección 0-100** calculado desde el viento previsto en sectores expuestos.
- **Strip de 12 h** con grado por hora y viento pico.
- **Historial de olas 24 h** desde el IMU a bordo (bins de 5 minutos, eje vertical autoescalable hasta 2 m).
- **Degradación en tiempo real**: si el viento medido por la veleta es mayor que el previsto en un sector expuesto, el grado baja automáticamente.

#### Mareas
- **Motor multi-fuente automático** elegido por proximidad al barco, con degradado limpio:
  1. **IHM España oficial** (>70 puertos) — máxima prioridad dentro de aguas españolas.
  2. **[`signalk-tides`](https://github.com/openwatersio/signalk-tides)** — si el plugin de openwatersio está instalado lo llamamos como puente, respetando su datum y su catálogo de estaciones.
  3. **Motor NEAPS por constantes armónicas** *(embebido, ~7 600 estaciones)* — [openwatersio/neaps](https://github.com/openwatersio/neaps) + `@neaps/tide-database` (NOAA ~3 400 EE.UU. + TICON-4 ~4 200 mundiales). Resolución sub-minuto en tiempo, precisión milimétrica en altura, todo local (sin red). Los extremos se referencian al LAT (Lowest Astronomical Tide) calculado sobre 365 d, así las alturas coinciden con el "cero" del puerto que publica IHM/NOAA.
  4. **Open-Meteo global** (FES2014) — último recurso cuando no hay estación NEAPS a menos de 80 km.
- **Wizard de configuración** con selector Auto/Manual y **búsqueda por ciudad** para la estación: escribe "Sídney" o "San Francisco" y el asistente geocodifica, busca la estación NEAPS predecible más cercana y muestra la distancia; si ninguna está a menos de 100 km ofrece Open-Meteo automáticamente.
- **Override manual de estación** persistente entre reinicios; el backend es la fuente de verdad.
- **Curva de marea interactiva** con cursor, picos y caché offline de 2 meses.
- **Sin API key** para ninguna fuente de mareas.

#### Previsión meteo
- **Open-Meteo** integrado (gratis, sin API key, sin problemas de rate limit).
- **Múltiples modelos**: ICON (DWD), GFS (NOAA), ECMWF, Météo-France Arome, GEM, JMA.
- **Temperatura del mar, altura, período y dirección de ola** cuando están disponibles.
- **Tabla horaria 48 h** + resumen colapsable en lenguaje claro.

#### Audio y alarmas
- **Clips de voz por idioma (OGG)** — naturales, no síntesis robótica.
- **Snooze 5 min** para AIS (garreo nunca es snoozable por seguridad).
- **Ventana mute-usuario 60 s** — si silencias manualmente, ni el garreo crítico puede reactivar el audio durante 60 s.
- **Consciente de visibilidad**: cuando la pantalla del móvil despierta, el audio se reanuda automáticamente.
- **Vibración fallback** en Android cuando la política de autoplay bloquea el audio.
- **Alertas por Telegram** — garreo, AIS y varada te llegan al móvil cuando no estás a bordo. El asistente te guía: creas el bot en @BotFather, pegas el token (se comprueba con Telegram), pulsas Iniciar en tu bot y te llega un mensaje de prueba. Con [`signalk-alert-center`](https://www.npmjs.com/package/signalk-alert-center) instalado (recomendado) y un servicio de Telegram funcionando en su política por defecto, las manda Alert Center, con una sola configuración para todos los plugins del barco. Si Alert Center deja de funcionar, o no mandaría una alarma por su gravedad mínima, este plugin vuelve a mandarla.

#### Cartas y capas
- **Capas base**: Satélite Esri, Bing Hybrid, Esri Clarity, Google Satélite, OpenStreetMap.
- **Batimetría** y **OpenSeaMap** (señalización marítima) siempre disponibles.
- **Cartas hidrográficas nacionales por país** (panel configurable, WMS / WMTS / XYZ, proxy backend con caché 30 días en disco):
  - ✅ **Libres y preconfiguradas** (badge verde ✓, un clic para activar): 🇪🇸 España IHM ENC S-52, 🇫🇷 Francia IGN "Cartes littorales", 🇺🇸 EE.UU. NOAA ENC, 🇳🇴 Noruega Kartverket, 🇫🇮 Finlandia Traficom Merikarttasarja A public, 🇨🇦 Canadá CHS batimetría NONNA 10.
  - ⚠ **Restringidas / tú traes URL** (badge de aviso, pulsa ⚙ para configurar): 🇵🇹 Portugal IH ENC (registro gratuito en el Instituto Hidrográfico portugués) y 🇫🇷 Francia SHOM RASTER MARINE (suscripción de pago + clave INSPIRE). El modal de configuración de la app muestra una pista bilingüe por servicio — dónde solicitar el acceso, qué formato de URL se espera, si hace falta clave API, y enlace al portal oficial.
  - Cada capa nacional activada pasa por el proxy de teselas del propio plugin: resuelve CORS, cachea 30 días en disco y normaliza las diferencias entre WMS 1.1.x y 1.3.x.
- **🌧 Radar de lluvia en vivo** — overlay RainViewer (frames pasados + previsión) con opacidad ajustable, sin API key.
- **MBTiles offline** — pon tus archivos `.mbtiles` en una carpeta y aparecen automáticamente, también los de sus subcarpetas.
- **Capa externa** *(avanzado, opcional)* — en los ajustes de cartas offline pegas la descripción JSON de un servicio de teselas que tengas derecho a usar (petición de token opcional, cabeceras y una plantilla `{z}/{x}/{y}`). Sale como *Capa externa* en el selector de capas, apagada de serie. No viene ninguno configurado. Para verla también en Freeboard o KIP *(2.20.1)*, añádela en Charts Provider Simple como carta online por URL, `http://localhost:3000/signalk-mareas-ihm/navtiles/{z}/{x}/{y}.png?layer=1` (con tu puerto, y otro `layer=` si tu receta tiene varias capas), y marca *keep offline* para que la pida el servidor y no cada pantalla.
- **Cartas registradas en Signal K** — cualquier carta registrada con Signal K aparece como capa.
- **Slider de opacidad por capa** con valores por defecto editables.
- **🔍 Búsqueda mundial de puertos** desde la sidebar (OpenStreetMap Nominatim, prioriza marina / harbour / dock / bay), un clic vuela el mapa al puerto y desactiva el auto-follow para que la cámara no rebote al barco.

#### Domótica / KIP / Freeboard
- **Botones KIP** para echar/levar y conmutar alarmas — abre Freeboard-SK con un toque desde la sidebar.
- **Endpoints REST** para Alexa, Google Home, Node-RED, puentes MQTT, dashboards a medida.
- **Endpoint `/toggle`** para mandos remotos de un solo botón.

#### Control de usuarios (multi-PIN, nuevo en 2.4.0)
- Modelo **Maestro + Invitados**. El primer PIN creado es el maestro (gestiona el control + uso normal). El maestro puede añadir PINs de invitado en cualquier momento.
- **La lectura pública sigue abierta**. Sólo las acciones que mutan estado (echar/levar, alarmas, configuración, gestión de PINs) requieren PIN válido. Quien sólo mira el mapa o las mareas ve los mismos datos que antes.
- **Caducidad opcional por invitado** con botones rápidos: sin caducidad, +1 día, +7, +30, +90, +1 año. A la tripulación del charter le pones un PIN que caduca el domingo; a la familia uno permanente.
- **Notas** y **PIN del invitado visible al maestro** — el maestro abre la ficha de un invitado y ve su PIN. El PIN del propio maestro nunca se guarda en claro ni se muestra (desde la 2.18.0).
- **Una sola lista de PINs para el barco (desde la 2.18.0)** — compartida con [PyPilot New-UI](https://github.com/Aitonos/signalk-pypilot-newui) en `~/.signalk/plugin-config-data/boat-pins.json`: los mismos PINs de maestro e invitado valen en las dos apps, y borrar o cambiar un PIN en cualquiera cierra sus sesiones en las dos. Cada app tiene su propio interruptor y sus propias sesiones. Cinco PINs equivocados bloquean la entrada cinco minutos.
- **Usuarios con nivel en PyPilot New-UI (desde la 2.18.1)** — un usuario marcado allí como *admin* (gobernar y su zona técnica) funciona aquí como cualquier invitado. Una sesión por pantalla: un PIN metido en una pantalla que ya tiene una la sustituye.
- **Lista de usuarios activos** muestra cada sesión con dispositivo (OS · navegador), IP y minutos/horas/días restantes. El maestro puede revocar cualquier sesión de invitado desde su terminal.
- **Sesión del maestro persistente** (cookie TTL 1 año) — el armador no re-introduce PIN cada 30 minutos. Las sesiones de invitado se ajustan a la caducidad de su PIN.
- **Respeta la seguridad de Signal K**. Sin seguridad en Signal K no hay nada que configurar. Si Signal K tiene la seguridad activada, para cambiar algo (echar/levar, alarmas, ajustes) hace falta además haber iniciado sesión en Signal K en ese navegador con un usuario de lectura/escritura o administrador; el visor ofrece abrir el login.

### URLs

| URL | Función |
|-----|---------|
| `/anchorwatchpro` | El visor, dirección corta |
| `/signalk-mareas-ihm/` | El visor, dirección completa |
| `/signalk-mareas-ihm/mareas` | Vista mareas (directo) |
| `/signalk-mareas-ihm/visorfondeo` | Anchor Watch viewer (directo) |
| `/signalk-mareas-ihm/mobile` | Vista mobile-first (recomendada en móviles) |

### Domótica — endpoints REST

```bash
# Echar o levar con un botón (auto-detecta el estado actual)
curl -X POST http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/toggle

# Echar ancla en GPS actual
curl -X POST http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/drop

# Levar ancla
curl -X POST http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/lift

# Estado JSON simple (para monitorización / dashboards)
curl http://openplotter.local:3000/signalk-mareas-ihm/api/anchor-watch/simple
```

### Requisitos mínimos

El plugin es ESM puro y usa features modernas. Stacks antiguos no lo cargarán (`ERR_REQUIRE_ESM`).

| Componente | Mínimo | Notas |
|---|---|---|
| **OpenPlotter** | **V4** | V3 viene con SK 1.x que no puede cargar plugins ESM. |
| **Signal K Server** | **≥ 2.0** | 1.x usa `require()` para plugins → `ERR_REQUIRE_ESM`. |
| **Node.js** | **≥ 20** | LTS. |
| **Locale del sistema** | **UTF-8 (p. ej. `es_ES.UTF-8`)** | Un locale no-UTF-8 hace que RTIMULib/pypilot parseen mal los valores del giróscopo y devuelvan ruido de 10-15° en el roll (rompe el motor de olas). Comprueba con `locale`. |
| Fuente emoji (opc.) | `fonts-noto-color-emoji` | Sin ella, los botones salen como cuadrados vacíos en Chromium/Pi. `sudo apt install fonts-noto-color-emoji`. |
| Motor de voz | `espeak` | Obligatorio para las alarmas de voz. Suele estar ya instalado en OpenPlotter. |

⚠ **NO actives `@signalk/set-system-time`** (viene con Signal K, a veces activado por defecto en OpenPlotter con internet). Ejecuta `date -u -s` cada 60 s con resolución de 1 s y corrompe el filtro de Kalman del IMU → "olas fuertes" fantasma en puerto y saltos de attitude. Desactívalo en **SK → Server → Plugin Config → Set System Time → OFF**.

### Instalación rápida

Desde el **Appstore de Signal K**: busca `signalk-mareas-ihm` y pulsa instalar.

O desde la línea de comandos:

```bash
cd ~/.signalk
npm install signalk-mareas-ihm@latest --save
sudo systemctl restart signalk
```

Después abre: `http://localhost:3000/anchorwatchpro`

### Probado en

- Raspberry Pi 4 / 5 con OpenPlotter V4 — objetivo principal.
- Linux x64, macOS, Windows 11.
- Firefox, Chrome, Safari en iOS / Android.

### Aviso legal

Es una **ayuda a la navegación**, NO un sustituto del anchor watch con vigilancia humana. El autor no se responsabiliza de garreos, colisiones, varadas ni ningún otro incidente. Uso bajo tu propia responsabilidad.

### Solución de problemas frecuentes

**El uso de RAM del Pi sube lento durante días hasta que el sistema queda irresponsivo.** Bug conocido de versiones anteriores a la 2.11.4 (issue #37): el republish AIS publicaba un delta inválido (`path:"name"` con un string plano en vez del objeto que espera SignalK), generando miles de errores por hora y reteniendo closures que el garbage collector no podía liberar. Actualiza a **2.11.4 o superior** desde el SignalK App Store; RSS del plugin debe estabilizarse por debajo de 500 MB.

**El widget de IMU, olas, roll o pitch en el visor se queda a cero aunque hay datos en el bus SignalK.** Si el peer que publica los datos (típicamente el plugin oficial de pypilot en localhost o remoto) se cayó y volvió mientras este plugin ya estaba corriendo, el auto-detect de fuentes IMU solo se ejecutaba al arrancar el plugin y no volvía a rescatar. Arreglado en **2.11.4** con un watchdog automático que reintenta cada 60 s. Como remedio manual mientras actualizas: `curl -X POST http://<pi>:3000/signalk-mareas-ihm/api/imu/scan`.

**El AIS online (aisstream / AIShub / AIS Friends) deja de recibir mensajes después de un rato.** Antes de 2.11.5 los tres clientes reintentaban con intervalo fijo aunque el server devolviera HTTP 429 (rate limit), lo que hacía que la ventana rate-limit del server se auto-perpetuase y el cliente quedara silencioso durante días. Arreglado en **2.11.5** con backoff exponencial 60 s → 30 min y jitter ±20 % al detectar 429/403/503. Puedes verificar el estado con `GET /signalk-mareas-ihm/api/diagnostic`: si `rateLimitBackoffActive` es `true`, sabes que el server está aplicándote rate limit y cuándo será el próximo intento.

**Cómo reportar un bug con evidencia.** Abre el panel de alarmas (🔔) en el visor → botón "🐛 Capturar diagnóstico" al final del panel → "Descargar JSON". Adjunta ese fichero al [issue de GitHub](https://github.com/Aitonos/signalk-mareas-ihm/issues/new). Datos sensibles (GPS, PIN, tokens Telegram, MMSI propio) ya vienen enmascarados; datos técnicos íntegros. El JSON incluye uptime del plugin, uso de RAM, estado IMU, estadísticas de los clientes AIS online, ping a servicios externos, plugins SK cargados, y últimos valores de paths SK relevantes.

### Contribuir y soporte

Issues, PRs y peticiones de funcionalidad en el [repo de GitHub](https://github.com/Aitonos/signalk-mareas-ihm).

### Agradecimientos

- **[@jeyrb](https://github.com/jeyrb)** — reportó que otras apps de anchor watch del ecosistema SignalK comparten el vocabulario canónico `navigation.anchor.*` y `notifications.navigation.anchor`, y que este plugin vivía en su propio namespace. Ese reporte fue el que dio pie al trabajo de interop de la 2.8.0: los paths canónicos de fondeo se publican en paralelo, las notificaciones se espejan automáticamente a los paths estándar SK, y toda alarma crítica lleva `method:["push"]` para el push nativo de iOS/iPadOS. Gracias.
- **[@andmayfi92](https://github.com/andmayfi92)** — reportó que al ejecutarse fuera de nuestra área de cobertura de mareas estábamos sobreescribiendo silenciosamente el output de `/signalk/v2/api/resources/tides` de otros plugins (opentide etc.) con nuestra respuesta vacía. Eso dio pie al comportamiento "proveedor tímido" de la 2.9.0: ahora detectamos otros proveedores de mareas en el server y cedemos por defecto. Gracias.
- **[@s991116](https://github.com/s991116)** — reportó que los mensajes de Telegram estaban hardcoded en castellano independientemente del idioma configurado, y aportó el [PR #26](https://github.com/Aitonos/signalk-mareas-ihm/pull/26) con el fix: `sendTelegram` / `formatTelegramMessage` extraídos a `src/telegram.ts` para que el POST quede agnóstico del idioma y el texto siga el `_currentLang` boat-global (ES/EN), más tests de caracterización. Integrado en 2.10.1. Gracias.
- **[@ABS0lute-1](https://github.com/ABS0lute-1)** — reportó el [issue #27](https://github.com/Aitonos/signalk-mareas-ihm/issues/27): la flecha de dirección de olas en el visor de fondeo siempre apuntaba viniendo del Norte, aunque el popup de Previsión de Abrigo mostraba la dirección correcta; Ctrl+F5 la dibujaba bien durante medio segundo y luego saltaba al Norte. La observación precisa de "medio segundo bien y luego mal" apuntó directamente a un callback de polling pisando un valor bueno. Causa raíz: faltaba un type check y un `null` del motor de olas del barco (cuando rechaza por no haber movimiento) sobreescribía silenciosamente el forecast de Open-Meteo. Arreglado en 2.10.4 extrayendo un único helper `_effectiveWaveDirDeg` usado tanto por el overlay del mapa como por el popup Shelter, de modo que ambas vistas quedan coherentes por construcción. Gracias.
- **Pablo** (partner de testing OpenPlotter) — dos reportes en días consecutivos, ambos diagnosticados con precisión que apuntó directo al culpable:
  1. `navigation.anchor.position` se re-emitía como `null` cada ~6 s mientras el barco no estaba fondeado, causando que `@meri-imperiumi/signalk-autostate` (y cualquier otro suscriptor) interpretara cada delta null como un evento "acaban de levar" y el estado del barco pasase de "amarrado" a "navegando" continuamente. Arreglado en 2.10.2: paths canónicos del ancla emitidos solo en transiciones de estado (drop/lift), después silencio.
  2. Follow-up: 2.10.2 seguía emitiendo un único `null` al arrancar el plugin (nuestro flag de estado valía `null` al boot y se trataba como "necesita limpieza"), y Pablo también reportó que `environment.tide.tendency` había pasado inesperadamente de `"Subiendo"` a `"Rising"` — el valor seguía el idioma UI de la webapp en vez de ser un enum canónico SK estable. Ambos arreglados en 2.10.3: arranque silencioso en el bus canónico, y los paths de marea (`tendency`, `flow.strength`, `flow.direction`) publican enums canónicos (`rising`/`falling`/`slack`, `gentle`/`moderate`/`strong`, `flood`/`ebb`/`slack`) con nuevos paths hermanos `*Localized` para dashboards que quieran el string humano. Gracias.

### Licencia

Apache 2.0. Derivado de `signalk-tides` (Brandon Keepers, Joachim Bakke, Scott Bender y contribuidores).
