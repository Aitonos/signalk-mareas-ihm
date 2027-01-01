# AnchorWatch Pro: Smart Anchoring, AIS & Tides

**An anchor watch and marine safety webapp for Signal K**, for your OpenPlotter / Raspberry Pi. Made for fingers in sunlight: from the bridge screen to the phone in the cockpit.

🇬🇧 [English](#english) · 🇪🇸 [Español](#español) · [Full guide / Guía completa](https://github.com/Aitonos/signalk-mareas-ihm/blob/main/guide/GUIDE.md)

---

## English

- ⚓ **Anchor watch** with a swing circle that follows tide and weather, drag alarm, and automatic disarm when you leave.
- 🚢 **AIS** from your receiver or online feeds: vessel names, favourites, an alarm when a boat enters your swing circle, and where the neighbours are anchored.
- 🎙️ **Voice and phone alarms** (drift, AIS, grounding), the same on every device, with Telegram when you are away.
- 🏔️ **Shelter forecast**, on-board wave measurement and weather.
- 🌅 **Tides** worldwide, with the official Spanish IHM stations.
- 🗺️ **Charts**: satellite, OpenSeaMap, offline MBTiles and national hydrographic charts.
- 👥 **PIN control** for anyone who may drop or lift the anchor. Reading stays open.
- 🔗 Publishes standard Signal K anchor paths, so other apps see the same state.

### Install

From the **Signal K Appstore**, search `signalk-mareas-ihm` and install. Then open `http://localhost:3000/anchorwatchpro` on the boat computer. From a phone or tablet, use its name or IP address instead of `localhost`.

Needs OpenPlotter V4 (or Signal K ≥ 2.0), Node.js ≥ 20, a UTF-8 system locale and `espeak` for the voice. Do **not** enable the `@signalk/set-system-time` plugin: it corrupts the IMU readings.

Free and open source (Apache 2.0). This is a navigation aid, **not** a replacement for watching your boat: use it at your own risk.

**Everything else** (features in detail, one-button REST endpoints, requirements, troubleshooting, thanks to those who reported bugs): [full guide](https://github.com/Aitonos/signalk-mareas-ihm/blob/main/guide/GUIDE.md). [Changelog](CHANGELOG.md). Issues and PRs welcome on [GitHub](https://github.com/Aitonos/signalk-mareas-ihm).

---

## Español

- ⚓ **Vigilancia de fondeo** con círculo de borneo que sigue marea y tiempo, alarma de garreo y desarme automático al salir.
- 🚢 **AIS** de tu receptor o de fuentes online: nombres, favoritos, alarma cuando un barco entra en tu círculo y dónde están fondeados los vecinos.
- 🎙️ **Alarmas de voz y al móvil** (garreo, AIS, varada), iguales en todos los dispositivos, con Telegram cuando no estás a bordo.
- 🏔️ **Previsión de abrigo**, medición de olas a bordo y meteo.
- 🌅 **Mareas** de todo el mundo, con las estaciones oficiales del IHM de España.
- 🗺️ **Cartas**: satélite, OpenSeaMap, MBTiles sin conexión y cartas hidrográficas nacionales.
- 👥 **Control por PIN** para quien pueda echar o levar el ancla. La lectura queda abierta.
- 🔗 Publica las rutas estándar de fondeo de Signal K, así que otras apps ven el mismo estado.

### Instalación

Desde el **Appstore de Signal K**, busca `signalk-mareas-ihm` e instala. Después abre `http://localhost:3000/anchorwatchpro` en el ordenador del barco. Desde el móvil o la tableta, pon su nombre o su IP en lugar de `localhost`.

Necesita OpenPlotter V4 (o Signal K ≥ 2.0), Node.js ≥ 20, locale UTF-8 y `espeak` para la voz. **No** actives el plugin `@signalk/set-system-time`: corrompe las lecturas del IMU.

Libre y de código abierto (Apache 2.0). Es una ayuda a la navegación, **no** sustituye a vigilar tu barco: úsalo bajo tu responsabilidad.

**Todo lo demás** (funciones en detalle, endpoints REST de un botón, requisitos, solución de problemas, agradecimientos a quienes reportaron fallos): [guía completa](https://github.com/Aitonos/signalk-mareas-ihm/blob/main/guide/GUIDE.md). [Changelog](CHANGELOG.md). Issues y PRs, bienvenidos en [GitHub](https://github.com/Aitonos/signalk-mareas-ihm).
