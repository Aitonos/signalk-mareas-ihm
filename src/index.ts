/*
 * signalk-mareas-ihm
 * Copyright 2026 Aitonos
 *
 * Derivative work based on "signalk-tides" (Apache-2.0).
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Context, Delta, Path, Plugin, Position, Timestamp } from "@signalk/server-api";
import path from "path";
import fs from "fs";
import os from "os";
import https from "https";
import crypto from "crypto";
import { exec, execFile, type ChildProcess } from "child_process";
import { Socket } from "net";
import { fileURLToPath } from "url";
import { createRequire } from "module";
const esmRequire = createRequire(import.meta.url);

// ESM does not provide __dirname; derive it from import.meta.url
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
console.log(`[IHM-COEF] __dirname resolved to: ${__dirname}`);
import type { SignalKApp, Config, TideForecastResult } from "./types.js";
import { MAX_AUTO_DISTANCE_KM, DEFAULT_STATION_ID, DEFAULT_STATION_NAME } from "./types.js";
import { ImuManager } from "./imu/manager.js";
import type { ImuConfig, ImuSourceType } from "./imu/types.js";
import { approximateTideHeightAt } from "./calculations.js";
import FileCache from "./cache.js";
import { BackoffScheduler } from "./util/backoffScheduler.js";
import { buildAisRepublishDeltas } from "./sources/aisRepublish.js";
import { buildAisIdentityDeltas, readBusIdentity } from "./sources/aisIdentityEnrich.js";
import {
  setSecurityLayerEnabled,
  getSecurityLayerEnabled,
  requireControlAccess,
  requireSkWrite,
  setSkSecurityStrategy,
  skSecurityEnabled,
} from "./access.js";
import createSources from "./sources/index.js";
import { stationTimezone, HARDCODED_STATIONS } from "./sources/ihm.js";
import {
  fetchWeather,
  buildAdvisory,
  assessShelter,
  emptyShelterMask,
  DEFAULT_ADVISORY_THRESHOLDS,
  SHELTER_SECTOR_COUNT,
  type WeatherForecast,
  type WeatherAdvisory,
  type AdvisoryThresholds,
  type ShelterMask,
  type ShelterAssessment,
} from "./sources/openmeteo.js";
import {
  detectShelterFromCoastline,
  isAutoShelterError,
  type AutoShelterResult,
} from "./sources/coastline.js";
import { isSyntheticStationId } from "./sources/synthetic.js";
import {
  sendTelegram as sendTelegramMessage,
  formatTelegramMessage,
  TELEGRAM_THROTTLE_MS,
  type TelegramResult,
} from "./telegram.js";
import { resolveBoatLang } from "./langSettings.js";
import { AnchorHistory, STEP_MS as AIS_HIST_STEP_MS, anchorFitsTrack, currentAnchorage } from "./anchor-history.js";
import { fetchVesselTrack, fetchTracksInBox } from "./track-api.js";
import { OwnHistory, trueWindDirection, trueHeading } from "./own-history.js";
import { estimateWindTide, type WindTideResult, type Extreme } from "./anchor-wind-tide.js";

// Rev680 (feedback Carlos "aunque pongamos NEAPS en curvas siguen saliendo
// datos de IHM"): las pseudo-estaciones no-IHM (sin-marea, mediterráneo,
// openmeteo-global, neaps-global, sktides-plugin) no tienen entradas reales
// en el catálogo IHM ni escriben en month_v2_<id>_<YYYY-MM>. Antes había 5
// sitios comprobando "synthetic + openmeteo-global" a mano, olvidándose de
// neaps-global y sktides-plugin — resultado: al elegir NEAPS en Curvas,
// /api/extremes caía al camino IHM y devolvía Vigo. Centralizamos aquí.
function isVirtualStationId(id: string | null | undefined): boolean {
  if (!id) return false;
  const s = String(id);
  return isSyntheticStationId(s)
      || s === "openmeteo-global"
      || s === "neaps-global"
      || s === "sktides-plugin"
      || s.startsWith("neaps/")   // Rev686: estación NEAPS concreta por id.
      || s.startsWith("sktides/");
}

// Rev685 (feedback Carlos "source=IHM cuando pref=neaps"): helper único para
// derivar la etiqueta de fuente del forecast. Antes vivía sólo dentro de
// _doTideFetch → updateForecast (que también actualiza lastForecast) dejaba
// _tideFetchState.source stale, y el debug del wizard mostraba una fuente
// que no correspondía a los datos actuales.
function _deriveTideSourceLabel(fresh: any): string {
  const sid = String(fresh?.station?.id ?? "");
  if (sid === "openmeteo-global") return "Open-Meteo";
  if (sid === "sin-marea" || sid === "mediterraneo") return "sintética";
  if (sid.startsWith("sktides/")) return "signalk-tides";
  if (sid.startsWith("neaps/")) return "NEAPS";
  if (/^\d+$/.test(sid)) return "IHM";
  return fresh?.station?.source || fresh?.source || "IHM";
}
import moment from "moment-timezone";

type PositionValue = { latitude: number; longitude: number };
function isPositionValue(v: unknown): v is PositionValue {
  return !!v && typeof v === 'object' &&
    typeof (v as any).latitude === 'number' && typeof (v as any).longitude === 'number';
}

// Single source of truth: PLUGIN_VERSION reads from package.json automatically.
// PLUGIN_REVISION is manually-bumped major rev marker.
// BUILD_INFO is auto-generated by scripts/copy-static.mjs each build — carries
// timestamp + git hash so we can verify exactly which build is running on the Pi
// without ambiguity. ("¿Qué versión tengo deployada?" → /api/paths or landing.)
const PLUGIN_VERSION: string = (esmRequire("../package.json") as { version: string }).version;
const PLUGIN_REVISION = "Rev932";

// Rev478 (C-17): schemaVersion=2. Introduce bloque `grounding` (FSM Physics/
// Config/Notification de Rev477) y `gpsAgeMs` (C-12). Frontend cacheado con
// expected=1 debe forzar reload. SERVER_INSTANCE_ID detecta restart vivo del
// backend (id nuevo cada boot) y el visor puede invalidar su estado local.
const SSE_SCHEMA_VERSION = 2;
const SERVER_INSTANCE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
let _buildInfo: { version: string; timestamp: string; gitHash: string | null; gitDirty: boolean; builtAt: string } | null = null;
try {
  _buildInfo = esmRequire("./build-info.json") as any;
} catch { /* not yet built or copy-static didn't run */ }
const BUILD_TAG = _buildInfo
  ? `build-${_buildInfo.timestamp}${_buildInfo.gitHash ? "+" + _buildInfo.gitHash : ""}${_buildInfo.gitDirty ? "+dirty" : ""}`
  : "build-unknown";
const PLUGIN_ITERATION = `${PLUGIN_VERSION} ${PLUGIN_REVISION} ${BUILD_TAG}`;

type UiLang = "en" | "es";
const DEFAULT_LANG: UiLang = "es";

// Rev421: sistema de unidades. metric_nautical es el default (la mayoría de
// usuarios náuticos en España y Europa). Cada sistema decide qué unidad usa
// para profundidad, velocidad, distancia, temperatura y presión.
type UnitSystem =
  | "metric"               // m, m/s, km, °C, hPa
  | "metric_nautical"      // m, kn, NM, °C, hPa  (default)
  | "imperial_us"          // ft, mph, mi, °F, inHg
  | "imperial_us_nautical" // ft, kn, NM, °F, inHg
  | "imperial_uk"          // ft, mph, mi, °F, mbar
  | "imperial_uk_nautical";// ft, kn, NM, °F, mbar
const DEFAULT_UNITS: UnitSystem = "metric_nautical";
const VALID_UNIT_SYSTEMS: UnitSystem[] = ["metric","metric_nautical","imperial_us","imperial_us_nautical","imperial_uk","imperial_uk_nautical"];
function isValidUnitSystem(v: any): v is UnitSystem {
  return typeof v === "string" && (VALID_UNIT_SYSTEMS as string[]).includes(v);
}

// Rev475 paso 2 (C-10): helpers de validación estricta de inputs.
// NUNCA usar Number(x) || default ni Boolean(x) en endpoints de seguridad.
// Number("texto") es NaN, NaN || 0.5 = 0.5 silenciosamente. Boolean("false") = true.
function _finiteInRange(value: unknown, min: number, max: number): number | null {
  // Acepta number directo o string parseable. Rechaza NaN, Infinity, fuera de rango.
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  if (n < min || n > max) return null;
  return n;
}
function _strictBool(value: unknown): boolean | null {
  if (value === true) return true;
  if (value === false) return false;
  // Aceptar también "true"/"false" estrictos para compat HTML forms si llega así.
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

// Rev475 paso 6 (C-24): reloj monotónico. Date.now() puede saltar hacia
// atrás con corrección NTP, falsificando duraciones (snooze, latch, debounce,
// history TTL). process.hrtime.bigint() es monotónico y nanosegundos.
// Devolvemos ms para facilidad de uso.
// Persistencia: usar siempre ISO UTC (Date.toISOString) — el monotónico se
// pierde al reiniciar y NO se persiste.
// Rev901 (auditoría Gemini #5): las comprobaciones del asistente y del
// catálogo de cartas usaban execSync (du -sb hasta 5 s, i2cdetect 3 s...).
// Mientras, Node no hacía nada más: ni vigilancia de garreo ni alarmas.
// Mismo contrato que execSync(...).toString(): rechaza si el comando falla.
function execText(cmd: string, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(cmd, { timeout: timeoutMs, encoding: "utf-8", env }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout));
    });
  });
}

function monotonicNowMs(): number {
  // bigint nanosegundos → number ms. Pierde precisión <1ms pero es suficiente.
  return Number(process.hrtime.bigint() / 1_000_000n);
}
// Detector de saltos del wall clock (Date.now). Útil para invalidar caches
// de timestamps al arrancar si Date.now hizo saltos grandes (DST mal, NTP).
let _lastWallClockCheck = { wall: Date.now(), mono: monotonicNowMs() };
function detectClockJumpMs(): number {
  const wallNow = Date.now();
  const monoNow = monotonicNowMs();
  const wallDelta = wallNow - _lastWallClockCheck.wall;
  const monoDelta = monoNow - _lastWallClockCheck.mono;
  const jumpMs = wallDelta - monoDelta;
  _lastWallClockCheck = { wall: wallNow, mono: monoNow };
  return jumpMs; // positivo = wall saltó adelante; negativo = saltó atrás
}

// Rev475 paso 7 (C-27): persistencia fail-safe para paths críticos.
// Si la SD card del Pi se monta read-only tras una caída de batería,
// ihmCache.set lanza excepción. Esto NO debe degradar la seguridad:
// la sesión actual sigue funcionando en memoria. Solo loggeamos.
// `ihmCache` y `app` se inicializan dentro de plugin.start(), por eso
// usamos referencias perezosas vía getter.
type _CacheLike = { set: (key: string, value: any) => Promise<any>; get: (key: string) => Promise<any> };
let _ihmCacheRef: _CacheLike | null = null;
let _appRef: any = null;
// Rev476: ref top-level para el helper de profundidad (definido en scope más
// profundo). Permite que evaluateAndPublishGroundingRisk (scope diferente)
// pueda llamarlo sin duplicar código.
let _readDepthValidatedRef: ((draft: number) => any) | null = null;
// Rev901: audio de la Pi y silencio del botón de alarmas para el evaluador
// de varada, que vive fuera del ámbito del plugin. Los rellena el plugin.
let _groundingAlarmRef: { start: () => void; stop: () => void; silenced: () => boolean } | null = null;

// Rev901 (auditoría Gemini #8): sin RTC la hora de la Pi salta. Si salta
// hacia atrás, un silencio de 5 min podía durar horas. Un silencio al que le
// quede más que el máximo permitido es un salto de reloj y se da por acabado
// (hacia delante el salto solo lo acorta). Sobrevive a un reinicio, cosa que
// el reloj monotónico no haría con alarmSnoozeUntil, que va a disco.
const ALARM_SILENCE_MAX_MIN = 60;
const GROUNDING_SNOOZE_MAX_MIN = 120;
function _silenceActive(untilMs: number, maxMin: number): boolean {
  const left = untilMs - Date.now();
  return left > 0 && left <= maxMin * 60_000;
}
let _resolveDepthOffsetsRef: (() => { transducerToKeelM: number | null; surfaceToTransducerM: number | null }) | null = null;

// Rev476 HOTFIX: design.draft viene como {value: {maximum: number}} en algunas
// instalaciones (NaviTop confirmado). El patrón antiguo `Number(v.value)` daba
// NaN → draft=0 → _readDepthValidated cae en "conflict" (belowKeel vs belowSurface
// difieren por exactamente el draft real). Helper único que maneja TODOS los
// shapes posibles del path SK design.draft.
// Rev901 (auditoría B1/D16): rumbo en radianes, o null si no hay. Antes se
// leía con `?? 0` y `if (!hdg)`: rumbo 0 (norte) se tomaba por ausente, y
// sin rumbo la proa se proyectaba siempre al norte. Ahora sin rumbo no se
// proyecta (se usa la antena GPS): un error fijo menor y sin inventar
// dirección.
function _readHeadingRad(appRef: any): number | null {
  for (const p of ["navigation.headingTrue", "navigation.headingMagnetic"]) {
    try {
      const v = appRef.getSelfPath(p);
      const raw = (v && typeof v === "object") ? (v as any).value : v;
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    } catch { /* try next */ }
  }
  return null;
}

function _readSkDraftRobust(appRef: any): number {
  if (!appRef) return 0;
  try {
    const v = appRef.getSelfPath("design.draft");
    let n: number = NaN;
    if (typeof v === "number") n = v;
    else if (v && typeof v === "object") {
      const inner = v.value;
      if (typeof inner === "number") n = inner;
      else if (inner && typeof inner === "object") {
        if (typeof inner.maximum === "number") n = inner.maximum;
        else if (typeof inner.minimum === "number") n = inner.minimum;
        else if (typeof inner.canoe === "number") n = inner.canoe;
      } else if (typeof v.maximum === "number") {
        n = v.maximum;
      }
    }
    return (isFinite(n) && n > 0) ? n : 0;
  } catch {
    return 0;
  }
}

// Rev478 (C-12): helper único para leer navigation.position con validación de
// timestamp. ANTES: getAnchorWatchState devolvía pos sin validar → SK mantiene
// last-known value indefinidamente aunque el GPS esté muerto, y el SSE seguía
// publicando coordenadas FALSAS para el visor. Ahora: si el timestamp es stale
// o falta, devolvemos null y el caller debe gestionar el caso "sin GPS".
//
// Devuelve {lat, lng, ageMs} si fresh dentro de maxAgeMs (default 60s), o null.
function _readValidatedPosition(appRef: any, maxAgeMs: number = 60_000):
  { lat: number; lng: number; ageMs: number } | null {
  if (!appRef) return null;
  try {
    const pos = appRef.getSelfPath("navigation.position");
    if (!pos || typeof pos !== "object") return null;
    const lat = (pos as any).value?.latitude ?? (pos as any).latitude ?? null;
    const lng = (pos as any).value?.longitude ?? (pos as any).longitude ?? null;
    if (typeof lat !== "number" || typeof lng !== "number" || !isFinite(lat) || !isFinite(lng)) return null;
    const tsStr = (pos as any).timestamp ?? (pos as any).value?.timestamp ?? null;
    if (!tsStr) {
      // Sin timestamp = NO confiamos. SK puede tener last-known del GPS muerto.
      return null;
    }
    const ts = Date.parse(tsStr);
    if (!isFinite(ts)) return null;
    const ageMs = Date.now() - ts;
    if (ageMs > maxAgeMs) return null;
    return { lat, lng, ageMs: Math.max(0, ageMs) };
  } catch {
    return null;
  }
}

async function _persistSafely(key: string, value: any, context: string = ""): Promise<boolean> {
  if (!_ihmCacheRef) return false;
  try {
    await _ihmCacheRef.set(key, value);
    return true;
  } catch (e: any) {
    try { _appRef?.debug?.(`[IHM-PERSIST] Fallo persistir ${key}${context ? " (" + context + ")" : ""}: ${e?.message ?? e}. Continuando en memoria.`); } catch { /* nada */ }
    return false;
  }
}

// Rev475 paso 8 (C-02): SAFETY LATCH persistido.
// EL BUG MÁS PELIGROSO: si la sonda se congela / desaparece / se vuelve
// inestable durante una alarma activa, el código antiguo publicaba
// notif `state:"normal"` SILENCIANDO la alarma. Igual para SOG > 0.5 kn.
// "Sensor falla → silencio" es el peor failure mode posible.
//
// FIX: latch retiene el estado de alarma cuando los datos se degradan.
// Solo se libera con 3 ticks consecutivos de datos frescos + ≥6s mínimos.
// Persistido para sobrevivir a restart SK/Pi.
type SafetyLatch = {
  active: boolean;
  activatedAtIso: string | null;
  activatedAtMonotonicMs: number | null;  // null tras restart (se pierde)
  reasonCode: string | null;
};
let _safetyLatch: SafetyLatch = { active: false, activatedAtIso: null, activatedAtMonotonicMs: null, reasonCode: null };
let _safeTickCount = 0;

async function _loadSafetyLatchFromCache(): Promise<SafetyLatch | null> {
  if (!_ihmCacheRef) return null;
  try {
    const cached = await _ihmCacheRef.get("safetyLatch") as any;
    if (cached && typeof cached === "object" && typeof cached.active === "boolean") {
      return {
        active: !!cached.active,
        activatedAtIso: typeof cached.activatedAtIso === "string" ? cached.activatedAtIso : null,
        activatedAtMonotonicMs: null, // se pierde con restart, recalculado vía ISO
        reasonCode: typeof cached.reasonCode === "string" ? cached.reasonCode : null,
      };
    }
  } catch { /* ignore */ }
  return null;
}
async function restoreSafetyLatchOnBoot(): Promise<void> {
  const cached = await _loadSafetyLatchFromCache();
  if (cached?.active) {
    _safetyLatch = cached;
    try {
      _appRef?.debug?.(`[IHM-LATCH] Restaurado tras restart: active=true reason=${cached.reasonCode} activatedAt=${cached.activatedAtIso}`);
    } catch { /* nada */ }
    // No restaurar como danger fresco. La notif persistente se re-emitirá
    // en el primer tick del evaluator si las condiciones siguen.
  }
}
async function _activateSafetyLatch(reasonCode: string): Promise<void> {
  if (_safetyLatch.active && _safetyLatch.reasonCode === reasonCode) return; // ya activo por mismo motivo
  _safetyLatch = {
    active: true,
    activatedAtIso: new Date().toISOString(),
    activatedAtMonotonicMs: monotonicNowMs(),
    reasonCode,
  };
  _safeTickCount = 0;
  await _persistSafely("safetyLatch", _safetyLatch, "latch-activate");
}
async function _releaseSafetyLatch(): Promise<void> {
  if (!_safetyLatch.active) return;
  _safetyLatch = { active: false, activatedAtIso: null, activatedAtMonotonicMs: null, reasonCode: null };
  _safeTickCount = 0;
  await _persistSafely("safetyLatch", _safetyLatch, "latch-release");
}
async function _maybeReleaseSafetyLatch(freshAndSafe: boolean): Promise<boolean> {
  if (!_safetyLatch.active) return false;
  if (!freshAndSafe) { _safeTickCount = 0; return false; }
  _safeTickCount++;
  const enoughTicks = _safeTickCount >= 3;
  const elapsedMs = _safetyLatch.activatedAtMonotonicMs != null
    ? (monotonicNowMs() - _safetyLatch.activatedAtMonotonicMs)
    : (_safetyLatch.activatedAtIso ? (Date.now() - Date.parse(_safetyLatch.activatedAtIso)) : 999_999);
  const enoughTime = elapsedMs >= 6_000;
  if (enoughTicks && enoughTime) {
    await _releaseSafetyLatch();
    return true;
  }
  return false;
}
let _currentUnits: UnitSystem = DEFAULT_UNITS;

// Rev450: motor de botones laterales custom (sidebars izq/der). Defaults
// son KIP y Freeboard en sidebar derecha (reemplazables). El usuario puede:
// editar URL/label/icon, mover de side, eliminarlos, o añadir hasta 5 por side.
// Persistencia en backend (R6/Q-N: single source of truth).
type SideButtonSide = "left" | "right";
type SideButton = {
  id: string;
  side: SideButtonSide;
  label: string;
  icon: string;
  iconUrl: string;
  url: string;
};
const DEFAULT_SIDE_BUTTONS: SideButton[] = [
  { id: "kip", side: "right", label: "KIP", icon: "📊", iconUrl: "", url: "/@mxtommy/kip/" },
  { id: "fb", side: "right", label: "Freeboard", icon: "⛵", iconUrl: "", url: "/@signalk/freeboard-sk/" },
];
const MAX_SIDE_BUTTONS_PER_SIDE = 5;

// Rev454: orden + visibilidad configurable del bottom bar.
// Whitelist de keys soportadas. Cualquier key NO en este set se descarta.
// El orden recibido define el orden de pintado; las celdas no listadas se ocultan.
// Whitelist incluye celdas opt-in (sunrise, wx_6h, wave) que NO van en defaults.
/* Rev491 (feedback Vicente): añadidas dif_lw y prof_min a la whitelist del
   backend. Sin esto, sanitizeBBOrder() las filtraba al guardar, haciendo que
   no se pudieran reactivar tras desactivarlas en config. */
/* Rev556 (feedback Carlos #9c): añadido t_fondeo. Rev566: moon.
   Rev567 (feedback Carlos): gps_acc — widget precisión GPS (HDOP + sats). */
// Rev635 (feedback Carlos "6 no se activa, 7 no se activa" — la nueva celda
// sonda_sup no persistía porque sanitizeBBOrder la filtraba fuera del
// whitelist backend). Añadida entre "sonda" y "dif_lw" para que aparezca
// contigua al widget de bajo quilla.
// Rev734 (feedback Carlos "cad_larg y temp_agua aparecen en el selector pero
// no se activan"): añadidas al whitelist del backend. Sin esto,
// sanitizeBBOrder() las filtra al POST y no se persisten.
const BB_CELL_KEYS = ["sog","heading","wind","sonda","sonda_sup","dif_lw","prof_min","tide","pres","abrigo","calidad","cad_rec","dist_ancla","cad_larg","temp_agua","h_fondeo","t_fondeo","sunrise","moon","gps_acc","wx_6h","wave"] as const;
type BBCellKey = typeof BB_CELL_KEYS[number];
/* Rev535 (B-25, feedback Carlos 2026-06-24): nuevo default snapshot del orden
   que Carlos tiene activo en Tunatunes. Sustituye al antiguo default que
   añadía heading y pres (no relevantes en su uso) y omitía sunrise (sí útil).
   Rev556: añadido t_fondeo tras h_fondeo. */
const DEFAULT_BB_ORDER: BBCellKey[] = ["sog","wind","sonda","tide","sunrise","cad_rec","dist_ancla","h_fondeo","t_fondeo","calidad","abrigo"];
function sanitizeBBOrder(arr: any): BBCellKey[] {
  if (!Array.isArray(arr)) return DEFAULT_BB_ORDER.slice();
  const seen: Record<string, boolean> = {};
  const out: BBCellKey[] = [];
  for (const v of arr) {
    if (typeof v !== "string") continue;
    if ((BB_CELL_KEYS as readonly string[]).indexOf(v) < 0) continue;
    if (seen[v]) continue;
    seen[v] = true;
    out.push(v as BBCellKey);
  }
  return out;
}
function isValidSideButton(b: any): boolean {
  return !!b && typeof b === "object"
    && typeof b.id === "string" && b.id.length > 0
    && (b.side === "left" || b.side === "right")
    && typeof b.label === "string"
    && typeof b.icon === "string"
    && typeof b.url === "string" && b.url.length > 0;
}
function sanitizeSideButtons(arr: any): SideButton[] {
  if (!Array.isArray(arr)) return DEFAULT_SIDE_BUTTONS.slice();
  const cleaned: SideButton[] = arr.filter(isValidSideButton).map((b: any) => ({
    id: String(b.id).slice(0, 64),
    side: (b.side === "left" ? "left" : "right") as SideButtonSide,
    label: String(b.label).slice(0, 32),
    icon: String(b.icon).slice(0, 32),
    iconUrl: (typeof b.iconUrl === "string") ? String(b.iconUrl).slice(0, 1024) : "",
    url: String(b.url).slice(0, 512),
  }));
  const left = cleaned.filter((b) => b.side === "left").slice(0, MAX_SIDE_BUTTONS_PER_SIDE);
  const right = cleaned.filter((b) => b.side === "right").slice(0, MAX_SIDE_BUTTONS_PER_SIDE);
  return [...left, ...right];
}

const NEARBY_THRESHOLD_METERS = 30000;

// v1.1.0: Default fallback station when no GPS and no lastStation (first boot).
// Vigo (IHM id "29") is the safest default for Spanish coastal waters.
// Rev142: id corregido de "3214" → "29" (verificado: el endpoint IHM
// Rev146 (audit fix): DEFAULT_STATION_* y MAX_AUTO_DISTANCE_KM movidos a
// ./types.js (fuente única) — antes estaban duplicados aquí y en ./sources/ihm.ts.

// --- Published paths registry (for the WebApp FAQ / instructions) ---
// The UI can ask the backend what this plugin is currently publishing.
// New paths will appear automatically with an empty description until we document them.
const PUBLISHED_PATHS = new Set<string>();

// Optional descriptions (FAQ). If a path is missing here, the UI will still list it with blank description.
const PATH_DESCRIPTIONS_ES: Record<string, string> = {
  "environment.tide.heightLastLow": "Altura de la última bajamar (m)",
  "environment.tide.heightNextHigh": "Altura de la próxima pleamar (m)",
  "environment.tide.heightNextLow": "Altura de la próxima bajamar (m)",
  "environment.tide.heightNow": "Altura actual de la marea (m)",
  "environment.tide.navegacionRiasbaixas": "Estado de navegación/táctica (solo Rías Baixas)",
  "environment.tide.percentage": "Porcentaje del ciclo de marea (0–100)",
  "environment.tide.pluginIteration": "Iteración interna del plugin",
  "environment.tide.pluginVersion": "Versión visible del plugin",
  "environment.tide.resume": "Resumen de estado (texto)",
  "environment.tide.finalExpctDepthBKeelResume": "Resumen sonda bajo quilla esperada (texto)",
  "environment.tide.stationId": "ID de la estación activa (IHM)",
  "environment.tide.stationName": "Nombre de la estación activa",
  "environment.tide.tacticRbaixas": "Factor táctico (solo Rías Baixas)",
  "environment.tide.tacticadviceRbaixas": "Consejo táctico (solo Rías Baixas)",
  "environment.tide.tendency": "Sentido de la marea (enum canónico): rising | falling | slack",
  "environment.tide.tendencyLocalized": "Sentido de la marea traducido al idioma UI (Subiendo/Bajando/Parada)",
  "environment.tide.tendencypercentage": "Sentido + porcentaje (texto — DEPRECATED)",
  "environment.tide.timeLastHigh": "Hora de la última pleamar (ISO local)",
  "environment.tide.timeLastLow": "Hora de la última bajamar (ISO local)",
  "environment.tide.timeNextHigh": "Hora de la próxima pleamar (ISO local)",
  "environment.tide.timeNextLow": "Hora de la próxima bajamar (ISO local)",
  "environment.time.season": "Horario oficial: Verano/Invierno (cambio horario vigente en España)",
  "environment.time.utcOffsetHours": "Desfase horario respecto a UTC (+2, +1, 0, etc.)",
  "environment.tide.flow.strength": "Intensidad de corriente (enum canónico): gentle | moderate | strong",
  "environment.tide.flow.strengthLocalized": "Intensidad de corriente traducida al idioma UI (Suave/Media/Intensa)",
  "environment.tide.flow.direction": "Dirección de corriente (enum canónico): flood | ebb | slack",
  "environment.tide.flow.directionLocalized": "Dirección de corriente traducida al idioma UI (Entrante/Saliente/Parada)",
  "environment.tide.flow.intensity": "Intensidad normalizada 0..1 (derivada)",
  "environment.tide.flow.ratio": "Índice 25..125 (derivado)",
  "environment.tide.flow.strengthModifier": "Modificador: +, = o - (derivado)",
  "environment.tide.coef": "Coeficiente de marea (si está disponible)",
  "environment.tide.coefLocal": "Coeficiente local PRO‑B (25..125)",
  "environment.tide.coefSigned": "Coeficiente local con signo (+ subiendo / - bajando)",
  "environment.tide.vessel.draft": "Calado del barco (m), leído de Signal K si existe",
  "environment.tide.heightLastHigh": "Altura de la última pleamar (m)",
  "environment.tide.amplitudeCoefficient": "Coeficiente de amplitud (normalizado HAT/LAT)",
"environment.tide.vessel.draftUsed": "Calado usado por el sistema (m) (resuelto desde Signal K o manual)",
"environment.tide.vessel.draftSafetyMarginUsed": "Margen de seguridad usado (m)",
"environment.tide.vessel.draftBase": "Suma calado + margen (m) = draftUsed + draftSafetyMarginUsed",
"environment.tide.vessel.draftEffective": "Calado efectivo (m) = calado + margen de seguridad",
"environment.tide.vessel.groundingRisk": "Riesgo de alarma de varada (true/false): respeta ALARMA ON/OFF y modos (al llegar / X minutos antes). La física se ve en groundingStatus.",
"environment.tide.vessel.groundingStatus": "Situación física REAL de varada: SIN RIESGO / RIESGO DE VARADA. Siempre refleja la realidad, independientemente de si la alarma está activada o no.",
"environment.tide.vessel.groundingAlarm": "Estado de la alarma: ALARMA ON / ALARMA OFF / SNOOZE XX MIN. Independiente de la situación física.",
"environment.tide.vessel.BKeelFreeWater": "Agua libre bajo quilla efectiva en próxima bajamar (m). Positivo=margen. Negativo=varada.",
"environment.tide.vessel.finalExpctDepthBKeel": "Sonda final esperada en la próxima bajamar (m) = depthNow − (mareaAhora − bajamar)",
"environment.anchor.mareasIhm.chain": "Cadena recomendada (m) — calculadora de fondeo",
"environment.anchor.mareasIhm.swingRadiusNow": "[DEPRECATED] Radio de borneo actual (m) — string, usar radiusTotalNow",
"environment.anchor.mareasIhm.swingRadiusMax": "[DEPRECATED] Radio máximo de borneo (m) — string, usar radiusTotalNow",
"environment.anchor.mareasIhm.radiusBowNow": "Radio geométrico de borneo hasta proa (m) — numérico",
"environment.anchor.mareasIhm.radiusTotalNow": "Radio de ocupación del barco actual (proa+eslora) (m) — numérico",
"environment.anchor.mareasIhm.radiusBowMaxInWindow": "Radio geométrico máximo en ventana predictiva (m) — numérico",
"environment.anchor.mareasIhm.radiusTotalMaxInWindow": "Radio de ocupación máximo en ventana predictiva (m) — numérico",
"environment.anchor.mareasIhm.radiusIncreaseInWindow": "Incremento previsto del radio (m) — numérico",
"environment.anchor.mareasIhm.radiusMaxTime": "Hora del peor caso previsto (ISO)",
"environment.anchor.mareasIhm.anchor.ScopeResume": "Resumen de fondeo: horizonte, modo, ratio y cadena",
"environment.anchor.mareasIhm.anchoredSince": "Timestamp ISO del drop más reciente (null si no fondeado)",
"environment.anchor.mareasIhm.watchEnabled": "Alarma de garreo activa — visor de fondeo v1.3",
"environment.anchor.mareasIhm.anchorLat": "Latitud del ancla fondeada",
"environment.anchor.mareasIhm.anchorLon": "Longitud del ancla fondeada",
"environment.anchor.mareasIhm.distanceToAnchor": "Distancia barco-ancla (m)",
"environment.anchor.mareasIhm.alarmRadius": "Radio de alarma de garreo (m)",
"environment.anchor.mareasIhm.dragging": "true si el barco ha garreado fuera del radio de alarma",
"environment.anchor.mareasIhm.aisAlarmEnabled": "Alarma AIS en zona de fondeo activa (true/false)",
"environment.anchor.mareasIhm.anchorCommand": "⚓ FONDEAR/LEVAR — Enviar PUT true=fondear, false=levar (para KIP/domótica)",
"environment.anchor.mareasIhm.garreoAlarmCommand": "Alarma garreo ON/OFF — Enviar PUT true/false (para KIP/domótica)",
"environment.anchor.mareasIhm.chainDeployedM": "Cadena desplegada efectiva (m) — resuelta por prioridad: path externo (windlass counter) > estimación geométrica (barco estático, cadena tensada) > valor manual del popup Fondeo",
"environment.anchor.mareasIhm.chainDeployedSource": "Fuente de la cadena desplegada actual: 'external' (path externo), 'estimated' (cálculo geométrico), 'manual' (introducido por el usuario) o null",
"environment.anchor.mareasIhm.aisAlarmCommand": "Alarma AIS ON/OFF — Enviar PUT true/false (para KIP/domótica)",
// Rev721: canónicos SK — interop con Hoekens/Y2K/WilhelmSK
"navigation.anchor.position":        "Posición del ancla fondeada (canónico SK — compartido con otras apps)",
"navigation.anchor.state":           "Estado del fondeo: 'on' vigilando, 'off' levada (canónico SK)",
"navigation.anchor.maxRadius":       "Radio máximo permitido antes de alarma (m, canónico SK)",
"navigation.anchor.currentRadius":   "Distancia actual barco-ancla (m, canónico SK)",
"navigation.anchor.distanceFromBow": "Distancia desde la proa al ancla (m, canónico SK)",
"navigation.anchor.bearingTrue":     "Rumbo verdadero del barco al ancla (rad, canónico SK)",
"navigation.anchor.apparentBearing": "Rumbo aparente al ancla desde la proa (rad, canónico SK)",
"navigation.anchor.watchZone":       "Zona de vigilancia {type,radius} (canónico SK)",
"navigation.anchor.meta":            "Zonas de alarma para la sonda de estado (canónico SK)",
"environment.anchor.mareasIhm.aisAlarmStatus": "Estado alarma AIS: OK / nombres de targets en zona de riesgo",
"environment.anchor.mareasIhm.LOA": "Eslora del barco usada en el cálculo (m)",
"environment.anchor.mareasIhm.bowHeight": "Altura de la roldana de proa sobre la línea de flotación (m)",
"environment.anchor.mareasIhm.chainLength": "Cadena largada actual (m) — visor de fondeo",
"environment.anchor.mareasIhm.depthBelowSurface": "Profundidad bajo la superficie en el ancla (m)",
"environment.anchor.mareasIhm.draftUsed": "Calado del barco usado en el cálculo (m)",
"environment.anchor.mareasIhm.lookaheadHours": "Horas de previsión para el cálculo predictivo (h)",
"environment.anchor.mareasIhm.verticalNow": "Distancia vertical ancla-roldana actual (m) — profundidad + altura roldana ± marea",
"environment.anchor.ScopeUsed": "Ratio de scope usado (número)",
"environment.weather.mareasIhm.forecast24h": "Resumen meteo en lenguaje claro para las próximas 24 h",
"environment.weather.mareasIhm.pressureHpa": "Presión atmosférica actual (hPa)",
"environment.weather.mareasIhm.pressureTrend3hHpa": "Tendencia de presión en las últimas 3 h (hPa)",
"environment.weather.mareasIhm.tempC": "Temperatura del aire (°C)",
"environment.weather.mareasIhm.wind.speedKt": "Velocidad del viento previsto (kn)",
"environment.weather.mareasIhm.wind.gustKt": "Racha máxima de viento prevista (kn)",
"environment.weather.mareasIhm.wind.dirDeg": "Dirección del viento (° desde donde sopla)",
"environment.weather.mareasIhm.wave.heightM": "Altura significativa de ola (m)",
"environment.weather.mareasIhm.wave.periodSec": "Período de ola (s)",
"environment.weather.mareasIhm.wave.dirDeg": "Dirección de la ola (° desde donde viene)",
"environment.weather.mareasIhm.swell.heightM": "Altura del swell (mar de fondo) (m)",
"environment.weather.mareasIhm.swell.periodSec": "Período del swell (s)",
"environment.weather.mareasIhm.swell.dirDeg": "Dirección del swell (° desde donde viene)",
"environment.weather.mareasIhm.shelter": "Evaluación de abrigo del fondeo (objeto: grade, score, summary)",
"environment.weather.mareasIhm.shelter.grade": "Grado de abrigo A-F (A=totalmente abrigado, F=expuesto)",
"environment.weather.mareasIhm.shelter.configured": "true si el usuario ha configurado la rosa de sectores de abrigo",
"environment.weather.mareasIhm.shelter.exposedHourCount": "Número de horas expuestas en la ventana de previsión",
"environment.weather.mareasIhm.shelter.worstExposureKt": "Pico de viento sostenido en sector expuesto en la ventana (kn)",
};

const PATH_DESCRIPTIONS_EN: Record<string, string> = {
  "environment.tide.heightLastLow": "Height at last low tide (m)",
  "environment.tide.heightNextHigh": "Height at next high tide (m)",
  "environment.tide.heightNextLow": "Height at next low tide (m)",
  "environment.tide.heightNow": "Current tide height (m)",
  "environment.tide.navegacionRiasbaixas": "Navigation/tactics status (Rías Baixas only)",
  "environment.tide.percentage": "Tide cycle percentage (0–100)",
  "environment.tide.pluginIteration": "Internal build iteration",
  "environment.tide.pluginVersion": "Plugin display version",
  "environment.tide.resume": "Human-readable summary",
  "environment.tide.finalExpctDepthBKeelResume": "Expected depth under keel summary (text)",
  "environment.tide.stationId": "Active station ID (IHM)",
  "environment.tide.stationName": "Active station name",
  "environment.tide.tacticRbaixas": "Tactical factor (Rías Baixas only)",
  "environment.tide.tacticadviceRbaixas": "Tactical advice (Rías Baixas only)",
  "environment.tide.tendency": "Tide trend (canonical enum): rising | falling | slack",
  "environment.tide.tendencyLocalized": "Tide trend localized to UI language (Rising/Falling/Slack or Subiendo/Bajando/Parada)",
  "environment.tide.tendencypercentage": "Trend + percentage (text — DEPRECATED)",
  "environment.tide.timeLastHigh": "Timestamp of last high tide (local time)",
  "environment.tide.timeLastLow": "Timestamp of last low tide (local time)",
  "environment.tide.timeNextHigh": "Timestamp of next high tide (local time)",
  "environment.tide.timeNextLow": "Timestamp of next low tide (local time)",
  "environment.time.season": "DST season in Spain (Summer/Winter)",
  "environment.time.utcOffsetHours": "UTC offset hours used by the plugin",
  "environment.tide.flow.strength": "Current strength (canonical enum): gentle | moderate | strong",
  "environment.tide.flow.strengthLocalized": "Current strength localized to UI language (Gentle/Moderate/Strong or Suave/Media/Intensa)",
  "environment.tide.flow.direction": "Current direction (canonical enum): flood | ebb | slack",
  "environment.tide.flow.directionLocalized": "Current direction localized to UI language (Flood/Ebb/Slack or Entrante/Saliente/Parada)",
  "environment.tide.flow.intensity": "Normalised intensity 0..1 (derived)",
  "environment.tide.flow.ratio": "Index 25..125 (derived)",
  "environment.tide.flow.strengthModifier": "Modifier: +, = or - (derived)",
  "environment.tide.coef": "Tide coefficient (if available)",
  "environment.tide.coefLocal": "Local PRO-B coefficient (25..125)",
  "environment.tide.coefSigned": "Signed local coefficient (+ rising / - falling)",
  "environment.tide.vessel.draft": "Vessel draft (m), read from Signal K if available",
  "environment.tide.heightLastHigh": "Height at last high tide (m)",
  "environment.tide.amplitudeCoefficient": "Amplitude coefficient (HAT/LAT normalised)",
"environment.tide.vessel.draftUsed": "Draft used by the system (m) (resolved from Signal K or manual)",
"environment.tide.vessel.draftSafetyMarginUsed": "Safety margin used (m)",
"environment.tide.vessel.draftBase": "Draft + margin (m) = draftUsed + draftSafetyMarginUsed",
"environment.tide.vessel.draftEffective": "Effective draft (m) = draft + safety margin",
"environment.tide.vessel.groundingRisk": "Alarm grounding risk (true/false): respects ALARM ON/OFF and modes (arrival / X minutes before). Physics is shown in groundingStatus.",
"environment.tide.vessel.groundingStatus": "REAL physical grounding status: NO RISK / GROUNDING RISK. Always reflects reality, regardless of whether the alarm is enabled.",
"environment.tide.vessel.groundingAlarm": "Alarm state: ALARM ON / ALARM OFF / SNOOZE XX MIN. Independent of physical situation.",
"environment.tide.vessel.BKeelFreeWater": "Free water below effective keel at next low tide (m). Positive=clearance. Negative=grounding.",
"environment.tide.vessel.finalExpctDepthBKeel": "Expected minimum depth at next low tide (m) = depthNow − (tideNow − nextLow)",
"environment.anchor.mareasIhm.chain": "Recommended chain (m) — anchoring calculator",
"environment.anchor.mareasIhm.swingRadiusNow": "[DEPRECATED] Current swing radius (m) — string, use radiusTotalNow",
"environment.anchor.mareasIhm.swingRadiusMax": "[DEPRECATED] Maximum swing radius (m) — string, use radiusTotalNow",
"environment.anchor.mareasIhm.radiusBowNow": "Geometric swing radius to bow (m) — numeric",
"environment.anchor.mareasIhm.radiusTotalNow": "Current vessel occupation radius (bow+LOA) (m) — numeric",
"environment.anchor.mareasIhm.radiusBowMaxInWindow": "Max geometric bow radius in lookahead window (m) — numeric",
"environment.anchor.mareasIhm.radiusTotalMaxInWindow": "Max vessel occupation radius in lookahead window (m) — numeric",
"environment.anchor.mareasIhm.radiusIncreaseInWindow": "Predicted radius increase (m) — numeric",
"environment.anchor.mareasIhm.radiusMaxTime": "Time of worst-case prediction (ISO)",
"environment.anchor.mareasIhm.anchor.ScopeResume": "Anchoring summary: horizon, mode, ratio and chain",
"environment.anchor.mareasIhm.watchEnabled": "Anchor drag alarm active — anchor viewer v1.3",
"environment.anchor.mareasIhm.anchorLat": "Anchor drop latitude",
"environment.anchor.mareasIhm.anchorLon": "Anchor drop longitude",
"environment.anchor.mareasIhm.distanceToAnchor": "Boat-to-anchor distance (m)",
"environment.anchor.mareasIhm.alarmRadius": "Drag alarm radius (m)",
"environment.anchor.mareasIhm.dragging": "true if boat has dragged outside alarm radius",
"environment.anchor.mareasIhm.anchoredSince": "ISO timestamp of latest anchor drop (null if not anchored)",
"environment.anchor.mareasIhm.aisAlarmEnabled": "AIS anchor zone alarm enabled (true/false)",
"environment.anchor.mareasIhm.anchorCommand": "⚓ DROP/LIFT — Send PUT true=drop, false=lift (for KIP/home automation)",
"environment.anchor.mareasIhm.garreoAlarmCommand": "Drag alarm ON/OFF — Send PUT true/false (for KIP/home automation)",
"environment.anchor.mareasIhm.chainDeployedM": "Effective deployed chain length (m) — resolved by priority: external path (windlass counter) > geometric estimate (static boat, taut chain) > manual value from Anchor popup",
"environment.anchor.mareasIhm.chainDeployedSource": "Source of current deployed chain: 'external' (external path), 'estimated' (geometry), 'manual' (user-entered) or null",
"environment.anchor.mareasIhm.aisAlarmCommand": "AIS alarm ON/OFF — Send PUT true/false (for KIP/home automation)",
// Rev721: canonical SK paths — interop with Hoekens/Y2K/WilhelmSK
"navigation.anchor.position":        "Anchor position (SK canonical — shared with other anchor apps)",
"navigation.anchor.state":           "Anchor state: 'on' watching, 'off' lifted (SK canonical)",
"navigation.anchor.maxRadius":       "Max allowed radius before alarm (m, SK canonical)",
"navigation.anchor.currentRadius":   "Current boat-to-anchor distance (m, SK canonical)",
"navigation.anchor.distanceFromBow": "Distance from bow to anchor (m, SK canonical)",
"navigation.anchor.bearingTrue":     "True bearing from boat to anchor (rad, SK canonical)",
"navigation.anchor.apparentBearing": "Apparent bearing to anchor from bow (rad, SK canonical)",
"navigation.anchor.watchZone":       "Watch zone {type,radius} (SK canonical)",
"navigation.anchor.meta":            "Alarm zones for state probe (SK canonical)",
"environment.anchor.mareasIhm.aisAlarmStatus": "AIS alarm status: OK / target names in risk zone",
"environment.anchor.mareasIhm.LOA": "Vessel length overall used in calculation (m)",
"environment.anchor.mareasIhm.bowHeight": "Bow roller height above waterline (m)",
"environment.anchor.mareasIhm.chainLength": "Current chain deployed (m) — anchor viewer",
"environment.anchor.mareasIhm.depthBelowSurface": "Depth below surface at the anchor (m)",
"environment.anchor.mareasIhm.draftUsed": "Vessel draft used in calculation (m)",
"environment.anchor.mareasIhm.lookaheadHours": "Lookahead hours for predictive calculation (h)",
"environment.anchor.mareasIhm.verticalNow": "Current vertical distance anchor-to-bow-roller (m) — depth + roller height ± tide",
"environment.anchor.ScopeUsed": "Scope ratio used (number)",
"environment.weather.mareasIhm.forecast24h": "Plain-language weather summary for the next 24 h",
"environment.weather.mareasIhm.pressureHpa": "Current atmospheric pressure (hPa)",
"environment.weather.mareasIhm.pressureTrend3hHpa": "Pressure trend in the last 3 h (hPa)",
"environment.weather.mareasIhm.tempC": "Air temperature (°C)",
"environment.weather.mareasIhm.wind.speedKt": "Forecast wind speed (kn)",
"environment.weather.mareasIhm.wind.gustKt": "Forecast maximum wind gust (kn)",
"environment.weather.mareasIhm.wind.dirDeg": "Wind direction (° from where it blows)",
"environment.weather.mareasIhm.wave.heightM": "Significant wave height (m)",
"environment.weather.mareasIhm.wave.periodSec": "Wave period (s)",
"environment.weather.mareasIhm.wave.dirDeg": "Wave direction (° from where it comes)",
"environment.weather.mareasIhm.swell.heightM": "Swell height (m)",
"environment.weather.mareasIhm.swell.periodSec": "Swell period (s)",
"environment.weather.mareasIhm.swell.dirDeg": "Swell direction (° from where it comes)",
"environment.weather.mareasIhm.shelter": "Shelter assessment of the anchorage (object: grade, score, summary)",
"environment.weather.mareasIhm.shelter.grade": "Shelter grade A-F (A=fully sheltered, F=exposed)",
"environment.weather.mareasIhm.shelter.configured": "true if the user has set up the shelter sector rose",
"environment.weather.mareasIhm.shelter.exposedHourCount": "Number of exposed hours in the lookahead window",
"environment.weather.mareasIhm.shelter.worstExposureKt": "Peak sustained wind in exposed sector over the window (kn)",
};

function pickDescriptions(lang: UiLang): Record<string, string> {
  return lang === "es" ? PATH_DESCRIPTIONS_ES : PATH_DESCRIPTIONS_EN;
}

function registerPublishedPath(p: unknown) {
  if (typeof p === "string" && p.length) PUBLISHED_PATHS.add(p);
}

// ── Rev702 (feedback Carlos "hay que poner una seccion dentro para elegir
// los deltas que publicamos en Signal K, marcando los imprescindibles y los
// opcionales. Revisa cuales son redundantes o no tienen sentido, hemos
// generado demasiado trafico") ──
// Catálogo canónico de paths SK:
//   tier=required  → obligatorio, sin toggle. Sin él el widget se rompe.
//   tier=optional  → ON por defecto, el user lo apaga si genera ruido.
//   tier=regional  → OFF por defecto salvo detección geográfica (Rías Baixas).
//   tier=deprecated→ eliminado del código, se lista solo para migración de UI.
// group  → para agrupar en la sección del asistente.
type SkPathTier = "required" | "optional" | "regional" | "deprecated";
interface SkPathSpec { tier: SkPathTier; group: string; }
const SK_PATH_CATALOG: Record<string, SkPathSpec> = {
  // ── mareas base (todo required)
  "environment.tide.heightNow":         { tier: "required", group: "tides" },
  "environment.tide.tendency":          { tier: "required", group: "tides" },
  "environment.tide.stationName":       { tier: "required", group: "tides" },
  "environment.tide.stationId":         { tier: "required", group: "tides" },
  "environment.tide.heightNextHigh":    { tier: "required", group: "tides" },
  "environment.tide.timeNextHigh":      { tier: "required", group: "tides" },
  "environment.tide.heightNextLow":     { tier: "required", group: "tides" },
  "environment.tide.timeNextLow":       { tier: "required", group: "tides" },
  "environment.tide.heightLastHigh":    { tier: "required", group: "tides" },
  "environment.tide.timeLastHigh":      { tier: "required", group: "tides" },
  "environment.tide.heightLastLow":     { tier: "required", group: "tides" },
  "environment.tide.timeLastLow":       { tier: "required", group: "tides" },
  "environment.tide.coef":              { tier: "required", group: "tides" },
  // ── mareas extras (optional)
  "environment.tide.percentage":        { tier: "optional", group: "tides" },
  "environment.tide.pluginVersion":     { tier: "optional", group: "tides" },
  // Rev776: version localizada (idioma UI) del enum canónico de tendency.
  "environment.tide.tendencyLocalized":  { tier: "optional", group: "tides" },
  // ── corriente derivada
  "environment.tide.flow.strength":         { tier: "optional", group: "flow" },
  "environment.tide.flow.direction":        { tier: "optional", group: "flow" },
  // Rev776: versiones localizadas (idioma UI) de los enums canónicos.
  "environment.tide.flow.strengthLocalized":  { tier: "optional", group: "flow" },
  "environment.tide.flow.directionLocalized": { tier: "optional", group: "flow" },
  "environment.tide.flow.intensity":        { tier: "optional", group: "flow" },
  "environment.tide.flow.ratio":            { tier: "optional", group: "flow" },
  "environment.tide.flow.strengthModifier": { tier: "optional", group: "flow" },
  // ── calado/varada
  "environment.tide.vessel.draft":                 { tier: "optional", group: "grounding" },
  "environment.tide.vessel.draftUsed":             { tier: "optional", group: "grounding" },
  "environment.tide.vessel.draftSafetyMarginUsed": { tier: "optional", group: "grounding" },
  "environment.tide.vessel.draftBase":             { tier: "optional", group: "grounding" },
  "environment.tide.vessel.draftEffective":        { tier: "optional", group: "grounding" },
  "environment.tide.vessel.groundingRisk":         { tier: "optional", group: "grounding" },
  "environment.tide.vessel.groundingStatus":       { tier: "required", group: "grounding" },
  "environment.tide.vessel.groundingAlarm":        { tier: "required", group: "grounding" },
  "environment.tide.vessel.BKeelFreeWater":        { tier: "optional", group: "grounding" },
  "environment.tide.vessel.finalExpctDepthBKeel":  { tier: "optional", group: "grounding" },
  // ── fondeo required (alarma garreo)
  "environment.anchor.mareasIhm.watchEnabled":     { tier: "required", group: "anchor" },
  "environment.anchor.mareasIhm.dragging":         { tier: "required", group: "anchor" },
  "environment.anchor.mareasIhm.distanceToAnchor": { tier: "required", group: "anchor" },
  "environment.anchor.mareasIhm.alarmRadius":      { tier: "required", group: "anchor" },
  "environment.anchor.mareasIhm.anchorLat":        { tier: "required", group: "anchor" },
  "environment.anchor.mareasIhm.anchorLon":        { tier: "required", group: "anchor" },
  "environment.anchor.mareasIhm.anchoredSince":    { tier: "required", group: "anchor" },
  // ── fondeo optional (radios ocupación, geometría)
  "environment.anchor.mareasIhm.chain":                        { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.radiusBowNow":                 { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.radiusTotalNow":               { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.radiusBowMaxInWindow":         { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.radiusTotalMaxInWindow":       { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.radiusIncreaseInWindow":       { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.radiusMaxTime":                { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.anchor.ScopeResume":           { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.LOA":                          { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.bowHeight":                    { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.chainLength":                  { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.depthBelowSurface":            { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.draftUsed":                    { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.lookaheadHours":               { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.verticalNow":                  { tier: "optional", group: "anchor" },
  "environment.anchor.ScopeUsed":                              { tier: "optional", group: "anchor" },
  // ── AIS + commands PUT (para KIP/domótica)
  // Rev733: cadena desplegada efectiva (external > estimated > manual) y su fuente.
  "environment.anchor.mareasIhm.chainDeployedM":       { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.chainDeployedSource":  { tier: "optional", group: "anchor" },
  "environment.anchor.mareasIhm.aisAlarmEnabled":  { tier: "optional", group: "ais-commands" },
  "environment.anchor.mareasIhm.aisAlarmStatus":   { tier: "optional", group: "ais-commands" },
  "environment.anchor.mareasIhm.anchorCommand":    { tier: "optional", group: "ais-commands" },
  "environment.anchor.mareasIhm.garreoAlarmCommand": { tier: "optional", group: "ais-commands" },
  "environment.anchor.mareasIhm.aisAlarmCommand":  { tier: "optional", group: "ais-commands" },
  // Rev721: paths canónicos SK navigation.anchor.* — publicados en
  // paralelo a los mareasIhm.* para interop con Hoekens/Y2K/WilhelmSK.
  // Optional: si el usuario ya usa otra app de anchor watch como fuente
  // de verdad, puede desactivarlos aquí para evitar tráfico duplicado.
  "navigation.anchor.position":         { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.state":            { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.maxRadius":        { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.currentRadius":    { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.distanceFromBow":  { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.bearingTrue":      { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.apparentBearing":  { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.watchZone":        { tier: "optional", group: "anchor-canonical" },
  "navigation.anchor.meta":             { tier: "optional", group: "anchor-canonical" },
  // ── meteo / oleaje / abrigo (bloque completo opcional)
  "environment.weather.mareasIhm.forecast24h":      { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.pressureHpa":      { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.pressureTrend3hHpa": { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.tempC":            { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.wind.speedKt":     { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.wind.gustKt":      { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.wind.dirDeg":      { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.wave.heightM":     { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.wave.periodSec":   { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.wave.dirDeg":      { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.swell.heightM":    { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.swell.periodSec":  { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.swell.dirDeg":     { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.shelter":          { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.shelter.grade":    { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.shelter.configured":     { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.shelter.exposedHourCount": { tier: "optional", group: "weather" },
  "environment.weather.mareasIhm.shelter.worstExposureKt":  { tier: "optional", group: "weather" },
  // ── regional (Rías Baixas — OFF por defecto; ON solo dentro del polígono)
  "environment.tide.navegacionRiasbaixas": { tier: "regional", group: "rias-baixas" },
  "environment.tide.tacticRbaixas":        { tier: "regional", group: "rias-baixas" },
  "environment.tide.tacticadviceRbaixas":  { tier: "regional", group: "rias-baixas" },
  // ── horario oficial
  "environment.time.season":         { tier: "optional", group: "time" },
  "environment.time.utcOffsetHours": { tier: "optional", group: "time" },
  // ── Rev703: paths que Rev702 se dejó fuera del catálogo → todos salían
  // publicándose siempre (no había forma de filtrarlos).
  //
  // Depth/tide derivados de fondeo
  "environment.depth.belowKeelExpectedAtLW":  { tier: "optional", group: "grounding" },
  "environment.tide.expectedDropToLW":        { tier: "optional", group: "grounding" },
  // Wave engine IMU (~15 paths). Los KPI principales van required; el resto
  // (debug, disclaimers, motionRms, rejectionReason…) van optional para
  // permitir apagar el ruido.
  "environment.outside.waves.estimate.status":                { tier: "required", group: "waves" },
  "environment.outside.waves.estimate.algorithm":             { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.confidence":            { tier: "required", group: "waves" },
  "environment.outside.waves.estimate.confidenceDirection":   { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.confidencePeriodTrue":  { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.directionTrue":         { tier: "required", group: "waves" },
  "environment.outside.waves.estimate.disclaimer":            { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.dopplerReason":         { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.motionBand":            { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.motionRmsDeg":          { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.periodEncountered":     { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.periodTrue":            { tier: "required", group: "waves" },
  "environment.outside.waves.estimate.rejectionReason":       { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.relativeAxis":          { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.relativeAxisAmbiguous": { tier: "optional", group: "waves" },
  "environment.outside.waves.estimate.heightM":               { tier: "required", group: "waves" },
  "environment.outside.waves.estimate.samples":               { tier: "optional", group: "waves" },
  // IMU raw (bridge Pypilot → SK). Optional — muchos usuarios no los
  // necesitan y saturan el bus. Los widgets de olas no dependen de ellos.
  "navigation.acceleration": { tier: "optional", group: "imu" },
  "navigation.gyro":         { tier: "optional", group: "imu" },
  "navigation.attitude":     { tier: "optional", group: "imu" },
  // ── DEPRECATED (Rev702): sin publicación. Mantenidos aquí para que la
  // UI del asistente pueda mostrarlos tachados si el user tiene toggles
  // persistidos de sesiones antiguas.
  "environment.anchor.mareasIhm.swingRadiusNow": { tier: "deprecated", group: "deprecated" },
  "environment.anchor.mareasIhm.swingRadiusMax": { tier: "deprecated", group: "deprecated" },
  "environment.tide.pluginIteration":            { tier: "deprecated", group: "deprecated" },
  "environment.tide.tendencypercentage":         { tier: "deprecated", group: "deprecated" },
  "environment.tide.resume":                     { tier: "deprecated", group: "deprecated" },
  "environment.tide.finalExpctDepthBKeelResume": { tier: "deprecated", group: "deprecated" },
  "environment.tide.coefLocal":                  { tier: "deprecated", group: "deprecated" },
  "environment.tide.coefSigned":                 { tier: "deprecated", group: "deprecated" },
  "environment.tide.amplitudeCoefficient":       { tier: "deprecated", group: "deprecated" },
};

// Cache in-memory de la config del user (path → enabled). null hasta primer
// GET. `isPathPublishAllowed(path)` es el gatekeeper: los required van
// siempre, los deprecated nunca, y el resto respeta el toggle del user.
let _skPathsConfigCache: Record<string, boolean> | null = null;
// Rev725: rolling window de deltas emitidos por el plugin, usada por
// /api/sk-paths/stats para mostrar "N paths activos · X deltas/seg" en la
// cabecera del panel de paths SK del wizard.
const _skPathsRateWindow: Array<{ t: number; n: number }> = [];
/** Rev890 (audit after the 2026-10-23 freeze): this window was pushed on EVERY
 *  published delta and pruned only when /api/sk-paths/stats was opened -
 *  unbounded growth, and the first open would shift() it one by one and freeze
 *  Signal K like the IMU source did. Now: one bucket per second, pruned on
 *  every add (max ~61 entries). */
function _skPathsRateAdd(n: number): void {
  const now = Date.now();
  const sec = Math.floor(now / 1000) * 1000;
  const last = _skPathsRateWindow[_skPathsRateWindow.length - 1];
  if (last && last.t === sec) last.n += n;
  else _skPathsRateWindow.push({ t: sec, n });
  let k = 0;
  while (k < _skPathsRateWindow.length && now - _skPathsRateWindow[k].t > 60_000) k++;
  if (k > 0) _skPathsRateWindow.splice(0, k);
  _capArr(_skPathsRateWindow, 120);
}
/** Rev890: hard size cap for time-windowed buffers. Their age prune stops
 *  working while the clock is behind (set-system-time steps): without a cap
 *  they grow for as long as the step lasts and the prune after it is O(n^2). */
function _capArr(a: unknown[], max: number): void {
  if (a.length > max) a.splice(0, a.length - max);
}
/* Rev750 (feedback Carlos "detector de data y elegir fuente"): helpers
   para detectar otros plugins tide provider habilitados en el server y
   decidir si registrarnos como resource provider. Viven a nivel módulo
   para que el endpoint /api/tide/providers-detected y el POST plugin-
   options los reutilicen sin re-scan. */
// Rev897 (feedback Diego): el config de SK va por id de plugin, no por
// nombre npm. signalk-tides se registra como "tides" (y el antiguo
// signalk-tides-api como "tides-api"): buscar "signalk-tides.json" no lo
// encontraba nunca. Instalado = existe el paquete en node_modules (el .json
// se queda tras desinstalar).
const _OTHER_TIDE_PROVIDERS: ReadonlyArray<{ id: string; pkg: string }> = [
  { id: "signalk-opentide", pkg: "signalk-opentide" },
  { id: "tides", pkg: "signalk-tides" },
  { id: "tides-api", pkg: "signalk-tides-api" },
  { id: "signalk-tidal-currents", pkg: "signalk-tidal-currents" },
];
function _skConfigDir(): string {
  try {
    const dd = _appRef?.getDataDirPath?.();
    if (dd) return path.dirname(path.dirname(dd)); // <conf>/plugin-config-data/<id>
  } catch { /* fallback */ }
  return process.env.SIGNALK_NODE_CONF_DIR || "/home/pi/.signalk";
}
/* Rev907: signalk-anchor-mapper (recomendado, "works well with"): si está
   instalado, activado y cuántos fondeos de otros barcos publica ahora. */
function _detectAnchorMapper(): { installed: boolean; enabled: boolean; estimates: number } {
  const out = { installed: false, enabled: false, estimates: 0 };
  try {
    const conf = _skConfigDir();
    out.installed = fs.existsSync(path.join(conf, "node_modules", "signalk-anchor-mapper", "package.json"));
    const f = path.join(conf, "plugin-config-data", "signalk-anchor-mapper.json");
    if (out.installed && fs.existsSync(f)) {
      try { out.enabled = JSON.parse(fs.readFileSync(f, "utf8"))?.enabled === true; } catch { /* unreadable */ }
    }
    const vessels = (_appRef as any)?.getPath?.("vessels") ?? {};
    for (const v of Object.values(vessels) as any[]) {
      if (v?.navigation?.anchor?.estimate?.value?.source === "signalk-anchor-mapper") out.estimates++;
    }
  } catch { /* defaults */ }
  return out;
}
/* Rev909: signalk-alert-center (recomendado): centraliza el envío de alarmas
   (Telegram, ntfy, Pushover…). Si está activo, tiene un servicio de Telegram
   entre los predeterminados y ese servicio está sano, las alarmas de garreo,
   GPS perdido, varada y AIS las manda él y el Telegram de mareas queda de
   respaldo: vuelve a enviar si alert-center se para o su Telegram falla. */
type AlertCenterStatus = {
  installed: boolean; enabled: boolean;
  telegram: { name: string; byDefault: boolean; health: string | null; minSeverity: string }[];
  defaultMinSeverity: string;
  sendsTelegram: boolean;
};
const _SK_SEVERITIES = ["normal", "alert", "warn", "alarm", "emergency"];
// Rev909: gravedad con la que mareas publica cada aviso que también manda por
// Telegram. alert-center solo lo reenvía si llega al mínimo de sus ajustes
// por defecto y al del servicio; si no llega, mareas lo sigue mandando.
const _TELEGRAM_KIND_SEVERITY: Record<string, string> = { garreo: "alarm", gps_lost: "alarm", grounding: "alarm", ais: "warn" };
function _alertCenterSendsTelegram(kind: string): boolean {
  const ac = _detectAlertCenter();
  if (!ac.sendsTelegram) return false;
  const lvl = _SK_SEVERITIES.indexOf(_TELEGRAM_KIND_SEVERITY[kind] ?? "");
  if (lvl < 0 || lvl < _SK_SEVERITIES.indexOf(ac.defaultMinSeverity)) return false;
  return ac.telegram.some(t => t.byDefault && t.health === "normal" && lvl >= _SK_SEVERITIES.indexOf(t.minSeverity));
}
// Igual que servicePathSegment de alert-center (dist/signalk/service-health.js).
function _alertCenterServiceSegment(id: string): string {
  if (/^[A-Za-z][A-Za-z0-9]*$/.test(id)) return id;
  const readable = id.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "").slice(0, 24);
  const hash = crypto.createHash("sha256").update(id).digest("hex").slice(0, 8);
  return `${readable || "service"}${hash}`;
}
let _alertCenterCache: { ts: number; v: AlertCenterStatus } | null = null;
function _detectAlertCenter(): AlertCenterStatus {
  if (_alertCenterCache && Date.now() - _alertCenterCache.ts < 15_000) return _alertCenterCache.v;
  const out: AlertCenterStatus = { installed: false, enabled: false, telegram: [], defaultMinSeverity: "warn", sendsTelegram: false };
  try {
    const conf = _skConfigDir();
    out.installed = fs.existsSync(path.join(conf, "node_modules", "signalk-alert-center", "package.json"));
    const f = path.join(conf, "plugin-config-data", "signalk-alert-center.json");
    if (out.installed && fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      out.enabled = j?.enabled === true;
      const c = j?.configuration ?? {};
      const defaults = c.defaults ?? {};
      const defaultNames: string[] = Array.isArray(defaults.notifiers) ? defaults.notifiers : [];
      const deliversByDefault = defaults.enabled !== false;
      if (_SK_SEVERITIES.includes(defaults.minSeverity)) out.defaultMinSeverity = defaults.minSeverity;
      for (const n of (Array.isArray(c.notifiers) ? c.notifiers : [])) {
        if (n?.type !== "telegram" || n?.enabled === false || typeof n?.name !== "string") continue;
        let health: string | null = null;
        try {
          const node = (_appRef as any)?.getSelfPath?.(`notifications.plugins.signalkAlertCenter.services.${_alertCenterServiceSegment(n.name)}`);
          const st = node?.value?.state ?? node?.state;
          if (typeof st === "string") health = st;
        } catch { /* sin dato */ }
        out.telegram.push({ name: n.name, byDefault: deliversByDefault && defaultNames.includes(n.name), health,
          minSeverity: _SK_SEVERITIES.includes(n.minSeverity) ? n.minSeverity : "normal" });
      }
      out.sendsTelegram = out.enabled && out.telegram.some(t => t.byDefault && t.health === "normal");
    }
  } catch { /* defaults */ }
  _alertCenterCache = { ts: Date.now(), v: out };
  return out;
}
function _detectOtherTideProviders(): Array<{ id: string; enabled: boolean; installed: boolean }> {
  const out: Array<{ id: string; enabled: boolean; installed: boolean }> = [];
  try {
    const conf = _skConfigDir();
    const pcd = path.join(conf, "plugin-config-data");
    for (const { id, pkg } of _OTHER_TIDE_PROVIDERS) {
      const f = path.join(pcd, `${id}.json`);
      const pkgFile = path.join(conf, "node_modules", pkg, "package.json");
      const installed = fs.existsSync(pkgFile);
      let enabled = false;
      if (installed && fs.existsSync(f)) {
        try {
          const raw = fs.readFileSync(f, "utf8");
          const j = JSON.parse(raw);
          enabled = !!(j && j.enabled === true);
        } catch { /* json parse — leave enabled=false */ }
      } else if (installed) {
        // Sin config guardada: SK lo arranca si el paquete lo pide
        // (signalk-tides trae "signalk-plugin-enabled-by-default").
        try {
          const pj = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
          enabled = pj?.["signalk-plugin-enabled-by-default"] === true;
        } catch { /* leave enabled=false */ }
      }
      out.push({ id, installed, enabled });
    }
  } catch { /* pcd unreadable — assume none installed */ }
  return out;
}
function _shouldRegisterTideProvider(
  mode: string,
  detected: Array<{ id: string; enabled: boolean }>,
): { register: boolean; reason: string; conflictWith: string | null } {
  const conflict = detected.find(d => d.enabled);
  if (mode === "never") return { register: false, reason: "user chose 'never'", conflictWith: null };
  if (mode === "always") return { register: true, reason: "user chose 'always' (may overwrite others)", conflictWith: conflict?.id ?? null };
  // auto (default): ceder si hay otro
  if (conflict) return { register: false, reason: `auto + '${conflict.id}' enabled → yielding`, conflictWith: conflict.id };
  return { register: true, reason: "auto + no other provider detected", conflictWith: null };
}

// Rev737 (Hoekens catch-up): GPS glitch filter state (ver bloque de
// helpers _gpsGlitchCheck/Notify/Clear más abajo). Declarado aquí
// para que el start() pueda cargarlo desde props sin depender del
// orden de bloques del archivo.
let _gpsGlitchMaxKt: number = 0;
let _lastAcceptedGpsPos: { lat: number; lng: number; ts: number } | null = null;
let _gpsGlitchStreak: number = 0;
const GPS_GLITCH_MAX_STREAK = 5;
let _gpsGlitchNotifActive: boolean = false;
// Rev738: handle del cliente aisstream y timer del bbox refresh.
let _aisstreamHandle: any = null;
let _aisstreamBoundingBoxTimer: any = null;
// Rev740: arranque/re-arranque del cliente aisstream sin depender del
// restart del plugin (que SK Server 2.x no siempre dispara tras
// savePluginOptions). Se define en start() y se invoca desde el POST
// /api/plugin-options al guardar el token.
let _aisstreamStartIfConfigured: ((opts: any) => Promise<void>) | null = null;
// Rev754: handle del cliente aishub (polling HTTP 1/min, opt-in) + su
// timer de refresco de bbox. Semántica idéntica a aisstream pero con
// dedupe adicional: aishub cede tanto a vhf como a aisstream por ser
// la fuente más lenta.
let _aishubHandle: any = null;
let _aishubBoundingBoxTimer: any = null;
let _aishubStartIfConfigured: ((opts: any) => Promise<void>) | null = null;
// Rev756: handle del cliente aisfriends.com. Tercer motor peer-to-peer
// (equivalente a aishub en cuanto a modelo y rate limit). Requiere
// Bearer token + calidad de contribución (7d/10 vessels/90% uptime,
// TOS de aisfriends). Dedupe simétrica con aishub — el primero que
// llegue gana, el otro cede si el MMSI está fresco (<120 s).
let _aisfriendsHandle: any = null;
let _aisfriendsBoundingBoxTimer: any = null;
let _aisfriendsStartIfConfigured: ((opts: any) => Promise<void>) | null = null;
async function _loadSkPathsConfig(cache: any): Promise<Record<string, boolean>> {
  if (_skPathsConfigCache) return _skPathsConfigCache;
  try {
    const stored = await cache.get("skPathsConfig");
    _skPathsConfigCache = (stored && typeof stored === "object") ? { ...stored } as Record<string, boolean> : {};
  } catch { _skPathsConfigCache = {}; }
  return _skPathsConfigCache ?? {};
}
function isPathPublishAllowed(path: string): boolean {
  const spec = SK_PATH_CATALOG[path];
  if (!spec) return true; // path no catalogado → publicar (compat)
  if (spec.tier === "required")   return true;
  if (spec.tier === "deprecated") return false;
  if (_skPathsConfigCache && Object.prototype.hasOwnProperty.call(_skPathsConfigCache, path)) {
    return !!_skPathsConfigCache[path];
  }
  // Default: regional → OFF; optional → ON.
  return spec.tier === "optional";
}

// Polígono Rías Baixas (aproximado)
const RIAS_BAIXAS_POLYGON = [
  { lat: 43.012515, lon: -9.454946 },
  { lat: 42.955898, lon: -8.521957 },
  { lat: 41.996983, lon: -8.257588 },
  { lat: 42.128000, lon: -9.411740 },
];

// Note: Canarias TZ is resolved by station id (IHM) and not by GPS radius.



type StationLite = { id: string; name: string; lat: number; lon: number; tz?: string };
type StationRef = { hat: number; lat: number; datum: "CH"; source?: string; updated?: string };

/** Haversine distance in meters */
function haversineMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);

  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;

  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Check if point is inside polygon (ray casting) */
function pointInPolygon(point: { lat: number; lon: number }, polygon: { lat: number; lon: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lon, yi = polygon[i].lat;
    const xj = polygon[j].lon, yj = polygon[j].lat;
    if (((yi > point.lat) !== (yj > point.lat)) && (point.lon < (xj - xi) * (point.lat - yi) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Spain local time rules are handled by IANA timezone data (moment-timezone).
 * We derive "Invierno/Verano" and UTC offset from the active station timezone.
 */
function seasonForTz(tz: string, date: Date): string {
  try {
    return moment.tz(date, tz).isDST() ? "Verano" : "Invierno";
  } catch {
    return "Invierno";
  }
}

function utcOffsetHoursForTz(tz: string, date: Date): number {
  try {
    return moment.tz(date, tz).utcOffset() / 60;
  } catch {
    return 0;
  }
}

/** Check if heading is generally westward (toward open sea in Rías Baixas)
 *  Rías Baixas open WSW. Boats exiting can have COGs from SSW to NNW.
 *  Range: 200° to 340° covers all realistic exit headings. */
function isHeadingWest(bearing: number): boolean {
  return bearing >= 200 && bearing <= 340;
}

function pickNearestStationWithDistance(
  pos: { latitude: number; longitude: number },
  stations: StationLite[]
): { station: StationLite; distanceMeters: number } | null {
  if (!stations.length) return null;
  let best: StationLite | null = null;
  let bestD = Number.POSITIVE_INFINITY;
  for (const s of stations) {
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
    const d = haversineMeters(pos, { latitude: s.lat, longitude: s.lon });
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best ? { station: best, distanceMeters: bestD } : null;
}

function loadStationRef(): Record<string, StationRef> {
  try {
    const p = path.join(__dirname, "data", "stationRef.json");
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as any) : {};
  } catch {
    return {};
  }
}

// --- IHM Tide Coefficients (official PDF tables) ---
// The IHM publishes daily coefficients at 00:00 and 12:00 UTC. We interpolate
// linearly to obtain a coefficient for “now”. The table does NOT depend on the
// station/port.
const COEF_TABLE_CACHE = new Map<number, Record<string, { c0: number; c12: number }> | null>();
const IHM_COEF_PDF_URL = (year: number) =>
  `https://armada.defensa.gob.es/ihm/Documentacion/Mareas/docs/coeficientes_${year}.pdf`;

function loadIhmCoefTable(year: number): Record<string, { c0: number; c12: number }> | null {
  if (COEF_TABLE_CACHE.has(year)) return COEF_TABLE_CACHE.get(year) ?? null;
  try {
    const p = path.join(__dirname, "data", `coefficients_${year}.json`);
    console.log(`[IHM-COEF] Loading ${p} (exists: ${fs.existsSync(p)})`);
    if (!fs.existsSync(p)) {
      console.error(`[IHM-COEF] File NOT found: ${p}`);
      COEF_TABLE_CACHE.set(year, null);
      return null;
    }
    const raw = fs.readFileSync(p, "utf-8");
    const parsed = JSON.parse(raw);
    const days = parsed?.days;
    if (!days || typeof days !== "object") {
      console.error(`[IHM-COEF] JSON has no valid 'days' object`);
      COEF_TABLE_CACHE.set(year, null);
      return null;
    }
    console.log(`[IHM-COEF] Loaded ${Object.keys(days).length} days for ${year}`);
    COEF_TABLE_CACHE.set(year, days);
    return days;
  } catch (e: any) {
    console.error(`[IHM-COEF] Error loading table for ${year}: ${e?.message ?? e}`);
    COEF_TABLE_CACHE.set(year, null);
    return null;
  }
}

/**
 * Returns the IHM official coefficient at the provided instant.
 * Uses station-local date/hour so the coefficient changes at local midnight/noon,
 * not at UTC midnight/noon (avoids showing yesterday's coef after 00:00 CET).
 * @param when - JS Date
 * @param tz - IANA timezone (e.g. "Europe/Madrid"). Falls back to UTC if omitted.
 */
function ihmCoefNow(when: Date, tz?: string): number | null {
  try {
    const m = tz ? moment.tz(when, tz) : moment.utc(when);
    const y = m.year();
    const table = loadIhmCoefTable(y);
    if (!table) return null;
    const key = m.format("YYYY-MM-DD");
    const row = (table as any)[key];
    if (!row || row.c0 == null) return null;
    const localHour = m.hour();
    const val = localHour < 12 ? Number(row.c0) : Number(row.c12);
    if (!Number.isFinite(val)) return null;
    return Math.round(val * 100) / 100;
  } catch {
    return null;
  }
}

/** Download a URL and return the raw Buffer. */
function downloadBuffer(url: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doRequest = (targetUrl: string, redirects = 0) => {
      if (redirects > 5) return reject(new Error("Too many redirects"));
      const mod = targetUrl.startsWith("https") ? https : require("http");
      mod.get(targetUrl, { timeout: 30_000 }, (res: any) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return doRequest(res.headers.location, redirects + 1);
        }
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", reject);
      }).on("error", reject);
    };
    doRequest(url);
  });
}

/** Parse the IHM coefficients PDF text into a {date → {c0, c12}} map. */
function parseCoefPdfText(text: string, year: number): Record<string, { c0: number; c12: number }> | null {
  const allNums = (text.match(/\d+\.\d+/g) || [])
    .map(Number)
    .filter((n) => n >= 0.20 && n <= 1.15);

  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

  if (allNums.length < 700) return null;

  // PDF layout: 2 tables (Jan-Jun, Jul-Dec). Each table has 31 rows.
  // Each row: [c0_m1, c12_m1, c0_m2, c12_m2, ..., c0_m6, c12_m6] = 12 values.
  const result: Record<string, { c0: number; c12: number }> = {};
  let idx = 0;
  for (let tableIdx = 0; tableIdx < 2; tableIdx++) {
    const monthOffset = tableIdx * 6;
    for (let dayNum = 1; dayNum <= 31; dayNum++) {
      for (let mIdx = 0; mIdx < 6; mIdx++) {
        const month = monthOffset + mIdx + 1;
        if (idx + 1 >= allNums.length) break;
        const c0 = allNums[idx++];
        const c12 = allNums[idx++];
        if (dayNum <= daysInMonth[month - 1]) {
          const key = `${year}-${String(month).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
          result[key] = { c0: Math.round(c0 * 100) / 100, c12: Math.round(c12 * 100) / 100 };
        }
      }
    }
  }

  const expectedDays = daysInMonth.reduce((a, b) => a + b, 0);
  if (Object.keys(result).length < expectedDays - 5) return null;
  return result;
}

/**
 * Download the IHM coefficient PDF for a year, parse it, and save as JSON.
 * Returns true on success, false on failure.
 */
async function fetchAndSaveCoefPdf(year: number, appDebug?: (msg: string) => void): Promise<boolean> {
  const jsonPath = path.join(__dirname, "data", `coefficients_${year}.json`);
  if (fs.existsSync(jsonPath)) {
    if (appDebug) appDebug(`[IHM-COEF] coefficients_${year}.json already exists`);
    return true;
  }

  try {
    const url = IHM_COEF_PDF_URL(year);
    if (appDebug) appDebug(`[IHM-COEF] Downloading ${url}`);
    const pdfBuffer = await downloadBuffer(url);

    let pdfParse: any;
    try { pdfParse = require("pdf-parse"); } catch {
      if (appDebug) appDebug("[IHM-COEF] pdf-parse not installed; cannot parse PDF");
      return false;
    }

    const parsed = await pdfParse(pdfBuffer);
    const text: string = parsed?.text ?? "";
    if (!text || text.length < 500) {
      if (appDebug) appDebug("[IHM-COEF] PDF text extraction too short");
      return false;
    }

    const days = parseCoefPdfText(text, year);
    if (!days) {
      if (appDebug) appDebug("[IHM-COEF] Failed to parse coefficient table from PDF");
      return false;
    }

    const json = {
      meta: { source: `IHM coeficientes_${year}.pdf`, year, hours: "UTC", extractedFrom: `coeficientes_${year}.pdf` },
      days,
    };

    const dir = path.dirname(jsonPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify(json, null, 2));
    COEF_TABLE_CACHE.delete(year);

    if (appDebug) appDebug(`[IHM-COEF] Saved coefficients_${year}.json (${Object.keys(days).length} days)`);
    return true;
  } catch (e: any) {
    if (appDebug) appDebug(`[IHM-COEF] Failed to fetch/parse ${year}: ${e?.message ?? e}`);
    return false;
  }
}


export default function (app: SignalKApp): Plugin {
  // Interval to update tide data
  const defaultPeriod = 60; // 1 hour
  let unsubscribes: (() => void)[] = [];
  let intervalId: NodeJS.Timeout | undefined;

  // v1.3.0: Forward declarations (used in stop(), defined later in routes)
  let anchorWatchIntervalId: ReturnType<typeof setInterval> | null = null;
  const tilesets = new Map<string, { db: any; meta: any }>();
  // Rev43: forward decl for Pi audio cleanup. Real implementation is assigned
  // inside start() — until then, this is a no-op so calls during init are safe.
  let _piAlarmStopAll: () => void = () => {};
  // Rev106: forward decls para el bridge pypilot. La implementación real vive
  // dentro del try-block expressApp (línea ~3233) y se asigna a estos handles
  // cuando ese bloque se evalúa al cargar el módulo. Así start() (que se ejecuta
  // DESPUÉS de la inicialización del try-block) puede invocarlos sin problema
  // de scope, y stop() también.
  let _pypilotDisconnectOuter: () => void = () => {};
  let _pypilotInitOuter: (props: any) => void = () => {};
  // Rev891: host the pypilot bridge is connected to ("" = bridge off), for
  // the IMU manager's passive pypilot source.
  let _pypilotBridgeHostOuter: () => string = () => "";
  // Rev113: forward decl para parar el sampling de wave detection en stop().
  let _waveStopSamplingOuter: () => void = () => {};
  // Rev123: forward decl para parar el sampler del historial 15-min.
  let _waveHistoryStopOuter: () => void = () => {};
  // Rev126: snapshot de props al último start() — para /api/pypilot/diag.
  let _pypilotLastInitProps: any = null;
  let _pypilotLastInitMs = 0;
  // v1.3.1: SSE forward declarations (used in stop(), created in routes)
  const sseClients: Set<any> = new Set();
  let sseBroadcastTimer: ReturnType<typeof setInterval> | null = null;
  // Rev58: Open-Meteo weather poller (created in routes, cleared in stop())
  let weatherPollerId: ReturnType<typeof setInterval> | null = null;
  // Rev146 (audit fix): timers que antes eran setInterval anónimos — sin esta
  // ref, cada toggle disable/enable del plugin acumulaba un timer extra.
  let _gustSampleTimer: ReturnType<typeof setInterval> | null = null;
  let _pypilotSelfHealTimer: ReturnType<typeof setInterval> | null = null;
  // Rev886: AIS identity enrichment of the SK vessels tree (cleared in stop()).
  let _aisIdentityEnrichTimer: ReturnType<typeof setInterval> | null = null;
  // Rev916: history of the other boats' positions (3 h) and our own anchor
  // estimate, in the backend (the viewer kept it in each browser).
  const _aisAnchorHistory = new AnchorHistory();
  let _aisAnchorHistTimer: ReturnType<typeof setInterval> | null = null;
  // Rev920: own true wind and heading, 24 h, persisted every 5 min.
  const _ownHistory = new OwnHistory();
  let _ownHistLoaded = false, _ownHistSavedMs = 0;
  const _ownHistFile = (): string | null => { try { const d = (app as any).getDataDirPath?.(); return d ? path.join(d, "own-history.json") : null; } catch { return null; } };
  // Rev926: anchor estimate from track + own wind + tide, every 10 min for
  // the boats that are stopped nearby. Always computed (diagnostic endpoint);
  // used for drawing only with the option anchorEstimateWindTide (off by
  // default until validated against the own boat's real anchor).
  const _windTide = new Map<string, WindTideResult & { at: number }>();
  let _windTideEnabled = false;
  let _windTideTimer: ReturnType<typeof setInterval> | null = null;
  let _extremesCache: { at: number; ex: Extreme[] } | null = null;
  const _ownHistSave = () => { const f = _ownHistFile(); if (!f) return; try { fs.writeFileSync(f, JSON.stringify(_ownHistory.toJSON())); _ownHistSavedMs = Date.now(); } catch { /* next time */ } };
  const _aisHistKey = (idOrMmsi: string): string =>
    (/(\d{9})/.exec(String(idOrMmsi)) ?? [])[1] ?? String(idOrMmsi || "").replace(/^urn:mrn:imo:mmsi:/, "").replace(/^urn:mrn:signalk:uuid:/, "");
  // Rev904 (sospecha de la auditoría GPT, confirmada): las 156 rutas HTTP se
  // registran en la app de Signal K dentro de start() y Express no permite
  // quitarlas. Tras un stop()/start() (desactivar y activar el plugin, o
  // guardar su configuración en el admin) seguían respondiendo los
  // manejadores del PRIMER arranque, con su anchorWatch, ihmCache, sesiones…
  // El visor veía el estado viejo y fondear/levar cambiaba un estado que la
  // vigilancia nueva no miraba. Ahora cada arranque tiene su generación y los
  // manejadores de arranques anteriores pasan la petición al de ahora.
  let _routeGeneration = 0;
  function _routesForThisStart(target: any): any {
    const myGen = ++_routeGeneration;
    const wrap = (fn: any) => (typeof fn !== "function") ? fn
      : (req: any, res: any, next: any) => (myGen === _routeGeneration ? fn(req, res, next) : next("route"));
    const out: any = Object.create(target);
    for (const m of ["get", "post", "put", "delete", "patch"]) {
      // app.get("setting") con un solo argumento es el getter de ajustes de Express.
      out[m] = (path: any, ...fns: any[]) => fns.length === 0 ? target[m](path) : target[m](path, ...fns.map(wrap));
    }
    return out;
  }
  // Rev901 (auditoría D12): tres setInterval de start() sin parar en stop();
  // se sumaba uno de cada en cada desactivar/activar del plugin.
  let _setSystemTimeCheckTimer: ReturnType<typeof setInterval> | null = null;
  let _subsystemHealthTimer: ReturnType<typeof setInterval> | null = null;
  let _audioNullSinkTimers: Array<ReturnType<typeof setTimeout>> = [];
  // Rev147: ImuManager — auto-detect IMU source (SK / pypilot local / pypilot
  // remoto / raw I2C). Funciona en paralelo con el bridge pypilot legacy
  // (línea ~3760+) sin pisarlo — el bridge sigue alimentando _feedAccelSample
  // directamente y ese es el canal de mínima latencia. ImuManager AÑADE
  // descubrimiento + diagnóstico + soporte de fuentes adicionales.
  let _imuManager: ImuManager | null = null;

  // Rev766: forward decl — Telegram formatTelegramMessage uses boat-global lang
  // (same mirror as Pi voice). Real value refreshed from ihmCache /settings.
  let _currentLang: UiLang = DEFAULT_LANG;
  // Rev912: texto de las notificaciones de Signal K en el idioma del barco.
  // Lo leen Alert Center (Telegram), WilhelmSK, KIP y OpenPlotter. Desde
  // Rev732 iban siempre en inglés; un barco en inglés los sigue viendo así.
  const _nt = (es: string, en: string): string => (_currentLang === "en" ? en : es);

  /** Load boat-global lang from props, ihmCache, or plugin-config file. */
  async function _refreshCurrentLang(props?: Config): Promise<void> {
    try {
      const cache = _ihmCacheRef;
      if (!cache) return;

      let configLang: unknown;
      try {
        const cfgDir = path.join(app.getDataDirPath(), "plugin-config-data");
        const cfgPath = path.join(cfgDir, "mareas-ihm.json");
        const raw = await fs.promises.readFile(cfgPath, "utf-8");
        configLang = JSON.parse(raw)?.configuration?.lang;
      } catch {
        /* ignore missing/unreadable config */
      }

      const propLang = (props as any)?.lang;
      const resolved = await resolveBoatLang(cache, { propsLang: propLang, configLang });
      _currentLang = resolved as UiLang;

      if (propLang === "es" || propLang === "en") {
        await cache.set("lang", resolved);
      } else if (configLang === "es" || configLang === "en") {
        await cache.set("lang", resolved);
      }
    } catch {
      /* keep current _currentLang */
    }
  }

  // v1.3.1 Rev38: Crash diagnostics — log uncaught errors to identify if our plugin causes SK restarts
  const _ihmCrashLog = (type: string, err: any) => {
    const msg = `[signalk-mareas-ihm CRASH] ${type}: ${err?.message ?? err}\n${err?.stack ?? "no stack"}`;
    try { app.debug(msg); } catch { /* app may be dead */ }
    try {
      const fs = require("fs");
      const path = require("path");
      const logDir = (app as any).getDataDirPath?.() ?? "/tmp";
      fs.appendFileSync(path.join(logDir, "ihm-crash.log"),
        `\n[${new Date().toISOString()}] ${msg}\n`);
    } catch { /* best effort */ }
  };
  // Rev146 (audit fix): guardar refs para poder hacer process.off en stop().
  // Antes cada toggle disable/enable del plugin sumaba un listener nuevo, y
  // Node imprimía MaxListenersExceededWarning tras ~10 ciclos. Cada crash
  // disparaba N veces _ihmCrashLog.
  const _onUncaught = (err: any) => _ihmCrashLog("uncaughtException", err);
  const _onUnhandled = (err: any) => _ihmCrashLog("unhandledRejection", err);
  process.on("uncaughtException", _onUncaught);
  process.on("unhandledRejection", _onUnhandled);

  const sources = createSources(app);

  const plugin: Plugin = {
    id: "mareas-ihm",
    name: "Mareas (IHM)",
    // Solo texto (la lógica de caché offline se mantiene intacta).
    description: "Predicción de mareas para la posición del barco usando datos oficiales del IHM.",
    schema: () => ({
      // Rev726 (feedback Carlos "¿no puedes poner un acceso directo?
      // Hay que poner la URL de IHM o de lo que sea en el config, quitar
      // toda referencia visual en SK config"): el schema del admin de SK
      // queda VACÍO de campos configurables. Todo se ha movido al wizard
      // visual de la webapp, que persiste al mismo fichero de config
      // via app.savePluginOptions(). Sólo dejamos un CTA prominente en
      // description/title para que el usuario que entre al admin sepa
      // dónde ir.
      title: "AnchorWatch Pro",
      description: "[App setup moved to Webapp](/signalk-mareas-ihm/mobile)",
      type: "object",
      properties: {
        // Rev726: TODAS las propiedades visibles se han vaciado. El código
        // sigue leyendo `props.ihmBaseUrl`, `props.pypilotHost`, etc. con
        // nullish coalescing a valores default sensatos, así nada se rompe.
        // Los valores se editan desde el wizard (POST /api/plugin-options →
        // app.savePluginOptions) que persiste al mismo storage.
        // (props del schema removed — see Rev726, todos editables desde el wizard)
      },
    }),
    start,
    stop() {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = undefined;
      }
      // v1.3.0: Clean up anchor watch timer and MBTiles
      if (anchorWatchIntervalId) { clearInterval(anchorWatchIntervalId); anchorWatchIntervalId = null; }
      // v1.3.1: Clean up SSE timer and close all SSE connections
      if (sseBroadcastTimer) { clearInterval(sseBroadcastTimer); sseBroadcastTimer = null; }
      for (const client of sseClients) { try { client.end(); } catch { /* ok */ } }
      sseClients.clear();
      // Rev58: stop the Open-Meteo poller
      if (weatherPollerId) { clearInterval(weatherPollerId); weatherPollerId = null; }
      // Rev146 (audit fix): parar los timers anónimos que antes leaked tras
      // cada disable/enable del plugin.
      if (_gustSampleTimer) { clearInterval(_gustSampleTimer); _gustSampleTimer = null; }
      if (_pypilotSelfHealTimer) { clearInterval(_pypilotSelfHealTimer); _pypilotSelfHealTimer = null; }
      if (_aisIdentityEnrichTimer) { clearInterval(_aisIdentityEnrichTimer); _aisIdentityEnrichTimer = null; }
      if (_aisAnchorHistTimer) { clearInterval(_aisAnchorHistTimer); _aisAnchorHistTimer = null; }
      if (_windTideTimer) { clearInterval(_windTideTimer); _windTideTimer = null; }
      try { _ownHistSave(); } catch { /* best effort */ }
      if (_setSystemTimeCheckTimer) { clearInterval(_setSystemTimeCheckTimer); _setSystemTimeCheckTimer = null; }
      if (_subsystemHealthTimer) { clearInterval(_subsystemHealthTimer); _subsystemHealthTimer = null; }
      for (const t of _audioNullSinkTimers) { clearTimeout(t); clearInterval(t); }
      _audioNullSinkTimers = [];
      // Rev146 (audit fix): quitar listeners de process para que no se
      // acumulen entre disable/enable.
      try { process.off("uncaughtException", _onUncaught); } catch { /* defensive */ }
      try { process.off("unhandledRejection", _onUnhandled); } catch { /* defensive */ }
      // Rev147: parar ImuManager (cierra sockets pypilot adicionales).
      if (_imuManager) {
        try { _imuManager.stop(); } catch { /* defensive */ }
        _imuManager = null;
      }
      // Rev42: kill any Pi-side espeak loops so the boat goes quiet on plugin
      // disable. Function declaration (hoisted), safe to call here.
      try { _piAlarmStopAll(); } catch { /* defensive */ }
      // Rev106: cerrar socket TCP del bridge pypilot.
      try { _pypilotDisconnectOuter(); } catch { /* defensive */ }
      // Rev738: cerrar WebSocket del cliente aisstream.io.
      try { _aisstreamHandle?.close(); } catch { /* defensive */ }
      _aisstreamHandle = null;
      if (_aisstreamBoundingBoxTimer) { clearInterval(_aisstreamBoundingBoxTimer); _aisstreamBoundingBoxTimer = null; }
      // Rev754: parar polling del cliente aishub.
      try { _aishubHandle?.close(); } catch { /* defensive */ }
      _aishubHandle = null;
      if (_aishubBoundingBoxTimer) { clearInterval(_aishubBoundingBoxTimer); _aishubBoundingBoxTimer = null; }
      // Rev756: parar polling del cliente aisfriends.
      try { _aisfriendsHandle?.close(); } catch { /* defensive */ }
      _aisfriendsHandle = null;
      if (_aisfriendsBoundingBoxTimer) { clearInterval(_aisfriendsBoundingBoxTimer); _aisfriendsBoundingBoxTimer = null; }
      // Rev113: parar el sampling rodante de wave detection.
      try { _waveStopSamplingOuter(); } catch { /* defensive */ }
      // Rev123: parar el sampler de historial 15-min.
      try { _waveHistoryStopOuter(); } catch { /* defensive */ }
      for (const [, ts] of tilesets) { try { ts.db.close(); } catch { /* ok */ } }
      tilesets.clear();
      unsubscribes.forEach((f) => f());
      unsubscribes = [];
    },
  };

  // ===========================================================
  // Rev166: Telegram push alerts. Config viene del schema
  // (telegramBotToken, telegramChatId). Si ambos están seteados, las
  // alarmas garreo/AIS/grounding envían un mensaje al chat. Throttle
  // 60s por kind para no spammear si la alarma flapea.
  //
  // Auto-detect chat_id: si el usuario solo pone el token y deja el
  // chat_id vacío, polleamos getUpdates al arrancar el plugin. Cuando
  // el usuario mande /start al bot desde Telegram, extraemos el chat_id
  // de la respuesta y lo cacheamos en ihmCache. Ya no tiene que
  // buscarlo manualmente.
  //
  // Declarado DENTRO del closure del export default function para que
  // start() (función nested) los vea por scoping léxico. Cuando se
  // declaraban a nivel de módulo, start() referencia ANTES de la
  // declaración → TS2304.
  // ===========================================================
  // Rev639: timestamp del arranque del plugin — para warmup guard del
  // grounding evaluator. Declarado dentro del closure por scoping léxico
  // (start() nested lo modifica; evaluateAndPublishGroundingRisk lo lee).
  let _pluginStartedAtMs: number = 0;
  // Rev644: estado del check del plugin @signalk/set-system-time.
  let _setSystemTimePluginActive: boolean = false;
  let _setSystemTimePluginCheckedAt: number = 0;
  async function _detectSetSystemTimePlugin(): Promise<void> {
    try {
      const http = await import("http");
      await new Promise<void>((resolve) => {
        const req = http.get(
          { host: "127.0.0.1", port: 3000, path: "/skServer/plugins/", timeout: 3000 },
          (r) => {
            let body = "";
            r.on("data", (chunk) => { body += chunk; });
            r.on("end", () => {
              try {
                const arr = JSON.parse(body);
                if (Array.isArray(arr)) {
                  const found = arr.find((p: any) =>
                    typeof p?.id === "string" && p.id.indexOf("set-system-time") >= 0 && p.enabled === true
                  );
                  const wasActive = _setSystemTimePluginActive;
                  _setSystemTimePluginActive = !!found;
                  _setSystemTimePluginCheckedAt = Date.now();
                  if (_setSystemTimePluginActive && !wasActive) {
                    app.debug("[IHM-SYSTEM-TIME] ⚠ Plugin @signalk/set-system-time DETECTADO ACTIVO. Este plugin corrompe el IMU cada 60s. Recomendamos DESACTIVARLO en SK → Server → Plugin Config → 'Set System Time' → OFF.");
                  }
                }
              } catch { /* ignore parse */ }
              resolve();
            });
          }
        );
        req.on("error", () => resolve());
        req.on("timeout", () => { req.destroy(); resolve(); });
      });
    } catch { /* ignore */ }
  }
  let _telegramBotToken: string = "";
  let _telegramChatId: string = "";              // del schema (manual)
  let _telegramChatIdCached: string = "";        // de ihmCache (auto-detect)
  let _telegramBotUsername: string = "";         // Rev898: getMe, para el enlace al bot
  const _telegramLastSent: Record<string, number> = {};
  function _telegramEffectiveChatId(): string {
    return _telegramChatId || _telegramChatIdCached || "";
  }
  /* Rev876: helper para publicar un único path SK al contexto self.
     El patrón `{context, updates:[{timestamp, values:[{path, value}]}]}`
     está repetido 40+ veces en index.ts. El helper unifica formato,
     inyecta timestamp automático, centraliza los casts `as any`
     necesarios por los tipos de server-api, y captura excepciones
     (defensive: un fallo del bus SK jamás debe romper al caller —
     por ejemplo, si estamos en un tick de alarma). Sitios que
     publican varios paths a la vez o cross-context siguen usando
     `app.handleMessage` directamente. */
  function _publishSkPath(path: string, value: any): void {
    try {
      app.handleMessage(plugin.id, {
        context: ("vessels." + app.selfId) as Context,
        updates: [{
          timestamp: new Date().toISOString() as Timestamp,
          values: [{ path: path as any, value }],
        }],
      });
    } catch { /* defensive: never break caller for a publish failure */ }
  }

  /* Rev878: helper para declarar meta.timeout en un batch de paths self.
     SK server 2.31.0+ (PR #2689) usa este metadata para detectar
     automáticamente cuándo un path está stale y marcarlo como tal en
     los consumidores (KIP, WilhelmSK, Freeboard). Servers anteriores
     ignoran silenciosamente el meta.timeout — retrocompatible al 100%.
     Los valores están en SEGUNDOS (SK spec). Publicar una sola vez al
     arrancar el plugin — SK persiste el meta hasta el siguiente boot. */
  function _publishSkMetaTimeouts(timeoutSec: Record<string, number>): void {
    try {
      const meta = Object.entries(timeoutSec).map(([path, sec]) => ({
        path: path as any,
        value: { timeout: sec },
      }));
      if (meta.length === 0) return;
      app.handleMessage(plugin.id, {
        context: ("vessels." + app.selfId) as Context,
        updates: [{
          timestamp: new Date().toISOString() as Timestamp,
          meta,
        } as any],
      });
      app.debug?.(`[IHM-META] published meta.timeout for ${meta.length} paths`);
    } catch (e: any) {
      app.debug?.(`[IHM-META] publish failed: ${e?.message ?? e}`);
    }
  }

  // Rev765: thin wrapper around extracted sendTelegram() so unit tests can
  // exercise the POST path without booting the full plugin.
  function _sendTelegram(kind: string, text: string, onResult?: (r: TelegramResult) => void) {
    return sendTelegramMessage({
      botToken: _telegramBotToken,
      chatId: _telegramEffectiveChatId(),
      kind,
      text,
      lastSent: _telegramLastSent,
      throttleMs: TELEGRAM_THROTTLE_MS,
      httpsRequest: https.request.bind(https) as any,
      onDebug: (m) => app.debug(m),
      onResult,
    });
  }
  /* Rev901 (auditoría D08): los avisos de garreo, GPS perdido y varada solo
     se mandaban al empezar la alarma; si ese envío fallaba (4G), no llegaba
     nada. Ahora se llama en cada tick mientras la alarma sigue: reintenta
     hasta que Telegram lo acepta (el freno de sendTelegram espacia los
     intentos) y después recuerda cada 10 min. `first` = empieza la alarma. */
  const TELEGRAM_ALARM_REMIND_MS = 10 * 60_000;
  const _telegramAlarmDeliveredMs: Record<string, number> = {};
  function _telegramAlarm(kind: string, first: boolean, text: () => string) {
    if (first) _telegramAlarmDeliveredMs[kind] = 0;
    // Rev909: con alert-center enviando a Telegram, mareas queda de respaldo.
    if (_alertCenterSendsTelegram(kind)) return;
    const delivered = _telegramAlarmDeliveredMs[kind] || 0;
    if (delivered && Date.now() - delivered < TELEGRAM_ALARM_REMIND_MS) return;
    _sendTelegram(kind, text(), (r) => { if (r.ok) _telegramAlarmDeliveredMs[kind] = Date.now(); });
  }
  /* Rev898: GET a la Bot API. Devuelve el JSON de Telegram ({ok, result}
     o {ok:false, description}) o null si no contesta. */
  function _telegramApi(token: string, method: string, query: string, timeoutMs: number): Promise<any | null> {
    return new Promise((resolve) => {
      const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/${method}${query ? "?" + query : ""}`;
      const req = https.get(url, { timeout: timeoutMs }, (res: any) => {
        let chunks = "";
        res.on("data", (c: any) => { chunks += c; });
        res.on("end", () => {
          try { resolve(JSON.parse(chunks)); }
          catch (e: any) { app.debug(`[IHM-TELEGRAM] ${method} parse failed: ${e?.message || e}`); resolve(null); }
        });
      });
      req.on("error", (e: any) => { app.debug(`[IHM-TELEGRAM] ${method} HTTP failed: ${e?.message || e}`); resolve(null); });
      req.on("timeout", () => { try { req.destroy(); } catch { /* ignore */ } resolve(null); });
    });
  }
  /* Último chat que escribió al bot (el /start), con su nombre para el
     asistente. pollSeconds > 0 deja a Telegram esperar un mensaje nuevo. */
  async function _telegramFindChat(token: string, pollSeconds: number, reason: string): Promise<{ chat: { id: string; name: string } | null; error: string | null }> {
    const body = await _telegramApi(token, "getUpdates", `limit=50&timeout=${pollSeconds}`, (pollSeconds + 6) * 1000);
    if (!body) return { chat: null, error: null };
    if (!body.ok || !Array.isArray(body.result)) {
      app.debug(`[IHM-TELEGRAM] getUpdates not ok: ${JSON.stringify(body).slice(0, 200)}`);
      return { chat: null, error: String(body.description ?? "getUpdates") };
    }
    for (let i = body.result.length - 1; i >= 0; i--) {
      const chat = body.result[i]?.message?.chat ?? body.result[i]?.edited_message?.chat;
      if (chat?.id != null) {
        app.debug(`[IHM-TELEGRAM] auto-detected chat_id=${chat.id} (${reason})`);
        return { chat: { id: String(chat.id), name: String(chat.first_name ?? chat.title ?? chat.username ?? "") }, error: null };
      }
    }
    return { chat: null, error: null };
  }
  function _telegramDiscoverChatId(reason: string): Promise<string | null> {
    if (!_telegramBotToken) return Promise.resolve(null);
    return _telegramFindChat(_telegramBotToken, 2, reason).then((r) => r.chat?.id ?? null);
  }

  async function start(props: Config) {
    _windTideEnabled = (props as any)?.anchorEstimateWindTide === true;   // Rev926
    app.debug("Starting signalk-mareas-ihm: " + JSON.stringify(props));
    // Rev901: con seguridad en Signal K, las rutas que escriben piden sesión
    // de Signal K (src/access.ts).
    setSkSecurityStrategy((app as any).securityStrategy);
    // Rev639: sello para warmup guard del grounding evaluator (ver
    // _GROUNDING_WARMUP_MS). Se reinicializa a cada start del plugin.
    _pluginStartedAtMs = Date.now();
    // Rev644 (feedback Pablo + ChatGPT 2026-07-05 — bug crítico confirmado):
    // el plugin oficial @signalk/set-system-time viene ACTIVADO por defecto
    // en muchas instalaciones OpenPlotter con internet. Cada 60s hace
    // `date -u -s` con resolución de 1s → salto de ~0.8s → RTIMULib
    // (pypilot) integra el gyro con dt corrupto → bandazo de attitude ±150°
    // → nuestro algoritmo de olas ve "Fuerte 63s" fantasma. Detectamos si
    // el plugin está activo y lo exponemos en /api/env/system-time-warning
    // + en el state SSE para que el visor muestre banner de advertencia.
    setTimeout(() => { _detectSetSystemTimePlugin().catch(() => {}); }, 5000);
    // Re-probe cada 5 min por si el usuario lo desactiva sin restart de SK.
    _setSystemTimeCheckTimer = setInterval(() => { _detectSetSystemTimePlugin().catch(() => {}); }, 5 * 60_000);

    /* Rev869: watchdog de degradación de subsistemas. Emite SK
       notifications warn en transiciones cuando AIS online lleva >30 min
       sin mensajes o está en rate-limit backoff, o cuando la fuente IMU
       activa está stale >30 s. Aparece en KIP / WilhelmSK / OP
       Notifications → usuario avisado sin abrir el visor. Solo emite en
       transición (bad↔good) para no spammear el bus. */
    const _lastSubHealth: { ais: boolean; imu: boolean; audio: boolean } = { ais: false, imu: false, audio: false };
    const AIS_SILENCE_MS = 30 * 60_000;
    const IMU_STALE_MS = 30_000;
    /* Rev872: umbral de fallos consecutivos audio Pi. 3+ fallos seguidos
       (sin éxito intermedio) sugiere problema real del sink o del DAC
       (USB desconectado, ALSA reset, PulseAudio caído). El warn preventivo
       llega a WilhelmSK/KIP/OP antes de que la próxima alarma real quede
       muda. Se limpia (state:normal) en cuanto un playback tiene éxito. */
    const AUDIO_CONSEC_FAIL_THRESHOLD = 3;
    function _emitSubsystemHealth(): void {
      try {
        const now = Date.now();
        // -- AIS online health --
        const handles: Array<{ name: string; getStats: () => any }> = [];
        if (_aisstreamHandle) handles.push({ name: "aisstream", getStats: _aisstreamHandle.getStats });
        if (_aishubHandle)    handles.push({ name: "aishub",    getStats: _aishubHandle.getStats });
        if (_aisfriendsHandle)handles.push({ name: "aisfriends",getStats: _aisfriendsHandle.getStats });
        const aisDegraded: string[] = [];
        for (const h of handles) {
          try {
            const s = h.getStats();
            const silent = typeof s.lastMsgMs === "number" && s.lastMsgMs > 0 && (now - s.lastMsgMs) > AIS_SILENCE_MS;
            const inBackoff = !!s.rateLimitBackoffActive;
            if (silent || inBackoff) {
              aisDegraded.push(`${h.name}(${inBackoff ? "rate-limited" : "silent"})`);
            }
          } catch { /* per-handle defensive */ }
        }
        const aisIsBad = aisDegraded.length > 0;
        if (aisIsBad !== _lastSubHealth.ais) {
          _lastSubHealth.ais = aisIsBad;
          _publishSkPath("notifications.security.aisOnlineDegraded",
            aisIsBad
              ? { state: "warn", method: ["visual"], message: `AIS online degraded: ${aisDegraded.join(", ")}` }
              : { state: "normal", method: [] as string[], message: "AIS online recovered" });
        }
        // -- IMU health --
        const imuActive = _imuManager?.active ?? null;
        const imuAgeMs = imuActive?.quality?.ageMs ?? null;
        // Rev929 (Carlos 2026-11-22): signalk-pypilot-newui stops pypilot on
        // purpose for a card backup and says so on
        // notifications.autopilot.maintenance; the IMU that comes through
        // pypilot is then silent by design - no warning while it lasts.
        let pypilotMaint = false;
        // Rev930 (GPT): only a CURRENT notice from pypilot-newui counts - an old
        // or foreign one never hides a real IMU problem.
        try {
          const m: any = app.getSelfPath("notifications.autopilot.maintenance");
          const st = m?.value?.state;
          const src = String(m?.$source ?? "");
          const age = Date.now() - Date.parse(m?.timestamp ?? "");
          pypilotMaint = st === "alert" && /pypilot-newui/.test(src) && Number.isFinite(age) && age >= 0 && age < 45 * 60_000;
        } catch { /* none */ }
        // Rev932 (GPT): the notice only holds the warning when the active IMU
        // really comes through pypilot (its own source, or Signal K attitude /
        // heading published by pypilot); any other IMU still warns.
        const imuViaPypilot = (() => {
          const id = String(imuActive?.id ?? "");
          if (id.startsWith("pypilot")) return true;
          if (id !== "signalk") return false;
          for (const p of ["navigation.attitude", "navigation.headingMagnetic"]) {
            try { const n: any = app.getSelfPath(p); if (n && /pypilot/i.test(String(n.$source ?? ""))) return true; } catch { /* none */ }
          }
          return false;
        })();
        const imuStaleNow = !!(imuActive && typeof imuAgeMs === "number" && isFinite(imuAgeMs) && imuAgeMs > IMU_STALE_MS);
        // While held, keep the last state: no new warning, and no "recovered"
        // until fresh data really arrives.
        const imuIsBad = (pypilotMaint && imuViaPypilot) ? (_lastSubHealth.imu && imuStaleNow) : imuStaleNow;
        if (imuIsBad !== _lastSubHealth.imu) {
          _lastSubHealth.imu = imuIsBad;
          _publishSkPath("notifications.security.imuStale",
            imuIsBad
              ? { state: "warn", method: ["visual"], message: `IMU source '${imuActive?.id}' stale for ${Math.round((imuAgeMs || 0) / 1000)}s` }
              : { state: "normal", method: [] as string[], message: "IMU source recovered" });
        }
        // -- Audio Pi preventive warn (Rev872) --
        // Complementa la notification "audioPipelineDegraded" que solo
        // se emite cuando TODOS los sinks fallan en un intento único.
        // Este warn preventivo dispara cuando llevamos N fallos
        // consecutivos (sin éxito intermedio) — early warning antes
        // de que la siguiente alarma real quede muda.
        const audioIsBad = _audioConsecutiveFailures >= AUDIO_CONSEC_FAIL_THRESHOLD;
        if (audioIsBad !== _lastSubHealth.audio) {
          _lastSubHealth.audio = audioIsBad;
          _publishSkPath("notifications.security.audioPipelineDegradedPreventive",
            audioIsBad
              ? { state: "warn", method: ["visual"], message: `Pi audio pipeline: ${_audioConsecutiveFailures} consecutive failures — next alarm may not sound` }
              : { state: "normal", method: [] as string[], message: "Pi audio pipeline recovered" });
        }
      } catch { /* never break plugin */ }
    }
    // Primera check 90 s post-boot (deja tiempo a que handles arranquen).
    setTimeout(_emitSubsystemHealth, 90_000);
    _subsystemHealthTimer = setInterval(_emitSubsystemHealth, 60_000);

    let lastForecast: TideForecastResult | null = null;
    let lastPosition: Position | null = null;
    const cache = new FileCache(app.getDataDirPath());
    // Rev655 (Sprint I-1 opción B — feedback Carlos): estado del fetch de
    // marea para el frontend. Cuando extremes.length < 2, en vez de "Sin
    // datos" seco el visor muestra "🔄 Descargando marea IHM (intento X/5)…"
    // + botón "↻ Reintentar ahora" que llama a POST /api/tide/force-refresh.
    // Warmup automático al start del plugin con retry exponencial (15s, 60s,
    // 3min, 10min). Agnóstico a la fuente: la fuente se lee del `lastForecast
    // .source` o de la estación seleccionada.
    const _tideFetchState: {
      status: "idle" | "fetching" | "ok" | "failed";
      attempts: number;
      lastAttemptMs: number;
      lastError: string | null;
      source: string | null;
    } = { status: "idle", attempts: 0, lastAttemptMs: 0, lastError: null, source: null };
    const _tideRetryDelays = [3_000, 15_000, 60_000, 180_000, 600_000]; // 3s → 10min
    let _tideRetryTimer: NodeJS.Timeout | null = null;
    async function _doTideFetch(force = false): Promise<{ ok: boolean; error?: string; extremes: number }> {
      if (_tideFetchState.status === "fetching" && !force) {
        return { ok: false, error: "already-fetching", extremes: 0 };
      }
      _tideFetchState.status = "fetching";
      _tideFetchState.attempts += force ? 0 : 1;  // manual no cuenta
      _tideFetchState.lastAttemptMs = Date.now();
      _tideFetchState.lastError = null;
      try {
        const p = await ensureProvider();
        if (typeof p !== "function") throw new Error("provider not ready");
        const fresh = await (p as any)({ position: lastPosition ?? undefined });
        if (fresh && Array.isArray(fresh.extremes) && fresh.extremes.length >= 2) {
          lastForecast = fresh;
          _tideFetchState.status = "ok";
          _tideFetchState.source = _deriveTideSourceLabel(fresh);
          _tideFetchState.lastError = null;
          return { ok: true, extremes: fresh.extremes.length };
        }
        throw new Error("empty forecast");
      } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 200);
        _tideFetchState.status = "failed";
        _tideFetchState.lastError = msg;
        return { ok: false, error: msg, extremes: 0 };
      }
    }
    function _scheduleTideRetry() {
      if (_tideRetryTimer) return;
      const idx = Math.min(_tideFetchState.attempts, _tideRetryDelays.length - 1);
      const delay = _tideRetryDelays[idx];
      app.debug(`[IHM-TIDE-WARMUP] retry en ${delay}ms (attempt ${_tideFetchState.attempts + 1})`);
      _tideRetryTimer = setTimeout(async () => {
        _tideRetryTimer = null;
        const res = await _doTideFetch();
        if (!res.ok && _tideFetchState.attempts < _tideRetryDelays.length) {
          _scheduleTideRetry();
        }
      }, delay);
    }
    // Arranque del warmup a los 3s (fuera del start crítico para no bloquear).
    setTimeout(() => {
      _doTideFetch().then((res) => {
        if (!res.ok) _scheduleTideRetry();
      }).catch(() => {});
    }, 3_000);

    // Rev106: bridge pypilot — el init real está en el try-block expressApp
    // (asigna `_pypilotInitOuter` allí). En cada SK plugin start se reactiva
    // con las settings actuales del schema (host, port, enabled).
    // Rev126: snapshot completo de props para diagnóstico via /api/pypilot/diag
    _pypilotLastInitProps = {
      pypilotEnabled: (props as any)?.pypilotEnabled,
      pypilotHost: (props as any)?.pypilotHost,
      pypilotPort: (props as any)?.pypilotPort,
      allPropsKeys: Object.keys(props || {}),
    };
    _pypilotLastInitMs = Date.now();

    // Rev166: Telegram init MOVIDO post-ihmCache (más abajo, después de
    // crear el FileCache). Ahí leemos el chat_id cacheado y disparamos
    // el discover automático si falta.
    try { _pypilotInitOuter(props); } catch (e: any) {
      app.debug(`[IHM-PYPILOT] init failed: ${e?.message || e}`);
    }

    // Rev147: ImuManager — auto-detect + diagnóstico. Convive con el bridge
    // legacy: si el usuario ya tiene configurado pypilotHost+pypilotEnabled,
    // ese sigue siendo el canal directo de aceleración (mínima latencia).
    // El manager AÑADE detección de fuentes alternativas y endpoint REST.
    const p = props as any;
    const remoteHosts: string[] = (() => {
      const raw = p?.imuRemoteHosts;
      if (typeof raw !== "string" || !raw.trim()) return [];
      return raw.split(",").map((s: string) => s.trim()).filter(Boolean);
    })();
    if (p?.pypilotHost && p.pypilotHost !== "localhost" && p.pypilotHost !== "127.0.0.1") {
      if (!remoteHosts.includes(p.pypilotHost)) remoteHosts.unshift(p.pypilotHost);
    }
    const imuCfg: Partial<ImuConfig> = {
      autoDetect: p?.imuAutoDetect !== false, // default true
      preferredSource: (p?.imuPreferredSource as ImuSourceType | "auto") ?? "auto",
      pypilot: {
        host: p?.pypilotHost ?? "",
        port: typeof p?.pypilotPort === "number" ? p.pypilotPort : 23322,
        remoteHosts,
      },
      rawI2c: {
        enabled: p?.imuRawI2cEnabled === true,
        bus: typeof p?.imuRawI2cBus === "string" && p.imuRawI2cBus ? p.imuRawI2cBus : "/dev/i2c-1",
        allowedModels: ["ICM-20948", "MPU-9250", "MPU-9255"],
      },
      staleAfterSeconds: typeof p?.imuStaleAfterSeconds === "number" ? p.imuStaleAfterSeconds : 10,
      minQuality: "any",
    };
    try {
      if (_imuManager) { try { await _imuManager.stop(); } catch {} }
      _imuManager = new ImuManager({
        app,
        config: imuCfg,
        // Rev891: the bridge already reads imu.* from this host - share it.
        passivePypilotHosts: _pypilotBridgeHostOuter() ? [_pypilotBridgeHostOuter()] : [],
        onSourceChange: (next, prev) => {
          app.debug(`[IMU-MANAGER] source change: ${prev?.id ?? "none"} → ${next?.id ?? "none"}`);
        },
      });
      // Fire-and-forget; el manager maneja sus errores internamente.
      _imuManager.start().catch((e: any) => app.debug(`[IMU-MANAGER] start error: ${e?.message ?? e}`));
    } catch (e: any) {
      app.debug(`[IMU-MANAGER] init failed: ${e?.message ?? e}`);
    }

    // Single provider (IHM) — with retry if first start fails (no internet on first boot)
    const source = sources[0];
    let provider: Awaited<ReturnType<typeof source.start>> | null = null;
    let providerStartAttempts = 0;
    const MAX_START_RETRIES = 5;
    const START_RETRY_DELAY_MS = 30_000; // 30s between retries

    async function ensureProvider(): Promise<typeof provider> {
      if (provider) return provider;
      try {
        providerStartAttempts++;
        provider = await source.start(props);
        app.debug(`[IHM] Provider started on attempt ${providerStartAttempts}`);
        return provider;
      } catch (e: any) {
        app.error(`[IHM] Provider start failed (attempt ${providerStartAttempts}/${MAX_START_RETRIES}): ${e?.message ?? e}`);
        if (providerStartAttempts < MAX_START_RETRIES) {
          setTimeout(() => {
            ensureProvider().then(() => { if (provider) updateForecast(); }).catch(() => {});
          }, START_RETRY_DELAY_MS);
        }
        return null;
      }
    }

    await ensureProvider();

    // Shared cache for webapp endpoints / overrides
    const ihmCache = new FileCache(path.join(app.getDataDirPath(), "ihm"));
    // Rev475 paso 7: refs perezosas para helpers fail-safe a nivel módulo.
    _ihmCacheRef = ihmCache as unknown as _CacheLike;
    _appRef = app;
    // Rev575 (F1 capa acceso, feedback Carlos): carga del toggle persistido.
    // Default OFF — comportamiento idéntico a versiones anteriores hasta que
    // el usuario lo active desde Configuración. Errores en la carga se
    // ignoran silenciosamente; el flag queda en OFF (safe default).
    try {
      const saved = await ihmCache.get("securityLayerEnabled");
      setSecurityLayerEnabled(saved === true);
      app.debug(`[IHM-ACCESS] security layer ${getSecurityLayerEnabled() ? "ON" : "OFF"} (persisted: ${JSON.stringify(saved)})`);
    } catch (e: any) {
      app.debug(`[IHM-ACCESS] could not load securityLayerEnabled: ${e?.message ?? e}`);
      setSecurityLayerEnabled(false);
    }
    // requireControlAccess no se usa todavía — F1 sólo expone infraestructura.
    // F2 lo aplicará a las 42 rutas mutables. Reference para evitar warning
    // "imported but never used" en el linter.
    void requireControlAccess;
    // Rev332 (Pi5 fresh install fix): canary write al startup para detectar
    // permisos rotos del data-dir ANTES de que las cargas reales fallen. Si
    // SignalK corre como usuario X pero ~/.signalk está owned por Y, el primer
    // cache.set fallaría silenciosamente y el usuario vería un plugin
    // "muerto" sin saber por qué. Este canary loguea claro en el arranque
    // qué path se está usando y si es escribible.
    (async () => {
      const canaryKey = "__startup_canary__";
      const dataDirPath = path.join(app.getDataDirPath(), "ihm");
      try {
        await ihmCache.set(canaryKey, { ts: new Date().toISOString(), rev: PLUGIN_REVISION });
        const back = await ihmCache.get(canaryKey);
        if (back && typeof back === "object" && (back as any).ts) {
          app.debug(`[IHM-CACHE] data-dir OK: ${dataDirPath} (read/write verificado)`);
        } else {
          app.error(`[IHM-CACHE] write/read mismatch en ${dataDirPath} — el cache puede estar inconsistente`);
        }
      } catch (e: any) {
        app.error(`[IHM-CACHE] ⚠ NO ESCRIBIBLE: ${dataDirPath} — ${e?.message ?? e}. El plugin funcionará en memoria pero stationsList no persistirá entre reinicios. Revisa permisos: el usuario que corre signalk-server debe poder escribir ahí.`);
      }
    })();

    // Rev166: Telegram bot setup. Carga config del schema + cache previa.
    // Si falta chat_id pero hay token, intenta auto-detect via getUpdates.
    // Rev737: GPS glitch filter setting (0 = off, default). Se lee del
    // schema/plugin options y se cachea global.
    {
      const raw = (props as any)?.gpsGlitchMaxSpeedKt;
      const n = typeof raw === "number" ? raw : Number(raw);
      _gpsGlitchMaxKt = Number.isFinite(n) && n > 0 ? n : 0;
      app.debug(`[IHM-GPS-GLITCH] max speed threshold = ${_gpsGlitchMaxKt} kn (0 = filter off)`);
    }
    // Rev738: motor AIS online aisstream.io — arranca si hay token. VHF
    // prevalece: solo publicamos updates de aisstream para MMSIs que no
    // hayamos visto por VHF en los últimos 60 s (definición "VHF fresco").
    // La política vive en el callback abajo.
    // Rev740 (feedback Carlos "no da nada en journalctl"): la lógica de
    // arranque se extrae a un helper reutilizable + log via console.log
    // para que aparezca sin necesidad de DEBUG=* env var.
    _aisstreamStartIfConfigured = async (opts: any) => {
      const aisstreamToken = String(opts?.aisstreamToken || "").trim();
      // Cerrar cliente previo si existe (útil al re-guardar token).
      try { _aisstreamHandle?.close(); } catch { /* defensive */ }
      _aisstreamHandle = null;
      if (_aisstreamBoundingBoxTimer) { clearInterval(_aisstreamBoundingBoxTimer); _aisstreamBoundingBoxTimer = null; }
      if (!aisstreamToken) {
        console.log(`[IHM-AISSTREAM] token vacío → cliente aisstream desactivado`);
        return;
      }
      try {
        const mod = await import("./sources/aisstream.js");
        const bboxFromGps = (): [[number, number], [number, number]] => {
          // Rev739 (feedback Carlos "no veo ningún target AIS lejano"):
          // bbox default ampliado a ±3° (~333 km cuadrados) para que
          // aparezcan targets fuera del rango VHF. Aisstream permite
          // suscribirse a bbox arbitrariamente grandes; el filtro por
          // gráficos/lista se hace en el frontend.
          let lat = 43.0, lng = -8.0; // fallback Galicia
          try {
            const pos = app.getSelfPath("navigation.position");
            const gLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude;
            const gLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude;
            if (typeof gLat === "number" && typeof gLng === "number") {
              lat = gLat; lng = gLng;
            }
          } catch { /* fallback */ }
          /* Rev757 (feedback Carlos "visor lento — limitar radio AIS
             para no saturar"): bajado de 3.0° a 1.0° (~111 km lado,
             ~78 km radio útil). Suficiente para anti-colisión — VHF
             alcanza 30-50 km, los motores online extienden a ~78 km.
             Más allá no aporta seguridad y satura el visor con cientos
             de markers innecesarios. */
          const halfDeg = 1.0;
          return [
            [lat - halfDeg, lng - halfDeg],
            [lat + halfDeg, lng + halfDeg],
          ];
        };
        _aisstreamHandle = mod.startAisstream({
          token: aisstreamToken,
          boundingBox: bboxFromGps(),
          onDebug: (m) => console.log(`[IHM-AISSTREAM] ${m}`),
          onError: (m) => console.log(`[IHM-AISSTREAM] err: ${m}`),
          onUpdate: (u: any) => {
            // Rev738: la dedupe con VHF vive en _aisstreamMergeUpdate,
            // que tiene acceso al scope de _aisKnownDB sin hoist issues.
            (globalThis as any)._aisstreamMergeUpdateFn?.(u);
          },
        });
        // Refresco de bbox cada 30 min según posición actual.
        _aisstreamBoundingBoxTimer = setInterval(() => {
          try { _aisstreamHandle?.updateBoundingBox(bboxFromGps()); } catch { /* defensive */ }
        }, 30 * 60_000);
        console.log(`[IHM-AISSTREAM] cliente arrancado (token len=${aisstreamToken.length})`);
      } catch (e: any) {
        console.log(`[IHM-AISSTREAM] arranque fallido: ${e?.message ?? e}`);
      }
    };
    // Arranque inicial al start del plugin.
    _aisstreamStartIfConfigured(props);
    /* Rev754: cliente aishub — polling HTTP 1/min. Opt-in con API key
       personal del usuario (cada usuario obtiene la suya al contribuir
       su feed en aishub.net → JOIN US). Ver src/sources/aishub.ts. */
    _aishubStartIfConfigured = async (opts: any) => {
      const aishubApiKey = String(opts?.aishubApiKey || "").trim();
      try { _aishubHandle?.close(); } catch { /* defensive */ }
      _aishubHandle = null;
      if (_aishubBoundingBoxTimer) { clearInterval(_aishubBoundingBoxTimer); _aishubBoundingBoxTimer = null; }
      if (!aishubApiKey) {
        console.log(`[IHM-AISHUB] apiKey vacío → cliente aishub desactivado`);
        return;
      }
      try {
        const mod = await import("./sources/aishub.js");
        const bboxFromGps = (): [[number, number], [number, number]] => {
          let lat = 43.0, lng = -8.0; // fallback Galicia
          try {
            const pos = app.getSelfPath("navigation.position");
            const gLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude;
            const gLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude;
            if (typeof gLat === "number" && typeof gLng === "number") {
              lat = gLat; lng = gLng;
            }
          } catch { /* fallback */ }
          /* Rev757 (feedback Carlos "visor lento — limitar radio AIS
             para no saturar"): bajado de 3.0° a 1.0° (~111 km lado,
             ~78 km radio útil). Suficiente para anti-colisión — VHF
             alcanza 30-50 km, los motores online extienden a ~78 km.
             Más allá no aporta seguridad y satura el visor con cientos
             de markers innecesarios. */
          const halfDeg = 1.0;
          return [
            [lat - halfDeg, lng - halfDeg],
            [lat + halfDeg, lng + halfDeg],
          ];
        };
        _aishubHandle = mod.startAishub({
          apiKey: aishubApiKey,
          boundingBox: bboxFromGps(),
          onDebug: (m) => console.log(`[IHM-AISHUB] ${m}`),
          onError: (m) => console.log(`[IHM-AISHUB] err: ${m}`),
          onUpdate: (u: any) => {
            (globalThis as any)._aishubMergeUpdateFn?.(u);
          },
        });
        _aishubBoundingBoxTimer = setInterval(() => {
          try { _aishubHandle?.updateBoundingBox(bboxFromGps()); } catch { /* defensive */ }
        }, 30 * 60_000);
        console.log(`[IHM-AISHUB] cliente arrancado (apiKey len=${aishubApiKey.length})`);
      } catch (e: any) {
        console.log(`[IHM-AISHUB] arranque fallido: ${e?.message ?? e}`);
      }
    };
    _aishubStartIfConfigured(props);
    /* Rev756: cliente aisfriends — polling HTTP 1/min con Bearer token.
       Semántica idéntica a aishub. Ver src/sources/aisfriends.ts. */
    _aisfriendsStartIfConfigured = async (opts: any) => {
      const aisfriendsToken = String(opts?.aisfriendsToken || "").trim();
      try { _aisfriendsHandle?.close(); } catch { /* defensive */ }
      _aisfriendsHandle = null;
      if (_aisfriendsBoundingBoxTimer) { clearInterval(_aisfriendsBoundingBoxTimer); _aisfriendsBoundingBoxTimer = null; }
      if (!aisfriendsToken) {
        console.log(`[IHM-AISFRIENDS] token vacío → cliente aisfriends desactivado`);
        return;
      }
      try {
        const mod = await import("./sources/aisfriends.js");
        const bboxFromGps = (): [[number, number], [number, number]] => {
          let lat = 43.0, lng = -8.0;
          try {
            const pos = app.getSelfPath("navigation.position");
            const gLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude;
            const gLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude;
            if (typeof gLat === "number" && typeof gLng === "number") {
              lat = gLat; lng = gLng;
            }
          } catch { /* fallback */ }
          /* Rev757 (feedback Carlos "visor lento — limitar radio AIS
             para no saturar"): bajado de 3.0° a 1.0° (~111 km lado,
             ~78 km radio útil). Suficiente para anti-colisión — VHF
             alcanza 30-50 km, los motores online extienden a ~78 km.
             Más allá no aporta seguridad y satura el visor con cientos
             de markers innecesarios. */
          const halfDeg = 1.0;
          return [
            [lat - halfDeg, lng - halfDeg],
            [lat + halfDeg, lng + halfDeg],
          ];
        };
        _aisfriendsHandle = mod.startAisfriends({
          token: aisfriendsToken,
          boundingBox: bboxFromGps(),
          onDebug: (m) => console.log(`[IHM-AISFRIENDS] ${m}`),
          onError: (m) => console.log(`[IHM-AISFRIENDS] err: ${m}`),
          onUpdate: (u: any) => {
            (globalThis as any)._aisfriendsMergeUpdateFn?.(u);
          },
        });
        _aisfriendsBoundingBoxTimer = setInterval(() => {
          try { _aisfriendsHandle?.updateBoundingBox(bboxFromGps()); } catch { /* defensive */ }
        }, 30 * 60_000);
        console.log(`[IHM-AISFRIENDS] cliente arrancado (token len=${aisfriendsToken.length})`);
      } catch (e: any) {
        console.log(`[IHM-AISFRIENDS] arranque fallido: ${e?.message ?? e}`);
      }
    };
    _aisfriendsStartIfConfigured(props);
    await _refreshCurrentLang(props);
    _telegramBotToken = String((props as any)?.telegramBotToken || "").trim();
    _telegramBotUsername = "";
    _telegramChatId   = String((props as any)?.telegramChatId   || "").trim();
    try {
      const cached = await ihmCache.get("telegramChatIdAuto");
      if (typeof cached === "string" && cached.trim()) {
        _telegramChatIdCached = cached.trim();
        app.debug(`[IHM-TELEGRAM] loaded cached chat_id=${_telegramChatIdCached}`);
      }
    } catch { /* ignore */ }
    if (_telegramBotToken) {
      if (!_telegramEffectiveChatId()) {
        _telegramDiscoverChatId("plugin start").then((id) => {
          if (id) {
            _telegramChatIdCached = id;
            ihmCache.set("telegramChatIdAuto", id).catch(() => { /* best effort */ });
            _sendTelegram("startup", formatTelegramMessage("startup_autodetect", { revision: PLUGIN_REVISION, chatId: id }, _currentLang));
          } else {
            app.debug(`[IHM-TELEGRAM] no chat_id available yet — user must /start the bot`);
          }
        });
      } else {
        app.debug(`[IHM-TELEGRAM] enabled, chat=${_telegramEffectiveChatId()}`);
        _sendTelegram("startup", formatTelegramMessage("startup", { revision: PLUGIN_REVISION }, _currentLang));
      }
    }

    // --- Auto-fetch IHM coefficient tables on startup ---
    (async () => {
      try {
        const currentYear = new Date().getUTCFullYear();
        const currentMonth = new Date().getUTCMonth() + 1;

        let ok = loadIhmCoefTable(currentYear) !== null;
        if (!ok) {
          app.debug(`[IHM-COEF] No bundled coefficients for ${currentYear}, attempting download...`);
          ok = await fetchAndSaveCoefPdf(currentYear, app.debug.bind(app));
        }
        if (!ok) {
          app.setPluginError(`Coeficientes IHM ${currentYear} no disponibles`);
          const notif: Delta = {
            context: ("vessels." + app.selfId) as Context,
            updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
              path: "notifications.signalk-mareas-ihm.coefficients" as any,
              value: { state: "warn", method: ["visual"], message: `No se pudieron obtener los coeficientes IHM para ${currentYear}. Verifique la conexión a Internet.` }
            }] }]
          };
          app.handleMessage(plugin.id, notif);
        } else {
          app.debug(`[IHM-COEF] Coefficients for ${currentYear}: OK`);
        }

        // From October: pre-fetch next year (IHM publishes Nov/Dec)
        if (currentMonth >= 10) {
          const nextYear = currentYear + 1;
          let okNext = loadIhmCoefTable(nextYear) !== null;
          if (!okNext) {
            app.debug(`[IHM-COEF] Attempting pre-fetch for ${nextYear}...`);
            okNext = await fetchAndSaveCoefPdf(nextYear, app.debug.bind(app));
            if (okNext) app.debug(`[IHM-COEF] Coefficients for ${nextYear}: OK (pre-fetched)`);
            else app.debug(`[IHM-COEF] Coefficients for ${nextYear}: not yet available`);
          }
        }
      } catch (e: any) {
        app.debug(`[IHM-COEF] Startup fetch error: ${e?.message ?? e}`);
      }
    })();

    // Serialize plugin-config writes (avoid races when webapp triggers rapid updates)
    let pluginConfigWriteQueue: Promise<void> = Promise.resolve();

    // Persist manual settings back into Signal K plugin configuration (best-effort).
    // This keeps "último estado" across restarts and aligns Admin UI config.
    async function persistToPluginConfig(settings: { manualOverride: boolean; manualStationId: string; favoriteStationId: string; lang?: UiLang }) {
      pluginConfigWriteQueue = pluginConfigWriteQueue
        .then(async () => {
          const cfgDir = path.join(app.getDataDirPath(), "plugin-config-data");
          const cfgPath = path.join(cfgDir, "mareas-ihm.json");
          const tmpPath = cfgPath + ".tmp";

          await fs.promises.mkdir(cfgDir, { recursive: true });

          let current: any = { enabled: true, configuration: {} };
          try {
            const raw = await fs.promises.readFile(cfgPath, "utf-8");
            current = JSON.parse(raw);
          } catch {
            current = { enabled: true, configuration: {} };
          }

          if (!current || typeof current !== "object") current = { enabled: true, configuration: {} };
          if (!current.configuration || typeof current.configuration !== "object") current.configuration = {};

          current.configuration.manualOverride = Boolean(settings.manualOverride);
          current.configuration.manualStationId = String(settings.manualStationId ?? "");
          current.configuration.favoriteStationId = String(settings.favoriteStationId ?? "");
          if (settings.lang) current.configuration.lang = settings.lang;

          // Atomic-ish write: temp file then rename
          const json = JSON.stringify(current, null, 0);
          await fs.promises.writeFile(tmpPath, json, "utf-8");
          await fs.promises.rename(tmpPath, cfgPath);
        })
        .catch(() => {
          // ignore write errors (best-effort)
        });
      await pluginConfigWriteQueue;
    }

    // Seed overrides from plugin config (so webapp + plugin config stay aligned)
    try {
      await ihmCache.set("manualOverride", Boolean((props as any).manualOverride));
      if ((props as any).manualStationId) {
        await ihmCache.set("manualStationId", String((props as any).manualStationId));
      }
      if ((props as any).favoriteStationId) {
        await ihmCache.set("favoriteStationId", String((props as any).favoriteStationId));
      }
      if ((props as any).lang) {
        const lang = String((props as any).lang);
        if (lang === "es" || lang === "en") {
          _currentLang = lang as UiLang;
          await ihmCache.set("lang", lang);
        }
      }
      // Rev695 (feedback Carlos "Arranca en Auto NEAPS Vigo, si se puede
      // siempre debe ser IHM"): en arranque, si no hay override manual y el
      // pref residual no es "auto", volver a "auto". Antes un pref "neaps"
      // guardado de sesiones antiguas seguía forzando NEAPS aunque el user
      // estuviera en AUTO. Con pref=auto y AUTO, el motor elige IHM cerca.
      const _mo = Boolean(await ihmCache.get("manualOverride"));
      const _pref = String((await ihmCache.get("tideEnginePreference")) ?? "auto");
      if (!_mo && _pref !== "auto") {
        app.debug(`[STARTUP] pref residual "${_pref}" con manualOverride=false → reset a "auto"`);
        await ihmCache.set("tideEnginePreference", "auto");
      }
      // Rev702: precarga de la config de paths para que `isPathPublishAllowed`
      // tenga los toggles del user antes del primer updateTides.
      await _loadSkPathsConfig(ihmCache);
      // Rev703 (feedback Carlos "son 84 paths y aunque seleccione o
      // deseleccione siguen igual"): el filtro Rev702 sólo aplicaba en el
      // handleMessage de updateTides. Hay 40+ handleMessage repartidos por
      // el código (fondeo, alarmas, IMU bridge, notifs, weather advisory,
      // etc.). Envolvemos el handleMessage nativo UNA VEZ aquí para que
      // TODOS los deltas pasen por isPathPublishAllowed antes de salir a
      // SK — sin tener que tocar 40 sitios. Las notifications (paths que
      // empiezan por "notifications.") NO se filtran nunca: son alertas
      // críticas para el user.
      if (!(app as any)._ihmHandleMessageWrapped) {
        const _origHandle = (app as any).handleMessage.bind(app);
        (app as any)._ihmOrigHandleMessage = _origHandle; // Rev704: expuesto para publicar null-values
        // Rev721 (feedback usuario "otras apps de fondeo comparten los
        // paths SK, excepto Mareas IHM"): espejo automático de nuestras
        // notificaciones custom a los paths canónicos SK. Así WilhelmSK,
        // Hoekens, Y2K etc. reciben nuestras alarmas por el canal que ya
        // escuchan, sin tocar los 10+ call-sites donde emitimos.
        const NOTIF_MIRROR: Record<string, string> = {
          "notifications.signalk-mareas-ihm.anchorDrag":     "notifications.navigation.anchor",
          "notifications.signalk-mareas-ihm.grounding":      "notifications.environment.depth.belowKeel",
          "notifications.signalk-mareas-ihm.groundingRisk":  "notifications.environment.depth.belowKeel",
          "notifications.signalk-mareas-ihm.aisAnchorAlarm": "notifications.navigation.collisionRisk",
          "notifications.signalk-mareas-ihm.gpsLost":        "notifications.navigation.gnss",
        };
        (app as any).handleMessage = function(pluginId: any, delta: any) {
          try {
            if (delta && Array.isArray(delta.updates)) {
              let anyKept = false;
              for (const u of delta.updates) {
                if (Array.isArray(u.values)) {
                  // 1) Rev911: estas alarmas salen SOLO por la ruta estándar.
                  // Antes (Rev721) se copiaban y salían por las dos, y
                  // Alert Center, KIP u OpenPlotter veían dos alarmas por
                  // una (docs/auditoria_alarma_doble_ruta_2026-11-20.md).
                  u.values = u.values.map((v: any) => {
                    const canonical = NOTIF_MIRROR[String(v?.path ?? "")];
                    return canonical ? { ...v, path: canonical } : v;
                  });
                  // 2) Filtro (ya existía Rev703).
                  u.values = u.values.filter((v: any) => {
                    const p = String(v?.path ?? "");
                    if (p.startsWith("notifications.")) return true;
                    return isPathPublishAllowed(p);
                  });
                  if (u.values.length > 0) anyKept = true;
                  // 3) Rev725: contador de rate para /api/sk-paths/stats.
                  // Sumamos values individuales que realmente salen (no
                  // el número de updates), para que la métrica cuadre con
                  // "cuántos deltas/seg publica el plugin".
                  try { _skPathsRateAdd(u.values.length); } catch { /* defensive */ }
                } else {
                  anyKept = true; // update sin values (meta, etc.) → dejarlo
                }
              }
              // Si todos los updates quedaron vacíos, omitir la llamada.
              if (!anyKept) return;
            }
          } catch { /* si algo raro pasa, dejar pasar sin filtrar (fail-open) */ }
          return _origHandle(pluginId, delta);
        };
        (app as any)._ihmHandleMessageWrapped = true;
        app.debug("[SKPATHS] handleMessage wrapped — filter + canonical notif mirror active");
      }
    } catch {
      // ignore
    }

    // Lang already loaded in _refreshCurrentLang() before Telegram startup.

    // --- v1.125: Diagnostic startup log ---
    // Invaluable for headless / Raspberry Pi debugging. Shows effective state, not just config.
    try {
      const manualOverride = Boolean(await ihmCache.get("manualOverride"));
      const manualStationId = (await ihmCache.get("manualStationId")) as any;
      const favoriteStationId = (await ihmCache.get("favoriteStationId")) as any;
      const lastStation = (await ihmCache.get("lastStation")) as any;
      const posValue = app.getSelfPath("navigation.position.value") || null;
      const gpsValid = !!(posValue && typeof posValue === "object" && isPositionValue(posValue));

      let activeStationId = "";
      let activeStationSource = "none";
      if (manualOverride && manualStationId) {
        activeStationId = String(manualStationId);
        activeStationSource = "manual";
      } else if (lastStation?.id) {
        activeStationId = String(lastStation.id);
        activeStationSource = "lastStation";
      } else if (gpsValid) {
        activeStationSource = "gps (pending resolution)";
      } else if (favoriteStationId) {
        activeStationId = String(favoriteStationId);
        activeStationSource = "fallback (favoriteStation)";
      } else {
        activeStationId = DEFAULT_STATION_ID;
        activeStationSource = "fallback (default: Vigo)";
      }

      app.debug(
        `[signalk-mareas-ihm v${PLUGIN_VERSION}] ` +
        `activeStation=${activeStationId || "(none)"} source=${activeStationSource} ` +
        `lastStationId=${lastStation?.id ?? "(none)"} ` +
        `manualOverride=${manualOverride} manualStationId=${manualStationId ?? "(none)"} ` +
        `gpsValid=${gpsValid}`
      );
    } catch {
      // ignore diagnostic errors
    }

    /* Rev749/750 (bug @andmayfi92 + feedback Carlos "detector de data +
       elegir fuente en config"): tres modos de publicación al árbol SK
       controlados por `tidePublishToSk`:
       - "auto" (default): si detectamos otro provider enabled → skip;
         si no hay ninguno → publicamos.
       - "always": publicamos siempre (fuerza el nuestro, sobreescribe).
       - "never": nunca publicamos (visor interno sólo).
       Helpers _detectOtherTideProviders + _shouldRegisterTideProvider
       viven a nivel módulo para que el endpoint /api/tide/providers-detected
       y el POST /plugin-options puedan reutilizarlos sin re-scan. */
    const tidePublishMode = String((props as any)?.tidePublishToSk || "auto");
    const detected = _detectOtherTideProviders();
    const shouldRegister = _shouldRegisterTideProvider(tidePublishMode, detected);
    if (!shouldRegister.register) {
      console.log(`[IHM-TIDES] mode="${tidePublishMode}" reason=${shouldRegister.reason} → NO registramos resource provider (plugin funciona internamente).`);
    } else {
      console.log(`[IHM-TIDES] mode="${tidePublishMode}" reason=${shouldRegister.reason} → registramos resource provider.`);
      // Register the source as a resource provider (comportamiento histórico).
      app.registerResourceProvider({
        type: "tides",
        methods: {
          async listResources(query: Record<string, unknown>): Promise<Record<string, unknown>> {
            // Allow provider to fall back to last known station when position isn't available yet.
            const p = await ensureProvider();
            if (!p) return {} as Record<string, unknown>;
            const result: any = await (p as any)({ position: lastPosition ?? undefined, ...query });
            /* Rev749: si el proveedor no tiene datos útiles para esta
               posición (extremes vacío), devolvemos un objeto con `_note`
               claro para que apps consumidoras puedan detectarlo, en
               lugar de un {extremes:[]} que parece válido. */
            if (result && Array.isArray(result.extremes) && result.extremes.length === 0) {
              return {
                ...result,
                _note: "No tide coverage from mareas-ihm for this position (out of IHM/NEAPS reach). Install signalk-opentide or signalk-tides for global coverage.",
              } as Record<string, unknown>;
            }
            return result as Record<string, unknown>;
          },
          getResource(): never {
            throw new Error("Not implemented");
          },
          setResource(): never {
            throw new Error("Not implemented");
          },
          deleteResource(): never {
            throw new Error("Not implemented");
          },
        }
      });
    }

// ==========================================================================
// v1.2.0: CATENARIA / ANCHORING CALCULATOR (scope-based heuristic)
// Backend is the single source of truth. Frontend collects config + displays results.
// ==========================================================================

type AnchorMode = "basic" | "normal" | "hard";
interface AnchorConfig {
  hBowMeters: number;
  zTxMeters: number;
  scopeBasic: number;
  scopeNormal: number;
  scopeHard: number;
  roundingStep: number;
  // Deploy 2.5: total chain length carried on board. Used to flag a warning
  // when the recommended chain length exceeds what the boat actually has.
  // Typical pleasure-boat range: 30-80m. Default 40m as conservative middle.
  cadenaTotalBordo: number;
  // Deploy 2.5.1: chain method selector.
  //   "traditional" → chain = scope * (depth + bowHeight)
  //   "vicente"     → chain = 15 + 2 * depth (Vicente Vela's pragmatic formula:
  //                   15m fixed absorb snubbing + linear scope. Realistic for
  //                   yacht cruisers with 50-70m chain capacity.)
  chainMethod: "traditional" | "vicente";
}
interface AnchorCalcResult {
  dNow: number; tNow: number; tMax: number; tMin: number;
  hBow: number; zTx: number; hMax: number; hMin: number; hNow: number;
  mode: AnchorMode; scope: number; chainL: number; swingRadiusNow: number; swingRadiusMax: number;
  radiusBowNow: number; radiusBowMax: number;
  loa?: number; swingRadiusMaxStern?: number; swingDiameter?: number;
  depthSource: "sk" | "manual";
  nowMs: number; endMs: number; partial: boolean; validUntilMs: number;
  warnings: string[];
}

const ANCHOR_DEFAULTS: AnchorConfig = {
  hBowMeters: 0, zTxMeters: 0,
  // Deploy 2.5: roundingStep 1 (was 5) for realistic increments. scopeNormal 4
  // (was 5) — less alarmist for cruisers. The "hard" 8:1 stays for storm mode.
  scopeBasic: 3.5, scopeNormal: 4.0, scopeHard: 8.0, roundingStep: 1,
  cadenaTotalBordo: 40,
  chainMethod: "traditional",
};

let lastAnchorCalc: AnchorCalcResult | null = null;
let anchorAutoPublish = false;
// Deploy 2.5: in-memory cache of saved anchor config so synchronous helpers
// (e.g. _computeApproachData) can read it without an async cache lookup each
// tick. Loaded at startup, refreshed on POST /api/anchor/config.
let _currentAnchorConfig: AnchorConfig = { ...ANCHOR_DEFAULTS };
// Deploy 3a: in-memory mirror of groundingRisk + alarm config so the SSE
// state can include `groundingActive` without async reads. Updated wherever
// these values are written to ihmCache.
let _currentGroundingRisk: { risk: boolean; [k: string]: any } | null = null;
let _currentAlarmaEnabled = false;
// Rev203 (B-01 root cause fix): module-scope mirror of anchorWatch.audioEnabled
// for functions defined outside the start() closure (e.g.
// evaluateAndPublishGroundingRisk) so they can filter "sound" out of SK
// notification deltas when the user has muted globally.
let _currentAudioEnabled = true;
(async () => {
  try {
    const saved = (await ihmCache.get("anchorConfig")) as Partial<AnchorConfig> | undefined;
    if (saved) _currentAnchorConfig = { ...ANCHOR_DEFAULTS, ...saved };
    // NB: no auto-migration of old default scopeNormal=5 → 4. We don't want to
    // overwrite explicit user choices. New installs get 4 (from ANCHOR_DEFAULTS);
    // existing users with 5 saved must change it manually in Calc. Fondeo if they
    // want the new default.
    // Deploy 3a: load grounding state + alarm enabled flag for in-memory mirror.
    // Rev478 (C-16): migración del cache. Snapshots antiguos `{risk: boolean}`
    // (pre-Rev469) deben normalizarse al shape actual o quedan inconsistentes y
    // tiran exceptions cuando _buildGroundingFSM intenta leer campos nuevos.
    const gr = (await ihmCache.get("groundingRisk")) as any;
    if (gr && typeof gr === "object") {
      // Empieza por TODO el snapshot original (campos extra preservados) y
      // SOBREESCRIBE solo los campos que el nuevo contrato exige validar.
      const migrated: any = {
        ...gr,
        risk: gr.risk === true,
        physicalRisk: typeof gr.physicalRisk === "boolean" ? gr.physicalRisk : null,
        depthNow: typeof gr.depthNow === "number" && isFinite(gr.depthNow) ? gr.depthNow : null,
        expectedMinDepth: typeof gr.expectedMinDepth === "number" && isFinite(gr.expectedMinDepth) ? gr.expectedMinDepth : null,
        effectiveDraft: typeof gr.effectiveDraft === "number" && isFinite(gr.effectiveDraft) ? gr.effectiveDraft : null,
        remainingDrop: typeof gr.remainingDrop === "number" && isFinite(gr.remainingDrop) ? gr.remainingDrop : null,
        depthAtAlertTime: typeof gr.depthAtAlertTime === "number" && isFinite(gr.depthAtAlertTime) ? gr.depthAtAlertTime : null,
        enabled: gr.enabled === true,
        notifyRisk: gr.notifyRisk === true,
        operationalMode: typeof gr.operationalMode === "string" ? gr.operationalMode : null,
        nextLowTimeIso: typeof gr.nextLowTimeIso === "string" ? gr.nextLowTimeIso : null,
        depthQuality: gr.depthQuality && typeof gr.depthQuality === "object" ? gr.depthQuality : null,
        _schemaVersion: typeof gr._schemaVersion === "number" ? gr._schemaVersion : 1,
      };
      _currentGroundingRisk = migrated;
      // Si subimos schema, persistir versión actualizada para que el próximo
      // boot no repita la migración (idempotente pero ruidosa en logs).
      if (migrated._schemaVersion < SSE_SCHEMA_VERSION) {
        migrated._schemaVersion = SSE_SCHEMA_VERSION;
        try { await ihmCache.set("groundingRisk", migrated); } catch { /* fail-safe */ }
      }
    }
    const al = (await ihmCache.get("alarmaConfig")) as any;
    if (al) _currentAlarmaEnabled = al.enabled === true;
    // Rev475 paso 8 (C-02): restaurar safety latch persistido tras restart.
    // Si la sesión anterior dejó latch activo, mantenerlo hasta confirmar safe.
    try { await restoreSafetyLatchOnBoot(); } catch { /* nada — sigue desactivado */ }
  } catch { /* ignore */ }
})();

function getScopeForMode(cfg: AnchorConfig, mode: AnchorMode): number {
  return mode === "basic" ? cfg.scopeBasic : mode === "hard" ? cfg.scopeHard : cfg.scopeNormal;
}

function computeAnchoring(
  cfg: AnchorConfig, mode: AnchorMode, durationHours: number,
  depthSk: number | null, depthManual: number | null,
  tideNow: number | null,
  nextHighH: number | null, nextHighTimeMs: number | null,
  nextLowH: number | null, nextLowTimeMs: number | null,
  loaOverall: number | null,
  nowMs: number
): AnchorCalcResult {
  const warnings: string[] = [];
  const endMs = nowMs + durationHours * 3_600_000;
  const hBow = cfg.hBowMeters;
  const zTx = cfg.zTxMeters;

  let dNow: number | null = null;
  let depthSource: "sk" | "manual" = "sk";
  if (typeof depthSk === "number" && Number.isFinite(depthSk) && depthSk > 0) {
    dNow = depthSk;
  } else if (typeof depthManual === "number" && Number.isFinite(depthManual) && depthManual > 0) {
    dNow = depthManual; depthSource = "manual";
  } else { warnings.push("Falta profundidad (sonda o manual)."); }

  if (!(hBow > 0)) warnings.push("Falta altura de roldana (Hbow).");

  const candidates: { label: string; h: number }[] = [];
  if (typeof tideNow === "number" && Number.isFinite(tideNow)) {
    candidates.push({ label: "now", h: tideNow });
  } else { warnings.push("Falta marea actual (heightNow)."); }

  if (typeof nextHighH === "number" && Number.isFinite(nextHighH) &&
      typeof nextHighTimeMs === "number" && nextHighTimeMs <= endMs) {
    candidates.push({ label: "nextHigh", h: nextHighH });
  }
  if (typeof nextLowH === "number" && Number.isFinite(nextLowH) &&
      typeof nextLowTimeMs === "number" && nextLowTimeMs <= endMs) {
    candidates.push({ label: "nextLow", h: nextLowH });
  }

  const tNow = tideNow ?? NaN;
  let tMax = tNow, tMin = tNow;
  for (const c of candidates) { if (c.h > tMax) tMax = c.h; if (c.h < tMin) tMin = c.h; }

  const partial = durationHours > 12 && candidates.length < 3;
  if (partial) warnings.push("Horizonte largo: estimación parcial (faltan extremos de marea).");

  if (dNow == null || !Number.isFinite(tNow) || !(hBow > 0)) {
    return {
      dNow: dNow ?? NaN, tNow, tMax, tMin, hBow, zTx,
      hMax: NaN, hMin: NaN, hNow: NaN, mode, scope: getScopeForMode(cfg, mode),
      chainL: NaN, swingRadiusNow: NaN, swingRadiusMax: NaN,
      radiusBowNow: NaN, radiusBowMax: NaN,
      loa: loaOverall ?? undefined, depthSource,
      nowMs, endMs, partial, validUntilMs: endMs, warnings,
    };
  }

  const hMax = Math.max(0, (dNow + zTx + (tMax - tNow)) + hBow);
  const hMin = Math.max(0, (dNow + zTx + (tMin - tNow)) + hBow);
  const hNow = Math.max(0, (dNow + zTx) + hBow);

  const scope = getScopeForMode(cfg, mode);
  // Deploy 2.5.1: dual chain method.
  //   "vicente" → chain = 15 + 2 × depth_at_pleamar (depth without bow correction)
  //   "traditional" → scope × hMax (with bow + transducer corrections)
  let L: number;
  if (cfg.chainMethod === "vicente") {
    // Use dNow + (tMax - tNow) as depth_at_pleamar; ignore bowHeight per Vicente.
    const depthAtPleamar = Math.max(0, dNow + (tMax - tNow));
    L = 15 + 2 * depthAtPleamar;
  } else {
    L = scope * hMax;
  }
  const step = cfg.roundingStep > 0 ? cfg.roundingStep : 1;
  L = Math.ceil(L / step) * step;

  const insideMax = (L * L) - (hMin * hMin);
  const rBowMax = insideMax > 0 ? Math.sqrt(insideMax) : 0;
  const insideNow = (L * L) - (hNow * hNow);
  const rBowNow = insideNow > 0 ? Math.sqrt(insideNow) : 0;
  if (L < hMin) warnings.push("Cadena insuficiente: L < Hmin.");

  const loa = (typeof loaOverall === "number" && loaOverall > 0) ? loaOverall : undefined;
  const loaVal = loa ?? 0;
  return {
    dNow, tNow, tMax, tMin, hBow, zTx, hMax, hMin, hNow,
    mode, scope, chainL: L,
    // R_total = R_bow + LOA (contract v2: R_vessel = LOA)
    swingRadiusNow: Math.round((rBowNow + loaVal) * 100) / 100,
    swingRadiusMax: Math.round((rBowMax + loaVal) * 100) / 100,
    // R_bow only (geometric limit of bow from anchor vertical)
    radiusBowNow: Math.round(rBowNow * 100) / 100,
    radiusBowMax: Math.round(rBowMax * 100) / 100,
    loa,
    swingRadiusMaxStern: loa ? Math.round((rBowMax + loa) * 100) / 100 : undefined,
    swingDiameter: loa ? Math.round(2 * (rBowMax + loa) * 100) / 100 : undefined,
    depthSource, nowMs, endMs, partial, validUntilMs: endMs, warnings,
  };
}

function publishAnchoringDeltas(r: AnchorCalcResult) {
  try {
    const modeLabel = r.mode === "hard" ? "Seguro/Safe" : r.mode === "normal" ? "Normal" : "Provisional";
    const durationH = Math.round((r.endMs - r.nowMs) / 3_600_000);
    const scopeResume = `Hasta ${durationH}H, Ratio ${modeLabel} (${r.scope}:1), ${r.chainL}m cadena`;
    const values = [
      { path: "environment.anchor.mareasIhm.chain" as Path, value: `${r.chainL} m` },
      { path: "environment.anchor.mareasIhm.swingRadiusNow" as Path, value: `${r.swingRadiusNow} m` },
      { path: "environment.anchor.mareasIhm.swingRadiusMax" as Path, value: `${r.swingRadiusMax} m` },
      { path: "environment.anchor.mareasIhm.anchor.ScopeResume" as Path, value: scopeResume },
      { path: "environment.anchor.ScopeUsed" as Path, value: r.scope },
    ];
    for (const v of values) registerPublishedPath(v.path);
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: values as any }],
    };
    app.handleMessage(plugin.id, delta);
  } catch { /* never break */ }
}

// Optional HTTP endpoint for the webapp (avoids relying on /resources/tides availability).
// Returns a TideForecast-like payload: { station, extremes, coef }.
try {
  const expressApp = _routesForThisStart(app as any); // Rev904
  if (typeof expressApp.get === "function") {
    // Reuse ihmCache defined above (scoped in start)

    // Cache key must match the provider writer (src/sources/ihm.ts): month_v2_<stationId>_<YYYY-MM>
    const monthKey = (stationId: string, year: number, month: number) =>
      `month_v2_${stationId}_${year}-${String(month).padStart(2, "0")}`;

    // Rev150: serve voice OGGs to the browser. Antes mapafondeo.html usaba
    // window.speechSynthesis (TTS de Windows/Mac) → voz robótica. Ahora el
    // frontend hace fetch al mismo OGG que reproduce la Pi → voz consistente.
    expressApp.get("/signalk-mareas-ihm/sounds/:file", (req: any, res: any) => {
      const fname = String(req.params.file ?? "");
      // Safety: solo permitir <slug>.<ogg|wav|mp3>, sin path traversal.
      if (!/^[A-Za-z0-9_-]+\.(ogg|wav|mp3)$/.test(fname)) {
        res.status(400).json({ error: "invalid filename" });
        return;
      }
      const file = path.join(__dirname, "sounds", fname);
      if (!fs.existsSync(file)) {
        res.status(404).json({ error: "not found" });
        return;
      }
      // Rev156: cache MUY largo (1 día) + immutable. Importante para 4G/Tailscale:
      // el browser solo descarga el OGG una vez por sesión (~30-50 KB cada uno).
      // Al actualizar nombres de archivo se cambia el bundle, no estos.
      res.set("Cache-Control", "public, max-age=86400, immutable");
      res.sendFile(file);
    });

    expressApp.get("/signalk-mareas-ihm/api/extremes", async (_req: any, res: any) => {
      try {
        const manualOverride = Boolean(await ihmCache.get("manualOverride"));
        const manualStationId = (await ihmCache.get("manualStationId")) as any;
        const favoriteStationId = (await ihmCache.get("favoriteStationId")) as any;
        const lastStation = (await ihmCache.get("lastStation")) as any;

        const cachedStations = (await ihmCache.get("stationsList")) as any;
        const stationsArr = Array.isArray(cachedStations?.stations)
          ? cachedStations.stations
          : Array.isArray(cachedStations)
            ? cachedStations
            : [];
        // TypeScript: ensure station metadata is treated as dynamic data coming from IHM.
        // Without an explicit Map value type, TS can infer `{}` and reject optional chaining access.
        const byId: Map<string, any> = new Map(
          stationsArr.map((s: any) => [String(s.id), s] as [string, any])
        );

        // Rev150: si el favoriteStationId es sintético (openmeteo, sin-marea,
        // mediterraneo) gana sobre lastStation. Antes lastStation podía ser
        // una IHM antigua que pisara el favorito sintético del usuario.
        // Rev680: `isVirtualStationId` incluye synthetic + openmeteo-global +
        // neaps-global + sktides-plugin. Antes se olvidaba neaps/sktides.
        const favIsSynthetic = isVirtualStationId(favoriteStationId);
        // Rev683 (feedback Carlos debug: pref=neaps, activeStationId=29):
        // considerar tideEnginePreference. Si el user forzó una fuente en
        // el wizard (sin manual/favorite), gana sobre el fallback IHM.
        const enginePref683 = String((await ihmCache.get("tideEnginePreference")) ?? "auto");
        const prefVirtualId683 =
            enginePref683 === "neaps"     ? "neaps-global"
          : enginePref683 === "sktides"   ? "sktides-plugin"
          : enginePref683 === "openmeteo" ? "openmeteo-global"
          : "";
        const desiredId =
          manualOverride && manualStationId
            ? String(manualStationId)
            : favIsSynthetic
              ? String(favoriteStationId)
              : prefVirtualId683
                ? prefVirtualId683
                : lastStation?.id
                  ? String(lastStation.id)
                  : favoriteStationId
                    ? String(favoriteStationId)
                    : DEFAULT_STATION_ID; // v1.1.0: fallback to Vigo on first boot

        const stMeta: any = desiredId ? byId.get(desiredId) : undefined;
        const effectiveStation = desiredId
          ? { id: desiredId, name: String(stMeta?.name ?? stMeta?.puerto ?? lastStation?.name ?? "Mareas") }
          : null;

        if (!effectiveStation?.id) {
          res.status(404).json({ error: "No station selected yet" });
          return;
        }

        // Rev149: estaciones sintéticas (openmeteo-global, sin-marea,
        // mediterraneo) NO escriben en el cache month_v2_<id>_<YYYY-MM>.
        // El provider las atiende devolviendo extremes directamente. Aquí
        // servimos esos extremes desde lastForecast — si el provider ya
        // corrió al menos una vez con la estación seleccionada.
        const sidEarly = String(effectiveStation.id);
        // Rev681 (feedback Carlos "NEAPS en TidesView da sin datos"): las
        // fuentes con estación variable devuelven id con prefijo (neaps/<x>,
        // sktides/<x>). El match estricto contra `sidEarly` (neaps-global,
        // sktides-plugin) fallaba y caíamos al fallback vacío. Ahora
        // comparamos por familia: si el selector pide una fuente virtual y
        // el forecast pertenece a esa fuente, coinciden.
        const virtualMatches = (sel: string, fcId: string): boolean => {
          if (!fcId) return false;
          if (sel === fcId) return true;
          if (sel === "neaps-global"   && fcId.startsWith("neaps/"))   return true;
          if (sel === "sktides-plugin" && fcId.startsWith("sktides/")) return true;
          return false;
        };
        if (isVirtualStationId(sidEarly)) {
          if (lastForecast && Array.isArray(lastForecast.extremes) && virtualMatches(sidEarly, String(lastForecast.station?.id ?? ""))) {
            const tNowSyn = Date.now();
            const windowMsSyn = 48 * 3600 * 1000;
            const synWindow = lastForecast.extremes
              .map((e: any) => ({ time: String(e.time), value: Number(e.value), type: e.type }))
              .filter((e: any) => e.time && Number.isFinite(e.value) && Math.abs(new Date(e.time).getTime() - tNowSyn) <= windowMsSyn)
              .sort((a: any, b: any) => new Date(a.time).getTime() - new Date(b.time).getTime());
            const synFinal = synWindow.length ? synWindow.slice(0, 100) : lastForecast.extremes.slice(0, 100);
            // Sintéticas / Open-Meteo: tiempos ya en ISO con offset; los pasamos tal cual.
            res.json({
              station: { id: sidEarly, name: String(lastForecast.station?.name ?? effectiveStation.name) },
              extremes: synFinal,
              coef: undefined,
            });
            return;
          }
          // Aún no corrió updateForecast() con la nueva estación. Forzamos
          // un refresh inmediato; el frontend reintentará en pocos segundos.
          try {
            const p = await ensureProvider();
            if (typeof p === "function") {
              lastForecast = await (p as any)({ position: lastPosition ?? undefined });
            }
          } catch (e: any) {
            app.debug?.(`[/api/extremes] synthetic refresh failed: ${e?.message ?? e}`);
          }
          if (lastForecast && Array.isArray(lastForecast.extremes) && virtualMatches(sidEarly, String(lastForecast.station?.id ?? ""))) {
            res.json({
              station: { id: sidEarly, name: String(lastForecast.station?.name ?? effectiveStation.name) },
              extremes: lastForecast.extremes.slice(0, 100),
              coef: undefined,
            });
            return;
          }
          res.json({ station: { id: sidEarly, name: effectiveStation.name }, extremes: [], coef: undefined });
          return;
        }

        const now = new Date();
        const y = now.getUTCFullYear();
        const m = now.getUTCMonth() + 1; // 1-12
        const next = new Date(Date.UTC(y, m, 1));
        const y2 = next.getUTCFullYear();
        const m2 = next.getUTCMonth() + 1;

        const sid = String(effectiveStation.id);
        const keys = [monthKey(sid, y, m), monthKey(sid, y2, m2)];
        const months = (await Promise.all(keys.map((k) => ihmCache.get(k)))) as any[];

        const extremes = months
          .flatMap((cm) => (cm && Array.isArray(cm.extremes) ? cm.extremes : []))
          .map((e: any) => ({ time: String(e.time), value: Number(e.value), type: e.type }))
          .filter((e: any) => e.time && Number.isFinite(e.value))
          .sort((a: any, b: any) => new Date(a.time).getTime() - new Date(b.time).getTime());

        // Determinar timezone de la estación para convertir a hora local
        // Nota: stationTimezone() es determinista por stationId para Canarias.
        const stMeta2: any = desiredId ? byId.get(desiredId) : undefined;
        const stTz = stationTimezone(
          {
            id: desiredId,
            name: String(stMeta2?.name ?? stMeta2?.puerto ?? ""),
            lat: Number(stMeta2?.lat ?? stMeta2?.latitude),
            lon: Number(stMeta2?.lon ?? stMeta2?.longitude),
            tz: stMeta2?.tz,
          } as any
        );
        const toLocalApi = (isoUtc: string) => moment.utc(isoUtc).tz(stTz).format("YYYY-MM-DDTHH:mm:ssZ");

        // Keep a window around 'now' to avoid huge payloads
        const tNow = now.getTime();
        const windowMs = 48 * 3600 * 1000;
        const windowed = extremes.filter((e: any) => {
          const t = new Date(e.time).getTime();
          return Math.abs(t - tNow) <= windowMs;
        });

        // If windowing filters everything (e.g. clock issues), fallback to first 100
        const finalExtremes = windowed.length ? windowed.slice(0, 100) : extremes.slice(0, 100);
        // Convertir tiempos a hora local de la estación
        const localExtremes = finalExtremes.map((e: any) => ({ ...e, time: toLocalApi(e.time) }));

        res.json({
          station: { id: String(effectiveStation.id), name: String(effectiveStation.name ?? "Mareas") },
          extremes: localExtremes,
          coef: ihmCoefNow(new Date(), stTz),
        });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // Stations list for the webapp selector
    // Rev150: build identity endpoint para que el frontend detecte un deploy
    // nuevo y se auto-recargue sin Ctrl+F5 manual. El backend reinicia con
    // .\deploy.ps1 -Restart → al volver el plugin sirve un buildTag distinto
    // → frontend ve el cambio y hace location.reload().
    expressApp.get("/signalk-mareas-ihm/api/build-info", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      res.json({
        version: PLUGIN_VERSION,
        revision: PLUGIN_REVISION,
        buildTag: BUILD_TAG,
        timestamp: _buildInfo?.timestamp ?? null,
        gitHash: _buildInfo?.gitHash ?? null,
        gitDirty: _buildInfo?.gitDirty ?? false,
        builtAt: _buildInfo?.builtAt ?? null,
      });
    });

    // Rev657 (Sprint J-1): cache del flag wizardCompleted para el state SSE
    // (evita await ihmCache.get en cada tick del state loop).
    let _wizardCompletedCache = false;
    try { _wizardCompletedCache = !!((await ihmCache.get("wizardState")) as any)?.completed; } catch { /* ignore */ }

    // Rev657 (Sprint J-1): motor del wizard de onboarding.
    //
    // Estado persistido en ihmCache:
    //   wizardState: {
    //     completed: boolean,
    //     currentStepId: string | null,
    //     stepsCompleted: string[],   // ids de steps ya OK/skipped
    //     data: Record<string, any>,  // datos capturados por step (idioma, etc)
    //     startedAtIso: string | null,
    //     completedAtIso: string | null,
    //   }
    //
    // Orden canónico de steps: language → locale → imu → tides → mbtiles →
    // master → schema → done. Cada Rev del Sprint J añade su step; el motor
    // aquí solo maneja el flujo.
    // Rev660 (feedback Carlos "piensa bien todos los steps"): plan ampliado.
    // Eliminado "locale" — no es causa raíz confirmada del bug IMU.
    // Añadidos: units, boat (medidas), systemCheck (espeak/noto/versiones/
    // set-system-time), sensorCheck (IMU/sonda/viento/GPS/presión), summary.
    const WIZARD_STEPS_ORDER = [
      // Rev729 (feedback Carlos "Resumen pasa a ser la HOME, no la última"):
      // summary movido al principio como dashboard/hub. Desde ahí se
      // navega a cualquier step.
      "summary",      // 1.  🏠 Resumen (HOME)
      "language",     // 2.  Idioma
      "units",        // 3.  Sistema de unidades
      "boat",         // 4.  Datos del barco
      "systemCheck",  // 5.  Dependencias del sistema
      "sensorCheck",  // 6.  Sensores conectados
      "imu",          // 7.  IMU y pypilot
      "notifications",// 8.  Alertas al móvil (Telegram)
      "aisFallback",  // 9.  AIS online fallback (aisstream.io) — Rev741
      "tides",        // 10. Mareas + meteo
      "mbtiles",      // 10. Cartas offline
      "customCharts", // 10b. Cartas por Países (WMS/WMTS/XYZ) — Rev824
      "sonda",        // 11. Cálculo de sonda
      "skpaths",      // 12. Publicación paths SignalK
      "master",       // 13. Usuario master
    ];
    async function _getWizardState(): Promise<any> {
      const st = ((await ihmCache.get("wizardState")) as any) || {
        completed: false,
        currentStepId: WIZARD_STEPS_ORDER[0],
        stepsCompleted: [],
        data: {},
        startedAtIso: null,
        completedAtIso: null,
      };
      return st;
    }
    async function _saveWizardState(st: any): Promise<void> {
      await ihmCache.set("wizardState", st);
      _wizardCompletedCache = !!st?.completed;
    }
    // Rev661 (bug fix Carlos "Continuar cierra no avanza"): payload del estado
    // enriquecido con stepsOrder + totalSteps. Los endpoints POST devuelven
    // este payload para que el frontend no pierda esos campos entre calls.
    function _wizardStatePayload(st: any): any {
      return {
        completed: !!st.completed,
        currentStepId: st.currentStepId,
        stepsCompleted: Array.isArray(st.stepsCompleted) ? st.stepsCompleted : [],
        data: st.data ?? {},
        totalSteps: WIZARD_STEPS_ORDER.length,
        stepsOrder: WIZARD_STEPS_ORDER,
        startedAtIso: st.startedAtIso,
        completedAtIso: st.completedAtIso,
      };
    }
    function _nextStepId(currentStepId: string): string | null {
      const idx = WIZARD_STEPS_ORDER.indexOf(currentStepId);
      if (idx < 0 || idx >= WIZARD_STEPS_ORDER.length - 1) return null;
      return WIZARD_STEPS_ORDER[idx + 1];
    }
    function _prevStepId(currentStepId: string): string | null {
      const idx = WIZARD_STEPS_ORDER.indexOf(currentStepId);
      if (idx <= 0) return null;
      return WIZARD_STEPS_ORDER[idx - 1];
    }
    // Rev660 (Sprint J-4): chequeo del sistema — dependencias externas y
    // plugins conflictivos. Cada check tiene status ("ok" | "warn" | "error")
    // + mensaje + acción (comando shell copia-pega). El frontend renderiza
    // como lista con iconos y muestra la acción cuando falla.
    expressApp.get("/signalk-mareas-ihm/api/wizard/system-check", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      // Rev664 (feedback Carlos "en cristiano y luego mínima explicación y
      // nombre técnico"): label en español natural + technical con el
      // nombre técnico como sub-etiqueta. Frontend renderiza label grande,
      // technical pequeño al lado en monospaced.
      const checks: Array<{ id: string; label: string; technical?: string; status: "ok" | "warn" | "error"; message: string; action?: string }> = [];
      const which = async (bin: string): Promise<string | null> => {
        try {
          const out = (await execText(`command -v ${bin} 2>/dev/null`, 1000)).trim();
          return out || null;
        } catch { return null; }
      };
      // 1. espeak
      const espeakPath = (await which("espeak")) || (await which("espeak-ng"));
      checks.push({
        id: "espeak",
        label: "Voz para alarmas",
        technical: "espeak",
        status: espeakPath ? "ok" : "error",
        message: espeakPath ? `Instalado en ${espeakPath}` : "No instalado — las alarmas de voz no sonarán.",
        action: espeakPath ? undefined : "sudo apt install -y espeak",
      });
      // 2. fonts-noto-color-emoji
      let hasNoto = false;
      try {
        const out = (await execText("fc-list 2>/dev/null | grep -i 'noto color emoji'", 2000)).trim();
        hasNoto = out.length > 0;
      } catch { /* ignore */ }
      checks.push({
        id: "noto-emoji",
        label: "Fuente de iconos (emoji en color)",
        technical: "fonts-noto-color-emoji",
        status: hasNoto ? "ok" : "warn",
        message: hasNoto ? "Instalada" : "No instalada — los iconos de los botones pueden salir como cuadrados en Chromium.",
        action: hasNoto ? undefined : "sudo apt install -y fonts-noto-color-emoji && fc-cache -fv",
      });
      // 3. Node version >= 20
      const nodeMajor = Number(process.version.replace(/^v/, "").split(".")[0]);
      checks.push({
        id: "node-version",
        label: "Versión de Node.js (≥ 20)",
        technical: "node",
        status: nodeMajor >= 20 ? "ok" : "error",
        message: `Versión actual: ${process.version}. ${nodeMajor >= 20 ? "OK" : "Necesitas actualizar."}`,
        action: nodeMajor >= 20 ? undefined : "Actualiza Node.js con nvm o desde el repo de Debian testing.",
      });
      // 4. SignalK Server version >= 2.0
      let skVersion: string | null = null;
      try {
        const skPkg = esmRequire("signalk-server/package.json") as any;
        skVersion = skPkg?.version ?? null;
      } catch { /* ignore */ }
      const skMajor = skVersion ? Number(skVersion.split(".")[0]) : null;
      checks.push({
        id: "sk-version",
        label: "Versión de SignalK Server (≥ 2.0)",
        technical: "signalk-server",
        status: (skMajor != null && skMajor >= 2) ? "ok" : "error",
        message: skVersion ? `Versión actual: ${skVersion}` : "Versión desconocida",
        action: (skMajor != null && skMajor >= 2) ? undefined : "Actualiza OpenPlotter a V4 (trae SK 2.x).",
      });
      // Rev663/Rev664 (feedback Carlos "signalk-derived-data me dice que no
      // lo tengo instalado pero sí"): mi detección solo miraba el path
      // exacto plugin-config-data/signalk-derived-data.json. Ahora escaneo
      // el directorio en busca de cualquier json que contenga "derived" en
      // el nombre, y compruebo también la carpeta node_modules del scan de
      // plugins instalados como fallback.
      let derivedActive: boolean | null = null;
      let derivedInstalled = false;
      try {
        const fsX = await import("fs");
        const pathX = await import("path");
        const homedirX = (await import("os")).homedir();
        const pcdCandidates = [
          pathX.join(homedirX, ".signalk", "plugin-config-data"),
          "/home/pi/.signalk/plugin-config-data",
        ];
        for (const dir of pcdCandidates) {
          if (!fsX.existsSync(dir)) continue;
          try {
            const files = fsX.readdirSync(dir);
            for (const f of files) {
              if (/derived[-_]data/i.test(f) && f.endsWith(".json")) {
                try {
                  const cfg = JSON.parse(fsX.readFileSync(pathX.join(dir, f), "utf8"));
                  derivedActive = typeof cfg?.enabled === "boolean" ? cfg.enabled : true;
                } catch { derivedActive = true; }
                break;
              }
            }
          } catch { /* ignore */ }
          if (derivedActive !== null) break;
        }
        // También comprobar node_modules por si está instalado pero nunca
        // se ha configurado (no genera archivo en plugin-config-data).
        const nmCandidates = [
          pathX.join(homedirX, ".signalk", "node_modules", "signalk-derived-data"),
          "/home/pi/.signalk/node_modules/signalk-derived-data",
        ];
        for (const p of nmCandidates) {
          if (fsX.existsSync(p)) { derivedInstalled = true; break; }
        }
      } catch { /* ignore */ }
      // Estado: si activo → ok. Si instalado pero desactivado → warn con
      // acción "activa". Si no instalado → warn con acción "instalar".
      const derivedStatus: "ok" | "warn" = derivedActive === true ? "ok" : "warn";
      const derivedMessage = derivedActive === true
        ? "Activo — proporciona viento real, VMG y otros datos derivados."
        : derivedInstalled
          ? "Instalado pero desactivado. Actívalo en el Plugin Config de SK."
          : "No instalado. Faltarán datos derivados como viento real o VMG.";
      const derivedAction = derivedActive === true
        ? undefined
        : derivedInstalled
          ? "SK → Server → Plugin Config → 'signalk-derived-data' → activar → guardar → reiniciar SK."
          : "Instálalo desde el AppStore de SK: busca 'signalk-derived-data'.";
      checks.push({
        id: "derived-data",
        label: "Datos derivados (viento real, VMG…)",
        technical: "signalk-derived-data",
        status: derivedStatus,
        message: derivedMessage,
        action: derivedAction,
      } as any);

      // 5. @signalk/set-system-time DEBE estar desactivado
      checks.push({
        id: "set-system-time",
        label: "Plugin de sincronización horaria desactivado",
        technical: "@signalk/set-system-time",
        status: _setSystemTimePluginActive ? "error" : "ok",
        message: _setSystemTimePluginActive
          ? "ACTIVO — corrompe el IMU cada 60 s (olas fantasma, saltos de actitud)."
          : "Desactivado — correcto.",
        action: _setSystemTimePluginActive ? "SK → Server → Plugin Config → 'Set System Time' → OFF → guardar → reiniciar SK" : undefined,
      });
      // Rev666 (feedback Carlos "actualizar ahora dice OK pero el status sigue
      // antiguo"): el check leía `ihmCache.get("stationsList").fetchedAt` que
      // NUNCA se persistía en disco (key legacy que no escribimos). Ahora lee
      // `_tideFetchState.lastAttemptMs` que SÍ se actualiza en cada
      // `_doTideFetch()` (incluido el force-refresh manual). Umbrales:
      // <24h ok, 24-72h warn, >72h/failed error.
      try {
        const lastMs = _tideFetchState.lastAttemptMs || 0;
        const status = _tideFetchState.status;
        let ageStr = "unknown";
        let tideStatus: "ok" | "warn" | "error" = "warn";
        if (lastMs > 0) {
          const ageMs = Date.now() - lastMs;
          const ageH = ageMs / 3_600_000;
          if (status === "failed") tideStatus = "error";
          else if (ageH < 24 && status === "ok") tideStatus = "ok";
          else if (ageH < 72) tideStatus = "warn";
          else tideStatus = "error";
          if (ageH < 1) ageStr = `hace ${Math.round(ageMs / 60000)} min`;
          else if (ageH < 48) ageStr = `hace ${Math.round(ageH)} h`;
          else ageStr = `hace ${Math.round(ageH / 24)} días`;
        } else {
          tideStatus = status === "failed" ? "error" : "warn";
        }
        const src = _tideFetchState.source || "desconocida";
        const errMsg = _tideFetchState.lastError ? ` — ${_tideFetchState.lastError}` : "";
        checks.push({
          id: "tide-cache",
          label: "Actualización de datos de marea",
          technical: "tide cache",
          status: tideStatus,
          message: lastMs > 0
            ? `Fuente: ${src} · última descarga ${ageStr}${errMsg}`
            : "Sin descarga de marea todavía. Se descargará en el primer intento.",
          action: tideStatus === "error"
            ? "Pulsa 'Actualizar ahora', o revisa la conexión a Internet."
            : undefined,
        });
      } catch { /* ignore */ }

      // Rev663 (feedback Carlos "ni del tamaño de datos en cache (mapas) o
      // de la carpeta Mbtiles"): tamaño del cache del plugin y del dir
      // mbtiles configurado. `du -sh` cuenta bytes en disco. Umbrales:
      // ok <200MB, warn 200-1000MB, error >1GB.
      const dirSize = async (dir: string): Promise<{ bytes: number | null; human: string | null }> => {
        try {
          const out = (await execText(`du -sb "${dir}" 2>/dev/null`, 5000)).trim();
          const m = out.match(/^(\d+)/);
          if (!m) return { bytes: null, human: null };
          const bytes = Number(m[1]);
          let human: string;
          if (bytes > 1024 * 1024 * 1024) human = `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
          else if (bytes > 1024 * 1024) human = `${Math.round(bytes / 1024 / 1024)} MB`;
          else if (bytes > 1024) human = `${Math.round(bytes / 1024)} KB`;
          else human = `${bytes} B`;
          return { bytes, human };
        } catch { return { bytes: null, human: null }; }
      };
      try {
        const pluginCacheDir = (await import("path")).join(app.getDataDirPath(), "ihm");
        const sizeInfo = await dirSize(pluginCacheDir);
        if (sizeInfo.bytes != null) {
          const mb = sizeInfo.bytes / 1024 / 1024;
          checks.push({
            id: "plugin-cache-size",
            label: "Espacio usado por el plugin",
            technical: "plugin data dir",
            status: mb < 200 ? "ok" : mb < 1024 ? "warn" : "error",
            message: `${sizeInfo.human} en ${pluginCacheDir}`,
            action: mb >= 1024 ? `Considera limpiarlo: rm -rf ${pluginCacheDir}/* (pierde la cache; se volverá a descargar)` : undefined,
          });
        }
      } catch { /* ignore */ }
      try {
        const mbDir = ((await ihmCache.get("mbtilesDir")) as string) || "/home/pi/charts";
        const fsX = await import("fs");
        if (fsX.existsSync(mbDir)) {
          const sizeInfo = await dirSize(mbDir);
          if (sizeInfo.bytes != null) {
            const mb = sizeInfo.bytes / 1024 / 1024;
            checks.push({
              id: "mbtiles-size",
              label: "Espacio usado por cartas offline",
              technical: "mbtiles folder",
              status: "ok",
              message: `${sizeInfo.human} en ${mbDir}`,
              action: mb > 10240 ? `Muy grande (${sizeInfo.human}). Si tu tarjeta SD es pequeña, considera moverlo a un USB externo.` : undefined,
            });
          }
        } else {
          checks.push({
            id: "mbtiles-size",
            label: "Carpeta de cartas offline",
            technical: "mbtiles folder",
            status: "warn",
            message: `No encontrada: ${mbDir}`,
            action: `Crea la carpeta o configúrala en el Plugin Config de SK → mbtilesDir.`,
          });
        }
      } catch { /* ignore */ }

      // Rev665 (feedback Carlos "Si no estuviera el Altavoz USB lo marcas
      // en rojo y explicas por qué es necesario"): check dedicado — para
      // redundancia y garantía de que las alarmas suenen siempre, se
      // recomienda un altavoz USB además del HDMI/jack. Si no hay ningún
      // USB audio detectado, error rojo con explicación.
      try {
        let alsaRaw = "";
        try { alsaRaw = await execText("aplay -l 2>/dev/null", 2000); } catch { /* ignore */ }
        const usbSpeakerFound = /card\s+\d+:\s*[^\n]*(usb|jieli|cmedia)/i.test(alsaRaw);
        checks.push({
          id: "usb-speaker",
          label: "Altavoz USB para alarmas",
          technical: "USB audio card",
          status: usbSpeakerFound ? "ok" : "error",
          message: usbSpeakerFound
            ? "Detectado — las alarmas de voz tienen salida dedicada."
            : "No hay altavoz USB. Se recomienda uno dedicado para que las alarmas suenen SIEMPRE aunque el HDMI/monitor se apague o el jack esté ocupado. Es la salvaguarda crítica para vigilancia de fondeo, AIS y varada.",
          action: usbSpeakerFound ? undefined : "Conecta un altavoz USB (~15 €) y confígúralo en el panel Alarmas → Volumen + salida. Los altavoces USB baratos con chip Jieli funcionan bien.",
        });
      } catch { /* ignore */ }

      // Rev663 (feedback Carlos "o el acceso a internet"): ping HTTPS a los
      // servicios que usa el plugin. Reusamos el mismo mecanismo del
      // diagnóstico integral. Timeout corto (2s) para no colgar el step.
      try {
        const https = await import("https");
        const pingHost = (host: string): Promise<{ ok: boolean; ms: number | null }> => {
          const t0 = Date.now();
          return new Promise((resolve) => {
            const req = https.request(
              { host, port: 443, path: "/", method: "GET", timeout: 2000 },
              (r: any) => { resolve({ ok: true, ms: Date.now() - t0 }); r.destroy(); }
            );
            req.on("error", () => resolve({ ok: false, ms: null }));
            req.on("timeout", () => { req.destroy(); resolve({ ok: false, ms: null }); });
            req.end();
          });
        };
        const [ihmR, omR] = await Promise.all([
          pingHost("ideihm.covam.es"),
          pingHost("api.open-meteo.com"),
        ]);
        const bothOk = ihmR.ok && omR.ok;
        const anyOk  = ihmR.ok || omR.ok;
        checks.push({
          id: "internet",
          label: "Acceso a Internet (IHM y Open-Meteo)",
          technical: "https ping",
          status: bothOk ? "ok" : anyOk ? "warn" : "error",
          message: bothOk
            ? `IHM ${ihmR.ms} ms · Open-Meteo ${omR.ms} ms`
            : anyOk
              ? `Parcial: IHM ${ihmR.ok?ihmR.ms+' ms':'FALLO'} · Open-Meteo ${omR.ok?omR.ms+' ms':'FALLO'}`
              : "Sin conexión a IHM ni a Open-Meteo. La marea y la meteo no se podrán refrescar.",
          action: !anyOk ? "Revisa tu WiFi / 4G / Tailscale del barco." : undefined,
        });
      } catch { /* ignore */ }

      // 6. RAM libre > 500 MB
      try {
        const os = await import("os");
        const freeMB = Math.round(os.freemem() / 1024 / 1024);
        checks.push({
          id: "free-ram",
          label: "Memoria RAM libre del sistema",
          technical: "free memory",
          status: freeMB > 500 ? "ok" : "warn",
          message: `${freeMB} MB libres`,
          action: freeMB > 500 ? undefined : "Considera cerrar otros servicios para dejar respirar a SK.",
        });
      } catch { /* ignore */ }
      /* Rev851 (K-03 Fase 2.11, feedback Fable5): check de linger + user
         PipeWire services. Sin linger, /run/user/1000 puede no existir tras
         un reboot sin sesión gráfica → paplay/pactl fallan silenciosos. En
         el Pi de Carlos linger ya está activo (Fase 0), pero este check
         cubre a otros usuarios que instalen desde el App Store. */
      try {
        const lingerOut = (await execText("loginctl show-user pi -p Linger 2>/dev/null", 2000)).trim();
        const lingerActive = lingerOut.includes("Linger=yes");
        checks.push({
          id: "linger-pi",
          label: "Persistencia de sesión de usuario 'pi' (necesaria para audio Pi)",
          technical: "loginctl linger",
          status: lingerActive ? "ok" : "warn",
          message: lingerActive
            ? "Activo — audio del Pi disponible incluso sin sesión gráfica abierta."
            : "Inactivo — si el Pi arranca sin sesión gráfica, /run/user/1000 puede no existir y las alarmas de voz del Pi fallarán en silencio.",
          action: lingerActive ? undefined : "sudo loginctl enable-linger pi",
        });
      } catch { /* ignore — loginctl not available */ }
      try {
        /* systemctl --user necesita DBUS_SESSION_BUS_ADDRESS + XDG_RUNTIME_DIR.
           Cuando SK corre como servicio de sistema esos env vars no vienen
           heredados — los inyectamos explícitamente. Ver Fase 0 verificación:
           desde SSH con esos vars pasa; desde plugin sin ellos falla silencioso. */
        const svcEnv = {
          ...process.env,
          XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/1000",
          DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || "unix:path=/run/user/1000/bus",
        };
        const svcOut = (await execText("systemctl --user is-active pipewire pipewire-pulse wireplumber 2>&1", 3000, svcEnv)).trim();
        const lines = svcOut.split("\n");
        const allActive = lines.length >= 3 && lines.every(l => l.trim() === "active");
        checks.push({
          id: "pipewire-user-services",
          label: "Servicios de audio del usuario 'pi' (PipeWire + PulseAudio compat + WirePlumber)",
          technical: "systemctl --user pipewire",
          status: allActive ? "ok" : "warn",
          message: allActive
            ? "Los 3 servicios están activos — el pipeline de audio del Pi está listo."
            : `Estado: pipewire=${lines[0] ?? "?"}, pipewire-pulse=${lines[1] ?? "?"}, wireplumber=${lines[2] ?? "?"} — si alguno está inactivo, el audio del Pi puede fallar.`,
          action: allActive ? undefined : "systemctl --user restart pipewire pipewire-pulse wireplumber",
        });
      } catch (e: any) {
        /* Al menos dejar constancia en logs para no diagnosticar a ciegas. */
        app.debug(`[IHM-WIZARD] pipewire-user-services check failed: ${e?.message ?? e}`);
      }
      res.json({ checks });
    });

    // Rev662 (feedback Carlos "echo de menos control de hardware disponible
    // y su presencia en Signal K, y altavoz externo USB"): endpoint que
    // devuelve el hardware físico detectado + comparación con las paths SK
    // que llegan + salidas de audio ALSA (para altavoz USB).
    expressApp.get("/signalk-mareas-ihm/api/wizard/hardware-check", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const runSafe = async (cmd: string, timeoutMs = 2000): Promise<string> => {
        try { return await execText(cmd, timeoutMs); } catch { return ""; }
      };
      const info: any = { usb: [], i2c: [], audio: [], skHint: {} };
      // Rev663 (feedback Carlos "solo debemos hacer check sobre lo que
      // realmente necesita el plugin"): filtramos lsusb a los dispositivos
      // RELEVANTES para nuestro plugin: audio USB (altavoz para voces de
      // alarma), GPS USB, serial USB (para adaptadores NMEA). El resto
      // (hubs, bluetooth, cámaras, teclados, etc) NO nos sirve.
      try {
        const raw = await runSafe("lsusb 2>/dev/null");
        const allUsb = raw.split("\n").filter(Boolean).map((line: string) => {
          const m = line.match(/^Bus\s+\d+\s+Device\s+\d+:\s+ID\s+([0-9a-f:]+)\s+(.+)$/i);
          return { id: m ? m[1] : "", desc: m ? m[2] : line };
        });
        // Rev664 (feedback Carlos "solo GPS USB, SDR USB (AIS por SDR),
        // altavoces USB"): filtramos a las 3 categorías útiles para el
        // plugin. Eliminado el catch-all de "serial adapter" que salía
        // como ruido (los adaptadores USB-serie normales no aportan info).
        // Rev666 (feedback Carlos "USB identificas mal el SDR"): whitelist por
        // ID de dispositivos SDR conocidos (0bda:2832, 0bda:2838 RTL-SDR),
        // más regex ampliado con RTL283x, adalm-pluto, sdrplay, limeSDR,
        // bladeRF. Y guard para excluir WiFi/WLAN Realtek (RTL8188 etc) que
        // matcheaban antes con "realtek.*rtl".
        const sdrKnownIds = new Set([
          "0bda:2832", // RTL2832U
          "0bda:2838", // RTL2838 DVB-T
          "0ccd:00a9", // Terratec T Stick
          "1d50:6089", // HackRF One
          "1d50:60a1", // Airspy
          "0403:6014", // FTDI (usado en HackRF prototipos)
        ]);
        info.usb = allUsb
          .map((d: any) => {
            const desc = d.desc;
            const isWifi = /wireless|wlan|wi[- ]?fi|802\.11/i.test(desc);
            const looksLikeAudio = !isWifi && /audio|speaker|mic\b|\bdac\b|sound|jieli|cmedia|c-media|headphone|realtek.*audio/i.test(desc);
            const looksLikeGps   = /u-?blox|\bgps\b|garmin|globalsat|navsync|prolific.*serial.*gps/i.test(desc);
            const looksLikeSdr   = sdrKnownIds.has(d.id) || (!isWifi && /rtl[- ]?sdr|rtl283[0-9]|dvb[- ]?t|nooelec|nesdr|hackrf|airspy|sdrplay|lime[- ]?sdr|bladerf|adalm[- ]?pluto/i.test(desc));
            if (!looksLikeAudio && !looksLikeGps && !looksLikeSdr) return null;
            // Prioridad: SDR > GPS > Audio (SDR es el más específico).
            const category = looksLikeSdr ? "sdr" : looksLikeGps ? "gps" : "audio";
            return { ...d, category };
          })
          .filter(Boolean);
      } catch { /* ignore */ }
      // I2C devices (i2cdetect -y 1). Requiere permisos; si falla se salta.
      try {
        const raw = await runSafe("i2cdetect -y 1 2>/dev/null", 3000);
        const addrs: string[] = [];
        raw.split("\n").forEach((line: string) => {
          // Filas tipo "10: -- -- -- -- 15 -- -- -- ..."
          const parts = line.split(/\s+/).filter(Boolean);
          if (parts.length && /^[0-9a-f]{2}:$/i.test(parts[0])) {
            for (let i = 1; i < parts.length; i++) {
              if (/^[0-9a-f]{2}$/i.test(parts[i])) addrs.push("0x" + parts[i]);
            }
          }
        });
        // Rev666 (feedback Carlos "I²C sigue en marciano, no identificas cada
        // sensor diciendo lo que es"): partimos el hint en dos campos:
        // `label` en cristiano (Acelerómetro, Barómetro…) para mostrar como
        // título en la UI, y `chip` con el modelo/dirección técnicos para el
        // badge lateral. El icono contextual (🧭, 🌡️…) también ayuda.
        const knownI2c: Record<string, { icon: string; label: string; chip: string }> = {
          "0x1c": { icon: "🧭", label: "Acelerómetro", chip: "MMA845x" },
          "0x1d": { icon: "🧭", label: "Acelerómetro", chip: "MMA845x" },
          "0x28": { icon: "🧭", label: "IMU (giroscopio + acelerómetro)", chip: "BNO055" },
          "0x29": { icon: "🧭", label: "IMU (giroscopio + acelerómetro)", chip: "BNO055" },
          "0x48": { icon: "📊", label: "Convertidor analógico-digital", chip: "ADS1015/1115" },
          "0x49": { icon: "📊", label: "Convertidor analógico-digital", chip: "ADS1015/1115" },
          "0x68": { icon: "🧭", label: "IMU (giroscopio + acelerómetro)", chip: "MPU-6050/9250" },
          "0x69": { icon: "🧭", label: "IMU (giroscopio + acelerómetro)", chip: "MPU-6050/9250" },
          "0x76": { icon: "🌡️", label: "Barómetro / termómetro", chip: "BME280/BMP280" },
          "0x77": { icon: "🌡️", label: "Barómetro / termómetro", chip: "BME280/BMP280" },
        };
        info.i2c = addrs.map((a: string) => {
          const k = knownI2c[a.toLowerCase()];
          if (k) return { addr: a, icon: k.icon, label: k.label, chip: `${k.chip} · ${a}` };
          return { addr: a, icon: "❓", label: "Dispositivo I²C desconocido", chip: a };
        });
      } catch { /* ignore */ }
      // ALSA audio outputs (aplay -l). Fuente clave para altavoz USB.
      try {
        const raw = await runSafe("aplay -l 2>/dev/null", 2000);
        const lines = raw.split("\n").filter(Boolean);
        for (const line of lines) {
          const m = line.match(/^card\s+(\d+):\s+(\S+)\s*\[(.+?)\],\s*device\s+(\d+):\s*(.+?)(\s*\[.+?\])?$/i);
          if (m) {
            const [, card, alias, cardName, device, deviceName] = m;
            const isUsb = /usb|jieli|generic/i.test(cardName + " " + alias);
            info.audio.push({
              card: `hw:${card},${device}`,
              cardName: cardName.trim(),
              alias: alias.trim(),
              deviceName: deviceName.trim(),
              isUsb,
            });
          }
        }
      } catch { /* ignore */ }
      // SK hint — qué paths de IMU/GPS/depth están llegando ahora mismo
      // para que el user vea si el hardware detectado está mapeado en SK.
      const skHas = (path: string) => {
        try {
          const raw = app.getSelfPath(path);
          const shape = _classifyShape(raw);
          return shape.hasValue && shape.sampleValue != null;
        } catch { return false; }
      };
      // Rev663 (feedback Carlos): "attitude" es solo un cálculo derivado;
      // lo que realmente delata al IMU es que llegue la aceleración cruda.
      // Renombrado a "acelerómetro" en la UI para no confundir.
      // Rev663 (feedback Carlos "no haces mención de AIS"): incluimos AIS
      // mirando el número de MMSI conocidos en la base local del plugin.
      // 0 targets = sin feed AIS operativo; >0 = feed llegando.
      const aisTargets = _aisKnownDB ? Object.keys(_aisKnownDB).length : 0;
      info.skHint = {
        hasAccel:    skHas("navigation.acceleration") || skHas("navigation.attitude"),
        hasGps:      skHas("navigation.position"),
        hasDepth:    skHas("environment.depth.belowKeel") || skHas("environment.depth.belowSurface"),
        hasWind:     skHas("environment.wind.speedApparent"),
        hasPressure: skHas("environment.outside.pressure"),
        hasTempWater:skHas("environment.water.temperature"),
        hasTempAir:  skHas("environment.outside.temperature"),
        hasAis:      aisTargets > 0,
        aisTargets:  aisTargets,
      };
      // Currently selected audio output for alarms (si el plugin ha guardado alguno).
      try {
        const saved = await ihmCache.get("audioOutput") as any;
        info.selectedAudioCard = saved?.card || null;
      } catch { info.selectedAudioCard = null; }
      res.json(info);
    });

    // Rev660 (Sprint J-5): chequeo de sensores conectados via SK. Lista de
    // paths con age y valor actual, para que el user vea de un vistazo qué
    // llega y qué falta.
    expressApp.get("/signalk-mareas-ihm/api/wizard/sensor-check", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const sensors: Array<{ id: string; label: string; path: string; status: "ok" | "warn" | "missing"; sample?: any; ageMs?: number | null; }> = [];
      const check = (id: string, label: string, path: string, requireFresh = 10_000) => {
        try {
          const raw = app.getSelfPath(path);
          const shape = _classifyShape(raw);
          if (!shape.hasValue || shape.sampleValue == null) {
            sensors.push({ id, label, path, status: "missing", sample: null, ageMs: null });
            return;
          }
          const age = shape.ageMs;
          const stale = age != null && age > requireFresh;
          sensors.push({ id, label, path, status: stale ? "warn" : "ok", sample: shape.sampleValue, ageMs: age });
        } catch { sensors.push({ id, label, path, status: "missing", sample: null, ageMs: null }); }
      };
      check("gps",          "GPS position",           "navigation.position");
      check("sog",          "Speed over Ground",      "navigation.speedOverGround");
      check("heading",      "Heading",                "navigation.headingTrue");
      check("headingMag",   "Magnetic heading",       "navigation.headingMagnetic", 30_000);
      check("stw",          "Speed through water",    "navigation.speedThroughWater", 30_000);
      check("depth",        "Depth (below keel)",     "environment.depth.belowKeel");
      check("windDir",      "Wind direction (true)",  "environment.wind.directionTrue");
      check("windSpeed",    "Wind speed (apparent)",  "environment.wind.speedApparent");
      check("pressure",     "Barometric pressure",    "environment.outside.pressure");
      check("waterTemp",    "Water temperature",      "environment.water.temperature", 60_000);
      // Rev714 (feedback Carlos "echo en falta temperatura del aire, señal
      // AIS, revisa si alguno más"): añadidos temperatura del aire,
      // humedad, rumbo magnético, corredera y AIS.
      check("airTemp",      "Air temperature",        "environment.outside.temperature", 60_000);
      check("humidity",     "Air humidity",           "environment.outside.humidity", 60_000);
      check("attitude",     "IMU attitude",           "navigation.attitude");
      check("gpsSats",      "GPS satellites",         "navigation.gnss.satellites", 60_000);
      check("gpsHDOP",      "GPS HDOP (precision)",   "navigation.gnss.horizontalDilution", 60_000);
      // AIS: no es un self-path — miramos la base local de MMSI conocidos
      // que el plugin mantiene. 0 = sin feed AIS operativo; >0 = feed OK.
      try {
        const aisTargets = _aisKnownDB ? Object.keys(_aisKnownDB).length : 0;
        sensors.push({
          id: "ais",
          label: "AIS targets",
          path: "vessels.* (AIS feed)",
          status: aisTargets > 0 ? "ok" : "missing",
          sample: aisTargets,
          ageMs: aisTargets > 0 ? 0 : null,
        });
      } catch {
        sensors.push({ id: "ais", label: "AIS targets", path: "vessels.* (AIS feed)", status: "missing", sample: 0, ageMs: null });
      }
      res.json({ sensors });
    });

    expressApp.get("/signalk-mareas-ihm/api/wizard/state", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const st = await _getWizardState();
      res.json({
        completed: !!st.completed,
        currentStepId: st.currentStepId,
        stepsCompleted: Array.isArray(st.stepsCompleted) ? st.stepsCompleted : [],
        data: st.data ?? {},
        totalSteps: WIZARD_STEPS_ORDER.length,
        stepsOrder: WIZARD_STEPS_ORDER,
        startedAtIso: st.startedAtIso,
        completedAtIso: st.completedAtIso,
      });
    });
    expressApp.post("/signalk-mareas-ihm/api/wizard/step", requireControlAccess, async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const body = req.body || {};
        const stepId = String(body.stepId || "");
        const action = String(body.action || "");
        const data = body.data;
        if (!stepId || WIZARD_STEPS_ORDER.indexOf(stepId) < 0) {
          res.status(400).json({ error: "invalid stepId" });
          return;
        }
        if (!["complete", "skip", "back"].includes(action)) {
          res.status(400).json({ error: "invalid action" });
          return;
        }
        const st = await _getWizardState();
        if (!st.startedAtIso) st.startedAtIso = new Date().toISOString();
        st.data = st.data || {};
        if (data && typeof data === "object") {
          st.data[stepId] = { ...(st.data[stepId] ?? {}), ...data };
        }
        st.stepsCompleted = Array.isArray(st.stepsCompleted) ? st.stepsCompleted : [];
        if (action === "back") {
          const prev = _prevStepId(stepId);
          st.currentStepId = prev || WIZARD_STEPS_ORDER[0];
        } else {
          if (!st.stepsCompleted.includes(stepId)) st.stepsCompleted.push(stepId);
          const next = _nextStepId(stepId);
          st.currentStepId = next;
        }
        await _saveWizardState(st);
        // Rev661: payload enriquecido con stepsOrder + totalSteps.
        res.json({ ok: true, state: _wizardStatePayload(st) });
      } catch (e: any) {
        res.status(500).json({ error: String(e?.message || e) });
      }
    });
    expressApp.post("/signalk-mareas-ihm/api/wizard/finish", requireControlAccess, async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const st = await _getWizardState();
        st.completed = true;
        st.completedAtIso = new Date().toISOString();
        st.currentStepId = null;
        await _saveWizardState(st);
        res.json({ ok: true });
      } catch (e: any) {
        res.status(500).json({ error: String(e?.message || e) });
      }
    });
    expressApp.post("/signalk-mareas-ihm/api/wizard/restart", requireControlAccess, async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const fresh = {
          completed: false,
          currentStepId: WIZARD_STEPS_ORDER[0],
          stepsCompleted: [],
          data: {},
          startedAtIso: new Date().toISOString(),
          completedAtIso: null,
        };
        await _saveWizardState(fresh);
        // Rev661: payload enriquecido.
        res.json({ ok: true, state: _wizardStatePayload(fresh) });
      } catch (e: any) {
        res.status(500).json({ error: String(e?.message || e) });
      }
    });

    // Rev655 (Sprint I-1 opción B): fuerza un fetch del forecast de marea.
    // Usa el mismo provider (IHM u Open-Meteo según la estación seleccionada
    // y el modo — no hardcodeamos fuente). Devuelve estado + count.
    expressApp.post("/signalk-mareas-ihm/api/tide/force-refresh", requireControlAccess, async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const t0 = Date.now();
      const r = await _doTideFetch(true);
      res.json({
        ok: r.ok,
        error: r.error,
        extremesCount: r.extremes,
        ms: Date.now() - t0,
        status: _tideFetchState.status,
        attempts: _tideFetchState.attempts,
        source: _tideFetchState.source,
        lastError: _tideFetchState.lastError,
      });
    });
    expressApp.get("/signalk-mareas-ihm/api/tide/fetch-status", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      // Rev689 (feedback Carlos "aún ID 29 MAL, vuelve al número ID al rato"):
      // devolvemos el nombre REAL de la estación resuelta por el provider en
      // el último forecast. Para IDs virtuales (neaps-global, sktides-plugin,
      // openmeteo-global) `lastForecast.station.name` es el nombre humano
      // ("Vigo", "Portland", "Open-Meteo global"), no un ID técnico.
      const st: any = (lastForecast && lastForecast.station) || null;
      res.json({
        status: _tideFetchState.status,
        attempts: _tideFetchState.attempts,
        lastAttemptMs: _tideFetchState.lastAttemptMs,
        lastError: _tideFetchState.lastError,
        source: _tideFetchState.source,
        stationName: st?.name ?? null,
        stationId:   st?.id   ?? null,
        maxAttempts: _tideRetryDelays.length,
      });
    });

    // Rev677 (feedback Carlos "puede decirme qué da NEAPS ahora para pleamar
    // y próxima bajamar y posición del momento?"): preview ad-hoc de una
    // fuente concreta SIN cambiar la config global. Útil para comparar
    // resultados entre IHM y NEAPS lado a lado. Devuelve las próximas 4
    // extremes + nivel interpolado en el momento actual.
    expressApp.get("/signalk-mareas-ihm/api/tide/preview", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const engine = String(req?.query?.engine ?? "").toLowerCase();
      const validEngines = new Set(["ihm", "sktides", "neaps", "openmeteo"]);
      if (!validEngines.has(engine)) {
        return res.status(400).json({ error: `engine must be one of ${[...validEngines].join("|")}` });
      }
      const posValue = app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;
      const lat = isPositionValue(posValue) ? posValue.latitude : undefined;
      const lon = isPositionValue(posValue) ? posValue.longitude : undefined;
      if (!Number.isFinite(lat!) || !Number.isFinite(lon!)) {
        return res.status(400).json({ error: "no vessel position available" });
      }
      try {
        let extremes: Array<{ time: string; value: number; type: "High" | "Low" }> = [];
        let stationName = "";
        let stationId = "";
        if (engine === "neaps") {
          const mod = await import("./sources/neaps-tides.js");
          const r = await mod.neapsTideForecast(app as any, ihmCache as any, lat!, lon!);
          if (!r) return res.json({ ok: false, error: "no NEAPS station within range" });
          extremes = r.extremes as any;
          stationName = r.station.name;
          stationId = r.station.id ?? "";
        } else if (engine === "openmeteo") {
          const mod = await import("./sources/openmeteo-tides.js");
          const r = await mod.openmeteoTideForecast(app as any, ihmCache as any, lat!, lon!);
          extremes = r.extremes as any;
          stationName = r.station.name;
          stationId = r.station.id ?? "";
        } else if (engine === "sktides") {
          const mod = await import("./sources/sktides-tides.js");
          const r = await mod.sktidesTideForecast(app as any, ihmCache as any, lat!, lon!);
          if (!r) return res.json({ ok: false, error: "signalk-tides plugin not available" });
          extremes = r.extremes as any;
          stationName = r.station.name;
          stationId = r.station.id ?? "";
        } else if (engine === "ihm") {
          // Rev678 (feedback Carlos "cambia el mensaje inútil"): consulta IHM
          // ad-hoc via el provider actual, con override que ignora manual/
          // favorite/pref. El provider devuelve extremes IHM crudos.
          const p = await ensureProvider();
          if (!p) return res.json({ ok: false, error: "IHM provider not ready" });
          const r = await (p as any)({
            position: { latitude: lat, longitude: lon, timestamp: new Date().toISOString() },
            overrideEngine: "ihm",
          }) as any;
          if (!r || !Array.isArray(r.extremes) || r.extremes.length < 2) {
            return res.json({ ok: false, error: "no IHM data (probably out of Spain coverage)" });
          }
          extremes = r.extremes;
          stationName = r.station?.name ?? "IHM";
          stationId = r.station?.id ?? "";
        }
        // Nivel interpolado (linear entre extremes vecinos) para el momento
        // actual. Rebase ya aplicado por cada provider.
        const nowMs = Date.now();
        const sorted = [...extremes].sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
        let currentLevel: number | null = null;
        for (let i = 0; i < sorted.length - 1; i++) {
          const t0 = new Date(sorted[i].time).getTime();
          const t1 = new Date(sorted[i + 1].time).getTime();
          if (t0 <= nowMs && nowMs <= t1) {
            const f = (nowMs - t0) / (t1 - t0);
            const cosPhase = Math.cos(Math.PI * f); // ½·(v0+v1) + ½·(v0-v1)·cos
            currentLevel = 0.5 * (sorted[i].value + sorted[i + 1].value)
                         + 0.5 * (sorted[i].value - sorted[i + 1].value) * cosPhase;
            break;
          }
        }
        const upcoming = sorted.filter(e => new Date(e.time).getTime() >= nowMs).slice(0, 4);
        res.json({
          ok: true,
          engine,
          stationId,
          stationName,
          nowIso: new Date(nowMs).toISOString(),
          currentLevelM: currentLevel != null ? Math.round(currentLevel * 100) / 100 : null,
          upcoming: upcoming.map(e => ({
            time: e.time,
            type: e.type,
            valueM: Math.round(e.value * 100) / 100,
          })),
        });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // Rev686 (feedback Carlos "si IHM no está disponible para la zona debe
    // desaparecer del listado"): reporta qué motores tienen datos utilizables
    // para la posición actual del barco. IHM depende de la distancia a la
    // estación IHM más cercana (< MAX_AUTO_DISTANCE_KM). NEAPS depende de si
    // hay estación NEAPS dentro de umbral. Openmeteo y sktides no dependen
    // de posición (openmeteo es global, sktides depende de que esté
    // instalado el plugin oficial en el server).
    expressApp.get("/signalk-mareas-ihm/api/tide/engines-available", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const posValue = app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;
      const lat = isPositionValue(posValue) ? posValue.latitude : null;
      const lon = isPositionValue(posValue) ? posValue.longitude : null;
      const cached = (await ihmCache.get("stationsList")) as any;
      const stations: any[] = Array.isArray(cached?.stations)
        ? cached.stations
        : Array.isArray(cached)
          ? cached
          : [];
      let ihmDistKm: number | null = null;
      if (Number.isFinite(lat!) && Number.isFinite(lon!) && stations.length) {
        const nearest = pickNearestStationWithDistance({ latitude: lat!, longitude: lon! }, stations);
        if (nearest) ihmDistKm = nearest.distanceMeters / 1000;
      }
      let neapsAvail = false;
      let neapsDistKm: number | null = null;
      if (Number.isFinite(lat!) && Number.isFinite(lon!)) {
        try {
          const mod = await import("neaps");
          const s: any = mod.nearestStation({ latitude: lat!, longitude: lon! });
          if (s && typeof s.distance === "number") {
            neapsDistKm = s.distance / 1000;
            neapsAvail = neapsDistKm <= 80; // MAX_NEAPS_DISTANCE_KM
          }
        } catch { /* module unavail */ }
      }
      let sktidesAvail = false;
      try {
        const mod = await import("./sources/sktides-tides.js");
        sktidesAvail = await mod.probeSignalkTides(app as any);
      } catch { /* ignore */ }
      res.json({
        position: { lat, lon },
        engines: {
          ihm:       { available: ihmDistKm != null && ihmDistKm <= MAX_AUTO_DISTANCE_KM, distanceKm: ihmDistKm },
          sktides:   { available: sktidesAvail },
          neaps:     { available: neapsAvail, distanceKm: neapsDistKm },
          openmeteo: { available: true },
        },
      });
    });

    // Rev686 (feedback Carlos "buscador de ciudades y que el resultado dé el
    // valor más cercano en NEAPS, Open o IHM"): busca estaciones por texto
    // dentro del motor elegido. IHM tiene ~67 estaciones cacheadas locales;
    // NEAPS ~7600 en su BD embebida. Open-Meteo no tiene estaciones (es
    // global por lat/lon), devuelve una entrada sintética. sktides no lo
    // exponemos (el plugin oficial ya tiene su propio buscador).
    // Rev688 (feedback Carlos "sin coincidencias debiera decirme más cercana
    // a Santoña"): geocoding público via Nominatim (OSM, sin key) para
    // convertir un nombre de ciudad en lat/lon y buscar la estación IHM/NEAPS
    // más cercana a esa ubicación (no al GPS del barco, que es otra cosa).
    // Cache in-memory 10 min por query para no molestar a Nominatim.
    const _geocodeCache = new Map<string, { ts: number; lat: number; lon: number; display: string } | null>();
    const _geocodeTtlMs = 10 * 60 * 1000;
    async function _nominatimGeocode(q: string): Promise<{ lat: number; lon: number; display: string } | null> {
      const key = q.trim().toLowerCase();
      if (!key) return null;
      const cached = _geocodeCache.get(key);
      if (cached && (Date.now() - cached.ts) < _geocodeTtlMs) return cached ? { lat: cached.lat, lon: cached.lon, display: cached.display } : null;
      // Rev694 (auditoría Gemini "Nominatim bloquea autocompletado"): intentamos
      // primero Open-Meteo Geocoding — mismo dominio Open-Meteo que ya usamos
      // para mareas, sin rate limit agresivo. Fallback a Nominatim si falla.
      try {
        const omUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&format=json&language=es`;
        const c1 = new AbortController();
        const t1 = setTimeout(() => c1.abort(), 4000);
        const r1 = await fetch(omUrl, { signal: c1.signal }).finally(() => clearTimeout(t1));
        if (r1.ok) {
          const j: any = await r1.json();
          const first = Array.isArray(j?.results) ? j.results[0] : null;
          if (first && Number.isFinite(Number(first.latitude)) && Number.isFinite(Number(first.longitude))) {
            const display = [first.name, first.admin1, first.country].filter(Boolean).join(", ");
            const payload = { ts: Date.now(), lat: Number(first.latitude), lon: Number(first.longitude), display };
            _geocodeCache.set(key, payload);
            return { lat: payload.lat, lon: payload.lon, display };
          }
        }
      } catch { /* fall through to Nominatim */ }
      try {
        const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&limit=1&addressdetails=0`;
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 6000);
        const r = await fetch(url, {
          signal: controller.signal,
          headers: { "User-Agent": "signalk-mareas-ihm/2.5 (webapp geocoding)" },
        }).finally(() => clearTimeout(t));
        if (!r.ok) { _geocodeCache.set(key, null); return null; }
        const arr = await r.json() as any[];
        if (!Array.isArray(arr) || !arr.length) { _geocodeCache.set(key, null); return null; }
        const first = arr[0];
        const lat = Number(first.lat);
        const lon = Number(first.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) { _geocodeCache.set(key, null); return null; }
        const payload = { ts: Date.now(), lat, lon, display: String(first.display_name || q) };
        _geocodeCache.set(key, payload);
        return { lat, lon, display: payload.display };
      } catch {
        _geocodeCache.set(key, null);
        return null;
      }
    }

    expressApp.get("/signalk-mareas-ihm/api/tide/stations-search", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const engine = String(req?.query?.engine ?? "").toLowerCase();
      const q = String(req?.query?.q ?? "").trim().toLowerCase();
      const MAX = 20;
      try {
        if (engine === "ihm") {
          const cached = (await ihmCache.get("stationsList")) as any;
          let stations: any[] = Array.isArray(cached?.stations)
            ? cached.stations
            : Array.isArray(cached)
              ? cached
              : [];
          if (!stations.length) stations = HARDCODED_STATIONS as any[];
          const posValue = app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;
          const lat = isPositionValue(posValue) ? posValue.latitude : undefined;
          const lon = isPositionValue(posValue) ? posValue.longitude : undefined;
          const filtered = q
            ? stations.filter((s: any) => String(s.name ?? s.puerto ?? "").toLowerCase().includes(q))
            : stations;
          const withDist = filtered.map((s: any) => {
            const sLat = s.lat ?? s.latitude;
            const sLon = s.lon ?? s.longitude;
            let distanceKm: number | null = null;
            if (Number.isFinite(lat!) && Number.isFinite(lon!) && Number.isFinite(sLat) && Number.isFinite(sLon)) {
              distanceKm = haversineMeters(
                { latitude: lat!, longitude: lon! },
                { latitude: sLat, longitude: sLon }
              ) / 1000;
            }
            return {
              id: String(s.id),
              name: String(s.name ?? s.puerto ?? ""),
              lat: sLat, lon: sLon,
              distanceKm,
            };
          });
          withDist.sort((a: any, b: any) => (a.distanceKm ?? 9e9) - (b.distanceKm ?? 9e9));
          // Rev688: geocoding fallback — si el texto no matcheó ninguna
          // estación IHM (p.ej. "Santoña"), geocodificamos la ciudad y
          // devolvemos la IHM más cercana a esas coords + `geocodeHint`
          // para que el frontend explique "Sin datos para Santoña, más
          // cercana: X (Y km)".
          if (q && withDist.length === 0) {
            const geo = await _nominatimGeocode(q);
            if (geo) {
              const withGeoDist = stations.map((s: any) => {
                const sLat = s.lat ?? s.latitude;
                const sLon = s.lon ?? s.longitude;
                let distanceKm: number | null = null;
                if (Number.isFinite(sLat) && Number.isFinite(sLon)) {
                  distanceKm = haversineMeters(
                    { latitude: geo.lat, longitude: geo.lon },
                    { latitude: sLat, longitude: sLon }
                  ) / 1000;
                }
                return {
                  id: String(s.id),
                  name: String(s.name ?? s.puerto ?? ""),
                  lat: sLat, lon: sLon,
                  distanceKm,
                };
              });
              withGeoDist.sort((a: any, b: any) => (a.distanceKm ?? 9e9) - (b.distanceKm ?? 9e9));
              return res.json({
                engine, q,
                results: withGeoDist.slice(0, 5),
                geocodeHint: { query: q, resolvedTo: geo.display, lat: geo.lat, lon: geo.lon },
              });
            }
          }
          return res.json({ engine, q, results: withDist.slice(0, MAX) });
        }
        if (engine === "neaps") {
          const mod = await import("@neaps/tide-database");
          // Rev700 (feedback Carlos "he probado con Noirmoutier y falla"):
          // @neaps/tide-database expone estaciones (like Herbaudière
          // "_60minute_..._cmems") que `near()`/`search()` devuelven pero
          // `neaps.findStation()` NO puede resolver porque no tienen
          // constituyentes armónicos calculables. Filtramos aquí para que
          // el picker solo ofrezca estaciones que van a funcionar de verdad.
          const neapsRuntime = await import("neaps");
          const isPredictable = (sid: string): boolean => {
            try { return !!(neapsRuntime as any).findStation(sid); }
            catch { return false; }
          };
          if (!q) {
            // Sin query, devuelve las N más cercanas al barco.
            const posValue = app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;
            if (isPositionValue(posValue)) {
              const near = (mod as any).near({
                latitude: posValue.latitude,
                longitude: posValue.longitude,
                maxDistance: 500,
                maxResults: MAX * 3, // pedimos más porque vamos a filtrar
                includeAll: true,
              }) as any[];
              const filtered = near.filter(([s]: any) => isPredictable(s.id)).slice(0, MAX);
              // Rev701: sugerencia Open-Meteo si la más cercana NEAPS está
              // a > 100 km del barco.
              const bestKm = filtered.length ? Number(filtered[0][1]) : Infinity;
              const suggestOM = !filtered.length || bestKm > 100;
              const results: any[] = [];
              if (suggestOM) {
                results.push({
                  id: "openmeteo-global",
                  name: `🌐 Open-Meteo global (posición GPS)`,
                  lat: posValue.latitude, lon: posValue.longitude,
                  distanceKm: 0,
                  suggestion: {
                    kind: "openmeteo-recommended",
                    reason: filtered.length
                      ? `NEAPS más cercana a ${Math.round(bestKm)} km — Open-Meteo es más preciso aquí`
                      : `Sin estaciones NEAPS en 500 km — Open-Meteo (modelo global) es la única opción`,
                  },
                });
              }
              filtered.forEach(([s, dKm]: any) => results.push({
                id: `neaps/${s.id}`,
                name: String(s.name),
                lat: s.latitude, lon: s.longitude,
                distanceKm: dKm,
              }));
              return res.json({ engine, q, results, openmeteoSuggested: suggestOM });
            }
            return res.json({ engine, q, results: [] });
          }
          // Rev692 (feedback Carlos "Sydney y Auckland no salen, si busco
          // Sydney me sale Sydney BC de Canadá"): la búsqueda por TEXTO de
          // NEAPS es literal por nombre de estación (a menudo "Fort Denison"
          // o "Sydney Harbour" en lugar de "Sydney"). Es mucho más útil hacer
          // SIEMPRE geocoding: "sydney" → Sydney AU → estaciones NEAPS más
          // cercanas. Text search se conserva como respaldo si Nominatim
          // no encuentra la ciudad.
          const geoNeaps = await _nominatimGeocode(q);
          if (geoNeaps) {
            try {
              const near = (mod as any).near({
                latitude: geoNeaps.lat,
                longitude: geoNeaps.lon,
                maxDistance: 500,
                maxResults: 30, // Rev700: pedimos más para poder filtrar
                includeAll: true,
              }) as any[];
              const filteredNear = near.filter(([s]: any) => isPredictable(s.id)).slice(0, 10);
              // Rev701 (feedback Carlos "podemos hacer sugerencias dinamicas
              // a openmeteo cuando neaps no da valores razonablemente
              // cerca?"): si la mejor estación NEAPS está lejos (>100 km),
              // añadimos Open-Meteo como sugerencia al principio con
              // `openmeteoSuggested=true`. Open-Meteo es un modelo global
              // por lat/lon, no depende de estaciones — para zonas con
              // poca cobertura NEAPS (Islandia, medio-Pacífico, costa
              // este africana, ártico…) es la mejor opción.
              const NEAPS_FAR_THRESHOLD_KM = 100;
              const bestDistKm = filteredNear.length ? Number(filteredNear[0][1]) : Infinity;
              const suggestOpenMeteo = !filteredNear.length || bestDistKm > NEAPS_FAR_THRESHOLD_KM;
              const results: any[] = [];
              if (suggestOpenMeteo) {
                results.push({
                  id: "openmeteo-global",
                  name: `🌐 Open-Meteo global (${(geoNeaps.display || q).split(",")[0]})`,
                  lat: geoNeaps.lat, lon: geoNeaps.lon,
                  distanceKm: 0,
                  suggestion: {
                    kind: "openmeteo-recommended",
                    reason: filteredNear.length
                      ? `NEAPS más cercana a ${Math.round(bestDistKm)} km — Open-Meteo (modelo global) es más preciso aquí`
                      : `Sin estaciones NEAPS en 500 km — Open-Meteo (modelo global) es la única opción`,
                  },
                });
              }
              filteredNear.forEach(([s, dKm]: any) => {
                results.push({
                  id: `neaps/${s.id}`,
                  name: String(s.name),
                  lat: s.latitude, lon: s.longitude,
                  distanceKm: dKm,
                });
              });
              if (results.length) {
                return res.json({
                  engine, q,
                  results,
                  geocodeHint: { query: q, resolvedTo: geoNeaps.display, lat: geoNeaps.lat, lon: geoNeaps.lon },
                  openmeteoSuggested: suggestOpenMeteo,
                });
              }
            } catch { /* fall through to text search */ }
          }
          // Fallback: búsqueda por texto (matching nombre de estación).
          const found = ((mod as any).search(q, { maxResults: MAX * 3, includeAll: true }) as any[])
            .filter((s: any) => isPredictable(s.id))
            .slice(0, MAX);
          const posValue = app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;
          const lat2 = isPositionValue(posValue) ? posValue.latitude : undefined;
          const lon2 = isPositionValue(posValue) ? posValue.longitude : undefined;
          const results = found.map((s: any) => {
            let distanceKm: number | null = null;
            if (Number.isFinite(lat2!) && Number.isFinite(lon2!)) {
              distanceKm = haversineMeters(
                { latitude: lat2!, longitude: lon2! },
                { latitude: s.latitude, longitude: s.longitude }
              ) / 1000;
            }
            return {
              id: `neaps/${s.id}`,
              name: String(s.name),
              lat: s.latitude, lon: s.longitude,
              distanceKm,
            };
          });
          results.sort((a: any, b: any) => (a.distanceKm ?? 9e9) - (b.distanceKm ?? 9e9));
          return res.json({ engine, q, results });
        }
        if (engine === "openmeteo") {
          // Open-Meteo es global por lat/lon del barco; no tiene "estaciones".
          return res.json({
            engine, q,
            results: [{
              id: "openmeteo-global",
              name: "Open-Meteo global (usa tu posición GPS)",
              lat: null, lon: null, distanceKm: null,
            }],
          });
        }
        return res.status(400).json({ error: `engine must be one of ihm|neaps|openmeteo` });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // Rev676 (feedback Carlos "habría que elegir el motor predeterminado
    // — siendo internacional no debiera ser IHM"): endpoint GET/POST para el
    // motor por defecto. Valores: 'auto' (comportamiento clásico, IHM cerca
    // → sktides → NEAPS → openmeteo) o cualquiera de las 4 fuentes forzadas.
    // Se persiste en ihmCache bajo la key "tideEnginePreference". Si el user
    // pone un manualStationId, ese gana siempre; el motor por defecto sólo se
    // aplica cuando NO hay estación manual.
    const VALID_ENGINE_PREFS = ["auto", "ihm", "sktides", "neaps", "openmeteo"] as const;
    type EnginePref = typeof VALID_ENGINE_PREFS[number];
    expressApp.get("/signalk-mareas-ihm/api/tide/engine-pref", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const stored = String((await ihmCache.get("tideEnginePreference")) ?? "auto");
      const pref: EnginePref = (VALID_ENGINE_PREFS as readonly string[]).includes(stored)
        ? (stored as EnginePref)
        : "auto";
      res.json({ pref });
    });
    expressApp.post("/signalk-mareas-ihm/api/tide/engine-pref", requireControlAccess, async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const raw = String(req?.body?.pref ?? "").toLowerCase();
      if (!(VALID_ENGINE_PREFS as readonly string[]).includes(raw)) {
        return res.status(400).json({ error: `pref must be one of ${VALID_ENGINE_PREFS.join("|")}` });
      }
      await ihmCache.set("tideEnginePreference", raw);
      // Rev679 (feedback Carlos "ahora no quiere IHM ni en automático ni en
      // manual"): cambiar el motor por defecto es una decisión GLOBAL y debe
      // sobreescribir residuos de sesiones anteriores. Limpiamos
      // favoriteStationId (que en AUTO ganaba sobre el pref) y desactivamos
      // manualOverride. Si el user quiere una estación concreta, la
      // seleccionará después desde Curvas.
      await ihmCache.set("favoriteStationId", "");
      await ihmCache.set("manualOverride", false);
      await ihmCache.set("manualStationId", "");
      // Fuerza un fetch nuevo con la nueva pref.
      _doTideFetch(true).catch(() => {});
      res.json({ ok: true, pref: raw });
    });

    // Rev674 (feedback Carlos "híbrido C"): estado de las 4 fuentes de marea
    // para que la UI del asistente muestre cuál está disponible y cuál está
    // activa. IHM y Open-Meteo siempre están disponibles (con internet);
    // NEAPS embebido siempre (offline por armónicos locales); signalk-tides
    // depende de que el plugin oficial esté instalado en el server.
    expressApp.get("/signalk-mareas-ihm/api/tide/providers-status", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const active = _tideFetchState.source || null;
      let sktidesAvailable = false;
      try {
        const mod = await import("./sources/sktides-tides.js");
        sktidesAvailable = await mod.probeSignalkTides(app as any);
      } catch { /* module error → treat as unavailable */ }
      res.json({
        active,
        providers: {
          ihm:      { available: true,             active: active === "IHM" },
          sktides:  { available: sktidesAvailable, active: active === "signalk-tides" },
          neaps:    { available: true,             active: active === "NEAPS" },
          openmeteo:{ available: true,             active: active === "Open-Meteo" },
        },
      });
    });

    // Rev644: detección del plugin oficial @signalk/set-system-time que
    // corrompe el IMU cada 60s en instalaciones OpenPlotter con internet.
    // Ver docs de memoria: project_bug_imu_60s_clock_glitch.md.
    expressApp.get("/signalk-mareas-ihm/api/env/system-time-warning", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      res.json({
        active: _setSystemTimePluginActive,
        checkedAtMs: _setSystemTimePluginCheckedAt,
        message: _setSystemTimePluginActive
          ? "El plugin @signalk/set-system-time está ACTIVO. Corrompe el IMU cada 60 s. Desactívalo en SignalK → Server → Plugin Config → 'Set System Time' → OFF."
          : "El plugin @signalk/set-system-time no está activo — bien.",
      });
    });

    // Rev646→Rev647 (Sprint I-4, feedback Carlos: "que el diagnóstico sea
    // INTEGRAL de todas las funciones del plugin, sus dependencias, fuentes,
    // etc TODO; y si hay datos sensibles han de ser eliminados con XXXX y
    // avisar al usuario"). Endpoint agregador que devuelve un JSON con TODO
    // lo relevante para debug + sanitización: coordenadas exactas
    // enmascaradas, tokens de Telegram redactados, PIN hashes eliminados.
    // El frontend muestra preview + confirmación antes de copiar.
    expressApp.get("/signalk-mareas-ihm/api/diagnostic", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const started = Date.now();
      const now = Date.now();

      // Sanitizadores.
      const maskCoord = (v: any): any => {
        if (typeof v !== "number" || !isFinite(v)) return v;
        // Redondeo a 0.1 grado (~11 km) para dar contexto geográfico sin exponer
        // ubicación exacta. Suficiente para diagnóstico (¿está en el mar norte?
        // ¿mediterráneo?) sin revelar amarre.
        return Math.round(v * 10) / 10;
      };
      const maskPosition = (raw: any): any => {
        if (!raw) return null;
        const val = (typeof raw === "object" && "value" in raw) ? raw.value : raw;
        if (!val || typeof val !== "object") return val;
        return {
          latitude: maskCoord((val as any).latitude),
          longitude: maskCoord((val as any).longitude),
          _redacted: "coords rounded to 0.1° for privacy",
        };
      };
      const maskString = (s: any): string => {
        if (typeof s !== "string" || !s) return s;
        return s.length > 4 ? (s.slice(0, 2) + "XXXX" + s.slice(-2)) : "XXXX";
      };

      // Rev650: i18n del _note según el idioma cacheado del usuario.
      let noteLang: string = "es";
      try {
        const l = await ihmCache.get("lang");
        if (l === "en" || l === "es") noteLang = l;
      } catch { /* ignore */ }
      const noteText = (noteLang === "en")
        ? "Sensitive data (GPS position, PIN, Telegram tokens, own MMSI) masked as XXXX or rounded. Technical data intact."
        : "Datos sensibles (posición GPS, PIN, tokens Telegram, MMSI propio) enmascarados como XXXX o redondeados. Datos técnicos íntegros.";

      const bag: any = {
        capturedAt: new Date().toISOString(),
        _note: noteText,
        build: {
          version: PLUGIN_VERSION,
          revision: PLUGIN_REVISION,
          buildTag: BUILD_TAG,
          gitHash: _buildInfo?.gitHash ?? null,
          builtAt: _buildInfo?.builtAt ?? null,
        },
        runtime: null,  // Rellenado abajo tras los awaits.
        setSystemTimePlugin: {
          active: _setSystemTimePluginActive,
          checkedAtMs: _setSystemTimePluginCheckedAt,
        },
        wave: {
          nav: (_lastWaveNav ? {
            status: _lastWaveNav.status,
            motionBand: _lastWaveNav.motionBand,
            motionRmsDeg: _lastWaveNav.motionRmsDeg,
            periodEncountered: _lastWaveNav.periodEncountered,
            periodTrue: _lastWaveNav.periodTrue,
            rejectionReason: _lastWaveNav.rejectionReason,
            dopplerReason: _lastWaveNav.dopplerReason,
            confidence: _lastWaveNav.confidence,
          } : null),
          bufferSize: _waveBuffer.length,
        },
        imu: {
          audit: _getImuAuditReport(),
        },
        pypilot: {
          connected: _pypilotLastMsgMs > 0 && (now - _pypilotLastMsgMs) < 5000,
          lastMsgAgeMs: _pypilotLastMsgMs > 0 ? now - _pypilotLastMsgMs : null,
          host: _pypilotHost,
          port: _pypilotPort,
          enabled: _pypilotEnabled,
        },
      };

      // Rev649: clave correcta del cache es "anchorWatch" (no "anchor-watch").
      try {
        const anchorState = await ihmCache.get("anchorWatch") as any;
        bag.anchor = anchorState ? {
          anchored: !!anchorState.anchored,
          anchoredSinceMs: anchorState.anchoredSinceMs ?? null,
          anchorPosition: maskPosition(anchorState.anchorPosition),
          swingRadiusM: anchorState.swingRadiusM ?? null,
          alarmRadiusM: anchorState.alarmRadiusM ?? null,
          chainDeployedM: anchorState.chainDeployedM ?? null,
        } : null;
      } catch { bag.anchor = null; }

      // Config alarmas.
      try {
        const alarmaCfg = await ihmCache.get("alarmaConfig") as any;
        bag.alarma = alarmaCfg ? {
          enabled: !!alarmaCfg.enabled,
          alertOnArrival: alarmaCfg.alertOnArrival,
          alertBeforeGrounding: alarmaCfg.alertBeforeGrounding,
          minutesBefore: alarmaCfg.minutesBefore,
          safetyMargin: alarmaCfg.safetyMargin,
        } : null;
      } catch { bag.alarma = null; }

      // Config calado (sensible: mostrar valores, sin redactar — es info técnica del barco).
      try {
        const caladoCfg = await ihmCache.get("caladoConfig") as any;
        bag.calado = caladoCfg ? {
          draft: caladoCfg.draft,
          safetyMargin: caladoCfg.safetyMargin,
          draftSource: caladoCfg.draftSource,
        } : null;
      } catch { bag.calado = null; }

      // Grounding risk actual (sin coords).
      bag.groundingRisk = _currentGroundingRisk ? {
        risk: (_currentGroundingRisk as any).risk,
        physicalRisk: (_currentGroundingRisk as any).physicalRisk,
        expectedMinDepth: (_currentGroundingRisk as any).expectedMinDepth,
        depthNow: (_currentGroundingRisk as any).depthNow,
        effectiveDraft: (_currentGroundingRisk as any).effectiveDraft,
        operationalMode: (_currentGroundingRisk as any).operationalMode,
      } : null;

      // Idioma / unidades.
      try {
        const lang = await ihmCache.get("lang");
        const units = await ihmCache.get("unitsSystem");
        bag.settings = { lang, units };
      } catch { bag.settings = null; }

      // Weather advisory.
      bag.weatherAdvisoryEnabled = _weatherAdvisoryEnabled;

      // Telegram (SIN token, sin chat_id — solo si está configurado).
      bag.telegram = {
        botTokenConfigured: !!_telegramBotToken,
        botToken: _telegramBotToken ? maskString(_telegramBotToken) : null,
        chatIdConfigured: !!(_telegramChatId || _telegramChatIdCached),
        chatId: (_telegramChatId || _telegramChatIdCached) ? maskString(_telegramChatId || _telegramChatIdCached) : null,
      };

      /* Rev740 (feedback Carlos "actualiza el json de debug"): sección
         aisstream — estado del WS, contadores, bbox, targets en cache.
         Token enmascarado. Útil para diagnosticar el "no veo targets". */
      try {
        let tokenSetInProps = false;
        try {
          const rp = (app as any).readPluginOptions?.();
          const cfg = (rp && rp.configuration) || {};
          tokenSetInProps = !!cfg.aisstreamToken;
        } catch { /* defensive */ }
        const stats = _aisstreamHandle?.getStats?.() ?? null;
        let aisstreamTargetsInDB = 0;
        try {
          for (const e of Object.values(_aisKnownDB) as any[]) {
            if (e && e.source === "aisstream") aisstreamTargetsInDB++;
          }
        } catch { /* defensive */ }
        bag.aisstream = {
          tokenSetInProps,
          clientRunning: !!_aisstreamHandle,
          connected: stats?.connected ?? false,
          receivedMsgs: stats?.received ?? 0,
          acceptedMsgs: stats?.accepted ?? 0,
          lastMsgAgeMs: stats?.lastMsgMs ? (now - stats.lastMsgMs) : null,
          boundingBox: stats?.boundingBox ?? null,
          targetsInDB: aisstreamTargetsInDB,
          /* Rev746: motivo del último fallo del WS (cert expired,
             ECONNREFUSED, DNS, etc.) para diagnóstico sin SSH. */
          lastError: stats?.lastError ?? null,
          lastErrorAgeMs: stats?.lastErrorMs ? (now - stats.lastErrorMs) : null,
        };
      } catch { bag.aisstream = null; }

      // PIN sessions info (nº de PINs y sesiones, SIN los hashes ni los alias
      // completos — solo iniciales).
      try {
        const pins = (await ihmCache.get("securityPins") as any[]) ?? [];
        bag.pinSecurity = {
          pinsCount: Array.isArray(pins) ? pins.length : 0,
          hasMaster: Array.isArray(pins) && pins.some((p: any) => p?.level === "master"),
          guests: Array.isArray(pins) ? pins.filter((p: any) => p?.level !== "master").length : 0,
        };
      } catch { bag.pinSecurity = null; }

      // Rev650: la estación activa se publica como SK path `environment.tide.
      // stationName` y `.stationId`. Los leemos directamente.
      try {
        const nameRaw = app.getSelfPath("environment.tide.stationName");
        const idRaw = app.getSelfPath("environment.tide.stationId");
        const readVal = (raw: any): any => {
          if (raw == null) return null;
          if (typeof raw === "object" && "value" in raw) return raw.value;
          return raw;
        };
        const name = readVal(nameRaw);
        const id = readVal(idRaw);
        bag.tideStation = (name || id) ? {
          id: id ? String(id) : null,
          name: name ? String(name) : null,
        } : null;
      } catch { bag.tideStation = null; }

      // Rev649: MBTiles — la clave real del cache es "mbtilesDir".
      try {
        const mbDir = await ihmCache.get("mbtilesDir") as string | undefined;
        bag.mbtiles = mbDir ? {
          dir: mbDir,
          note: "mbtiles directory configured",
        } : { configured: false };
      } catch { bag.mbtiles = null; }

      // Dependencies runtime versions.
      try {
        const pkg = esmRequire("../package.json") as any;
        bag.dependencies = pkg.dependencies ?? {};
      } catch { bag.dependencies = null; }

      // Rev648 (feedback Carlos: diagnóstico integral — SK version, OP, RAM,
      // load, uptime, memoria del plugin). Info que ayuda a saber si la Pi
      // está saturada, qué versiones tiene el usuario, etc.
      try {
        const os = await import("os");
        const totalMB = Math.round(os.totalmem() / 1024 / 1024);
        const freeMB  = Math.round(os.freemem()  / 1024 / 1024);
        let skVersion: string | null = null;
        try {
          const skPkg = esmRequire("signalk-server/package.json") as any;
          skVersion = skPkg?.version ?? null;
        } catch { /* ignore */ }
        // Rev649: detección OpenPlotter robusta. OP no publica un archivo
        // canónico de versión — busco varios paths + dpkg como fallback.
        let opVersion: string | null = null;
        try {
          const fs = await import("fs");
          const candidates = [
            "/boot/openplotter/version.txt",
            "/etc/openplotter/version",
            "/etc/openplotter-version",
            "/etc/openplotter_version",
            "/boot/openplotter-version",
            "/home/pi/.openplotter/version",
          ];
          for (const p of candidates) {
            try {
              if (fs.existsSync(p)) { opVersion = String(fs.readFileSync(p, "utf8")).trim().slice(0, 40); break; }
            } catch { /* ignore */ }
          }
          // Fallback: dpkg-query
          if (!opVersion) {
            try {
              const out = (await execText("dpkg-query -W -f='${Version}' openplotter-settings 2>/dev/null", 1500)).trim();
              if (out) opVersion = "opkg-settings:" + out.slice(0, 30);
            } catch { /* ignore */ }
          }
          // Fallback más simple: leer os-release por si trae info.
          if (!opVersion) {
            try {
              if (fs.existsSync("/etc/os-release")) {
                const rel = fs.readFileSync("/etc/os-release", "utf8");
                const m = rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
                if (m) opVersion = "os:" + m[1].slice(0, 40);
              }
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        bag.runtime = {
          nodeVersion: process.version,
          signalkVersion: skVersion,
          openplotterVersion: opVersion,
          platform: process.platform,
          arch: process.arch,
          hostname: os.hostname().replace(/[a-zA-Z0-9-]{2,}/g, (m: string) => m.length > 4 ? m.slice(0, 2) + "XX" : m),
          uptimeSec: Math.round(process.uptime()),
          osUptimeSec: Math.round(os.uptime()),
          loadAvg: os.loadavg(),
          cpuCount: os.cpus().length,
          memoryMB: {
            totalSystem: totalMB,
            freeSystem: freeMB,
            usedSystemPct: totalMB > 0 ? Math.round(((totalMB - freeMB) / totalMB) * 100) : null,
            pluginRss: Math.round(process.memoryUsage().rss / 1024 / 1024),
            pluginHeapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
            pluginHeapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
          },
        };
        // Rev884: audit de las estructuras internas del plugin. Sirve para
        // discriminar entre "leak en algo mío" (tamaño creciendo aquí) y
        // "leak fuera" (todo estable aquí pero heap V8 sigue subiendo).
        try {
          const mu = process.memoryUsage();
          (bag.runtime as any).heapAudit = {
            trackPoints: trackPoints.length,
            aisKnownDB: Object.keys(_aisKnownDB).length,
            aisIdentityLastPub: _aisIdentityLastPub.size,  // Rev886
            aisIdentityEnrich: { ..._aisIdentityStats },   // Rev886
            aisOnlineSeen: _aisOnlineSeen.size,
            aisFirstInZoneAt: _aisFirstInZoneAt.size,
            waveHistBins: _waveHistBins.length,
            waveBufferSize: _waveBuffer.length,
            activityLog: _activityLog.length,
            pypilotRawSamples: _pypilotRawSamples.length,
            skPathsRateWindow: _skPathsRateWindow.length,    // Rev890
            gustBuffer: _gustBuffer.length,                  // Rev890
            accelBuffer: _accelBuffer.length,                // Rev890
            navCtxBuffer: _navCtxBuffer.length,              // Rev890
            depthHistory: depthHistory.length,               // Rev890
            imuRecentTs: (() => { try { return (_imuManager as any)?.sources?.map((x: any) => (x._recentTs || []).length); } catch { return null; } })(),   // Rev890
            navtileRamCache: _navtileRamCache.size,
            navtileInFlight: _navtileInFlight.size,
            publishedPaths: PUBLISHED_PATHS.size,
            skValNoTimestampWarnedFor: _skValNoTimestampWarnedFor.size,
            coefTableCache: COEF_TABLE_CACHE.size,
            externalMB: Math.round(mu.external / 1024 / 1024),
            arrayBuffersMB: Math.round(((mu as any).arrayBuffers ?? 0) / 1024 / 1024),
          };
        } catch { /* audit non-critical */ }
      } catch { /* ignore */ }

      // Rev650/Rev651: enabled real. En SignalK el archivo raíz de config
      // es `settings.json`, pero además cada plugin habilitado tiene su
      // propio archivo en `plugin-config-data/<pluginId>.json` (dependiendo
      // de la versión de SK). Y el propio settings.json a veces vive en:
      //   - $SIGNALK_NODE_CONF_DIR/settings.json
      //   - ~/.signalk/settings.json
      //   - app.getDataDirPath()/.. (junto al pluginId)
      // Además, el ihmCache local del plugin tiene su propio dir; el conf de
      // SK está un nivel más arriba. Probamos todos.
      const enabledMap: Map<string, boolean> = new Map();
      let enabledSource: string | null = null;
      try {
        const fsX = await import("fs");
        const pathX = await import("path");
        const osX = await import("os");
        const homedirX = osX.homedir();
        const candidates: string[] = [];
        if (process.env.SIGNALK_NODE_CONF_DIR) candidates.push(pathX.join(process.env.SIGNALK_NODE_CONF_DIR, "settings.json"));
        candidates.push(pathX.join(homedirX, ".signalk", "settings.json"));
        candidates.push("/home/pi/.signalk/settings.json");
        candidates.push("/root/.signalk/settings.json");
        // Fallback: derivar del dataDirPath del plugin (padre × 2).
        try {
          const dd = app.getDataDirPath();
          if (dd) candidates.push(pathX.join(dd, "..", "..", "settings.json"));
        } catch { /* ignore */ }
        for (const p of candidates) {
          try {
            if (fsX.existsSync(p)) {
              const raw = fsX.readFileSync(p, "utf8");
              const cfg = JSON.parse(raw);
              const pluginList = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
              for (const pl of pluginList) {
                if (typeof pl?.id === "string") enabledMap.set(pl.id, pl.enabled === true);
              }
              if (enabledMap.size > 0) { enabledSource = p; break; }
            }
          } catch { /* ignore */ }
        }
        // Fallback si settings.json no tenía plugins[]: escanear
        // plugin-config-data/*.json (existe uno por plugin habilitado).
        if (enabledMap.size === 0) {
          const pcdCandidates: string[] = [];
          if (process.env.SIGNALK_NODE_CONF_DIR) pcdCandidates.push(pathX.join(process.env.SIGNALK_NODE_CONF_DIR, "plugin-config-data"));
          pcdCandidates.push(pathX.join(homedirX, ".signalk", "plugin-config-data"));
          pcdCandidates.push("/home/pi/.signalk/plugin-config-data");
          try {
            const dd = app.getDataDirPath();
            if (dd) pcdCandidates.push(pathX.join(dd, "..", "..", "plugin-config-data"));
          } catch { /* ignore */ }
          for (const dir of pcdCandidates) {
            try {
              if (!fsX.existsSync(dir)) continue;
              // Rev652: SignalK guarda los plugin-config para scope packages
              // con la barra en el path físico. Ejemplos vistos:
              //   plugin-config-data/@signalk/set-system-time.json
              //   plugin-config-data/@signalk/@signalk-tracks-plugin.json
              // Escaneamos también los subdirectorios que empiezan por "@".
              const readPluginFile = (fullPath: string, id: string) => {
                try {
                  const raw = fsX.readFileSync(fullPath, "utf8");
                  const cfg = JSON.parse(raw);
                  const en = cfg?.enabled;
                  if (typeof en === "boolean") enabledMap.set(id, en);
                  else enabledMap.set(id, true);
                } catch { /* ignore */ }
              };
              const files = fsX.readdirSync(dir, { withFileTypes: true });
              for (const f of files) {
                if (f.isDirectory() && f.name.startsWith("@")) {
                  // Scope directory: e.g. plugin-config-data/@signalk/*.json
                  try {
                    const scopeDir = pathX.join(dir, f.name);
                    for (const sub of fsX.readdirSync(scopeDir)) {
                      if (!sub.endsWith(".json")) continue;
                      const bare = sub.slice(0, -5);
                      const id = `${f.name}/${bare}`;
                      readPluginFile(pathX.join(scopeDir, sub), id);
                    }
                  } catch { /* ignore */ }
                  continue;
                }
                if (!f.isFile() || !f.name.endsWith(".json")) continue;
                const id = f.name.slice(0, -5);
                readPluginFile(pathX.join(dir, f.name), id);
              }
              if (enabledMap.size > 0) { enabledSource = "plugin-config-data:" + dir; break; }
            } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }

      // Rev650: (bonus) usamos el mismo enabledMap para redefinir la detección
      // del set-system-time — más fiable que el HTTP /skServer/plugins/ que
      // requiere auth.
      try {
        for (const [id, en] of enabledMap.entries()) {
          if (id.includes("set-system-time")) {
            _setSystemTimePluginActive = en;
            _setSystemTimePluginCheckedAt = Date.now();
            break;
          }
        }
      } catch { /* ignore */ }
      bag.setSystemTimePlugin = {
        active: _setSystemTimePluginActive,
        checkedAtMs: _setSystemTimePluginCheckedAt,
      };

      // Rev649: listado de plugins SK vía filesystem. El endpoint
      // /skServer/plugins/ requiere autenticación (Rev648 devolvía vacío) —
      // en cambio, cualquier plugin instalado tiene su carpeta en
      // ~/.signalk/node_modules/ o /usr/lib/node_modules/. Escaneamos ambos
      // y filtramos por package.json que declare la key `signalk` o el
      // keyword `signalk-node-server-plugin`.
      try {
        const fs = await import("fs");
        const path = await import("path");
        const homedir = (await import("os")).homedir();
        const roots = [
          path.join(homedir, ".signalk", "node_modules"),
          "/usr/lib/node_modules",
          "/usr/local/lib/node_modules",
        ];
        const plugins: Array<{ id: string; version: string | null; enabled: boolean | null; scope?: string }> = [];
        const seen = new Set<string>();
        const scanDir = (dir: string) => {
          if (!fs.existsSync(dir)) return;
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const e of entries) {
            if (!e.isDirectory()) continue;
            // Scope package like @signalk/*.
            if (e.name.startsWith("@")) {
              const scopeDir = path.join(dir, e.name);
              try {
                for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
                  if (sub.isDirectory()) checkPackage(path.join(scopeDir, sub.name), `${e.name}/${sub.name}`);
                }
              } catch { /* ignore */ }
              continue;
            }
            checkPackage(path.join(dir, e.name), e.name);
          }
        };
        const checkPackage = (pkgDir: string, id: string) => {
          const key = id;
          if (seen.has(key)) return;
          const pkgJsonPath = path.join(pkgDir, "package.json");
          if (!fs.existsSync(pkgJsonPath)) return;
          try {
            const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
            const kwds: string[] = Array.isArray(pkg.keywords) ? pkg.keywords : [];
            const isPlugin = !!pkg.signalk
              || kwds.some((k) => typeof k === "string" && (k.includes("signalk-plugin") || k.includes("signalk-node-server-plugin") || k.includes("signalk-webapp")));
            if (!isPlugin) return;
            seen.add(key);
            // Rev650/Rev653: enabled real desde el settings.json de SK.
            // Rev653 fix: SK guarda los archivos de plugin-config-data flat
            // sin el prefijo `@scope/` para los scope packages. Lookup fuzzy:
            //   1) key exacta (id completo con scope).
            //   2) basename tras `/` (ej. "set-system-time" de "@signalk/set-system-time").
            let enabled: boolean | null;
            if (enabledMap.has(id)) {
              enabled = !!enabledMap.get(id);
            } else if (id.includes("/")) {
              const bare = id.slice(id.lastIndexOf("/") + 1);
              enabled = enabledMap.has(bare) ? !!enabledMap.get(bare) : null;
            } else {
              enabled = null;
            }
            plugins.push({
              id,
              version: typeof pkg.version === "string" ? pkg.version : null,
              enabled,
            });
          } catch { /* ignore */ }
        };
        for (const r of roots) scanDir(r);
        bag.signalkPlugins = {
          count: plugins.length,
          enabledCount: plugins.filter(p => p.enabled === true).length,
          enabledSource,  // path del archivo/dir del que leímos el flag enabled (debug)
          list: plugins,
        };
      } catch { bag.signalkPlugins = null; }

      // Rev648: AIS — cuántos MMSI conocidos en la base local del plugin.
      // Diagnóstico: 0 targets = no hay feed AIS (no receptor, o receptor
      // offline). >0 = SÍ hay feed.
      try {
        const aisTargets = _aisKnownDB ? Object.keys(_aisKnownDB).length : 0;
        bag.ais = {
          targetsKnown: aisTargets,
          hasAisFeed: aisTargets > 0,
        };
      } catch { bag.ais = null; }

      // Rev648: paths SK adicionales — sonda, sensor viento/veleta, presión,
      // temperaturas, GPS quality. La lista _SK_PATHS_TO_AUDIT ya tenía las
      // primeras; añadimos aquí más para el diagnóstico.
      const skPathsExtra = [
        "environment.wind.speedApparent",
        "environment.wind.angleApparent",
        "environment.outside.pressure",
        "environment.outside.temperature",
        "environment.water.temperature",
        "navigation.gnss.satellites",
        "navigation.gnss.horizontalDilution",
        "navigation.gnss.methodQuality",
        "navigation.rateOfTurn",
        "navigation.attitude",
        "navigation.acceleration",
      ];

      // Rutas SK críticas — con age y valor plano (position enmascarado).
      const skPaths: Record<string, any> = {};
      const allPaths = [..._SK_PATHS_TO_AUDIT, ...skPathsExtra];
      for (const p of allPaths) {
        try {
          const raw = app.getSelfPath(p);
          const shape = _classifyShape(raw);
          let sample = shape.sampleValue;
          if (p === "navigation.position" && sample && typeof sample === "object") {
            sample = {
              latitude: maskCoord((sample as any).latitude),
              longitude: maskCoord((sample as any).longitude),
              _redacted: "coords rounded to 0.1° for privacy",
            };
          }
          skPaths[p] = { shape: shape.shape, ageMs: shape.ageMs, sample };
        } catch { /* ignore */ }
      }
      bag.skPaths = skPaths;

      // Rev649/Rev653: pings a servicios externos. Timeout 3000 ms (subido
      // desde 1500 ms tras ver false-positive timeouts en red 4G/Tailscale
      // con RTT alto). GET en vez de HEAD (algunos servidores responden más
      // rápido a GET). Descartamos el body en cuanto llega la primera línea.
      const pingUrls: Array<[string, string]> = [
        ["ihm",       "https://ideihm.covam.es"],
        ["openMeteo", "https://api.open-meteo.com"],
        ["github",    "https://github.com"],
        ["npmjs",     "https://registry.npmjs.org"],
      ];
      const pingResults: Record<string, { ok: boolean; ms: number | null; error?: string; status?: number }> = {};
      await Promise.all(pingUrls.map(async ([key, url]) => {
        const t0 = Date.now();
        try {
          const https = await import("https");
          const result = await new Promise<{ status: number }>((resolve, reject) => {
            const u = new URL(url);
            const req = https.request(
              { host: u.hostname, port: 443, path: "/", method: "GET", timeout: 3000 },
              (r: any) => {
                resolve({ status: r.statusCode || 0 });
                r.destroy();
              }
            );
            req.on("error", (e: any) => reject(e));
            req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
            req.end();
          });
          pingResults[key] = { ok: true, ms: Date.now() - t0, status: result.status };
        } catch (e: any) {
          pingResults[key] = { ok: false, ms: null, error: String(e?.code || e?.message || "err").slice(0, 40) };
        }
      }));
      bag.internetPings = pingResults;

      bag.durationMs = Date.now() - started;
      bag.serverTimeMs = now;
      res.json(bag);
    });

    // Rev884: dump del heap V8 a disco para diagnosis de leaks. Protegido por
    // requireControlAccess (solo master PIN). El write bloquea el event loop
    // ~1-3 s por cada 100 MB de heap. El file resultante se puede abrir en
    // Chrome DevTools (Memory → Load).
    //
    // SAFETY GUARD: writeHeapSnapshot duplica temporalmente el heap en RAM
    // durante la serializacion. Si `available` < `heapUsed * 1.5` se rechaza
    // con 409 — no queremos volver a tumbar la Pi (incidente 2026-09-23). El
    // caller puede pasar `?force=1` para saltar el guard bajo su responsabilidad.
    expressApp.post("/signalk-mareas-ihm/api/heap-snapshot", requireControlAccess, async (req: any, res: any) => {
      try {
        const mu = process.memoryUsage();
        const heapUsedMB = Math.round(mu.heapUsed / 1024 / 1024);
        const osX = await import("os");
        const availMB = Math.round(osX.freemem() / 1024 / 1024);
        const requiredMB = Math.ceil(heapUsedMB * 1.5);
        // Rev901 (auditoría Gemini #6): con la capa PIN apagada, cualquiera
        // podía pedir un volcado con force y tumbar Signal K. force solo con
        // sesión de maestro o de administrador de Signal K.
        const _pinS = (global as any)._ihmPinSessionCheck?.(req);
        const trusted = (_pinS?.valid && _pinS?.isMaster) || req?.skPrincipal?.permissions === "admin";
        const force = trusted && (req?.query?.force === "1" || req?.body?.force === true);
        if (!force && availMB < requiredMB) {
          return res.status(409).json({
            ok: false,
            error: "INSUFFICIENT_RAM",
            heapUsedMB, availableMB: availMB, requiredMB,
            hint: `Snapshot may crash the Pi. Restart SK to shrink heap first, or POST with ?force=1 at your own risk.`,
          });
        }
        const v8 = await import("v8");
        const fsX = await import("fs");
        const pathX = await import("path");
        const ts = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
        const outFile = pathX.join("/tmp", `mareas-heap-${ts}-${process.pid}.heapsnapshot`);
        const t0 = Date.now();
        const written = v8.writeHeapSnapshot(outFile);
        const durMs = Date.now() - t0;
        let sizeBytes = 0;
        try { sizeBytes = fsX.statSync(written).size; } catch { /* ignore */ }
        const muAfter = process.memoryUsage();
        return res.json({
          ok: true,
          file: written,
          sizeBytes,
          sizeMB: Math.round(sizeBytes / 1024 / 1024),
          durMs,
          heapAtDump: {
            rss: Math.round(muAfter.rss / 1024 / 1024),
            heapUsed: Math.round(muAfter.heapUsed / 1024 / 1024),
            heapTotal: Math.round(muAfter.heapTotal / 1024 / 1024),
            external: Math.round(muAfter.external / 1024 / 1024),
          },
          hint: `scp pi@<host>:${written} ./ then open in Chrome DevTools → Memory → Load`,
        });
      } catch (e: any) {
        return res.status(500).json({ ok: false, error: e?.message ?? "unknown" });
      }
    });

    // Rev575 (feedback Carlos 2026-06-26): F1 capa acceso opcional.
    // Rev586 (refactor radical, feedback Carlos): SIN SK auth.
    //
    // GET /api/access devuelve { securityEnabled, unlocked, isMaster, alias,
    // hasPins }. Frontend usa esto para pintar candado / banner / botones y
    // decidir qué partes de Config son visibles para invitados.
    expressApp.get("/signalk-mareas-ihm/api/access", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const session = getPinSessionFromReq(req);
      let hasPins = false;
      let expiresMs: number | null = null;
      let notes: string = "";
      // Rev606 (feedback Carlos: "invitado no ve tiempo restante en config"):
      // exponemos también sessionExpiresMs (cookie TTL).
      let sessionExpiresMs: number | null = null;
      try {
        const pins = await loadPins();
        hasPins = pins.length > 0;
        if (session.valid && session.alias) {
          const me = pins.find(p => p.alias === session.alias);
          if (me) {
            expiresMs = me.expiresMs;
            notes = me.notes || "";
          }
          // Tomar expiresMs de la cookie actual desde el Map.
          const ch = req.headers.cookie as string | undefined;
          if (ch) {
            const m = /(?:^|; )ihm_pin_session=([a-f0-9]+)/.exec(ch);
            if (m) {
              const s = _pinSessions.get(m[1]);
              if (s) sessionExpiresMs = s.expiresMs;
            }
          }
        }
      } catch {}
      res.json({
        securityEnabled: getSecurityLayerEnabled(),
        unlocked: !!session.valid,
        isMaster: !!session.isMaster,
        alias: session.alias || null,
        level: session.level || null,
        hasPins: hasPins,
        expiresMs: expiresMs,
        notes: notes,
        sessionExpiresMs: sessionExpiresMs,
      });
    });
    // GET del estado del toggle de la capa. Público.
    expressApp.get("/signalk-mareas-ihm/api/access/security-layer", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      res.json({ enabled: getSecurityLayerEnabled(), skSecurity: skSecurityEnabled() });
    });
    // POST para cambiar el toggle.
    //   - Activar primera vez sin maestro creado → 409 NO_MASTER (UI debe
    //     pedir crear el maestro primero).
    //   - Activar con maestro creado → SOLO maestro autenticado.
    //   - Desactivar con capa ON → SOLO maestro autenticado.
    //   - Desactivar con capa ya OFF → no-op público (idempotente).
    expressApp.post("/signalk-mareas-ihm/api/access/security-layer", requireSkWrite, async (req: any, res: any) => {
      const body = req.body || {};
      const desired = body.enabled === true || body.enabled === "true";
      const current = getSecurityLayerEnabled();
      if (desired === current) { res.json({ ok: true, enabled: current }); return; }
      try {
        const pins = await loadPins();
        // Si no hay maestro creado, no se puede activar la capa.
        if (desired && pins.length === 0) {
          res.status(409).json({ ok: false, error: "NO_MASTER", enabled: current });
          return;
        }
        // Si ya hay maestro, cambiar el toggle requiere cookie de maestro.
        if (pins.length > 0) {
          const session = getPinSessionFromReq(req);
          if (!session.valid || !session.isMaster) {
            res.status(403).json({ ok: false, error: "MASTER_REQUIRED", enabled: current });
            return;
          }
        }
        setSecurityLayerEnabled(desired);
        try { await ihmCache.set("securityLayerEnabled", desired); } catch {}
        res.json({ ok: true, enabled: getSecurityLayerEnabled() });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "TOGGLE_ERROR", message: e?.message ?? "unknown" });
      }
    });

    // Rev586 (refactor radical, feedback Carlos):
    //
    // Modelo de seguridad de DOS niveles, SIN SignalK auth en juego:
    //
    //   - PIN MAESTRO: el primer PIN que se crea. Sirve para:
    //       · activar / desactivar la capa de seguridad,
    //       · añadir o borrar otros PINs,
    //       · y también como PIN de uso normal (desbloquea el barco).
    //
    //   - PINs INVITADO: los que añade el maestro. Solo desbloquean uso;
    //       NO pueden tocar la capa ni gestionar PINs.
    //
    // Storage: ihmCache `securityPins` = Array<{alias, hash, createdMs, isMaster}>.
    // El maestro se identifica con `isMaster:true` (el primero creado).
    // Migración: si existe `securityPinHash` (string Rev578-582), migra como
    // maestro y borra la entrada vieja.
    //
    // Cookie `ihm_pin_session=<token>` HttpOnly TTL 30 min, almacena el alias
    // y si es maestro. El middleware requireControlAccess SOLO acepta cookie
    // PIN (cualquier nivel). NO consulta SignalK loginStatus.
    // Rev589 (feedback Carlos): PIN avanzado.
    //   level: 'master' | 'full' | 'self'
    //     - master: el primer PIN, gestiona todo.
    //     - full: invitado con permisos plenos de uso (puede levar el ancla
    //       de quien sea, igual que el maestro).
    //     - self: invitado con permisos limitados; SOLO puede actuar sobre
    //       las acciones que él mismo inició (p.ej. levar el ancla que él
    //       fondeó). El maestro siempre puede actuar sobre las acciones de
    //       sus invitados.
    //   notes: texto libre (≤120 caracteres). Descripción del PIN.
    //   expiresMs: epoch ms tras el cual el PIN deja de ser válido. null
    //     = sin caducidad.
    // Rev596 (feedback Carlos "menos es más"): eliminado nivel "self" y
    // ownership del ancla. Ahora solo hay 2 roles: master (gestiona) y full
    // (usa todo igual que el maestro). Nivel se conserva en el modelo por
    // si en el futuro se reintroducen niveles; siempre vale "master"|"full".
    interface SecurityPin {
      alias: string;
      hash: string;
      pin?: string;
      createdMs: number;
      isMaster: boolean;
      level: "master" | "full";
      notes: string;
      expiresMs: number | null;
      // Rev621 (feedback Carlos: "en Usuarios registrados poner Creado /
      // Validez hasta / Último acceso"): timestamp del último unlock
      // exitoso. null si nunca ha entrado (recién creado).
      lastAccessMs?: number | null;
      // Rev735 (feedback Carlos "el guest puede editarse si Master le da
      // ese permiso"): permisos granulares por PIN. Default vacío =
      // guest solo lee sus propios fondeos/favoritos. El master siempre
      // tiene TODOS los permisos implícitamente.
      permissions?: {
        editAnchorages?: boolean;  // crear/borrar sus propios favoritos + entradas history
      };
    }
    const PIN_SALT = "ihm-mareas-2026-local";
    const PIN_SESSION_TTL_MS = 30 * 60 * 1000;
    // Rev596 (feedback Carlos: "el master con 30 min de sesión no tiene sentido"):
    // el maestro mantiene sesión de larga duración (1 año). Los invitados
    // siguen con TTL corto (30 min). Si el maestro quiere salir → botón
    // explícito "Cerrar sesión PIN".
    const PIN_SESSION_MASTER_TTL_MS = 365 * 24 * 60 * 60 * 1000;
    function hashPin(pin: string): string {
      return crypto.createHash("sha256").update(String(pin) + PIN_SALT).digest("hex");
    }
    async function loadPins(): Promise<SecurityPin[]> {
      try {
        const legacy = await ihmCache.get("securityPinHash") as string | null;
        const arr = await ihmCache.get("securityPins") as any[] | null;
        const out: SecurityPin[] = Array.isArray(arr)
          ? arr.filter(p => p && typeof p.hash === "string").map((p, i) => {
              const isMaster = i === 0 ? true : !!p.isMaster;
              return {
                alias: String(p.alias || "PIN"),
                hash: String(p.hash),
                pin: typeof p.pin === "string" ? p.pin : undefined,
                createdMs: Number(p.createdMs) || Date.now(),
                isMaster,
                // Rev596: nivel simplificado a master/full. Migra "self" → "full".
                level: isMaster ? "master" : "full",
                notes: typeof p.notes === "string" ? p.notes : "",
                expiresMs: typeof p.expiresMs === "number" ? p.expiresMs : null,
                // Rev621: último acceso.
                lastAccessMs: typeof p.lastAccessMs === "number" ? p.lastAccessMs : null,
                // Rev735: permisos granulares. Cargados tal cual del cache,
                // default undefined (equivale a todos false para guests).
                permissions: (p.permissions && typeof p.permissions === "object")
                  ? { editAnchorages: !!p.permissions.editAnchorages }
                  : undefined,
              } as SecurityPin;
            })
          : [];
        if (typeof legacy === "string" && legacy.length === 64 && !out.some(p => p.hash === legacy)) {
          out.push({
            alias: "Maestro", hash: legacy, createdMs: Date.now(),
            isMaster: true, level: "master", notes: "", expiresMs: null,
          });
          await ihmCache.set("securityPins", out);
          await ihmCache.set("securityPinHash", null);
        }
        // Garantía: si hay PINs, exactamente uno es maestro (el primero).
        if (out.length > 0) {
          out.forEach((p, i) => {
            p.isMaster = (i === 0);
            if (p.isMaster) p.level = "master";
            else if (p.level === "master") p.level = "full";
          });
        }
        return out;
      } catch { return []; }
    }
    async function savePins(arr: SecurityPin[]): Promise<void> {
      await ihmCache.set("securityPins", arr);
    }
    // Cookie sesión PIN.
    // Rev594 (feedback Carlos: "no queda claro quien tiene el PIN metido ni
    // con qué dispositivo"): cada sesión guarda además IP y user-agent
    // resumido. El maestro puede listar todas las sesiones activas y
    // revocarlas selectivamente.
    interface PinSession {
      alias: string;
      isMaster: boolean;
      level: SecurityPin["level"];
      createdMs: number;
      expiresMs: number;
      ip: string;
      device: string;
    }
    const _pinSessions = new Map<string, PinSession>();
    // Rev901 (auditoría D06): borrar un PIN o cambiarlo no cerraba sus
    // sesiones; quien ya estaba dentro seguía con permisos hasta 1 año.
    // keepTok = la sesión de quien hace el cambio (el maestro cambiando su PIN).
    function _dropPinSessionsOf(alias: string, keepTok: string | null): number {
      let n = 0;
      for (const tok of Array.from(_pinSessions.keys())) {
        if (tok !== keepTok && _pinSessions.get(tok)?.alias === alias) { _pinSessions.delete(tok); n++; }
      }
      if (n > 0) void _persistPinSessions();
      return n;
    }
    function _pinTokFromReq(req: any): string | null {
      const m = /(?:^|; )ihm_pin_session=([a-f0-9]+)/.exec(String(req?.headers?.cookie || ""));
      return m ? m[1] : null;
    }
    // Rev790: persistir sesiones PIN en disco para que sobrevivan restarts
    // del server (bug Carlos 2026-07-28: cada deploy -Restart borraba las
    // sesiones activas, y los visores seguían con la cookie muerta →
    // backend los veía como sin sesión y aplicaba permisos de compat).
    async function _persistPinSessions(): Promise<void> {
      try {
        const dump: Record<string, PinSession> = {};
        for (const [tok, sess] of _pinSessions.entries()) dump[tok] = sess;
        await ihmCache.set("pinSessions", dump);
      } catch { /* non-fatal */ }
    }
    (async () => {
      try {
        const cached = await ihmCache.get("pinSessions");
        if (cached && typeof cached === "object") {
          const now = Date.now();
          let loaded = 0, skipped = 0;
          for (const [tok, sess] of Object.entries(cached as Record<string, PinSession>)) {
            if (!sess || typeof sess !== "object") { skipped++; continue; }
            if (typeof sess.expiresMs !== "number" || sess.expiresMs < now) { skipped++; continue; }
            _pinSessions.set(tok, sess);
            loaded++;
          }
          if (loaded > 0) app.debug(`[IHM-PIN] Rev790: restored ${loaded} PIN session(s) from disk (skipped ${skipped})`);
        }
      } catch (e: any) {
        app.debug(`[IHM-PIN] sessions load failed: ${e?.message ?? e}`);
      }
    })();
    function _shortDevice(ua: string): string {
      const s = String(ua || "").slice(0, 400);
      if (!s) return "?";
      // Rev607 (feedback Carlos: "Lucia usa Opera Mobile pero sale como
      // Linux · Chrome"): Opera Mobile en Android manda UA que contiene TODO:
      // "Linux; Android; ...; Chrome/...; OPR/...". Regex con | coge la primera
      // coincidencia por posición, no por especificidad → OS=Linux, browser=Chrome.
      // Fix: comprobar en orden de especificidad, más específico primero.
      // OS: Android antes que Linux; iPhone/iPad antes que Macintosh.
      let os = "?";
      if      (/iPhone/i.test(s))    os = "iPhone";
      else if (/iPad/i.test(s))      os = "iPad";
      else if (/Android/i.test(s))   os = "Android";
      else if (/Windows/i.test(s))   os = "Windows";
      else if (/Macintosh|Mac OS X/i.test(s)) os = "Mac";
      else if (/CrOS/i.test(s))      os = "ChromeOS";
      else if (/Linux/i.test(s))     os = "Linux";
      // Browser: OPR/Opera antes que Chrome (Opera se camufla como Chrome);
      // Edge antes que Chrome; Safari solo si no hay Chrome ni Firefox.
      let br = "?";
      if      (/OPR\/|Opera/i.test(s))     br = "Opera";
      else if (/EdgA?\/|Edge/i.test(s))    br = "Edge";
      else if (/Firefox|FxiOS/i.test(s))   br = "Firefox";
      else if (/SamsungBrowser/i.test(s))  br = "Samsung";
      else if (/CriOS|Chrome/i.test(s))    br = "Chrome";
      else if (/Safari/i.test(s))          br = "Safari";
      return `${os} · ${br}`;
    }
    function _resolveClientIp(req: any): string {
      const xf = req.headers?.["x-forwarded-for"];
      if (typeof xf === "string" && xf.length > 0) return xf.split(",")[0].trim();
      return String(req.socket?.remoteAddress || req.ip || "?").replace(/^::ffff:/, "");
    }
    function newPinSession(alias: string, isMaster: boolean, level: SecurityPin["level"], req?: any, pinExpiresMs?: number | null): string {
      const tok = crypto.randomBytes(24).toString("hex");
      const ip = req ? _resolveClientIp(req) : "?";
      const device = req ? _shortDevice(String(req.headers?.["user-agent"] || "")) : "?";
      // Rev600 (feedback Carlos: "lista dice 1D pero sesión dice 30 min"):
      // coherencia total caducidad PIN ↔ cookie sesión.
      //   - Maestro: persistente (1 año).
      //   - Invitado con PIN sin caducidad → cookie persistente (1 año).
      //   - Invitado con PIN con caducidad → cookie hasta esa caducidad.
      //     Sin tope de 30 min (Rev598 lo tenía, era confuso para charters).
      let ttl: number;
      if (isMaster) {
        ttl = PIN_SESSION_MASTER_TTL_MS;
      } else if (pinExpiresMs == null) {
        ttl = PIN_SESSION_MASTER_TTL_MS;
      } else {
        const remaining = pinExpiresMs - Date.now();
        ttl = Math.max(0, remaining);
      }
      _pinSessions.set(tok, {
        alias, isMaster, level,
        createdMs: Date.now(),
        expiresMs: Date.now() + ttl,
        ip, device,
      });
      // Rev790: persistir a disco tras cada sesion nueva. Fire-and-forget.
      void _persistPinSessions();
      return tok;
    }
    function getPinSessionFromReq(req: any): { valid: boolean; alias?: string; isMaster?: boolean; level?: SecurityPin["level"] } {
      const cookieHeader = req.headers.cookie as string | undefined;
      if (!cookieHeader) return { valid: false };
      const m = /(?:^|; )ihm_pin_session=([a-f0-9]+)/.exec(cookieHeader);
      if (!m) return { valid: false };
      const s = _pinSessions.get(m[1]);
      if (!s) return { valid: false };
      if (s.expiresMs < Date.now()) { _pinSessions.delete(m[1]); void _persistPinSessions(); return { valid: false }; }
      return { valid: true, alias: s.alias, isMaster: s.isMaster, level: s.level };
    }
    // Exportar para que el middleware pueda usarlo desde access.ts.
    (global as any)._ihmPinSessionCheck = getPinSessionFromReq;
    // Rev735: helpers globales para atribuir fondeos/favoritos al user
    // activo desde cualquier endpoint fuera de este scope.
    (global as any)._ihmActiveUserAlias = (req: any): string | null => {
      try {
        const s = getPinSessionFromReq(req);
        return s.valid && s.alias ? s.alias : null;
      } catch { return null; }
    };
    (global as any)._ihmActiveUserIsMaster = (req: any): boolean => {
      try {
        const s = getPinSessionFromReq(req);
        return !!(s.valid && s.isMaster);
      } catch { return false; }
    };
    /* Rev735: expone la lista de PINs para chequear permissions.editAnchorages
       desde los endpoints /favorite y /history-delete. */
    (global as any)._ihmGetPins = async () => {
      try { return await loadPins(); } catch { return []; }
    };

    expressApp.get("/signalk-mareas-ihm/api/access/pin-status", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const pins = await loadPins();
      res.json({ hasPin: pins.length > 0, count: pins.length, hasMaster: pins.some(p => p.isMaster) });
    });
    expressApp.get("/signalk-mareas-ihm/api/access/pins", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const pins = await loadPins();
      // Rev603: solo el maestro recibe el PIN en plano. Resto: omitir campo.
      const session = getPinSessionFromReq(req);
      const callerIsMaster = !!(session.valid && session.isMaster);
      res.json(pins.map(p => {
        const base: any = {
          alias: p.alias,
          createdMs: p.createdMs,
          isMaster: p.isMaster,
          level: p.level,
          notes: p.notes,
          expiresMs: p.expiresMs,
          expired: typeof p.expiresMs === "number" && p.expiresMs < Date.now(),
          // Rev621: último acceso.
          lastAccessMs: p.lastAccessMs ?? null,
          // Rev736: permisos granulares. Master siempre implícito true.
          permissions: p.isMaster
            ? { editAnchorages: true }
            : { editAnchorages: !!(p.permissions && p.permissions.editAnchorages) },
        };
        // Rev622 (feedback Carlos): el maestro también ve su propio PIN
        // en su ficha. Coherente con "es el PIN de tu barco". Los invitados
        // NUNCA ven ningún PIN.
        if (callerIsMaster && typeof p.pin === "string") {
          base.pin = p.pin;
        }
        return base;
      }));
    });
    // POST /api/access/pin-set
    //   body: {pin, alias, level?, notes?, expiresMs?}
    //   - Si NO hay PINs → crea el maestro. No requiere cookie. Ignora level
    //     (será 'master').
    //   - Si SÍ hay PINs → requiere cookie de maestro. Crea un PIN invitado.
    expressApp.post("/signalk-mareas-ihm/api/access/pin-set", requireSkWrite, async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const body = req.body || {};
      const pin = String(body.pin || "");
      const alias = String(body.alias || "").trim() || "PIN";
      const notes = String(body.notes || "").slice(0, 500);
      const expiresMsRaw = body.expiresMs;
      const expiresMs = (typeof expiresMsRaw === "number" && expiresMsRaw > 0) ? expiresMsRaw : null;
      // Rev596: nivel siempre "full" para invitados (eliminado "self").
      const guestLevel: SecurityPin["level"] = "full";
      if (!/^\d{4,8}$/.test(pin)) {
        res.status(400).json({ ok: false, error: "PIN_INVALID" });
        return;
      }
      try {
        const pins = await loadPins();
        if (pins.length === 0) {
          const created: SecurityPin = {
            alias, hash: hashPin(pin), pin: pin, createdMs: Date.now(),
            isMaster: true, level: "master", notes: "", expiresMs: null,
            lastAccessMs: Date.now(), // Rev621: primer acceso = ahora.
          };
          pins.push(created);
          await savePins(pins);
          const tok = newPinSession(created.alias, true, "master", req, null);
          const maxAgeSec = Math.floor(PIN_SESSION_TTL_MS / 1000);
          res.setHeader("Set-Cookie", `ihm_pin_session=${tok}; Path=/signalk-mareas-ihm; HttpOnly; Max-Age=${maxAgeSec}; SameSite=Lax`);
          res.json({ ok: true, alias, isMaster: true, level: "master", autoUnlock: true });
          return;
        }
        const session = getPinSessionFromReq(req);
        if (!session.valid || !session.isMaster) {
          res.status(403).json({ ok: false, error: "MASTER_REQUIRED" });
          return;
        }
        if (pins.some(p => p.alias === alias)) {
          res.status(409).json({ ok: false, error: "ALIAS_DUPLICATE" });
          return;
        }
        const h = hashPin(pin);
        if (pins.some(p => p.hash === h)) {
          res.status(409).json({ ok: false, error: "PIN_DUPLICATE" });
          return;
        }
        pins.push({
          alias, hash: h, pin: pin, createdMs: Date.now(),
          isMaster: false, level: guestLevel, notes, expiresMs,
        });
        await savePins(pins);
        res.json({ ok: true, alias, isMaster: false, level: guestLevel });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_SET_ERROR", message: e?.message ?? "unknown" });
      }
    });
    // POST /api/access/pin-update {alias, level?, notes?, expiresMs?}
    //   Solo maestro. No cambia PIN ni alias. expiresMs=null para quitar caducidad.
    expressApp.post("/signalk-mareas-ihm/api/access/pin-update", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const body = req.body || {};
      const alias = String(body.alias || "").trim();
      try {
        const session = getPinSessionFromReq(req);
        if (!session.valid || !session.isMaster) {
          res.status(403).json({ ok: false, error: "MASTER_REQUIRED" });
          return;
        }
        const pins = await loadPins();
        const target = pins.find(p => p.alias === alias);
        if (!target) { res.status(404).json({ ok: false, error: "ALIAS_NOT_FOUND" }); return; }
        // Rev622 (feedback Carlos "no hay forma de editar mi maestro"): el
        // maestro puede editar sus notas y cambiar su PIN. No puede caducar
        // (siempre null) ni cambiar de nivel.
        if (typeof body.notes === "string") target.notes = body.notes.slice(0, 500);
        // Rev736: permisos granulares. Solo aplicables a guests (el master
        // los tiene todos implícitamente).
        if (!target.isMaster && body.permissions && typeof body.permissions === "object") {
          target.permissions = target.permissions || {};
          if (typeof body.permissions.editAnchorages === "boolean") {
            target.permissions.editAnchorages = body.permissions.editAnchorages;
          }
        }
        let expiresChanged = false;
        if (target.isMaster) {
          // Ignorar cualquier expiresMs recibido para el maestro.
          await savePins(pins);
          res.json({ ok: true, alias: target.alias, level: target.level, notes: target.notes, expiresMs: null, permissions: { editAnchorages: true } });
          return;
        }
        if (Object.prototype.hasOwnProperty.call(body, "expiresMs")) {
          const newExp = (typeof body.expiresMs === "number" && body.expiresMs > 0) ? body.expiresMs : null;
          expiresChanged = (newExp !== target.expiresMs);
          target.expiresMs = newExp;
        }
        // Rev596: nivel ya no es editable — todos los invitados son "full".
        await savePins(pins);
        // Rev605 (feedback Carlos: "cambio 1d→30d y la sesión no se actualiza"):
        // si cambió la caducidad del PIN, propagar el nuevo TTL a las
        // sesiones activas del mismo alias. Sin esto, la cookie viva mantiene
        // el TTL original hasta el siguiente login.
        if (expiresChanged) {
          const now = Date.now();
          const newSessionExpires = target.expiresMs == null
            ? now + PIN_SESSION_MASTER_TTL_MS
            : Math.max(0, target.expiresMs - now) + now;
          for (const [tok, s] of _pinSessions.entries()) {
            if (s.alias === target.alias && !s.isMaster) {
              s.expiresMs = newSessionExpires;
              _pinSessions.set(tok, s);
            }
          }
        }
        res.json({ ok: true, alias: target.alias, level: target.level, notes: target.notes, expiresMs: target.expiresMs, permissions: { editAnchorages: !!(target.permissions && target.permissions.editAnchorages) } });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_UPDATE_ERROR", message: e?.message ?? "unknown" });
      }
    });
    // POST /api/access/pin-change-pwd {alias, newPin}
    //   Solo maestro. Cambia el PIN numérico de un invitado (no del maestro:
    //   para eso el maestro debe borrarse a sí mismo... pero no se puede,
    //   así que pin-change-pwd para el maestro está admitido aquí también
    //   PERO requiere la cookie maestro vigente).
    expressApp.post("/signalk-mareas-ihm/api/access/pin-change-pwd", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const body = req.body || {};
      const alias = String(body.alias || "").trim();
      const newPin = String(body.newPin || "");
      if (!/^\d{4,8}$/.test(newPin)) {
        res.status(400).json({ ok: false, error: "PIN_INVALID" });
        return;
      }
      try {
        const session = getPinSessionFromReq(req);
        if (!session.valid || !session.isMaster) {
          res.status(403).json({ ok: false, error: "MASTER_REQUIRED" });
          return;
        }
        const pins = await loadPins();
        const target = pins.find(p => p.alias === alias);
        if (!target) { res.status(404).json({ ok: false, error: "ALIAS_NOT_FOUND" }); return; }
        // Rev623 (feedback Carlos: "el master no puede cambiarse por
        // cualquiera así de fácil"): al cambiar el PIN del maestro, exigir
        // el PIN actual en body.currentPin. Para invitados no hace falta
        // (el maestro decide).
        if (target.isMaster) {
          const currentPin = String(req.body?.currentPin || "");
          if (hashPin(currentPin) !== target.hash) {
            res.status(403).json({ ok: false, error: "CURRENT_PIN_MISMATCH" });
            return;
          }
        }
        const newHash = hashPin(newPin);
        if (pins.some(p => p.alias !== alias && p.hash === newHash)) {
          res.status(409).json({ ok: false, error: "PIN_DUPLICATE" });
          return;
        }
        target.hash = newHash;
        target.pin = newPin;
        await savePins(pins);
        _dropPinSessionsOf(target.alias, _pinTokFromReq(req)); // Rev901 (D06)
        res.json({ ok: true, alias: target.alias });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_CHANGE_PWD_ERROR", message: e?.message ?? "unknown" });
      }
    });
    // POST /api/access/pin-unlock
    //   body: {pin}
    //   - Verifica contra TODOS los PINs (maestro o invitado). Cookie HttpOnly.
    expressApp.post("/signalk-mareas-ihm/api/access/pin-unlock", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const body = req.body || {};
      const pin = String(body.pin || "");
      try {
        const pins = await loadPins();
        if (pins.length === 0) { res.json({ ok: false, error: "NO_PIN_SET" }); return; }
        const h = hashPin(pin);
        const match = pins.find(p => p.hash === h);
        if (!match) { res.status(403).json({ ok: false, error: "PIN_MISMATCH" }); return; }
        // Rev589: caducidad.
        if (typeof match.expiresMs === "number" && match.expiresMs < Date.now()) {
          res.status(403).json({ ok: false, error: "PIN_EXPIRED" });
          return;
        }
        // Rev606 (feedback Carlos: "salen DOS sesiones maestro y puedo
        // revocarme a mí mismo"): limpiar sesiones previas del mismo
        // alias en el mismo IP+device antes de crear la nueva.
        const myIp = _resolveClientIp(req);
        const myDev = _shortDevice(String(req.headers?.["user-agent"] || ""));
        let cleaned = 0;
        for (const [oldTok, oldSession] of Array.from(_pinSessions.entries())) {
          if (oldSession.alias === match.alias && oldSession.ip === myIp && oldSession.device === myDev) {
            _pinSessions.delete(oldTok);
            cleaned++;
          }
        }
        if (cleaned > 0) void _persistPinSessions();
        // Rev621: registrar último acceso.
        match.lastAccessMs = Date.now();
        try { await savePins(pins); } catch {}
        const tok = newPinSession(match.alias, !!match.isMaster, match.level, req, match.expiresMs ?? null);
        const maxAgeSec = Math.floor(PIN_SESSION_TTL_MS / 1000);
        res.setHeader("Set-Cookie", `ihm_pin_session=${tok}; Path=/signalk-mareas-ihm; HttpOnly; Max-Age=${maxAgeSec}; SameSite=Lax`);
        res.json({ ok: true, alias: match.alias, isMaster: !!match.isMaster, level: match.level, ttlMs: PIN_SESSION_TTL_MS });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_UNLOCK_ERROR", message: e?.message ?? "unknown" });
      }
    });
    // Rev594: GET /api/access/sessions — solo maestro. Lista sesiones PIN
    // activas con alias / dispositivo / IP / hora alta / minutos restantes.
    // Permite al maestro saber quién tiene PIN abierto en qué dispositivo
    // y revocar sesiones ajenas si conviene.
    expressApp.get("/signalk-mareas-ihm/api/access/sessions", (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const session = getPinSessionFromReq(req);
      if (!session.valid || !session.isMaster) {
        res.status(403).json({ ok: false, error: "MASTER_REQUIRED" });
        return;
      }
      const now = Date.now();
      const cookieMyTok = (() => {
        const ch = req.headers.cookie as string | undefined;
        if (!ch) return null;
        const m = /(?:^|; )ihm_pin_session=([a-f0-9]+)/.exec(ch);
        return m ? m[1] : null;
      })();
      const out: any[] = [];
      for (const [tok, s] of _pinSessions.entries()) {
        if (s.expiresMs < now) continue;
        out.push({
          tokenShort: tok.slice(0, 8),
          alias: s.alias,
          isMaster: s.isMaster,
          level: s.level,
          ip: s.ip,
          device: s.device,
          createdMs: s.createdMs,
          expiresMs: s.expiresMs,
          isMe: cookieMyTok === tok,
        });
      }
      out.sort((a, b) => b.createdMs - a.createdMs);
      res.json(out);
    });
    // POST /api/access/sessions/revoke {tokenShort} — solo maestro.
    expressApp.post("/signalk-mareas-ihm/api/access/sessions/revoke", (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const session = getPinSessionFromReq(req);
      if (!session.valid || !session.isMaster) {
        res.status(403).json({ ok: false, error: "MASTER_REQUIRED" });
        return;
      }
      const short = String(req.body?.tokenShort || "");
      if (!/^[a-f0-9]{8}$/.test(short)) {
        res.status(400).json({ ok: false, error: "BAD_TOKEN" });
        return;
      }
      let removed = 0;
      for (const tok of Array.from(_pinSessions.keys())) {
        if (tok.startsWith(short)) {
          const s = _pinSessions.get(tok);
          // Rev606: el maestro NO puede revocar otra sesión maestro (sólo
          // hay un alias maestro; revocar sería revocarse a sí mismo).
          if (s && s.isMaster) continue;
          _pinSessions.delete(tok);
          removed++;
        }
      }
      if (removed > 0) void _persistPinSessions();
      res.json({ ok: true, removed });
    });
    // POST /api/access/pin-lock
    //   Cierra la sesión PIN actual (borra cookie).
    expressApp.post("/signalk-mareas-ihm/api/access/pin-lock", (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const cookieHeader = req.headers.cookie as string | undefined;
      if (cookieHeader) {
        const m = /(?:^|; )ihm_pin_session=([a-f0-9]+)/.exec(cookieHeader);
        if (m && _pinSessions.delete(m[1])) void _persistPinSessions();
      }
      res.setHeader("Set-Cookie", `ihm_pin_session=; Path=/signalk-mareas-ihm; HttpOnly; Max-Age=0; SameSite=Lax`);
      res.json({ ok: true });
    });
    // POST /api/access/pin-delete {alias}
    //   - Requiere cookie de maestro.
    //   - No se puede borrar al maestro.
    expressApp.post("/signalk-mareas-ihm/api/access/pin-delete", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const body = req.body || {};
      const alias = String(body.alias || "").trim();
      try {
        const session = getPinSessionFromReq(req);
        if (!session.valid || !session.isMaster) {
          res.status(403).json({ ok: false, error: "MASTER_REQUIRED" });
          return;
        }
        const pins = await loadPins();
        const target = pins.find(p => p.alias === alias);
        if (!target) { res.status(404).json({ ok: false, error: "ALIAS_NOT_FOUND" }); return; }
        if (target.isMaster) { res.status(400).json({ ok: false, error: "CANNOT_DELETE_MASTER" }); return; }
        const filtered = pins.filter(p => p.alias !== alias);
        await savePins(filtered);
        _dropPinSessionsOf(alias, null); // Rev901 (D06)
        res.json({ ok: true, remaining: filtered.length });
      } catch (e: any) {
        res.status(500).json({ ok: false, error: "PIN_DELETE_ERROR", message: e?.message ?? "unknown" });
      }
    });

    expressApp.get("/signalk-mareas-ihm/api/stations", async (_req: any, res: any) => {
      try {
        const cached = (await ihmCache.get("stationsList")) as any;
        let stations = Array.isArray(cached?.stations) ? cached.stations : Array.isArray(cached) ? cached : [];
        if (!stations.length) {
          // Rev332 (Pi5 fresh install fix): si la cache de stationsList no se
          // ha rellenado todavía (primer arranque sin red, fallo silencioso al
          // escribir cache por permisos, etc.), devolver la lista COMPLETA
          // HARDCODED (67 puertos) en vez de solo Vigo. Antes el usuario veía
          // un dropdown con un único puerto y no podía elegir el suyo aunque
          // estuviera en la costa cantábrica/atlántica/canaria.
          app.debug("[IHM-STATIONS] cache vacía — usando HARDCODED_STATIONS como fallback");
          stations = HARDCODED_STATIONS as any[];
        }
        
        const posValue = app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;
        const currentLat = isPositionValue(posValue) ? posValue.latitude : undefined;
        const currentLon = isPositionValue(posValue) ? posValue.longitude : undefined;
        const hasPosition = Number.isFinite(currentLat) && Number.isFinite(currentLon);
        
        const stationsWithRange = stations.map((s: any) => {
          const stationLat = s.lat ?? s.latitude;
          const stationLon = s.lon ?? s.longitude;
          let inRange = false;
          let distance: number | null = null;
          
          if (hasPosition && Number.isFinite(stationLat) && Number.isFinite(stationLon)) {
            distance = haversineMeters(
              { latitude: currentLat!, longitude: currentLon! },
              { latitude: stationLat, longitude: stationLon }
            );
            inRange = distance <= NEARBY_THRESHOLD_METERS;
          }
          
          return {
            id: String(s.id),
            name: String(s.name ?? s.puerto ?? s.nombre ?? ""),
            inRange,
            distance: distance != null ? Math.round(distance / 1000) : null,
            tz: s.tz || stationTimezone({ id: s.id, name: s.name, lat: stationLat, lon: stationLon } as any),
          };
        });
        
        stationsWithRange.sort((a: any, b: any) => a.name.localeCompare(b.name, 'es'));

        // Rev149: pseudo-estaciones sintéticas al FINAL de la lista —
        // marcadas con `synthetic: true` para que el frontend pueda
        // renderizar un separador visual antes de ellas. Si fueran al
        // principio se convertirían en nearbyStations[0] = "más cercana"
        // en modo AUTO, lo cual no tiene sentido para "Sin marea".
        // Rev676 (feedback Carlos "en curvas y TidesView incluir Tides o
        // NEAPS como dos variantes"): expuesto ambos como pseudo-estaciones
        // seleccionables. Ambas rutas ya están cableadas en ihm.ts como
        // manual override. Se ocultan las que no están disponibles ahora
        // mismo — signalk-tides sólo aparece si el plugin oficial responde.
        const sktidesMod = await import("./sources/sktides-tides.js");
        const sktidesAvail = await sktidesMod.probeSignalkTides(app as any);
        const synthetic: any[] = [
          { id: "neaps-global",    name: "📡 NEAPS (armónicos globales)",           inRange: false, distance: null, tz: "Europe/Madrid", synthetic: true },
          { id: "openmeteo-global",name: "🌍 Open-Meteo global (mareas mundiales)", inRange: false, distance: null, tz: "Europe/Madrid", synthetic: true },
          { id: "mediterraneo",    name: "Mediterráneo (Δ ≈ 0.2 m sinusoidal)",     inRange: false, distance: null, tz: "Europe/Madrid", synthetic: true },
          { id: "sin-marea",       name: "Sin marea / Offshore (Δ 0 m)",            inRange: false, distance: null, tz: "Europe/Madrid", synthetic: true },
        ];
        if (sktidesAvail) {
          synthetic.unshift({
            id: "sktides-plugin",
            name: "🔗 signalk-tides (plugin oficial)",
            inRange: false, distance: null, tz: "Europe/Madrid", synthetic: true,
          });
        }
        res.json([...stationsWithRange, ...synthetic]);
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // API: Published Signal K paths (for the WebApp instructions/FAQ)
    // Returns a list of objects: { path, description }. Description may be empty.
    expressApp.get("/signalk-mareas-ihm/api/paths", async (req: any, res: any) => {
      try {
        const qLang = String(req.query?.lang ?? "").toLowerCase();
        const storedLang = (await ihmCache.get("lang")) as any;
        const lang: UiLang = (qLang === "es" || qLang === "en") ? qLang : (storedLang === "es" || storedLang === "en" ? storedLang : DEFAULT_LANG);

        const desc = pickDescriptions(lang);
        const all = new Set<string>([...Object.keys(PATH_DESCRIPTIONS_ES), ...Object.keys(PATH_DESCRIPTIONS_EN), ...PUBLISHED_PATHS]);
        const rows = [...all]
          .sort((a, b) => a.localeCompare(b))
          .map((p) => ({ path: p, description: desc[p] ?? "" }));
        res.json({ paths: rows, iteration: PLUGIN_ITERATION, version: PLUGIN_VERSION });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // Rev702 (feedback Carlos "seccion para elegir deltas SK, imprescindibles
    // y opcionales. Revisa redundantes"): catálogo del plugin — cada path con
    // {tier, group, description, enabled}. Enabled respeta:
    //   required   → true fijo (no toggleable).
    //   deprecated → false fijo (sin publicación).
    //   optional/regional → toggle del user, con default por tier.
    expressApp.get("/signalk-mareas-ihm/api/sk-paths/catalog", async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const qLang = String(req.query?.lang ?? "").toLowerCase();
        const storedLang = (await ihmCache.get("lang")) as any;
        const lang: UiLang = (qLang === "es" || qLang === "en") ? qLang : (storedLang === "es" || storedLang === "en" ? storedLang : DEFAULT_LANG);
        const desc = pickDescriptions(lang);
        const cfg = await _loadSkPathsConfig(ihmCache);
        const entries = Object.entries(SK_PATH_CATALOG).map(([path, spec]) => {
          let enabled: boolean;
          if (spec.tier === "required")        enabled = true;
          else if (spec.tier === "deprecated") enabled = false;
          else if (Object.prototype.hasOwnProperty.call(cfg, path)) enabled = !!cfg[path];
          else enabled = (spec.tier === "optional"); // regional → false por defecto
          return {
            path,
            description: desc[path] ?? "",
            tier: spec.tier,
            group: spec.group,
            enabled,
          };
        });
        // Grupos para render (orden en el que aparecerán en la UI).
        const groups = [
          { id: "tides",         label: lang==="en" ? "🌊 Tides"          : "🌊 Mareas" },
          { id: "flow",          label: lang==="en" ? "🌀 Current flow"    : "🌀 Corriente" },
          { id: "grounding",     label: lang==="en" ? "🚧 Grounding alarm" : "🚧 Alarma varada" },
          { id: "anchor",        label: lang==="en" ? "⚓ Anchor"          : "⚓ Fondeo" },
          { id: "anchor-canonical", label: lang==="en" ? "⚓ Anchor Standard SK" : "⚓ Fondeo Standard SK" },
          { id: "ais-commands",  label: lang==="en" ? "📡 AIS + PUT"      : "📡 AIS y PUT" },
          { id: "weather",       label: lang==="en" ? "☁️ Weather"        : "☁️ Meteo" },
          { id: "waves",         label: lang==="en" ? "🌊 IMU waves engine": "🌊 Motor de olas IMU" },
          { id: "imu",           label: lang==="en" ? "📐 IMU raw (SK)"    : "📐 IMU crudo (SK)" },
          { id: "rias-baixas",   label: lang==="en" ? "🧭 Rías Baixas (regional)" : "🧭 Rías Baixas (regional)" },
          { id: "time",          label: lang==="en" ? "⏰ Time"            : "⏰ Horario" },
          { id: "deprecated",    label: lang==="en" ? "🗑 Deprecated (auto-off)" : "🗑 Obsoletos (auto-off)" },
        ];
        res.json({ groups, paths: entries });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    expressApp.get("/signalk-mareas-ihm/api/sk-paths/config", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      const cfg = await _loadSkPathsConfig(ihmCache);
      res.json({ config: cfg });
    });

    // Rev725 (feedback Carlos "En cabecera que diga el total de paths que
    // publicamos, cuántos por segundo"): stats agregados del catálogo +
    // rate real medido en el monkey-patch de handleMessage. Devuelve:
    //   activeCount       = cuántos paths están enabled (según toggles + tier)
    //   totalCatalogued   = total del catálogo (incluye deprecated)
    //   deltasPerSecond   = tasa media últimos 30 s
    //   deltasLastMinute  = suma últimos 60 s
    expressApp.get("/signalk-mareas-ihm/api/sk-paths/stats", async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        await _loadSkPathsConfig(ihmCache);
        let activeCount = 0;
        for (const p of Object.keys(SK_PATH_CATALOG)) {
          if (isPathPublishAllowed(p)) activeCount++;
        }
        const now = Date.now();
        // Purga entradas > 60 s.
        { let k = 0; while (k < _skPathsRateWindow.length && (now - _skPathsRateWindow[k].t) > 60_000) k++; if (k > 0) _skPathsRateWindow.splice(0, k); }
        let sum30 = 0, sum60 = 0;
        for (const e of _skPathsRateWindow) {
          const age = now - e.t;
          if (age <= 60_000) sum60 += e.n;
          if (age <= 30_000) sum30 += e.n;
        }
        const perSecond = sum30 / 30;
        res.json({
          activeCount,
          totalCatalogued: Object.keys(SK_PATH_CATALOG).length,
          deltasPerSecond: Math.round(perSecond * 100) / 100,
          deltasLastMinute: sum60,
          windowSamples: _skPathsRateWindow.length,
        });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });

    // Rev723 (feedback Carlos "no tenemos configuración de telegram, IMU y
    // demás en menú Configuración, sólo en la de SK"): endpoints
    // GET/POST /api/plugin-options que espejan un subconjunto del schema
    // SK (telegram / pypilot / IMU) para poder editarlo desde el modal
    // Config del mobile.html sin ir al admin de SignalK. Los valores se
    // persisten con app.savePluginOptions() — SK Server reinicia el
    // plugin en caliente al guardar, así los cambios en pypilotHost /
    // imuAutoDetect / telegramBotToken se aplican sin reboot manual.
    const PLUGIN_OPTS_KEYS = [
      "telegramBotToken", "telegramChatId",
      "pypilotEnabled", "pypilotHost", "pypilotPort",
      "imuAutoDetect", "imuPreferredSource", "imuRemoteHosts",
      "imuRawI2cEnabled", "imuRawI2cBus", "imuStaleAfterSeconds",
      // Rev737 (Hoekens catch-up): filtro anti-glitch GPS.
      "gpsGlitchMaxSpeedKt",
      // Rev738 (feedback Carlos "motor AIS gratuito via online"): token
      // opcional para aisstream.io — extiende cobertura AIS cuando no
      // hay receptor VHF o hay pérdida de señal. VHF prevalece siempre.
      "aisstreamToken",
      // Rev754 (feedback Carlos "aishub — usuarios con su key personal
      // tras contribuir su feed"): API key opcional para aishub.net —
      // pool AIS crowd-sourced, 1 request/min. Cede ante VHF y aisstream
      // (aishub es el más lento).
      "aishubApiKey",
      // Rev756: Bearer token para aisfriends.com API v1. Mismo modelo
      // peer-to-peer (contribuir para consumir). 1 req/min. Dedupe
      // simétrica con aishub.
      "aisfriendsToken",
      /* Rev750: modo de publicación en /signalk/v2/api/resources/tides.
         "auto" (default): cede si hay otro provider enabled.
         "always": fuerza el nuestro (sobreescribe otros).
         "never": no publica nunca (solo visor interno). */
      "tidePublishToSk",
    ] as const;
    const _maskSecret = (s: string) => {
      if (!s || typeof s !== "string") return "";
      if (s.length <= 8) return "*".repeat(s.length);
      return s.slice(0, 4) + "•".repeat(Math.max(4, s.length - 8)) + s.slice(-4);
    };
    /* Rev739 (feedback Carlos "no veo targets AIS lejanos"): endpoint
       de diagnóstico del cliente aisstream — devuelve estado del WS,
       contadores de mensajes y bbox activo. Útil para confirmar que el
       token funciona y estamos recibiendo datos. */
    expressApp.get("/signalk-mareas-ihm/api/aisstream/stats", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        if (!_aisstreamHandle) {
          return res.json({ enabled: false, reason: "no token or client not started" });
        }
        const stats = _aisstreamHandle.getStats();
        // Contar targets con source=aisstream en la DB.
        let count = 0;
        try {
          for (const e of Object.values(_aisKnownDB) as any[]) {
            if (e && e.source === "aisstream") count++;
          }
        } catch { /* defensive */ }
        res.json({ enabled: true, ...stats, targetsInDB: count });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });

    /* Rev754: diagnóstico del cliente aishub — pollCount, últimos ms,
       último error, targets aceptados. Espeja el endpoint aisstream. */
    expressApp.get("/signalk-mareas-ihm/api/aishub/stats", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        if (!_aishubHandle) {
          return res.json({ enabled: false, reason: "no apiKey or client not started" });
        }
        const stats = _aishubHandle.getStats();
        let count = 0;
        try {
          for (const e of Object.values(_aisKnownDB) as any[]) {
            if (e && e.source === "aishub") count++;
          }
        } catch { /* defensive */ }
        res.json({
          enabled: true,
          ...stats,
          targetsInDB: count,
          dedupVhf: _aishubDedupVhf,
          dedupAisstream: _aishubDedupAisstream,
          adopted: _aishubAdopted,
        });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });

    /* Rev756: diagnóstico del cliente aisfriends. Mismos contadores +
       lastHttpStatus (útil para distinguir 401/403/429 sin ir a
       journalctl). */
    expressApp.get("/signalk-mareas-ihm/api/aisfriends/stats", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        if (!_aisfriendsHandle) {
          return res.json({ enabled: false, reason: "no token or client not started" });
        }
        const stats = _aisfriendsHandle.getStats();
        let count = 0;
        try {
          for (const e of Object.values(_aisKnownDB) as any[]) {
            if (e && e.source === "aisfriends") count++;
          }
        } catch { /* defensive */ }
        res.json({
          enabled: true,
          ...stats,
          targetsInDB: count,
          dedupVhf: _aisfriendsDedupVhf,
          dedupAisstream: _aisfriendsDedupAisstream,
          dedupAishub: _aisfriendsDedupAishub,
          adopted: _aisfriendsAdopted,
        });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });

    /* Rev750 (feedback Carlos "detector de data + elegir fuente en
       config"): lista los otros plugins tide provider disponibles y
       muestra qué decisión tomará el runtime según el modo actual. */
    expressApp.get("/signalk-mareas-ihm/api/tide/providers-detected", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const rp = (app as any).readPluginOptions?.();
        const cfg = (rp && rp.configuration) || {};
        const mode = String(cfg.tidePublishToSk || "auto");
        const detected = _detectOtherTideProviders();
        const decision = _shouldRegisterTideProvider(mode, detected);
        res.json({ mode, detected, decision });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });

    expressApp.get("/signalk-mareas-ihm/api/plugin-options", (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const rp = (app as any).readPluginOptions?.();
        const cfg = (rp && rp.configuration) || {};
        const out: Record<string, any> = {};
        for (const k of PLUGIN_OPTS_KEYS) {
          if (k === "telegramBotToken") {
            out[k] = cfg[k] ? _maskSecret(String(cfg[k])) : "";
            out[k + "Set"] = !!cfg[k];
          } else if (k === "telegramChatId") {
            out[k] = cfg[k] ? String(cfg[k]) : "";
          } else if (k === "aisstreamToken") {
            // Rev738: token secreto — enmascarado en el GET, no
            // sobrescribible con ••• en el POST.
            out[k] = cfg[k] ? _maskSecret(String(cfg[k])) : "";
            out[k + "Set"] = !!cfg[k];
          } else if (k === "aishubApiKey") {
            // Rev754: key aishub secreta — mismo tratamiento.
            out[k] = cfg[k] ? _maskSecret(String(cfg[k])) : "";
            out[k + "Set"] = !!cfg[k];
          } else if (k === "aisfriendsToken") {
            // Rev756: Bearer token aisfriends secreto — mismo tratamiento.
            out[k] = cfg[k] ? _maskSecret(String(cfg[k])) : "";
            out[k + "Set"] = !!cfg[k];
          } else {
            out[k] = cfg[k];
          }
        }
        // Extras informativos para la UI
        out.telegramChatIdAutoDetected = _telegramChatIdCached || null;
        res.json({ options: out, keys: PLUGIN_OPTS_KEYS });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });
    expressApp.post("/signalk-mareas-ihm/api/plugin-options", requireControlAccess, (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        if (typeof (app as any).savePluginOptions !== "function") {
          res.status(500).json({ error: "SK server too old — savePluginOptions API unavailable" });
          return;
        }
        const body = req?.body ?? {};
        const patch = (body && typeof body === "object") ? (body.options ?? body) : {};
        const rp = (app as any).readPluginOptions?.() ?? {};
        const cur = { ...(rp.configuration ?? {}) };
        const applied: string[] = [];
        for (const k of PLUGIN_OPTS_KEYS) {
          if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
          const v = patch[k];
          // Rev723: si el user manda un valor enmascarado (••••), no lo
          // sobrescribas — significa que dejó intocado el campo secreto.
          if (k === "telegramBotToken" && typeof v === "string" && v.includes("•")) continue;
          // Coerce tipos según schema para no guardar "true"/"false" string.
          if (["pypilotEnabled", "imuAutoDetect", "imuRawI2cEnabled"].includes(k)) {
            cur[k] = !!v;
          } else if (["pypilotPort", "imuStaleAfterSeconds", "gpsGlitchMaxSpeedKt"].includes(k)) {
            const n = Number(v); if (Number.isFinite(n)) cur[k] = n;
          } else if (k === "aisstreamToken" && typeof v === "string" && v.includes("•")) {
            // Rev738: token enmascarado (••••) → no sobreescribir.
            continue;
          } else if (k === "aishubApiKey" && typeof v === "string" && v.includes("•")) {
            // Rev754: key aishub enmascarada — no pisar.
            continue;
          } else if (k === "aisfriendsToken" && typeof v === "string" && v.includes("•")) {
            // Rev756: token aisfriends enmascarado — no pisar.
            continue;
          } else {
            cur[k] = typeof v === "string" ? v : (v == null ? "" : String(v));
          }
          applied.push(k);
        }
        (app as any).savePluginOptions({ ...(rp.configuration ?? {}), ...cur, enabled: rp.enabled !== false }, (err: any) => {
          if (err) { res.status(500).json({ error: String(err?.message ?? err) }); return; }
          /* Rev740 (feedback Carlos "no da nada en journalctl"): SK Server
             a veces NO reinicia el plugin tras savePluginOptions, así que
             las nuevas options no llegan a start(). Re-arrancamos manual-
             mente los subsistemas que dependen de options en caliente
             (aisstream). Para telegram/pypilot/IMU sí requiere restart. */
          try {
            if (applied.includes("aisstreamToken") && _aisstreamStartIfConfigured) {
              _aisstreamStartIfConfigured(cur).catch(() => { /* logged in helper */ });
            }
            // Rev754: mismo patrón para aishub.
            if (applied.includes("aishubApiKey") && _aishubStartIfConfigured) {
              _aishubStartIfConfigured(cur).catch(() => { /* logged in helper */ });
            }
            // Rev756: mismo patrón para aisfriends.
            if (applied.includes("aisfriendsToken") && _aisfriendsStartIfConfigured) {
              _aisfriendsStartIfConfigured(cur).catch(() => { /* logged in helper */ });
            }
            // Rev897 (feedback Diego): Telegram también en caliente. Si SK no
            // reiniciaba el plugin, el token nuevo no se usaba hasta reiniciar.
            if (applied.includes("telegramBotToken") || applied.includes("telegramChatId")) {
              if (String(cur.telegramBotToken || "").trim() !== _telegramBotToken) _telegramBotUsername = "";
              _telegramBotToken = String(cur.telegramBotToken || "").trim();
              _telegramChatId = String(cur.telegramChatId || "").trim();
              if (_telegramBotToken && !_telegramEffectiveChatId()) {
                _telegramDiscoverChatId("options saved").then((id) => {
                  if (!id) return;
                  _telegramChatIdCached = id;
                  ihmCache.set("telegramChatIdAuto", id).catch(() => { /* best effort */ });
                }).catch(() => { /* logged in helper */ });
              }
            }
            /* Rev750: si cambia tidePublishToSk, el registerResourceProvider
               es one-shot al start() — no se puede unregister/reregister
               en caliente vía SK API 2.x. Marcamos flag para la respuesta
               así el frontend puede avisar al user "reinicia SK para
               aplicar" (o hacer POST /plugin-options con enabled toggle). */
            if (applied.includes("tidePublishToSk")) {
              (res.locals as any).tidePublishRequiresRestart = true;
            }
          } catch { /* defensive */ }
          res.json({ ok: true, applied, restartInProgress: true });
        });
      } catch (e: any) { res.status(500).json({ error: String(e?.message ?? e) }); }
    });

    expressApp.post("/signalk-mareas-ihm/api/sk-paths/config", requireControlAccess, async (req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      try {
        const body = req?.body ?? {};
        const partial: Record<string, boolean> = {};
        if (body && typeof body === "object") {
          for (const [k, v] of Object.entries(body.config ?? body)) {
            if (typeof k !== "string" || !k) continue;
            const spec = SK_PATH_CATALOG[k];
            if (!spec || spec.tier === "required" || spec.tier === "deprecated") continue;
            partial[k] = !!v;
          }
        }
        const current = await _loadSkPathsConfig(ihmCache);
        // Rev704 (feedback Carlos "no se actualiza inmediatamente de SK"):
        // detectamos los paths que pasan de ON→OFF y les publicamos un
        // delta `value: null` — SK server borra el path del árbol al vuelo,
        // sin esperar al TTL de la cache ni al restart. El siguiente
        // updateTides simplemente no los volverá a poner (el wrapper de
        // handleMessage los filtra por el nuevo config).
        const wasOn = (path: string): boolean => {
          if (Object.prototype.hasOwnProperty.call(current, path)) return !!current[path];
          const spec = SK_PATH_CATALOG[path];
          return spec ? spec.tier === "optional" : true;
        };
        const nullValues: Array<{ path: string; value: null }> = [];
        for (const [path, enabled] of Object.entries(partial)) {
          if (!enabled && wasOn(path)) {
            nullValues.push({ path, value: null });
          }
        }
        _skPathsConfigCache = { ...current, ...partial };
        await ihmCache.set("skPathsConfig", _skPathsConfigCache);
        if (nullValues.length) {
          try {
            // Publicamos EN CRUDO — sin pasar por el wrapper (que filtraría
            // estos mismos paths por estar en OFF). Usamos la referencia al
            // handleMessage original guardada al envolver.
            const rawHandle = ((app as any)._ihmOrigHandleMessage as any) || (app as any).handleMessage.bind(app);
            rawHandle(plugin.id, {
              context: ("vessels." + app.selfId),
              updates: [{ timestamp: new Date().toISOString(), values: nullValues }],
            });
            app.debug(`[SKPATHS] publicados null en ${nullValues.length} paths desactivados`);
          } catch (e: any) {
            app.debug(`[SKPATHS] fallo publicando null-values: ${e?.message ?? e}`);
          }
        }
        res.json({ ok: true, config: _skPathsConfigCache, cleared: nullValues.map(x => x.path) });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    expressApp.post("/signalk-mareas-ihm/api/sk-paths/reset", requireControlAccess, async (_req: any, res: any) => {
      res.set("Cache-Control", "no-store");
      // Rev704: cualquier path que estuviera OFF por decisión del user pasa
      // a su default (optional→ON, regional→OFF). No hay que borrar nada
      // porque los que quedan OFF ahora por default seguirán sin publicarse
      // (los nulos actuales expiran). Los que pasan a ON se re-publicarán
      // en el siguiente updateTides.
      _skPathsConfigCache = {};
      await ihmCache.set("skPathsConfig", {});
      res.json({ ok: true });
    });

    // API: UI settings (lang + units, persisted)
    expressApp.get("/signalk-mareas-ihm/api/settings", async (_req: any, res: any) => {
      try {
        const storedLang = (await ihmCache.get("lang")) as any;
        const lang: UiLang = (storedLang === "es" || storedLang === "en") ? storedLang : DEFAULT_LANG;
        const storedUnits = (await ihmCache.get("units")) as any;
        const units: UnitSystem = isValidUnitSystem(storedUnits) ? storedUnits : DEFAULT_UNITS;
        const storedButtons = (await ihmCache.get("sideButtons")) as any;
        const buttons: SideButton[] = sanitizeSideButtons(storedButtons);
        const storedBBOrder = (await ihmCache.get("bbOrder")) as any;
        const bbOrder: BBCellKey[] = sanitizeBBOrder(storedBBOrder);
        res.json({ lang, units, buttons, bbOrder });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    expressApp.post("/signalk-mareas-ihm/api/settings", requireControlAccess, async (req: any, res: any) => {
      try {
        // lang (optional in this POST — sent only when changed)
        let lang: UiLang | undefined;
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, "lang")) {
          const langRaw = String(req.body.lang ?? "").toLowerCase();
          lang = (langRaw === "es" || langRaw === "en") ? (langRaw as UiLang) : DEFAULT_LANG;
          await ihmCache.set("lang", lang);
          _currentLang = lang; // Rev44: sync in-memory mirror so Pi voice alarms switch language immediately
        } else {
          const storedLang = (await ihmCache.get("lang")) as any;
          lang = (storedLang === "es" || storedLang === "en") ? storedLang : DEFAULT_LANG;
        }

        // Rev421: units (optional in this POST — sent only when changed)
        let units: UnitSystem;
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, "units")) {
          const unitsRaw = String(req.body.units ?? "").toLowerCase();
          units = isValidUnitSystem(unitsRaw) ? (unitsRaw as UnitSystem) : DEFAULT_UNITS;
          await ihmCache.set("units", units);
          _currentUnits = units;
        } else {
          const storedUnits = (await ihmCache.get("units")) as any;
          units = isValidUnitSystem(storedUnits) ? storedUnits : DEFAULT_UNITS;
        }

        // Rev450: side buttons (optional in this POST). Acepta array vacio para
        // que el usuario pueda dejar las sidebars sin botones extra.
        let buttons: SideButton[];
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, "buttons")) {
          buttons = sanitizeSideButtons(req.body.buttons);
          await ihmCache.set("sideButtons", buttons);
        } else {
          const storedButtons = (await ihmCache.get("sideButtons")) as any;
          buttons = sanitizeSideButtons(storedButtons);
        }

        // Rev454: bottom bar order (optional). Array vacio = todas ocultas.
        let bbOrder: BBCellKey[];
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, "bbOrder")) {
          bbOrder = sanitizeBBOrder(req.body.bbOrder);
          await ihmCache.set("bbOrder", bbOrder);
        } else {
          const storedBBOrder = (await ihmCache.get("bbOrder")) as any;
          bbOrder = sanitizeBBOrder(storedBBOrder);
        }

        // Persist alongside existing settings, best-effort
        const manualOverride = Boolean((await ihmCache.get("manualOverride")) ?? false);
        const manualStationId = String((await ihmCache.get("manualStationId")) ?? "");
        const favoriteStationId = String((await ihmCache.get("favoriteStationId")) ?? "");
        await persistToPluginConfig({ manualOverride, manualStationId, favoriteStationId, lang });

        res.json({ lang, units, buttons, bbOrder });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // API: Calado
    expressApp.get("/signalk-mareas-ihm/api/calado", async (_req: any, res: any) => {
      try {
        const saved = await ihmCache.get("caladoConfig") as any;
        const skDraftAny = app.getSelfPath("design.draft.value") || app.getSelfPath("design.draft");
        const toNum = (v: any): number | null => {
          if (v === null || v === undefined || v === "") return null;
          const n = Number(v);
          return (typeof n === "number" && isFinite(n)) ? n : null;
        };
        const skDraft =
          (typeof skDraftAny === "number" && isFinite(skDraftAny)) ? skDraftAny
            : (skDraftAny && typeof skDraftAny === "object" && toNum((skDraftAny as any).maximum) != null) ? (toNum((skDraftAny as any).maximum) as number)
              : (skDraftAny && typeof skDraftAny === "object" && toNum((skDraftAny as any).value) != null) ? (toNum((skDraftAny as any).value) as number)
                : (toNum(skDraftAny) != null ? (toNum(skDraftAny) as number) : null);
        const config = {
          draft: saved?.draft ?? null,
          draftSource: saved?.draftSource ?? "manual",
          safetyMargin: saved?.safetyMargin ?? 0.5,
          alertMinutes: saved?.alertMinutes ?? 60,
        };
        if (typeof skDraft === "number" && skDraft > 0 && config.draftSource !== "manual") {
          config.draft = skDraft;
          config.draftSource = "signalk";
        }
        res.json({ ...config, skDraftAvailable: typeof skDraft === "number" && skDraft > 0, skDraftValue: skDraft });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    expressApp.post("/signalk-mareas-ihm/api/calado", requireControlAccess, async (req: any, res: any) => {
      try {
        // Rev475 paso 2 (C-10): validación estricta. -999 ya no pasa. NaN ya no pasa.
        // Boolean("false")===true ya no pasa. draftSource enum estricto.
        const body = req.body ?? {};
        // draft: null|undefined|"" permitido (significa "borrar"). Si tiene valor, clamp [0, 30].
        let draft: number | null;
        if (body.draft == null || body.draft === "") {
          draft = null;
        } else {
          const v = _finiteInRange(body.draft, 0, 30);
          if (v == null) {
            return res.status(400).json({ error: "draft must be a finite number in [0, 30] meters" });
          }
          draft = v;
        }
        // safetyMargin: requerido, clamp [0, 10]. 0 es válido. -999 rechaza.
        const sm = _finiteInRange(body.safetyMargin, 0, 10);
        if (sm == null && body.safetyMargin != null) {
          return res.status(400).json({ error: "safetyMargin must be a finite number in [0, 10] meters" });
        }
        // alertMinutes: clamp [0, 360]. Default 60 si missing.
        let alertMinutes: number;
        if (body.alertMinutes == null) {
          alertMinutes = 60;
        } else {
          const v = _finiteInRange(body.alertMinutes, 0, 360);
          if (v == null) {
            return res.status(400).json({ error: "alertMinutes must be a finite number in [0, 360]" });
          }
          alertMinutes = v;
        }
        // draftSource enum estricto.
        const ds = String(body.draftSource ?? "manual");
        if (ds !== "manual" && ds !== "signalk") {
          return res.status(400).json({ error: 'draftSource must be "manual" or "signalk"' });
        }
        const config = {
          draft,
          draftSource: ds,
          safetyMargin: sm ?? 0.5,
          alertMinutes,
        };
        await ihmCache.set("caladoConfig", config);
        res.json(config);
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // Rev670 (feedback Carlos "si somos capaces de inyectar el dato a
    // Configuración de server en SK, hagámoslo"): publica design.draft como
    // delta SK para que el server lo tenga como single source of truth. El
    // plugin (y cualquier otro consumidor de SK) lo verá al vuelo. La
    // persistencia en el settings.json del server queda a cargo del server
    // (con retention normal el delta reaparecerá tras reboot al re-publicar
    // desde el plugin cache).
    expressApp.post("/signalk-mareas-ihm/api/sk-inject/draft", requireControlAccess, async (req: any, res: any) => {
      try {
        const drRaw = req?.body?.draft;
        const dr = Number(drRaw);
        if (!isFinite(dr) || dr < 0 || dr > 30) {
          return res.status(400).json({ error: "draft must be finite in [0, 30] m" });
        }
        // Publicar delta. En SK, design.draft es un objeto {maximum, current}
        // pero el consumo simple espera un número o un maximum. Publicamos
        // ambos para compatibilidad.
        try {
          app.handleMessage(plugin.id, {
            updates: [{
              values: [
                { path: "design.draft", value: { maximum: dr, current: dr } },
              ],
            }],
          } as any);
        } catch (e: any) {
          return res.status(500).json({ error: "SK delta publish failed: " + (e?.message ?? e) });
        }
        res.json({ ok: true, draft: dr });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    // API: Alarma
    expressApp.get("/signalk-mareas-ihm/api/alarma", async (_req: any, res: any) => {
      try {
        const saved = await ihmCache.get("alarmaConfig") as any;
	        const calado = await ihmCache.get("caladoConfig") as any;
        const grounding = await ihmCache.get("groundingRisk") as any;
        const snoozeUntil = Number((await ihmCache.get("alarmSnoozeUntil")) as any) || 0;
        res.json({
          enabled: saved?.enabled ?? false,
          alertOnArrival: saved?.alertOnArrival !== false,
          alertBeforeGrounding: saved?.alertBeforeGrounding !== false,
          minutesBefore: saved?.minutesBefore ?? 60,
          soundMuted: saved?.soundMuted === true,
	          safetyMargin: (typeof calado?.safetyMargin === "number" && isFinite(calado.safetyMargin)) ? calado.safetyMargin : 0.5,
          groundingRisk: grounding ?? { risk: false },
          snoozedUntil: snoozeUntil || null,
        });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    expressApp.post("/signalk-mareas-ihm/api/alarma", requireControlAccess, async (req: any, res: any) => {
      try {
        // Rev475 paso 2 (C-10): validación estricta. Antes:
        //   enabled = Boolean("false") === true  → alarma quedaba encendida
        //   minutesBefore = Number("texto") || 60 → -999 pasaba sin clamp
        //   safetyMargin = Number(sm) || 0.5 → 0 caía al default
        const body = req.body ?? {};
        const enabled = _strictBool(body.enabled);
        if (enabled == null) {
          return res.status(400).json({ error: "enabled must be boolean true or false (no string coercion)" });
        }
        const alertOnArrival = body.alertOnArrival === undefined ? true : _strictBool(body.alertOnArrival);
        if (alertOnArrival == null) {
          return res.status(400).json({ error: "alertOnArrival must be boolean" });
        }
        const alertBeforeGrounding = body.alertBeforeGrounding === undefined ? true : _strictBool(body.alertBeforeGrounding);
        if (alertBeforeGrounding == null) {
          return res.status(400).json({ error: "alertBeforeGrounding must be boolean" });
        }
        const soundMuted = body.soundMuted === undefined ? false : _strictBool(body.soundMuted);
        if (soundMuted == null) {
          return res.status(400).json({ error: "soundMuted must be boolean" });
        }
        let minutesBefore = 60;
        if (body.minutesBefore != null) {
          const v = _finiteInRange(body.minutesBefore, 0, 360);
          if (v == null) {
            return res.status(400).json({ error: "minutesBefore must be a finite number in [0, 360]" });
          }
          minutesBefore = v;
        }
        const config = { enabled, alertOnArrival, alertBeforeGrounding, minutesBefore, soundMuted };
        await ihmCache.set("alarmaConfig", config);
        _currentAlarmaEnabled = config.enabled === true; // Deploy 3a: mirror

        // The WebApp edits safety margin inside the alarm modal.
        // Persist it in caladoConfig (single source of truth for draft/margin).
        // Rev475 paso 2: clamp safetyMargin [0, 10].
        if (body.safetyMargin != null) {
          const sm = _finiteInRange(body.safetyMargin, 0, 10);
          if (sm == null) {
            return res.status(400).json({ error: "safetyMargin must be a finite number in [0, 10]" });
          }
          const prevCalado = (await ihmCache.get("caladoConfig")) as any;
          await ihmCache.set("caladoConfig", { ...(prevCalado ?? {}), safetyMargin: sm });
        }

        // Reset snooze whenever alarm config is explicitly saved
        await ihmCache.set("alarmSnoozeUntil", 0);

        if (!config.enabled) {
          // Rev477 (C-04): apagar la alarma NO destruye la realidad física.
          // Antes escribíamos `{ risk: false }` ciegamente borrando physicalRisk,
          // expectedMinDepth, depthNow, etc. Resultado: el modal Info se quedaba
          // sin datos aunque físicamente siguiera habiendo riesgo.
          // Ahora solo apagamos `enabled` y `notifyRisk` preservando el resto.
          const prev = _currentGroundingRisk as any;
          const preserved = (prev && typeof prev === "object")
            ? { ...prev, enabled: false, risk: false, notifyRisk: false }
            : { risk: false, physicalRisk: null, enabled: false, notifyRisk: false };
          _currentGroundingRisk = preserved;
          await _persistSafely("groundingRisk", preserved, "alarm-disabled");
          emitNotificationClear(); // v1.125: stop sound IMMEDIATELY
        }
        const grounding = await ihmCache.get("groundingRisk") as any;
        const snoozeUntil = Number((await ihmCache.get("alarmSnoozeUntil")) as any) || 0;
        res.json({ ...config, groundingRisk: grounding ?? { risk: false }, snoozedUntil: snoozeUntil || null });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });


// --- v1.125: Immediate notification clear helper ---
// CRITICAL: When the user presses APAGAR/SNOOZE, Signal K must stop the alarm sound IMMEDIATELY.
// Previously, the clear only happened on the next evaluation cycle (~60s), causing phantom alarms.
function emitNotificationClear() {
  try {
    // v1.2.1 FIX: Use state:"normal" instead of null. Null didn't clear OpenPlotter notifications.
    const clearDelta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{
        timestamp: new Date().toISOString() as Timestamp,
        values: [{
          path: "notifications.signalk-mareas-ihm.grounding" as any,
          value: { state: "normal", method: [] as string[], message: "" }
        }]
      }]
    };
    app.handleMessage(plugin.id, clearDelta);
    lastGroundingNotifState = "normal"; // v1.2.1: "normal" not "cleared" — prevents re-emit on next cycle
  } catch { /* never break user action */ }
  try { _piAlarmStop("grounding"); } catch { /* defensive */ } // Rev901 (D10)
}

// Snooze grounding alarm notifications (minutes)
expressApp.post("/signalk-mareas-ihm/api/snooze", requireControlAccess, async (req: any, res: any) => {
  try {
    // Rev901: máximo 2 h (antes 24 h, decisión Carlos).
    const minutes = Math.max(1, Math.min(GROUNDING_SNOOZE_MAX_MIN, Number(req.body?.minutes) || 20));
    const untilMs = Date.now() + (minutes * 60_000);
    await ihmCache.set("alarmSnoozeUntil", untilMs);
    emitNotificationClear(); // v1.125: stop sound IMMEDIATELY
    const grounding = await ihmCache.get("groundingRisk") as any;
    res.json({ ok: true, snoozedUntil: untilMs, groundingRisk: grounding ?? { risk: false } });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

// Disable alarm definitively (shortcut)
expressApp.post("/signalk-mareas-ihm/api/alarma/off", requireControlAccess, async (_req: any, res: any) => {
  try {
    const saved = await ihmCache.get("alarmaConfig") as any;
    const config = {
      enabled: false,
      alertOnArrival: saved?.alertOnArrival !== false,
      alertBeforeGrounding: saved?.alertBeforeGrounding !== false,
      minutesBefore: saved?.minutesBefore ?? 60,
    };
    await ihmCache.set("alarmaConfig", config);
    _currentAlarmaEnabled = config.enabled === true; // Deploy 3a: mirror
    await ihmCache.set("alarmSnoozeUntil", 0);
    // Rev477 (C-04): apagar alarma NO destruye realidad física.
    const prev = _currentGroundingRisk as any;
    const preserved = (prev && typeof prev === "object")
      ? { ...prev, enabled: false, risk: false, notifyRisk: false }
      : { risk: false, physicalRisk: null, enabled: false, notifyRisk: false };
    _currentGroundingRisk = preserved;
    await _persistSafely("groundingRisk", preserved, "alarm-off-endpoint");
    emitNotificationClear(); // v1.125: stop sound IMMEDIATELY
    res.json({ ok: true, ...config });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

// --- Anchoring API endpoints ---
expressApp.get("/signalk-mareas-ihm/api/anchor/config", async (_req: any, res: any) => {
  try {
    const saved = (await ihmCache.get("anchorConfig")) as Partial<AnchorConfig & { autoPublish?: boolean }> | undefined;
    if (saved && typeof saved.autoPublish === "boolean") anchorAutoPublish = saved.autoPublish;
    // Sprint C: include visor sync data so TidesView can see slider changes
    res.json({ ...ANCHOR_DEFAULTS, ...saved, autoPublish: anchorAutoPublish,
      visorSwingRadius: anchorWatch.swingRadiusOverride ?? null,
      visorChainDeployed: anchorWatch.chainDeployed ?? null,
      visorAnchored: anchorWatch.anchored ?? false,
    });
  } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
});

expressApp.post("/signalk-mareas-ihm/api/anchor/config", requireControlAccess, async (req: any, res: any) => {
  try {
    const b = req?.body ?? {};
    // Deploy 2.5 fix: when a partial POST arrives (e.g. from TidesView which
    // doesn't know about cadenaTotalBordo), fall back to the LAST SAVED value
    // for missing fields, not the hardcoded ANCHOR_DEFAULTS. Otherwise,
    // saving from one UI silently resets fields managed by another UI.
    const prev: Partial<AnchorConfig> = (await ihmCache.get("anchorConfig")) as any || {};
    const fallback = (key: keyof AnchorConfig) => (prev[key] !== undefined ? prev[key] : ANCHOR_DEFAULTS[key]) as number;
    // Rev901 (auditoría Gemini #11): `|| fallback` convertía un 0 en el valor
    // anterior; 0 es válido para la altura de proa y el transductor.
    const num0 = (v: any, key: keyof AnchorConfig): number =>
      (v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))) ? Number(v) : fallback(key);
    const cfg: AnchorConfig = {
      hBowMeters: Math.max(0, Math.min(10, num0(b.hBowMeters, "hBowMeters"))),
      zTxMeters: Math.max(0, Math.min(5, num0(b.zTxMeters, "zTxMeters"))),
      scopeBasic: Math.max(1, Math.min(12, Number(b.scopeBasic) || fallback("scopeBasic"))),
      scopeNormal: Math.max(1, Math.min(12, Number(b.scopeNormal) || fallback("scopeNormal"))),
      scopeHard: Math.max(1, Math.min(12, Number(b.scopeHard) || fallback("scopeHard"))),
      roundingStep: [1, 5].includes(Number(b.roundingStep)) ? Number(b.roundingStep) : fallback("roundingStep"),
      cadenaTotalBordo: Math.max(5, Math.min(300, Number(b.cadenaTotalBordo) || fallback("cadenaTotalBordo"))),
      chainMethod: (b.chainMethod === "vicente" || b.chainMethod === "traditional")
        ? b.chainMethod
        : (prev.chainMethod ?? ANCHOR_DEFAULTS.chainMethod),
    };
    await ihmCache.set("anchorConfig", cfg);
    if (typeof b.autoPublish === "boolean") { anchorAutoPublish = b.autoPublish; await ihmCache.set("anchorConfig", { ...cfg, autoPublish: anchorAutoPublish }); }
    _currentAnchorConfig = cfg; // Deploy 2.5: keep in-memory cache fresh
    res.json({ ok: true, ...cfg, autoPublish: anchorAutoPublish });
  } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
});

expressApp.post("/signalk-mareas-ihm/api/anchor/calc", requireControlAccess, async (req: any, res: any) => {
  try {
    const b = req?.body ?? {};
    const mode: AnchorMode = ["basic", "normal", "hard"].includes(b.mode) ? b.mode : "normal";
    const durationHours = Math.max(1, Math.min(72, Number(b.durationHours) || 12));
    const depthManual = (typeof b.depthManual === "number" && b.depthManual > 0) ? b.depthManual : null;
    if (typeof b.autoPublish === "boolean") anchorAutoPublish = b.autoPublish;

    const saved = (await ihmCache.get("anchorConfig")) as Partial<AnchorConfig> | undefined;
    const cfg: AnchorConfig = { ...ANCHOR_DEFAULTS, ...saved };

    // Read SK values — unified depth reader with diagnostics
    const toNum = (v: any): number | null => { if (v == null || v === "") return null; const n = Number(v); return (typeof n === "number" && isFinite(n) && n > 0) ? n : null; };
    const readSkNumber = (path: string): number | null => {
      try {
        // Try path.value (SK v2 unwrapped)
        let d = toNum(app.getSelfPath(path + ".value"));
        if (d) return d;
        // Try raw path (SK v1 may return {value: X} or plain number)
        const raw = app.getSelfPath(path);
        if (typeof raw === "number" && isFinite(raw) && raw > 0) return raw;
        if (raw && typeof raw === "object") {
          d = toNum((raw as any).value ?? (raw as any).maximum);
          if (d) return d;
        }
        return null;
      } catch { return null; }
    };

    // Rev141: lectura via _readDepthValidated → ignora valores stale (sonda
    // congelada) y unreliable (frozen/spike), evita "inventar" sonda al usuario.
    // depthDiag preservado para el endpoint de diagnóstico.
    const depthPaths = [
      "environment.depth.belowKeel",
      "environment.depth.belowSurface",
      "environment.depth.belowTransducer",
    ];
    const depthDiag: Record<string, any> = {};
    for (const dp of depthPaths) {
      try {
        const rawDot = app.getSelfPath(dp + ".value");
        const rawObj = app.getSelfPath(dp);
        depthDiag[dp] = { dotValue: rawDot ?? null, raw: (typeof rawObj === "object" ? JSON.stringify(rawObj)?.slice(0,200) : rawObj) ?? null };
      } catch (e: any) { depthDiag[dp] = { error: e?.message }; }
    }
    const validated = _readDepthValidated(0);
    const skDepth: number | null = validated.vRaw && validated.reason === "ok" ? validated.vRaw : null;
    const depthPathUsed = validated.pathUsed;
    const depthReason = validated.reason;

    const skTideNow = readSkNumber("environment.tide.heightNow");
    const skNextHighH = readSkNumber("environment.tide.heightNextHigh");
    const skNextHighT = (() => { try { const v = app.getSelfPath("environment.tide.timeNextHigh.value"); return typeof v === "string" ? Date.parse(v) : null; } catch { return null; } })();
    const skNextLowH = readSkNumber("environment.tide.heightNextLow");
    const skNextLowT = (() => { try { const v = app.getSelfPath("environment.tide.timeNextLow.value"); return typeof v === "string" ? Date.parse(v) : null; } catch { return null; } })();
    /* Rev895 (B-A2): SK tiene la eslora como design.length = {overall}; el
       path design.length.overall no existe, así que el radio de borneo salía
       sin LOA (y sembraba el override del anillo y la alarma 1 eslora más
       corto). Misma lectura que el borneo predictivo. */
    const skLoa = (() => {
      try {
        const v: any = app.getSelfPath("design.length");
        return toNum(typeof v === "object" && v ? (v.value?.overall ?? v.overall) : v);
      } catch { return null; }
    })();
    const skTendency = (() => { try { const v = app.getSelfPath("environment.tide.tendencypercentage.value"); return typeof v === "string" ? v : null; } catch { return null; } })();

    const nowMs = Date.now();
    const result = computeAnchoring(cfg, mode, durationHours, skDepth, depthManual, skTideNow, skNextHighH, skNextHighT, skNextLowH, skNextLowT, skLoa, nowMs);
    lastAnchorCalc = result;

    // Add depth fields and draftEffective for frontend display
    const dNow = result.dNow;
    const tNow = result.tNow;
    const depthMax = Number.isFinite(dNow) && Number.isFinite(tNow) ? Math.round((dNow + (result.tMax - tNow)) * 100) / 100 : null;
    const depthMin = Number.isFinite(dNow) && Number.isFinite(tNow) ? Math.round((dNow + (result.tMin - tNow)) * 100) / 100 : null;
    // Rev895 (B-A2): design.draft es {maximum}; sin desenvolver salía siempre null.
    const skDraft = (() => { try { const v: any = app.getSelfPath("design.draft.value"); const n = typeof v === "object" && v ? v.maximum : v; return typeof n === "number" ? n : null; } catch { return null; } })();
    // Rev146 (audit fix): la clave correcta es "caladoConfig" (fuente única
    // del draft/margin). Antes leía "alarma" — clave inexistente → safetyMargin
    // siempre era 0.5 (default), ignorando lo configurado por el usuario.
    const caladoCfg = (await ihmCache.get("caladoConfig")) as { safetyMargin?: number } | undefined;
    const safetyMargin = (typeof caladoCfg?.safetyMargin === "number" && isFinite(caladoCfg.safetyMargin))
      ? caladoCfg.safetyMargin : 0.5;
    // Rev638: fórmula sin factor 15% (ver ALARM_EXTRA_FACTOR=0 más abajo).
    const draftEffective = skDraft != null ? Math.round((skDraft + safetyMargin) * 100) / 100 : null;

    // Publish if autoPublish
    if (anchorAutoPublish && Number.isFinite(result.chainL) && !result.partial) {
      publishAnchoringDeltas(result);
    }

    // Sprint C: Sync calc result → anchor watch (bidirectional chain ↔ borneo)
    // Push calculated swing radius and chain to anchorWatch so visor picks them up
    //
    // Rev248 B-RING-3: NO pisar swingRadiusOverride si el usuario ya tiene uno
    // manual. La calculadora ahora solo siembra el override cuando NO había
    // valor previo (drop fresco, sin ajuste a mano). Para forzar (e.g. cuando
    // el usuario aprieta "Aplicar cálculo") el caller pasa forcePushOverride.
    // Reportado por usuario: tras drag de la bolita, el siguiente auto-calc
    // (que corre al startup) sobrescribía el ajuste manual → "fondea a la
    // última medida" porque el override quedaba pegado entre sesiones.
    const forcePush = (req?.body?.forcePushOverride === true);
    if (Number.isFinite(result.swingRadiusMax) && result.swingRadiusMax > 0) {
      if (forcePush || anchorWatch.swingRadiusOverride == null) {
        anchorWatch.swingRadiusOverride = Math.round(result.swingRadiusMax * 10) / 10;
      }
    }
    if (Number.isFinite(result.chainL) && result.chainL > 0) {
      /* Rev278: mismo guard que swingRadiusOverride — no pisar chainDeployed
         si el usuario ya tiene un valor manual. El slider del modal Info
         mostraba el valor recomendado (chainL) en vez del realmente
         desplegado porque cada auto-calc lo sobrescribía. */
      if (forcePush || anchorWatch.chainDeployed == null) {
        anchorWatch.chainDeployed = result.chainL;
      }
    }
    await ihmCache.set("anchorWatch", anchorWatch);
    broadcastSSE("calc");

    res.json({ ...result, depthMax, depthMin, draftEffective, tendencyPercentage: skTendency, depthPathUsed, depthReason, skDepthFound: skDepth, depthDiag });
  } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
});

// v1.2.1: Diagnostic endpoint — shows exactly what Signal K returns for depth paths
// Access: http://localhost:3000/signalk-mareas-ihm/api/anchor/depth-debug
expressApp.get("/signalk-mareas-ihm/api/anchor/depth-debug", async (_req: any, res: any) => {
  try {
    const paths = [
      "environment.depth.belowTransducer",
      "environment.depth.belowSurface",
      "environment.depth.belowKeel",
      "environment.depth",
    ];
    const results: any = {};
    const nowMs = Date.now();
    for (const p of paths) {
      try {
        const raw = app.getSelfPath(p);
        const dotValue = (() => { try { return app.getSelfPath(p + ".value"); } catch { return "ERROR"; } })();
        // Rev141: añadir resultado de _skVal y edad parseada para verificar
        // que la lectura de timestamp funciona en esta instalación de SK.
        const sv = _skVal(p);
        results[p] = {
          raw: raw ?? "UNDEFINED",
          dotValue: dotValue ?? "UNDEFINED",
          rawType: typeof raw,
          dotValueType: typeof dotValue,
          rawTimestampType: typeof (raw && (raw as any).timestamp),
          skVal_v: sv.v,
          skVal_ts: sv.ts,
          skVal_ageMs: sv.ts > 0 ? nowMs - sv.ts : null,
          skVal_stale: sv.ts > 0 ? (nowMs - sv.ts > TTL_DEPTH_FRESH_MS) : "no-timestamp",
        };
      } catch (e: any) { results[p] = { error: e?.message ?? String(e) }; }
    }
    // Llamada final al validator centralizado — lo que de verdad ven los callers.
    const validated = _readDepthValidated(0);
    res.json({ timestamp: new Date().toISOString(), depthPaths: results, validated, ttlFreshMs: TTL_DEPTH_FRESH_MS });
  } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
});

// =====================================================================
// v1.3.0 — VISOR DE FONDEO: MBTiles tile server + Anchor Watch (garreo)
// =====================================================================

// --- Haversine distance (meters) ---
function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180) * Math.cos(lat2*Math.PI/180) * Math.sin(dLon/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// Rev721 (feedback usuario "otras apps de fondeo comparten
// navigation.anchor.*, excepto Mareas IHM"): bearing verdadero de
// origen→destino en radianes [0..2π), fórmula haversine estándar.
// Necesario para poblar navigation.anchor.bearingTrue y apparentBearing
// (esta última = bearingTrue - headingTrue) que consumen WilhelmSK,
// Hoekens-anchor-alarm, Y2K y demás apps del ecosistema SK.
/* ========================================================================
   Rev737 (Hoekens catch-up "GPS Glitch Filter"): rechaza fixes cuya
   velocidad implícita entre el último fix aceptado y el nuevo excede el
   umbral configurado. Tras 5 rechazos consecutivos concede que el
   movimiento es real y acepta. Emite notification warn con method:visual
   (nunca sobre drag alarm activa). Umbral 0 = filtro OFF (default).
   Umbral típico: 5-10 kn para veleros; 20-30 kn para lanchas.
   ======================================================================== */
// (Las declaraciones de _gpsGlitchMaxKt etc. viven arriba junto a
// _skPathsConfigCache para que el start() las vea sin depender del orden.)

// (Rev738: _aisstreamHandle / _aisstreamBoundingBoxTimer viven arriba
// junto a _gpsGlitchMaxKt para que el stop() los pueda cerrar.)
function _gpsGlitchCheck(newLat: number, newLng: number, nowMs: number): { accept: boolean; impliedKt?: number } {
  if (_gpsGlitchMaxKt <= 0) return { accept: true }; // filtro OFF
  if (!_lastAcceptedGpsPos) { return { accept: true }; } // primer fix
  const dtSec = Math.max(0.1, (nowMs - _lastAcceptedGpsPos.ts) / 1000);
  if (dtSec > 60) return { accept: true }; // gap grande — no podemos evaluar; aceptar
  const distM = haversineM(_lastAcceptedGpsPos.lat, _lastAcceptedGpsPos.lng, newLat, newLng);
  const kt = (distM / dtSec) * 1.94384;
  if (kt <= _gpsGlitchMaxKt) return { accept: true, impliedKt: kt };
  // Sospechoso — reject a menos que ya llevemos 5 rechazos → conceder.
  if (_gpsGlitchStreak >= GPS_GLITCH_MAX_STREAK) {
    // Concede: probablemente movimiento real (5 fixes seguidos coherentes).
    return { accept: true, impliedKt: kt };
  }
  return { accept: false, impliedKt: kt };
}
function _gpsGlitchNotify(app: any, pluginId: string, impliedKt: number): void {
  if (_gpsGlitchNotifActive) return; // ya emitida
  if (anchorDragAlarmActive) return; // no pisar drag alarm
  try {
    app.handleMessage(pluginId, {
      context: ("vessels." + app.selfId) as any,
      updates: [{ timestamp: new Date().toISOString() as any, values: [{
        path: "notifications.signalk-mareas-ihm.gpsGlitch",
        value: { state: "warn", method: ["visual"], message: `GPS glitch rejected (${impliedKt.toFixed(1)} kn implied)` },
      }]}],
    });
    _gpsGlitchNotifActive = true;
  } catch { /* non-critical */ }
}
function _gpsGlitchClear(app: any, pluginId: string): void {
  if (!_gpsGlitchNotifActive) return;
  try {
    app.handleMessage(pluginId, {
      context: ("vessels." + app.selfId) as any,
      updates: [{ timestamp: new Date().toISOString() as any, values: [{
        path: "notifications.signalk-mareas-ihm.gpsGlitch",
        value: { state: "normal", method: [], message: "GPS fix accepted" },
      }]}],
    });
    _gpsGlitchNotifActive = false;
  } catch { /* non-critical */ }
}

/* Rev735: helper para atribuir entradas de anchorHistory al PIN activo.
   Acepta un req (o null cuando no lo tenemos, e.g. registerPutHandler).
   Devuelve null si no hay sesión o si el req no está disponible. */
function __ihmActiveAliasFromReq(r: any): string | null {
  if (!r) return null;
  const fn = (global as any)._ihmActiveUserAlias;
  return typeof fn === "function" ? (fn(r) ?? null) : null;
}

function bearingRad(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const φ1 = lat1 * Math.PI / 180;
  const φ2 = lat2 * Math.PI / 180;
  const Δλ = (lon2 - lon1) * Math.PI / 180;
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  const θ = Math.atan2(y, x);
  return (θ + 2 * Math.PI) % (2 * Math.PI);
}

// Rev775 (feedback Pablo: "publicáis navigation.anchor.position=null
// cada 6 s → autostate interpreta cada delta null como 'acaban de
// levar el ancla' y mi barco pasa de 'amarrado' a 'navegando' cada
// 6 s"). Semántica canónica SK correcta: emitir position al fondear,
// null UNA vez al levar, después silencio. Este flag rastrea el
// último estado publicado para evitar re-emitir null cíclicamente
// desde el tick de evaluateAnchorWatch.
//   null → aún no hemos emitido nada tras arranque
//   "on"  → última publicación fue anchored (con position)
//   "off" → última publicación fue lift (position=null, state=off)
let _canonicalAnchorStateEmitted: "on" | "off" | null = null;

// Rev721: valores canónicos para publicar al LEVAR el ancla — apaga
// state y limpia los datos que otras apps del ecosistema muestran.
// Coherente con lo que hacen Hoekens, Y2K, Whilm et al. al lift.
function canonicalAnchorClearValues(): Array<{ path: string; value: any }> {
  return [
    { path: "navigation.anchor.state", value: "off" },
    { path: "navigation.anchor.position", value: null },
    { path: "navigation.anchor.maxRadius", value: null },
    { path: "navigation.anchor.currentRadius", value: null },
    { path: "navigation.anchor.distanceFromBow", value: null },
    { path: "navigation.anchor.bearingTrue", value: null },
    { path: "navigation.anchor.apparentBearing", value: null },
    { path: "navigation.anchor.watchZone", value: null },
    { path: "navigation.anchor.meta", value: null },
  ];
}

// --- MBTiles tile server ---
let BetterSqlite3: any = null;
try { BetterSqlite3 = esmRequire("better-sqlite3"); } catch { app.debug("[IHM] better-sqlite3 not installed — MBTiles disabled"); }

interface TilesetMeta { id: string; name: string; filename: string; format: string; minZoom: number; maxZoom: number; tms: boolean; bounds?: number[]; availableZooms: number[]; }
// tilesets declared above (forward declaration for stop())
let mbtilesDir = "/home/pi/charts";

function scanMBTiles() {
  // Close existing
  for (const [, ts] of tilesets) { try { ts.db.close(); } catch { /* ok */ } }
  tilesets.clear();
  if (!BetterSqlite3) return;
  try {
    if (!fs.existsSync(mbtilesDir)) { app.debug(`[IHM] MBTiles dir not found: ${mbtilesDir}`); return; }
    const files = fs.readdirSync(mbtilesDir).filter((f: string) => f.endsWith(".mbtiles"));
    for (const file of files) {
      let db: any = null;
      try {
        const fp = path.join(mbtilesDir, file);
        db = new BetterSqlite3(fp, { readonly: true, fileMustExist: true });
        // Read metadata
        const rows = db.prepare("SELECT name, value FROM metadata").all();
        const md: Record<string, string> = {};
        for (const r of rows) md[r.name] = r.value;
        const id = file.replace(/\.mbtiles$/i, "").replace(/[^a-zA-Z0-9_-]/g, "_");
        const friendlyFilename = file.replace(/\.mbtiles$/i, "");
        // Scan ALL available zoom levels and count tiles per zoom (for smart maxNativeZoom)
        let actualMinZoom = parseInt(md.minzoom || "1");
        let actualMaxZoom = parseInt(md.maxzoom || "18");
        let availableZooms: number[] = [];
        let bestCoverageMaxZoom = actualMaxZoom;
        try {
          const zoomRows = db.prepare("SELECT zoom_level, COUNT(*) as cnt FROM tiles GROUP BY zoom_level ORDER BY zoom_level ASC").all();
          availableZooms = zoomRows.map((r: any) => r.zoom_level);
          if (availableZooms.length > 0) {
            actualMinZoom = availableZooms[0];
            actualMaxZoom = availableZooms[availableZooms.length - 1];
            // Find highest zoom with good coverage (>25% of peak tile count)
            const maxCount = Math.max(...zoomRows.map((r: any) => r.cnt));
            bestCoverageMaxZoom = actualMinZoom;
            for (const r of zoomRows as any[]) {
              if (r.cnt >= maxCount * 0.25) bestCoverageMaxZoom = r.zoom_level;
            }
          }
        } catch { /* table might not exist or be empty */ }
        // If no distinct zoom query worked, fill range from min to max
        if (availableZooms.length === 0) {
          for (let z = actualMinZoom; z <= actualMaxZoom; z++) availableZooms.push(z);
          bestCoverageMaxZoom = actualMaxZoom;
        }
        const meta: TilesetMeta = {
          id,
          name: md.name || friendlyFilename,
          filename: friendlyFilename,
          format: (md.format || "png").toLowerCase(),
          minZoom: actualMinZoom,
          maxZoom: actualMaxZoom,  // True highest zoom with tiles — Leaflet overzooms above this
          tms: (md.scheme || "tms").toLowerCase() === "tms",
          bounds: md.bounds ? md.bounds.split(",").map(Number) : undefined,
          availableZooms,
        };
        tilesets.set(id, { db, meta });
        app.debug(`[IHM] MBTiles loaded: ${id} file="${friendlyFilename}" (meta.name="${meta.name}") z${actualMinZoom}-${actualMaxZoom} avail=[${availableZooms.join(',')}] tms=${meta.tms}`);

      } catch (e: any) {
        app.debug(`[IHM] MBTiles error ${file}: ${e?.message}`);
        // Rev901 (auditoría Gemini #9): un .mbtiles roto dejaba la base abierta.
        try { db?.close(); } catch { /* ok */ }
      }
    }
  } catch (e: any) { app.debug(`[IHM] MBTiles scan error: ${e?.message}`); }
}

// Load saved mbtiles dir from cache, then scan
(async () => {
  const saved = await ihmCache.get("mbtilesDir") as string | undefined;
  if (saved) mbtilesDir = saved;
  scanMBTiles();
})();

// --- Anchor Watch state ---
interface AnchorWatchState {
  anchored: boolean;
  anchorPosition: { lat: number; lng: number } | null;
  // Rev331 (item 13): timestamp epoch ms del drop más reciente. Permite al
  // frontend mostrar contador "fondeado hace X horas Y minutos" en bottom bar.
  // Null cuando no está fondeado o tras lift.
  anchoredSinceMs: number | null;
  alarmRadiusExtra: number;
  enabled: boolean;
  chainDeployed: number | null;
  // Rev733 (feedback Carlos "podemos estimar cadena echada según profundidad
  // del sitio cuando echamos el ancla y posición estática hacia atrás?"):
  // snapshot al drop para poder estimar la cadena tensada como triángulo
  // rectángulo √(d² + h²) × 1.05 (5% catenaria). Y guardamos la fuente
  // efectiva actual para el widget del bottom-bar.
  depthAtDropM?: number | null;              // sonda del sitio al drop (m)
  tideAtDropM?: number | null;               // altura de marea al drop (m)
  chainDeployedManualM?: number | null;      // valor introducido a mano por el user
  chainDeployedEstimatedM?: number | null;   // cálculo geométrico (última muestra estable)
  chainDeployedExternalM?: number | null;    // path externo (environment.anchor.chainLength)
  chainDeployedSource?: "external" | "estimated" | "manual" | null;
  chainStaticSinceMs?: number | null;        // debounce: instante desde el que SOG<0.3 kn
  swingRadiusOverride: number | null;
  anchorHistory: Array<{ lat: number; lng: number; ts: string; userAlias?: string | null }>;
  aisAlarmEnabled: boolean;
  garreoAlarmEnabled: boolean;
  gpsLostAlarmEnabled?: boolean;  // Rev354: opcional para mantener back-compat con caches viejos; default true en runtime
  aisAckedMMSIs: string[];
  // Rev397: lista de MMSIs marcados como FAVORITO. Persistida + accesible
  // a cualquier dispositivo via GET/POST. Aparecen destacados con ★ en la
  // lista AIS y se pueden ordenar por "favoritos primero".
  aisFavoriteMMSIs?: string[];
  // Grace-period buffer: if user lifts and re-drops quickly nearby, we restore
  // these MMSIs as still-ACKed so they don't have to ACK every target again
  // after a fat-finger lift or a small anchor reposition.
  aisAckedPending?: string[];
  aisAckedPendingExpiresAt?: number;       // ms epoch; pending data invalid past this
  aisAckedPendingAnchorPos?: { lat: number; lng: number } | null;
  predictiveRingEnabled: boolean;
  lookaheadHours: number;
  // Rev60 (Capitulo 4B): per-anchorage shelter mask. 16 booleans for the
  // 22.5°-wide compass sectors (N, NNE, NE, ..., NNW). true = sheltered (land
  // upwind), false = exposed. Reset on every fresh anchor drop. The scoring
  // engine consults this against the wind forecast to grade the anchorage.
  shelterMask?: boolean[];
  // Rev191 (B-01): backend-authoritative audio mute. true = audio active in
  // Pi + all visors; false = global mute. Replaces per-device `_audioEnabled`
  // as source of truth. Each browser tab still needs its own gesture to unlock
  // its AudioContext, but the GLOBAL audioEnabled is what gates Pi alarms and
  // tells all visors "go silent now".
  audioEnabled: boolean;
  // Rev592 (Bloque B, feedback Carlos): ownership del ancla. Cuando la capa
  // de seguridad está ON y un INVITADO de nivel 'self' fondea, queda
  // registrado el alias del fondeador. Solo el maestro, los invitados 'full'
  // o el propio fondeador pueden levar el ancla. Cuando la capa está OFF
  // (o no hay PINs), owner = null y cualquiera puede levar (comportamiento
  // pre-Rev592). Se persiste en cache para sobrevivir reinicios.
  anchorOwnerAlias?: string | null;
  anchorOwnerSetAtMs?: number | null;
}
const AIS_ACK_PENDING_TTL_MS = 2 * 60 * 1000;   // 2 minutes after lift
const AIS_ACK_PENDING_MAX_DIST_M = 5;            // 5 metres of anchor displacement
// Garreo alarm tuning (Rev51 2026-05-09):
//   - Hysteresis +/- 2m absorbs typical GPS noise.
//   - Re-emit cadence: 30s. Rev55: dropped from 60s after user feedback —
//     "dejar un minuto para reaccionar es mucho tiempo si por ejemplo se
//     está dormido". A dragging anchor is the highest-priority safety event,
//     so prioritise wake-up over comfort. AIS stays at 60s (less critical).
const DRAG_HYSTERESIS_M = 2;
// Rev205 (B-01 safety net): si hay garreo activo Y el audio está muteado
// globalmente, tras GARREO_MUTE_OVERRIDE_MS se reactiva el audio
// automáticamente. Caso de uso: el usuario (o alguien) mutea sin entender
// que hay un garreo en curso. 60s deja margen para silenciar la sirena
// mientras valoras la situación, pero no más — un ancla garreando es la
// alarma de seguridad de mayor prioridad. Solo aplica a GARREO. AIS y
// grounding NO disparan override (AIS es menos crítico y grounding ya tiene
// su propio canal de notif).
const GARREO_MUTE_OVERRIDE_MS = 60_000;
let _garreoMuteOverrideTimer: NodeJS.Timeout | null = null;
let _garreoMuteOverrideArmedAt = 0;
function _scheduleGarreoMuteOverride() {
  if (_garreoMuteOverrideTimer) return; // ya armado, no reiniciar el reloj
  _garreoMuteOverrideArmedAt = Date.now();
  console.error(`[IHM-AUDIO] garreo-mute-override armed (${GARREO_MUTE_OVERRIDE_MS / 1000}s)`);
  _garreoMuteOverrideTimer = setTimeout(() => {
    _garreoMuteOverrideTimer = null;
    _garreoMuteOverrideArmedAt = 0;
    // Re-verificar condiciones al disparar
    if (!anchorDragAlarmActive) return;
    if (anchorWatch.audioEnabled) return;
    console.error(`[IHM-AUDIO] garreo-mute-override FIRING — forcing audioEnabled=true (boat still dragging)`);
    anchorWatch.audioEnabled = true;
    _currentAudioEnabled = true;
    ihmCache.set("anchorWatch", anchorWatch).catch(() => { /* non-fatal */ });
    try { broadcastSSE("audio"); } catch { /* defensive */ }
    // Re-emitir el delta SK YA con "sound" reincorporado para que KIP/OP
    // se enteren al instante (no esperar el próximo tick de 5s).
    try { evaluateAnchorWatch(); } catch { /* defensive */ }
    // Rev207 (B-01 fix): re-arrancar el ciclo Pi audio DIRECTAMENTE.
    // evaluateAnchorWatch solo llama _piAlarmStart cuando isFirstEmit=true,
    // y anchorDragAlarmActive sigue true durante todo el mute, así que el
    // tick siguiente NO re-arranca el ciclo. Sin esta llamada explícita el
    // override quedaba "mudo en backend" — solo KIP/OP recibían el delta
    // con "sound" reincorporado pero el sink USB del Pi nunca volvía a
    // sonar hasta que el ancla se levara y se volviera a echar.
    try { _piAlarmStart('garreo'); } catch { /* defensive */ }
  }, GARREO_MUTE_OVERRIDE_MS);
}
function _cancelGarreoMuteOverride() {
  if (_garreoMuteOverrideTimer) {
    clearTimeout(_garreoMuteOverrideTimer);
    _garreoMuteOverrideTimer = null;
    _garreoMuteOverrideArmedAt = 0;
    console.error(`[IHM-AUDIO] garreo-mute-override cancelled`);
  }
}
const DRAG_REEMIT_MS = 30_000;

// Rev387: Database persistente de propiedades estaticas AIS por MMSI.
// Cuando un target reaparece tras haber estado fuera de rango/desaparecido,
// SignalK puede tardar en re-enviar todos los datos AIS estaticos (name,
// length, beam, shipType, aisClass). El frontend pintaba targets "desconocidos"
// los primeros segundos. Este DB persiste lo conocido en disco con TTL de 72h,
// se carga al startup y se enriquecen los targets con fallback cuando alguna
// propiedad falta. Marca `fromCache:true` cuando el dato vino del fallback.
type AisKnownEntry = {
  mmsi: string;
  name?: string | null;
  length?: number | null;
  beam?: number | null;
  shipType?: number | null;
  aisClass?: "A" | "B" | null;
  callsign?: string | null;
  imo?: string | null;         // Rev393: IMO number (Class A only); permite vesselfinder lookup.
  // Rev387: ultima posicion conocida + ultimos datos dinamicos. Permite
  // dibujar targets fuera del feed actual si todavia estan dentro de
  // _AIS_LAST_POS_TTL_MS (5 min) — sobrevive reinicio del plugin.
  lastLat?: number | null;
  lastLng?: number | null;
  lastSog?: number | null;     // kt
  lastHeading?: number | null; // rad
  lastCog?: number | null;     // rad
  lastPosMs?: number | null;   // ms epoch del lastLat/lastLng
  firstSeenMs?: number | null; // Rev400: timestamp del primer avistamiento (no se sobreescribe).
  lastSeenMs: number;          // ms epoch; controla TTL para datos estaticos (72h)
  // Rev738/Rev754/Rev756 (fuentes AIS online): origen del último dato
  // dinámico.
  // "vhf" = receptor AIS local (VHF) — máxima prioridad, prevalece siempre.
  // "aisstream" = red terrestre real-time — cede a VHF fresco.
  // "aishub" = pool crowd-sourced polling 1/min — cede a VHF y aisstream.
  // "aisfriends" = pool contributor-only polling 1/min — mismo tier que aishub.
  // null / undefined = origen desconocido (targets pre-Rev738 en cache).
  source?: "vhf" | "aisstream" | "aishub" | "aisfriends" | null;
};
const _AIS_DB_TTL_MS = 72 * 60 * 60 * 1000;   // 72h para datos ESTATICOS
const _AIS_LAST_POS_TTL_MS = 5 * 60 * 1000;   // 5 min para posicion (target sigue visible si se cae del feed)
const _AIS_DB_MAX_ENTRIES = 2000;             // hard cap; expulsa LRU (lastSeenMs) al exceder
let _aisKnownDB: { [mmsi: string]: AisKnownEntry } = {};
let _aisKnownDBDirty = false;

/* Rev834 (feedback Carlos "sale nuestro propio barco como uno de los target
   en AIS; y pide ACK o da alarma de colisión"): helper que devuelve el MMSI
   del propio barco. Prioridad:
   1. `_selfMmsiOverride` — override manual del wizard/config (cache ihmCache "selfMmsi").
   2. `app.selfId` si viene con formato `urn:mrn:imo:mmsi:XXXXXXX`.
   3. `getSelfPath('mmsi')` del bus SignalK.
   Se cachea 60 s porque este check corre en cada evaluator tick y en cada
   push del cliente AIS online. */
let _selfMmsiOverride: string | null = null;
let _selfMmsiCache: string | null = null;
let _selfMmsiCachedAt = 0;
function _invalidateSelfMmsiCache() { _selfMmsiCachedAt = 0; _selfMmsiCache = null; }
function _getSelfMmsi(): string | null {
  const now = Date.now();
  if (_selfMmsiCache && now - _selfMmsiCachedAt < 60_000) return _selfMmsiCache;
  let mmsi: string | null = null;
  if (_selfMmsiOverride && /^\d{9}$/.test(_selfMmsiOverride)) mmsi = _selfMmsiOverride;
  if (!mmsi) {
    try {
      const sid = (app as any)?.selfId ?? "";
      const m = /urn:mrn:imo:mmsi:(\d{9})/.exec(String(sid));
      if (m) mmsi = m[1];
    } catch { /* ignore */ }
  }
  if (!mmsi) {
    try {
      const raw: any = (app as any).getSelfPath?.("mmsi");
      const v = (raw && typeof raw === "object" && "value" in raw) ? (raw as any).value : raw;
      if (typeof v === "string" && /^\d{9}$/.test(v)) mmsi = v;
      else if (typeof v === "number" && v > 0) mmsi = String(v);
    } catch { /* ignore */ }
  }
  _selfMmsiCache = mmsi;
  _selfMmsiCachedAt = now;
  return mmsi;
}
/* Fuente detectada (para telemetría del wizard) — "config" | "selfId" | "sk" | "none". */
function _getSelfMmsiSource(): "config" | "selfId" | "sk" | "none" {
  if (_selfMmsiOverride && /^\d{9}$/.test(_selfMmsiOverride)) return "config";
  try {
    const sid = (app as any)?.selfId ?? "";
    if (/urn:mrn:imo:mmsi:\d{9}/.test(String(sid))) return "selfId";
  } catch { /* ignore */ }
  try {
    const raw: any = (app as any).getSelfPath?.("mmsi");
    const v = (raw && typeof raw === "object" && "value" in raw) ? (raw as any).value : raw;
    if ((typeof v === "string" && /^\d{9}$/.test(v)) || (typeof v === "number" && v > 0)) return "sk";
  } catch { /* ignore */ }
  return "none";
}
/* Carga el override desde ihmCache en el arranque. */
(async () => {
  try {
    const cached = await ihmCache.get("selfMmsi");
    if (typeof cached === "string" && /^\d{9}$/.test(cached)) {
      _selfMmsiOverride = cached;
      _invalidateSelfMmsiCache();
      app.debug(`[IHM-SELF-MMSI] loaded manual override: ${cached}`);
    }
  } catch { /* ignore */ }
})();
/* Extrae 9 dígitos MMSI de un id de vessel SK ("urn:mrn:imo:mmsi:XXX" o
   plain MMSI). Devuelve null si no encuentra un MMSI válido. */
function _extractMmsi(idOrKey: string): string | null {
  const m = /(\d{9})/.exec(String(idOrKey));
  return m ? m[1] : null;
}
// Rev403: bajado de 30s -> 8s. Si el plugin se cae entre persistencias, los
// nombres nuevos se perdian (causa probable de "no cargan nombres al abrir").
const _AIS_DB_PERSIST_DEBOUNCE_MS = 8_000;
let _aisKnownDBLastPersistMs = 0;

function _aisDBLookup(mmsi: string): AisKnownEntry | null {
  const e = _aisKnownDB[mmsi];
  if (!e) return null;
  if (Date.now() - e.lastSeenMs > _AIS_DB_TTL_MS) {
    delete _aisKnownDB[mmsi];
    _aisKnownDBDirty = true;
    return null;
  }
  return e;
}

function _aisDBUpdate(mmsi: string, patch: Partial<Omit<AisKnownEntry, "mmsi" | "lastSeenMs">>) {
  /* Rev834: nunca guardar el propio MMSI como target — evita que aparezca
     en la lista, dispare alarmas de colisión o pida ACK. Ver _getSelfMmsi. */
  const selfMmsi = _getSelfMmsi();
  if (selfMmsi && mmsi === selfMmsi) return;
  const prev = _aisKnownDB[mmsi];
  const now = Date.now();
  const merged: AisKnownEntry = {
    mmsi,
    name: patch.name ?? prev?.name ?? null,
    length: patch.length ?? prev?.length ?? null,
    beam: patch.beam ?? prev?.beam ?? null,
    shipType: patch.shipType ?? prev?.shipType ?? null,
    aisClass: patch.aisClass ?? prev?.aisClass ?? null,
    callsign: patch.callsign ?? prev?.callsign ?? null,
    imo: patch.imo ?? prev?.imo ?? null,
    lastLat: patch.lastLat ?? prev?.lastLat ?? null,
    lastLng: patch.lastLng ?? prev?.lastLng ?? null,
    lastSog: patch.lastSog ?? prev?.lastSog ?? null,
    lastHeading: patch.lastHeading ?? prev?.lastHeading ?? null,
    lastCog: patch.lastCog ?? prev?.lastCog ?? null,
    lastPosMs: patch.lastPosMs ?? prev?.lastPosMs ?? null,
    firstSeenMs: prev?.firstSeenMs ?? now,  // Rev400: jamas sobrescribir
    lastSeenMs: now,
    // Rev738: cualquier update que llegue por esta función viene del
    // receptor AIS local (SK deltas de vessels.*) → source="vhf". El
    // cliente aisstream.io tiene su propia ruta de update (no pasa por
    // aquí) y marca source="aisstream". Esto asegura que la dedupe
    // "VHF fresco prevalece sobre aisstream" funcione.
    source: "vhf",
  };
  _aisKnownDB[mmsi] = merged;
  _aisKnownDBDirty = true;
}

/* Rev738: helper que aplica un update recibido del cliente aisstream.io
   al _aisKnownDB con las reglas de dedupe:
   - Si el MMSI ya tiene entry VHF fresca (source="vhf" en los últimos
     60 s) → IGNORAR (VHF prevalece).
   - En cualquier otro caso → aceptar y marcar source="aisstream".
   Vive en este scope para poder acceder a _aisKnownDB directamente sin
   hoist issues desde el callback del start(). */
interface _AisstreamMergePayload {
  mmsi: string;
  lat?: number | null; lng?: number | null;
  cog?: number | null; sog?: number | null; heading?: number | null;
  name?: string | null; shipType?: number | null; callsign?: string | null;
  imo?: string | null; length?: number | null; beam?: number | null;
  tsMs: number;
}
/* Rev811 (feedback Carlos 2026-07-31): multi-badge para targets AIS.
   Antes el badge (VHF/AS/AH/AF) mostraba solo `source` del target actual,
   que quedaba fijo por el dedupe (aisstream cede a VHF, aishub cede a
   aisstream, etc.). Consecuencia UX: los targets cercanos siempre salían
   como VHF y los lejanos como AF; nunca se veían AS ni AH aunque
   estuvieran adoptando activamente.
   Nueva regla: si VHF fresh (<60s) → solo badge VHF (fuente confiable
   cercana). Si no hay VHF → badges de todos los canales online que hayan
   visto el MMSI en los últimos 120s. Registramos aquí SIEMPRE que un
   canal ve el MMSI, aunque el dedupe le impida escribir en _aisKnownDB. */
type _AisOnlineSource = "aisstream" | "aishub" | "aisfriends";
const _AIS_ONLINE_FRESH_MS = 120_000;
const _aisOnlineSeen: Map<string, Map<_AisOnlineSource, number>> = new Map();
function _aisMarkOnlineSeen(mmsi: string, source: _AisOnlineSource): void {
  /* Rev835: no marcar el propio MMSI en el registro de fuentes online.
     Sin esto, aunque _aisDBUpdate bloquee la escritura en _aisKnownDB, el
     _sourcesFor() seguía atribuyendo badges (VHF/AS/AH/AF) al propio barco
     por entradas antiguas y el listado mostraba Tunatunes con 🇫🇷 AISFriends. */
  const selfMmsi = _getSelfMmsi();
  if (selfMmsi && mmsi === selfMmsi) return;
  let m = _aisOnlineSeen.get(mmsi);
  if (!m) { m = new Map(); _aisOnlineSeen.set(mmsi, m); }
  const nowS = Date.now();
  m.set(source, nowS);
  // Rev890: one entry per MMSI ever seen online was never deleted (slow
  // leak: thousands of ships a day in a +-1 deg box). Sweep once a minute.
  if (nowS - _aisOnlineSweepMs > 60_000) {
    _aisOnlineSweepMs = nowS;
    for (const [k, mm] of _aisOnlineSeen) {
      let newest = 0;
      for (const ts of mm.values()) if (ts > newest) newest = ts;
      if (nowS - newest > 10 * 60_000) _aisOnlineSeen.delete(k);
    }
  }
}
let _aisOnlineSweepMs = 0;
function _aisOnlineSourcesFor(mmsi: string): _AisOnlineSource[] {
  const m = _aisOnlineSeen.get(mmsi);
  if (!m) return [];
  const cutoff = Date.now() - _AIS_ONLINE_FRESH_MS;
  const out: _AisOnlineSource[] = [];
  for (const [s, ts] of m.entries()) if (ts >= cutoff) out.push(s);
  return out.sort(); // stable order across calls
}
function _aisstreamMergeUpdate(u: _AisstreamMergePayload): void {
  /* Rev835: guard duro contra el propio MMSI antes que nada. */
  { const selfMmsi = _getSelfMmsi(); if (selfMmsi && u.mmsi === selfMmsi) return; }
  _aisMarkOnlineSeen(u.mmsi, "aisstream");
  const cur = _aisKnownDB[u.mmsi];
  const nowMs = Date.now();
  const VHF_FRESH_MS = 60_000;
  if (cur && cur.source === "vhf" && cur.lastPosMs && (nowMs - cur.lastPosMs) < VHF_FRESH_MS) {
    return; // VHF fresco → ignorar aisstream
  }
  const merged: AisKnownEntry = {
    mmsi: u.mmsi,
    name: u.name ?? cur?.name ?? null,
    length: u.length ?? cur?.length ?? null,
    beam: u.beam ?? cur?.beam ?? null,
    shipType: u.shipType ?? cur?.shipType ?? null,
    aisClass: cur?.aisClass ?? null,
    callsign: u.callsign ?? cur?.callsign ?? null,
    imo: u.imo ?? cur?.imo ?? null,
    lastLat: u.lat ?? cur?.lastLat ?? null,
    lastLng: u.lng ?? cur?.lastLng ?? null,
    lastSog: (u.sog != null ? u.sog * 1.94384 : (cur?.lastSog ?? null)),
    lastHeading: u.heading ?? cur?.lastHeading ?? null,
    lastCog: u.cog ?? cur?.lastCog ?? null,
    lastPosMs: u.lat != null ? u.tsMs : (cur?.lastPosMs ?? null),
    firstSeenMs: cur?.firstSeenMs ?? u.tsMs,
    lastSeenMs: u.tsMs,
    source: "aisstream",
  };
  _aisKnownDB[u.mmsi] = merged;
  _aisKnownDBDirty = true;
  // Rev738 (feedback Carlos "podemos republicar los AIS targets para
  // SK"): también republicamos al árbol vessels.* del SK local para que
  // otras apps (Hoekens, WilhelmSK, Freeboard-SK, etc.) vean los
  // targets aisstream junto a los del VHF. La dedupe garantiza que un
  // MMSI que ya publica el VHF NO llega aquí, así que nunca pisamos.
  try {
    _aisstreamRepublishToSK(u);
  } catch { /* republish is a nice-to-have, no fallar por él */ }
}
function _aisstreamRepublishToSK(u: _AisstreamMergePayload): void {
  /* Rev877: lógica pura extraída a src/sources/aisRepublish.ts para
     testeabilidad + regresión-proof del bug Rev861. Aquí solo el
     wiring al bus SK. */
  const deltas = buildAisRepublishDeltas(u, _getSelfMmsi());
  if (deltas.length === 0) return;
  // Todas los deltas van al mismo context (mismo mmsi) → un solo
  // handleMessage con múltiples values. SK acepta cross-context deltas
  // emitidos por plugins; $source implícito "mareas-ihm.aisstream".
  try {
    (app as any).handleMessage(plugin.id + ".aisstream", {
      context: deltas[0].context as any,
      updates: [{
        timestamp: new Date().toISOString() as any,
        values: deltas.map(d => ({ path: d.path as any, value: d.value })),
      }],
    });
  } catch { /* defensive */ }
}
/* Rev886: enriquecimiento de identidad AIS en el árbol SK vessels.*.
   SK no persiste vessels.* entre reinicios; el nombre solo vuelve con el
   siguiente mensaje estático AIS (tipo 5/24, ~6 min) y los targets online
   nunca lo reciben. Cada _AIS_IDENTITY_TICK_MS rellenamos SOLO lo que
   falta en el bus desde _aisKnownDB, con la forma canónica path:"" +
   objeto (la de los parsers built-in de SK). NUNCA path con puntos:
   ver Rev861/879/880 y tests/aisIdentityEnrich.test.js. */
// Rev887: 30 s -> 10 s. Tras un reinicio, Freeboard abierto en el primer
// medio minuto pintaba MMSI hasta el siguiente tick (QA Carlos 2026-10-14).
// Coste trivial (~100 vessels/tick); el throttle de 10 min por MMSI evita
// republicar lo mismo.
const _AIS_IDENTITY_TICK_MS = 10_000;
const _AIS_IDENTITY_MAX_PER_TICK = 50;
// Rev888: tras la primera publicación, re-enviamos la misma identidad cada
// 2 min durante 15 min. Los clientes suscritos con policy "fixed"
// (Freeboard) solo reciben el ÚLTIMO valor de path "" por periodo, y el VHF
// manda {mmsi} con cada posición (86 vs 4 {name} en 60 s, medido
// 2026-10-14): un único envío se pierde casi siempre. Los clientes que se
// conectan después lo reciben de la cache de SK y no necesitan esto.
const _AIS_IDENTITY_HEARTBEAT_MS = 2 * 60_000;
const _AIS_IDENTITY_HEARTBEAT_WINDOW_MS = 15 * 60_000;
type _AisIdentityPub = { firstMs: number; lastMs: number; value: Record<string, unknown> };
const _aisIdentityLastPub: Map<string, _AisIdentityPub> = new Map();
const _aisIdentityStats = { ticks: 0, published: 0, heartbeats: 0, lastTickMs: 0 };
function _aisIdentitySend(id: string, value: Record<string, unknown>): boolean {
  try {
    (app as any).handleMessage(plugin.id + ".aisdb", {
      context: ("vessels." + id) as any,
      updates: [{
        timestamp: new Date().toISOString() as any,
        values: [{ path: "" as any, value }],
      }],
    });
    return true;
  } catch { return false; }
}
function _aisIdentityEnrichTick(): void {
  const now = Date.now();
  _aisIdentityStats.ticks++;
  _aisIdentityStats.lastTickMs = now;
  let vessels: Record<string, any> = {};
  try { vessels = (app as any).getPath?.("vessels") ?? {}; } catch { return; }
  const selfMmsi = _getSelfMmsi();
  let sent = 0;
  for (const [id, v] of Object.entries(vessels)) {
    if (sent >= _AIS_IDENTITY_MAX_PER_TICK) break;
    if (!id.startsWith("urn:mrn:imo:mmsi:")) continue;
    const mmsi = _extractMmsi(id);
    if (!mmsi) continue;
    const prev = _aisIdentityLastPub.get(mmsi);
    const bus = readBusIdentity(v);
    const db = _aisDBLookup(mmsi);
    const deltas = buildAisIdentityDeltas(mmsi, bus, db, selfMmsi);
    if (deltas.length > 0) {
      // Something is missing on the bus: fill it (first time or SK lost it).
      if (prev && now - prev.lastMs < _AIS_IDENTITY_HEARTBEAT_MS) continue;
      const value = deltas[0].value;
      if (!_aisIdentitySend(id, value)) continue;
      _aisIdentityLastPub.set(mmsi, { firstMs: prev?.firstMs ?? now, lastMs: now, value });
      _aisIdentityStats.published++;
      sent++;
    } else if (prev
        && now - prev.firstMs < _AIS_IDENTITY_HEARTBEAT_WINDOW_MS
        && now - prev.lastMs >= _AIS_IDENTITY_HEARTBEAT_MS
        && (prev.value.name == null || prev.value.name === bus.name)) {
      // Heartbeat: bus already has OUR value; resend so fixed-policy
      // subscribers connected before the first send get it. Skipped if a
      // VHF static message replaced the name with a different one.
      if (!_aisIdentitySend(id, prev.value)) continue;
      prev.lastMs = now;
      _aisIdentityStats.heartbeats++;
      sent++;
    }
  }
  // Poda: el Map no puede crecer sin límite en un puerto con mucho tráfico.
  if (_aisIdentityLastPub.size > 2000) {
    for (const [k, e] of _aisIdentityLastPub) {
      if (now - e.lastMs > _AIS_IDENTITY_HEARTBEAT_WINDOW_MS) _aisIdentityLastPub.delete(k);
    }
  }
}
// Rev886: mismo patrón que _pypilotSelfHealTimer (ref limpiada en stop()).
if (_aisIdentityEnrichTimer) clearInterval(_aisIdentityEnrichTimer);
_aisIdentityEnrichTimer = setInterval(() => {
  try { _aisIdentityEnrichTick(); } catch { /* never break plugin */ }
}, _AIS_IDENTITY_TICK_MS);
// Rev738: expuesta en globalThis para que el callback del cliente
// aisstream (arrancado en start(), scope diferente) pueda invocarla.
(globalThis as any)._aisstreamMergeUpdateFn = _aisstreamMergeUpdate;

/* Rev754: merge del cliente aishub. Mismo patrón que aisstream pero con
   dedupe adicional — aishub es la fuente más lenta (1 req/min) y por
   tanto la de menor prioridad:
   - Si el MMSI ya tiene VHF fresco (<60 s) → ignorar.
   - Si el MMSI ya tiene aisstream fresco (<120 s) → ignorar.
   - Cualquier otro caso → aceptar y marcar source="aishub".
   Reutiliza _aisstreamRepublishToSK para publicar al árbol vessels.*
   (mismo formato, distinto $source implícito). */
/* Rev755: contadores de decisión de dedup para diagnóstico. Sin esto el
   frontend ve "196 aceptados / 0 targets in cache" y confunde el
   silencio esperado con un bug. Los contadores dicen "196 → 196 por
   VHF fresco → 0 adoptados", el usuario entiende inmediatamente. */
let _aishubDedupVhf = 0;
let _aishubDedupAisstream = 0;
let _aishubAdopted = 0;
function _aishubMergeUpdate(u: _AisstreamMergePayload): void {
  /* Rev835: guard duro contra el propio MMSI. */
  { const selfMmsi = _getSelfMmsi(); if (selfMmsi && u.mmsi === selfMmsi) return; }
  _aisMarkOnlineSeen(u.mmsi, "aishub");
  const cur = _aisKnownDB[u.mmsi];
  const nowMs = Date.now();
  const VHF_FRESH_MS = 60_000;
  const AISSTREAM_FRESH_MS = 120_000;
  const AISFRIENDS_FRESH_MS = 120_000;
  if (cur && cur.source === "vhf" && cur.lastPosMs && (nowMs - cur.lastPosMs) < VHF_FRESH_MS) {
    _aishubDedupVhf++;
    return; // VHF fresco → ignorar aishub
  }
  if (cur && cur.source === "aisstream" && cur.lastPosMs && (nowMs - cur.lastPosMs) < AISSTREAM_FRESH_MS) {
    _aishubDedupAisstream++;
    return; // aisstream fresco → ignorar aishub (aisstream es real-time)
  }
  /* Rev756: dedupe simétrica con aisfriends (mismo tier peer 1/min).
     El primero que llegue en cada ventana de 2 min gana; el otro cede.
     Sin esto ambos motores compiten por escribir el mismo MMSI y el
     source flip-flopea cada 65 s. */
  if (cur && cur.source === "aisfriends" && cur.lastPosMs && (nowMs - cur.lastPosMs) < AISFRIENDS_FRESH_MS) {
    _aishubDedupVhf++; // reuse counter (no worth a new one — visibility is same tier)
    return;
  }
  _aishubAdopted++;
  const merged: AisKnownEntry = {
    mmsi: u.mmsi,
    name: u.name ?? cur?.name ?? null,
    length: u.length ?? cur?.length ?? null,
    beam: u.beam ?? cur?.beam ?? null,
    shipType: u.shipType ?? cur?.shipType ?? null,
    aisClass: cur?.aisClass ?? null,
    callsign: u.callsign ?? cur?.callsign ?? null,
    imo: u.imo ?? cur?.imo ?? null,
    lastLat: u.lat ?? cur?.lastLat ?? null,
    lastLng: u.lng ?? cur?.lastLng ?? null,
    lastSog: (u.sog != null ? u.sog * 1.94384 : (cur?.lastSog ?? null)),
    lastHeading: u.heading ?? cur?.lastHeading ?? null,
    lastCog: u.cog ?? cur?.lastCog ?? null,
    lastPosMs: u.lat != null ? u.tsMs : (cur?.lastPosMs ?? null),
    firstSeenMs: cur?.firstSeenMs ?? u.tsMs,
    lastSeenMs: u.tsMs,
    source: "aishub",
  };
  _aisKnownDB[u.mmsi] = merged;
  _aisKnownDBDirty = true;
  try { _aisstreamRepublishToSK(u); } catch { /* nice-to-have */ }
}
(globalThis as any)._aishubMergeUpdateFn = _aishubMergeUpdate;

/* Rev756: helper equivalente para aisfriends. Dedupe:
   - VHF fresco (60 s) → ignorar
   - aisstream fresco (120 s) → ignorar
   - aishub fresco (120 s) → ignorar (mismo tier, primero llegó)
   - resto → adoptar como source="aisfriends"
   Publica en el árbol vessels.* de SK vía _aisstreamRepublishToSK,
   igual que hacen aisstream y aishub. */
let _aisfriendsDedupVhf = 0;
let _aisfriendsDedupAisstream = 0;
let _aisfriendsDedupAishub = 0;
let _aisfriendsAdopted = 0;
function _aisfriendsMergeUpdate(u: _AisstreamMergePayload): void {
  /* Rev835: guard duro contra el propio MMSI. */
  { const selfMmsi = _getSelfMmsi(); if (selfMmsi && u.mmsi === selfMmsi) return; }
  _aisMarkOnlineSeen(u.mmsi, "aisfriends");
  const cur = _aisKnownDB[u.mmsi];
  const nowMs = Date.now();
  const VHF_FRESH_MS = 60_000;
  const AISSTREAM_FRESH_MS = 120_000;
  const AISHUB_FRESH_MS = 120_000;
  if (cur && cur.source === "vhf" && cur.lastPosMs && (nowMs - cur.lastPosMs) < VHF_FRESH_MS) {
    _aisfriendsDedupVhf++;
    return;
  }
  if (cur && cur.source === "aisstream" && cur.lastPosMs && (nowMs - cur.lastPosMs) < AISSTREAM_FRESH_MS) {
    _aisfriendsDedupAisstream++;
    return;
  }
  if (cur && cur.source === "aishub" && cur.lastPosMs && (nowMs - cur.lastPosMs) < AISHUB_FRESH_MS) {
    _aisfriendsDedupAishub++;
    return;
  }
  _aisfriendsAdopted++;
  const merged: AisKnownEntry = {
    mmsi: u.mmsi,
    name: u.name ?? cur?.name ?? null,
    length: u.length ?? cur?.length ?? null,
    beam: u.beam ?? cur?.beam ?? null,
    shipType: u.shipType ?? cur?.shipType ?? null,
    aisClass: cur?.aisClass ?? null,
    callsign: u.callsign ?? cur?.callsign ?? null,
    imo: u.imo ?? cur?.imo ?? null,
    lastLat: u.lat ?? cur?.lastLat ?? null,
    lastLng: u.lng ?? cur?.lastLng ?? null,
    lastSog: (u.sog != null ? u.sog * 1.94384 : (cur?.lastSog ?? null)),
    lastHeading: u.heading ?? cur?.lastHeading ?? null,
    lastCog: u.cog ?? cur?.lastCog ?? null,
    lastPosMs: u.lat != null ? u.tsMs : (cur?.lastPosMs ?? null),
    firstSeenMs: cur?.firstSeenMs ?? u.tsMs,
    lastSeenMs: u.tsMs,
    source: "aisfriends",
  };
  _aisKnownDB[u.mmsi] = merged;
  _aisKnownDBDirty = true;
  try { _aisstreamRepublishToSK(u); } catch { /* nice-to-have */ }
}
(globalThis as any)._aisfriendsMergeUpdateFn = _aisfriendsMergeUpdate;

function _aisDBPersistMaybe() {
  if (!_aisKnownDBDirty) return;
  const now = Date.now();
  if (now - _aisKnownDBLastPersistMs < _AIS_DB_PERSIST_DEBOUNCE_MS) return;
  _aisKnownDBLastPersistMs = now;
  // Cap + TTL prune antes de persistir
  const entries = Object.values(_aisKnownDB)
    .filter(e => now - e.lastSeenMs <= _AIS_DB_TTL_MS)
    .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
    .slice(0, _AIS_DB_MAX_ENTRIES);
  const pruned: typeof _aisKnownDB = {};
  for (const e of entries) pruned[e.mmsi] = e;
  _aisKnownDB = pruned;
  _aisKnownDBDirty = false;
  ihmCache.set("aisKnownDB", _aisKnownDB).catch(() => { /* non-fatal */ });
}
let anchorWatch: AnchorWatchState = { anchored: false, anchorPosition: null, anchoredSinceMs: null, alarmRadiusExtra: 5, enabled: true, chainDeployed: null, swingRadiusOverride: null, anchorHistory: [], aisAlarmEnabled: true, garreoAlarmEnabled: true, gpsLostAlarmEnabled: true, aisAckedMMSIs: [], aisFavoriteMMSIs: [], predictiveRingEnabled: true, lookaheadHours: 12, shelterMask: emptyShelterMask(), audioEnabled: true };

// Rev331 (item 13): helper para mantener coherencia entre `anchored` y
// `anchoredSinceMs`. Se llama desde TODOS los puntos que modifican el flag
// (manual drop, lift, auto-detect, restauración cache, etc.) para que el
// contador de tiempo siempre refleje la realidad.
function _setAnchored(value: boolean): void {
  if (value && !anchorWatch.anchored) {
    // Transición de no-fondeado → fondeado: arranca el contador
    anchorWatch.anchoredSinceMs = Date.now();
  } else if (!value && anchorWatch.anchored) {
    // Transición de fondeado → no-fondeado: para el contador
    anchorWatch.anchoredSinceMs = null;
  }
  anchorWatch.anchored = value;
}
let anchorDragAlarmActive = false;
// Rev156: contador de ticks consecutivos en zona de garreo. Sirve para
// debouncing — el dragging solo se declara TRUE tras 2 ticks (10s) por
// encima del umbral. Reset a 0 cuando un tick limpio interrumpe la serie.
let _dragCandidateTicks = 0;
let _lastDragEmitMs = 0;
// Tracks the last AIS notification we emitted, so we don't re-fire identical
// warn states every 5s and trample on ACKs from KIP/OpenPlotter Notifications.
// Format: "warn:<sorted-mmsi-clean-csv>" or "normal:<reason>" or null on boot.
let _lastAisNotifSig: string | null = null;
// Rev51: AIS re-emit aligned with garreo at 60s. Same UX trade-off applies.
const AIS_REEMIT_MS = 60_000;
let _lastAisEmitMs = 0;
// Rev57: grace periods for AIS alarms. User feedback:
//   "la alarma de AIS de backend salta tan rapido que no te da tiempo ni a
//    hacerle ACK ... cuando se echa el ancla, se pueda dejar un tiempo para
//    poder hacer revision de la situacion y hacer ACK ... si pasa un barco
//    navegando cerca nuestra ... que espere un poco por si su rumbo no es
//    de colision"
//
// Two-tier suppression:
//   - DROP grace: 90s after the user drops anchor, NO AIS alarms fire. Lets
//     the skipper review the situation and ACK any targets already nearby.
//   - PER-TARGET grace: a target newly entering the borneo zone must remain
//     in zone continuously for 30s before an alarm fires. Filters out
//     transit traffic that just clips the zone briefly.
// Rev339: graces restauradas tras QA del usuario "ventana de alerta AIS sale
// y ya está sonando la alarma — debería salir ventana, dar tiempo a ACK, y
// SI no se hace ACK en ~1 min, entonces sonar". El cambio de Rev210 que las
// puso a 0 ("usuario prefiere alarma inmediata") está revertido aquí porque
// la experiencia de uso real con tráfico AIS denso muestra que la alarma
// inmediata es invasiva con targets que solo pasan a través del radio.
// 60_000ms = 1 minuto de gracia per-target antes de disparar Pi audio +
// SK delta warn. La ventana popup del frontend sigue saliendo al instante
// (la ve el usuario y puede hacer ACK manualmente sin esperar).
const AIS_DROP_GRACE_MS = 60_000;
const AIS_ALARM_GRACE_MS = 60_000;
let _anchorDroppedAt = 0;
const _aisFirstInZoneAt: Map<string, number> = new Map();
// Rev905 (auditoría zona 1, D1, decisión Carlos): un ACK valía para todo el
// fondeo. Vecino fondeado cerca → ACK → de madrugada garrea hacia ti y no
// sonaba nada. Ahora el ACK vale para la situación en que se dio: se pierde
// si el blanco se acerca a tu ancla AIS_ACK_CLOSER_M o más respecto a la
// distancia que tenía al darle ACK. Referencia en memoria: tras un reinicio
// se toma la del primer tick.
// Rev908 (Carlos 2026-11-20, "un exceso de alarma significa que al final la
// dejas de escuchar"): el ACK dura todo el fondeo y solo cae por un peligro
// nuevo. Se mide cuánto se acerca el blanco a tu ancla MÁS de lo que te has
// acercado tú: un amigo abarloado o un vecino que bornea contigo se mueven
// como tu barco y no la disparan; uno que garrea hacia ti, sí. Fuera la
// caducidad por estar 2 min fuera del círculo (un vecino en el borde volvía
// a sonar con cada rolada).
const AIS_ACK_CLOSER_M = 15;
const _aisAckBaselineM: Map<string, { target: number; own: number }> = new Map();

// === Track points (Bug 1 + 10, Deploy 2) ===
// Backend-side track storage so all devices (laptop, mobile, Pi browser) see
// the same boat history via SSE. Replaces the per-device localStorage buffer
// in mapafondeo.html.
//
// Adaptive precision:
//   - SOG < 2 kt (aproche al fondeo): record if moved > 0.5 m from last point.
//     User wants high resolution to see exactly where the chain went down.
//   - SOG >= 2 kt (cruise): record if moved > 2 m from last point.
//     Lower resolution is fine when underway.
interface TrackPoint { lat: number; lng: number; t: number; }
let trackPoints: TrackPoint[] = [];
// Rev331 (item 12): TTL del track de 6h → 24h. Usuario pidió poder revisar
// el día completo del barco. Cap de 3000 → 12000 puntos para acomodar 24h
// con adaptive distance threshold. A 100 puntos/h promedio en navegación
// activa: 24h × 100 = 2400 puntos cómodos dentro del cap.
const TRACK_MAX_POINTS = 12000;
const TRACK_TTL_MS = 24 * 60 * 60 * 1000;        // 24 hours
// Rev553 (feedback Carlos: trkPts=1 constante en visor): bajado threshold de
// 0.5→0.2 m a baja velocidad. Con GPS muy estable y barco fondeado, el drift
// típico cae por debajo de 0.5 m y nunca se añade un 2º punto al track (queda
// el 1 inicial para siempre). 0.2 m está por encima del ruido sub-métrico de
// un GPS doméstico (RMS ~0.5-1.5 m) — el ruido normal supera 0.2 sin problema.
const TRACK_DIST_LOW_M = 0.2;                    // metres, at low speed
const TRACK_DIST_HIGH_M = 2.0;                   // metres, at cruise
const TRACK_SPEED_THRESHOLD_MS = 1.029;          // ~2 kt in m/s
// Rev553: keep-alive — forzar añadir punto cada 60 s independientemente del
// threshold, para garantizar que el visor SIEMPRE vea track vivo. Si el GPS
// está extremadamente fijo (e.g. RTK) y el drift es <0.2 m, sin keep-alive el
// track se quedaría en 1 sólo punto histórico.
const TRACK_KEEPALIVE_MS = 60 * 1000;            // 60 seconds
let _trackPersistCounter = 0;
// anchorWatchIntervalId declared above (forward declaration for stop())

// Load anchor watch from cache
(async () => {
  const saved = await ihmCache.get("anchorWatch") as Partial<AnchorWatchState> | undefined;
  if (saved) anchorWatch = { ...anchorWatch, ...saved };
  // Rev387: cargar DB AIS persistente, podar entradas con TTL expirado y
  // limitar a _AIS_DB_MAX_ENTRIES (LRU por lastSeenMs).
  try {
    const dbSaved = await ihmCache.get("aisKnownDB") as { [mmsi: string]: AisKnownEntry } | undefined;
    if (dbSaved && typeof dbSaved === "object") {
      const now = Date.now();
      const entries = Object.values(dbSaved)
        .filter(e => e && typeof e.mmsi === "string" && typeof e.lastSeenMs === "number")
        .filter(e => now - e.lastSeenMs <= _AIS_DB_TTL_MS)
        .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
        .slice(0, _AIS_DB_MAX_ENTRIES);
      _aisKnownDB = {};
      for (const e of entries) _aisKnownDB[e.mmsi] = e;
      const withName = entries.filter(e => !!e.name).length;
      app.debug(`[IHM-AIS-DB] loaded ${entries.length} entries (${withName} with name, cap ${_AIS_DB_MAX_ENTRIES}, TTL ${_AIS_DB_TTL_MS / 3600000}h)`);
    }
  } catch (e: any) { app.debug(`[IHM-AIS-DB] load failed: ${e?.message}`); }
  // Rev203: keep module-scope mirror in sync for functions outside this closure.
  _currentAudioEnabled = anchorWatch.audioEnabled !== false;
  // Rev60: validate the restored shelterMask shape (older cached payloads
  // may not have it, or could have a wrong-length array from a future-bump
  // and back). Always coerce to a 16-bool array.
  if (!Array.isArray(anchorWatch.shelterMask) || anchorWatch.shelterMask.length !== SHELTER_SECTOR_COUNT) {
    anchorWatch.shelterMask = emptyShelterMask();
  } else {
    anchorWatch.shelterMask = anchorWatch.shelterMask.map((v: any) => !!v);
  }
  // Rev145: defensa contra cache vieja sin `enabled` o con null/undefined.
  // El campo NUNCA se setea a false desde ningún code path (es dead-write),
  // pero un `enabled: undefined` en cache antigua rompía el evaluator al
  // hacer `!anchorWatch.enabled` → early return → garreo nunca disparaba.
  if (anchorWatch.enabled !== true) anchorWatch.enabled = true;
  // Idem para los flags booleanos que SÍ se persisten — si la cache viene
  // con valor invalido, coerce a default safe.
  if (typeof anchorWatch.garreoAlarmEnabled !== "boolean") anchorWatch.garreoAlarmEnabled = true;
  if (typeof anchorWatch.aisAlarmEnabled !== "boolean") anchorWatch.aisAlarmEnabled = true;
})();

// Load track points from cache (Bug 1 + 10, Deploy 2). Survives plugin restart.
(async () => {
  const saved = await ihmCache.get("trackPoints") as TrackPoint[] | undefined;
  if (Array.isArray(saved)) {
    // Apply TTL on load (entries older than 6h are dropped).
    const cutoff = Date.now() - TRACK_TTL_MS;
    trackPoints = saved.filter(p => p && typeof p.t === "number" && p.t >= cutoff);
  }
})();


// === PREDICTIVE SWING RADIUS (3rd ring) ===
// Computes max swing radius within lookahead window using tide predictions.
// Physics: vertical = depthBelowSurface + bowHeight (superficie → roldana)
//          radiusBow = sqrt(chain² - vertical²)
//          radiusTotal = radiusBow + LOA
interface PredictiveSwingResult {
  radiusBowNow: number;
  radiusTotalNow: number;
  radiusBowMaxInWindow: number;
  radiusTotalMaxInWindow: number;
  radiusIncreaseInWindow: number;
  radiusMaxTime: string | null;
  verticalNow: number;
  chainLength: number;
  lookaheadHours: number;
  depthBelowSurface: number;
  depthPathUsed: string;
  draft: number;
  bowHeight: number;
  loa: number;
}

function computePredictiveSwing(extremes: any[]): PredictiveSwingResult | null {
  if (!anchorWatch.anchored || !anchorWatch.chainDeployed) return null;
  const chain = anchorWatch.chainDeployed;
  
  // Read vessel parameters
  const toNum = (v: any): number | null => { if (v == null) return null; const n = Number(typeof v === "object" ? (v.value ?? v.maximum ?? v) : v); return isFinite(n) ? n : null; };
  const readSkVal = (p: string): number | null => {
    try { const d = toNum(app.getSelfPath(p + ".value") ?? app.getSelfPath(p)); return (d && d > 0) ? d : null; } catch { return null; }
  };
  
  // Draft (keel → waterline) — Rev476 hotfix: helper robusto que maneja
  // design.draft = {value: {maximum: n}} (NaviTop installation pattern).
  let draft: number = _readSkDraftRobust(app);
  if (!draft) draft = _cachedDraft; // fallback to last grounding evaluation
  
  // === Depth: lectura validada (Rev141) — ignora stale/frozen/spike ===
  const validatedPS = _readDepthValidated(draft);
  if (validatedPS.reason !== "ok" || validatedPS.vBS === null || validatedPS.vBS <= 0) return null;
  const depthBelowSurface: number = validatedPS.vBS;
  const depthPathUsedPred = validatedPS.pathUsed;
  
  // Bow height — from last anchor calc (hBow) which reads from config
  let bowHeight = 0;
  if (lastAnchorCalc) bowHeight = lastAnchorCalc.hBow ?? 0;
  
  // LOA
  let loa = 12;
  try { const v = app.getSelfPath("design.length") as any; loa = toNum(typeof v === "object" && v ? (v.value?.overall ?? v.overall ?? v) : v) ?? 12; } catch {}
  
  // Vertical = depthBelowSurface + bowHeight (surface→seabed + waterline→roller)
  const verticalNow = depthBelowSurface + bowHeight;
  
  // Radius calculation helper (R_vessel = LOA per contract v2)
  const calcRadius = (vertical: number): { bow: number; total: number } => {
    if (chain <= vertical) return { bow: 0, total: loa }; // chain too short — boat directly above anchor
    const bow = Math.sqrt(chain * chain - vertical * vertical);
    return { bow, total: bow + loa };
  };
  
  const now = calcRadius(verticalNow);
  
  // Predictive: find max radius in lookahead window
  if (!Array.isArray(extremes) || extremes.length < 2) {
    return {
      radiusBowNow: Math.round(now.bow * 10) / 10,
      radiusTotalNow: Math.round(now.total * 10) / 10,
      radiusBowMaxInWindow: Math.round(now.bow * 10) / 10,
      radiusTotalMaxInWindow: Math.round(now.total * 10) / 10,
      radiusIncreaseInWindow: 0,
      radiusMaxTime: null,
      verticalNow: Math.round(verticalNow * 100) / 100,
      chainLength: chain, lookaheadHours: anchorWatch.lookaheadHours,
      depthBelowSurface: Math.round(depthBelowSurface * 100) / 100, depthPathUsed: depthPathUsedPred,
      draft: Math.round(draft * 100) / 100,
      bowHeight: Math.round(bowHeight * 100) / 100, loa: Math.round(loa * 100) / 100,
    };
  }
  
  // Get current tide height
  const nowDate = new Date();
  const tideNow = approximateTideHeightAt(extremes, nowDate);
  if (typeof tideNow !== "number" || !isFinite(tideNow)) return null;
  
  // Sample every 15 minutes through lookahead window
  const endMs = Date.now() + anchorWatch.lookaheadHours * 3_600_000;
  const step = 15 * 60_000; // 15 min
  let maxTotal = now.total;
  let maxBow = now.bow;
  let maxTime: Date | null = null;
  
  for (let tMs = Date.now(); tMs <= endMs; tMs += step) {
    const tDate = new Date(tMs);
    const tideAtT = approximateTideHeightAt(extremes, tDate);
    if (typeof tideAtT !== "number" || !isFinite(tideAtT)) continue;
    
    // Depth at time t = current depthBelowSurface + (tideNow - tideAtT)
    // When tide drops, depth decreases → vertical decreases → radius INCREASES
    const depthAtT = depthBelowSurface + (tideNow - tideAtT);
    if (depthAtT <= 0) continue; // impossible — boat aground
    
    const verticalAtT = depthAtT + bowHeight;
    const rAtT = calcRadius(verticalAtT);
    
    if (rAtT.total > maxTotal) {
      maxTotal = rAtT.total;
      maxBow = rAtT.bow;
      maxTime = tDate;
    }
  }
  
  return {
    radiusBowNow: Math.round(now.bow * 10) / 10,
    radiusTotalNow: Math.round(now.total * 10) / 10,
    radiusBowMaxInWindow: Math.round(maxBow * 10) / 10,
    radiusTotalMaxInWindow: Math.round(maxTotal * 10) / 10,
    radiusIncreaseInWindow: Math.round((maxTotal - now.total) * 10) / 10,
    radiusMaxTime: maxTime ? maxTime.toISOString() : null,
    verticalNow: Math.round(verticalNow * 100) / 100,
    chainLength: chain, lookaheadHours: anchorWatch.lookaheadHours,
    depthBelowSurface: Math.round(depthBelowSurface * 100) / 100, depthPathUsed: depthPathUsedPred,
    draft: Math.round(draft * 100) / 100,
    bowHeight: Math.round(bowHeight * 100) / 100, loa: Math.round(loa * 100) / 100,
  };
}

let _lastPredictiveSwing: PredictiveSwingResult | null = null;

// --- AIS ACK grace-period helpers ---
// On lift: snapshot current ACKs + anchor pos + expiry, then clear active list.
// On drop: if pending is fresh AND new pos is close to old anchor, restore ACKs.
// Used by all 3 lift sites (/lift, /toggle lift branch, KIP PUT lift branch)
// and all 3 drop sites (/drop, /toggle drop branch, KIP PUT drop branch).
function _saveAisAckPending() {
  // No-op if we weren't anchored. Prevents a duplicate lift call from wiping
  // out a valid pending buffer saved by the previous lift.
  if (!anchorWatch.anchored || !anchorWatch.anchorPosition) return;
  const acked = anchorWatch.aisAckedMMSIs ?? [];
  if (acked.length > 0) {
    anchorWatch.aisAckedPending = [...acked];
    anchorWatch.aisAckedPendingExpiresAt = Date.now() + AIS_ACK_PENDING_TTL_MS;
    anchorWatch.aisAckedPendingAnchorPos = { lat: anchorWatch.anchorPosition.lat, lng: anchorWatch.anchorPosition.lng };
  }
  // If acked was empty, leave any existing pending alone (could come from an
  // earlier lift that hadn't expired yet — unlikely but cheap to be safe).
  anchorWatch.aisAckedMMSIs = [];
}
function _restoreAisAckIfClose(newLat: number, newLng: number): string[] {
  const pending = anchorWatch.aisAckedPending ?? [];
  const expiresAt = anchorWatch.aisAckedPendingExpiresAt ?? 0;
  const prevPos = anchorWatch.aisAckedPendingAnchorPos;
  let restored: string[] = [];
  if (pending.length > 0 && Date.now() < expiresAt && prevPos) {
    const dist = haversineM(prevPos.lat, prevPos.lng, newLat, newLng);
    if (dist <= AIS_ACK_PENDING_MAX_DIST_M) {
      restored = [...pending];
      app.debug(`[IHM] AIS ACK grace: restored ${restored.length} ACK(s) after re-drop ${dist.toFixed(1)}m away`);
    } else {
      app.debug(`[IHM] AIS ACK grace: re-drop ${dist.toFixed(1)}m > ${AIS_ACK_PENDING_MAX_DIST_M}m, ACKs cleared`);
    }
  }
  anchorWatch.aisAckedMMSIs = restored;
  // Always wipe pending after a drop, regardless of restore outcome.
  anchorWatch.aisAckedPending = undefined;
  anchorWatch.aisAckedPendingExpiresAt = undefined;
  anchorWatch.aisAckedPendingAnchorPos = undefined;
  return restored;
}

// === Approach helper (Bug 13, Deploy 2) ===
// Computes live anchoring metrics shown to the user when SOG < 2.5 kt.
// "Aproche" = the boat creeping toward an anchor spot. While aproaching:
//   - Show current measured depth (live, from SK).
//   - Show recommended chain length for this exact depth + 12h tide forecast.
//   - Flag risk if min predicted tide would put keel into seabed.
// When SOG >= 2.5 kt the element is hidden (boat is underway, not aproaching).
interface ApproachData {
  active: boolean;            // SOG < 2.5 kt
  sogKt: number;              // current SOG in knots
  depth: number | null;       // depth below surface in metres (null if no sensor) — legacy
  depthBelowKeelM: number | null;     // Rev476: depth bajo la quilla calculado (belowSurface - draft)
  depthSounderRawM: number | null;    // Rev476: valor CRUDO del sounder (belowTransducer raw si está, fallback belowKeel raw). Conservador: lo que ve el navegante en su instrumento físico, asumiendo sounder ≈ quilla.
  chainRecNow: number | null; // chain rec for current tide (m)
  chainRecMax: number | null; // chain rec for predicted peak tide in next 12h (m)
  cadenaTotal: number;        // total chain on board (m) — from config
  exceedsCapacity: boolean;   // true if chainRecMax > cadenaTotal
  risk: boolean;              // true if anchoring here would risk grounding in 12h
  riskReason: string;
}
const APPROACH_KT = 2.5;
// Deploy 2.5.1: removed APPROACH_DEFAULT_SCOPE constant — approach bar now uses
// cfg.scopeNormal directly. ANCHOR_DEFAULTS.scopeNormal changed to 4 (was 5).
let _lastApproach: ApproachData = { active: false, sogKt: 0, depth: null, depthBelowKeelM: null, depthSounderRawM: null, chainRecNow: null, chainRecMax: null, cadenaTotal: ANCHOR_DEFAULTS.cadenaTotalBordo, exceedsCapacity: false, risk: false, riskReason: "" };

function _computeApproachData(): ApproachData {
  const cfg = _currentAnchorConfig;
  const empty: ApproachData = {
    active: false, sogKt: 0, depth: null, depthBelowKeelM: null, depthSounderRawM: null, chainRecNow: null, chainRecMax: null,
    cadenaTotal: cfg.cadenaTotalBordo, exceedsCapacity: false, risk: false, riskReason: "",
  };
  let sogMs = 0;
  try {
    const v = app.getSelfPath("navigation.speedOverGround");
    sogMs = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0);
  } catch {}
  const sogKt = sogMs * 1.94384;
  if (sogKt >= APPROACH_KT) return { ...empty, sogKt };

  // Rev476 hotfix: usar helper robusto que maneja design.draft = {value: {maximum: n}}.
  // Antes Number(v.value) = NaN cuando inner es {maximum: n} → draft=0 → conflict.
  let draft = _readSkDraftRobust(app);
  if (!draft) draft = _cachedDraft || 0;

  // Rev476 (feedback usuario): lectura CRUDA del sounder para mostrar al visor.
  // Asume conservadoramente "sounder ≈ quilla" — coincide con KIP/NMEA/instrumentos
  // físicos. Prioridad: belowTransducer raw > belowKeel raw > belowSurface − draft.
  // (Independiente de _readDepthValidated que se usa para grounding math.)
  const _readDepthSounderRaw = (): number | null => {
    const now = Date.now();
    const TTL = 5_000;
    const tryPath = (p: string, subtract: number): number | null => {
      try {
        const r: any = app.getSelfPath(p);
        let v: number | null = null;
        let ts = 0;
        if (r && typeof r === "object") {
          v = typeof r.value === "number" ? r.value : null;
          const t = r.timestamp;
          if (typeof t === "string") { const x = Date.parse(t); if (!isNaN(x)) ts = x; }
          else if (t instanceof Date) ts = t.getTime();
          else if (typeof t === "number" && isFinite(t)) ts = t;
        } else if (typeof r === "number") v = r;
        if (v == null || v <= 0) return null;
        if (ts > 0 && now - ts > TTL) return null; // stale
        return v - subtract;
      } catch { return null; }
    };
    // Prioridad conservadora: el dato más cercano al sensor físico real.
    return tryPath("environment.depth.belowTransducer", 0)
      ?? tryPath("environment.depth.belowKeel", 0)
      ?? (draft > 0 ? tryPath("environment.depth.belowSurface", draft) : null);
  };
  const depthSounderRawM = _readDepthSounderRaw();

  // Rev141: lectura validada — si la sonda está stale/frozen/spike, depth=null
  // y el visor muestra "–" coherente con el banner "SONDA CONGELADA" del
  // grounding evaluator (antes mostraba el último valor congelado como live).
  const validatedAp = _readDepthValidated(draft);
  if (validatedAp.reason !== "ok" || validatedAp.vBS === null || validatedAp.vBS <= 0) {
    return { ...empty, active: true, sogKt };
  }
  const depthBelowSurface: number = validatedAp.vBS;

  // Read tide extremes for 12h horizon.
  const extremes = lastForecast?.extremes ?? [];
  const nowDate = new Date();
  const tideNow = approximateTideHeightAt(extremes, nowDate);
  if (typeof tideNow !== "number" || !isFinite(tideNow)) {
    return { ...empty, active: true, sogKt, depth: Math.round(depthBelowSurface * 10) / 10, depthBelowKeelM: Math.round((depthBelowSurface - draft) * 10) / 10, depthSounderRawM: depthSounderRawM != null ? Math.round(depthSounderRawM * 10) / 10 : null };
  }
  const horizonMs = Date.now() + 12 * 3600000;
  let tideMin12h = tideNow;
  let tideMax12h = tideNow;
  for (const e of extremes) {
    const t = Date.parse(e.time);
    if (!isFinite(t) || t < Date.now() || t > horizonMs) continue;
    // Tide extremes in this plugin use field name `value` (not `height`).
    const h = Number((e as any).value);
    if (!isFinite(h)) continue;
    if (h < tideMin12h) tideMin12h = h;
    if (h > tideMax12h) tideMax12h = h;
  }

  // Deploy 2.5.1: chain recommendation with selectable method.
  //  - Traditional: chain = scope * (depth + bowHeight). cfg.scopeNormal (4 by
  //    default) controls aggressiveness. Bow height adds vertical correction.
  //  - Vicente: chain = 15 + 2 * depth. Pragmatic formula popular among Spanish
  //    cruisers — 15m absorb snubbing/movement, then 2× linear scope. Realistic
  //    for boats with 50-70m chain capacity (where scope 5:1 in deep water
  //    would demand impossible 80-100m).
  //  - Both produce chainRecNow (current tide) + chainRecMax (peak tide in 12h).
  //    rounding 1m by default so values increment realistically.
  let bowHeight = cfg.hBowMeters || 0;
  if (lastAnchorCalc?.hBow) bowHeight = lastAnchorCalc.hBow;
  const depthAtPeak = depthBelowSurface + Math.max(0, tideMax12h - tideNow);
  let chainRecNowRaw: number;
  let chainRecMaxRaw: number;
  if (cfg.chainMethod === "vicente") {
    chainRecNowRaw = 15 + 2 * depthBelowSurface;
    chainRecMaxRaw = 15 + 2 * depthAtPeak;
  } else {
    const scope = cfg.scopeNormal || 4;
    chainRecNowRaw = scope * (depthBelowSurface + bowHeight);
    chainRecMaxRaw = scope * (depthAtPeak + bowHeight);
  }
  const step = cfg.roundingStep > 0 ? cfg.roundingStep : 1;
  const chainRecNow = Math.ceil(chainRecNowRaw / step) * step;
  const chainRecMax = Math.ceil(chainRecMaxRaw / step) * step;
  const exceedsCapacity = chainRecMax > cfg.cadenaTotalBordo;

  // Risk: would the keel touch seabed at min predicted tide?
  // depth_at_low = depthBelowSurface + (tideMin - tideNow); subtract draft + safety margin.
  const safetyMargin = 0.5;
  const depthAtLow = depthBelowSurface + (tideMin12h - tideNow);
  const keelClearance = depthAtLow - draft - safetyMargin;
  const risk = keelClearance <= 0;
  const riskReason = risk
    ? `Riesgo varada en bajamar (clearance ${keelClearance.toFixed(1)}m)`
    : "";

  return {
    active: true,
    sogKt: Math.round(sogKt * 100) / 100,
    depth: Math.round(depthBelowSurface * 10) / 10,                                  // legacy belowSurface
    depthBelowKeelM: Math.round((depthBelowSurface - draft) * 10) / 10,              // calculado (belowSurface − draft)
    depthSounderRawM: depthSounderRawM != null ? Math.round(depthSounderRawM * 10) / 10 : null, // Rev476: valor crudo sounder (conservador, asume sounder ≈ quilla, coincide con KIP)
    chainRecNow,
    chainRecMax,
    cadenaTotal: cfg.cadenaTotalBordo,
    exceedsCapacity,
    risk,
    riskReason,
  };
}

// Record a track point with adaptive precision based on SOG.
// Called from evaluateAnchorWatch each tick (5s).
function _recordTrackPoint(bowLat: number, bowLng: number) {
  let sogMs = 0;
  try {
    const v = app.getSelfPath("navigation.speedOverGround");
    sogMs = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0);
  } catch {}
  const distThreshold = sogMs < TRACK_SPEED_THRESHOLD_MS ? TRACK_DIST_LOW_M : TRACK_DIST_HIGH_M;
  const last = trackPoints[trackPoints.length - 1];
  if (last) {
    const d = haversineM(last.lat, last.lng, bowLat, bowLng);
    const ageMs = Date.now() - last.t;
    // Rev553 (feedback Carlos: trkPts=1 constante): keep-alive — si pasa
    // > TRACK_KEEPALIVE_MS desde el último punto, añadir uno aunque la
    // distancia sea < threshold. Garantiza que el visor siempre tenga ≥2
    // puntos (requisito para que `updateTrackGradient` pinte la polyline).
    if (d < distThreshold && ageMs < TRACK_KEEPALIVE_MS) return;
  }
  trackPoints.push({ lat: bowLat, lng: bowLng, t: Date.now() });
  // Rev319: nuevo track point → broadcast inmediato (no esperar al timer 3s).
  // El usuario reportó que el track reciente tardaba en aparecer en el visor
  // cuando estaba comprobando dónde fondeó. Con un broadcast tras cada punto
  // nuevo, la latencia visor↔punto es < 100ms.
  try { broadcastSSE("track"); } catch { /* defensive */ }
  // TTL prune (drop oldest beyond 6h horizon).
  const cutoff = Date.now() - TRACK_TTL_MS;
  while (trackPoints.length > 0 && trackPoints[0].t < cutoff) trackPoints.shift();
  // Hard cap (after TTL — defensive, in case TTL isn't enough).
  if (trackPoints.length > TRACK_MAX_POINTS) {
    trackPoints = trackPoints.slice(-TRACK_MAX_POINTS);
  }
  // Persist every 30 new points (~150s of low-speed tracking) to limit IO.
  // Cache survives plugin restart so users keep their aproche track.
  _trackPersistCounter++;
  if (_trackPersistCounter >= 30) {
    _trackPersistCounter = 0;
    ihmCache.set("trackPoints", trackPoints).catch(() => { /* non-critical */ });
  }
}

// Rev352: detección de pérdida de GPS. Solo dispara la alarma cuando estamos
// fondeados — navegando es responsabilidad del piloto, fondeado es safety
// porque sin GPS no podemos calcular distancia al ancla ni detectar garreo.
const GPS_LOST_TIMEOUT_MS = 60_000; // 60s sin GPS válido = perdido
let _gpsLastValidMs = 0;
// Rev901 (auditoría 2026-11-14, D02): primer tick sin fix desde el último
// válido. Si no ha habido fix desde el arranque (_gpsLastValidMs == 0), el
// tiempo sin GPS se cuenta desde aquí: antes un reinicio con el GPS muerto
// y el fondeo restaurado del disco no alarmaba nunca.
let _gpsNoFixSinceMs = 0;
let _gpsLostAlarmActive = false;
// Rev358: persistencia de la última posición GPS conocida. Permite a otros
// consumidores (shelter, weather, etc.) tener un fallback usable cuando el
// GPS se pierde temporalmente o el plugin acaba de arrancar sin fix.
// Fallback de últimísimo recurso: centro de Vigo (instalación primera sin
// histórico). La cache se actualiza cada N segundos para evitar I/O excesivo.
const VIGO_FALLBACK = { lat: 42.24, lng: -8.72 };
let _lastKnownGpsCache: { lat: number; lng: number; ts: number } | null = null;
let _lastKnownGpsPersistedAt = 0;
const LASTKNOWN_PERSIST_INTERVAL_MS = 60_000; // persistir a disco como máximo 1×/min
(async () => {
  try {
    const saved = await ihmCache.get("lastKnownGpsPos");
    if (saved && typeof saved === "object" && typeof (saved as any).lat === "number") {
      _lastKnownGpsCache = saved as any;
      app.debug(`[IHM-GPS] last-known-position restored from cache: ${_lastKnownGpsCache!.lat.toFixed(5)}, ${_lastKnownGpsCache!.lng.toFixed(5)} (${Math.round((Date.now() - _lastKnownGpsCache!.ts) / 60_000)} min old)`);
    }
  } catch { /* non-critical */ }
})();
// Helper que cualquier consumidor (shelter, weather, etc.) puede usar como
// fallback cuando el SK no tiene posición fresca.
function _bestEffortPosition(): { lat: number; lng: number; source: "live" | "cache" | "fallback" } {
  // 1. SK live (con timestamp fresco)
  try {
    const pos = app.getSelfPath("navigation.position");
    if (pos && typeof pos === "object") {
      const lat = (pos as any).value?.latitude ?? (pos as any).latitude ?? null;
      const lng = (pos as any).value?.longitude ?? (pos as any).longitude ?? null;
      const ts = (pos as any).timestamp ? Date.parse((pos as any).timestamp) : 0;
      if (typeof lat === "number" && typeof lng === "number" && isFinite(lat) && isFinite(lng)
          && (!ts || Date.now() - ts < 60_000)) {
        return { lat, lng, source: "live" };
      }
    }
  } catch { /* ignore */ }
  // 2. Cache persistida (última posición conocida)
  if (_lastKnownGpsCache) return { lat: _lastKnownGpsCache.lat, lng: _lastKnownGpsCache.lng, source: "cache" };
  // 3. Vigo center como último recurso
  return { lat: VIGO_FALLBACK.lat, lng: VIGO_FALLBACK.lng, source: "fallback" };
}

// Rev358: callback de recuperación GPS — disparar refresh inmediato de los
// consumidores que dependen de la posición y que pueden haberse "quedado
// congelados" durante la pérdida (shelter, weather).
function _onGpsRecovered(lat: number, lng: number) {
  // Forzar próxima ronda de auto-detect shelter sin esperar al 24h periódico.
  _lastShelterRefreshAttemptMs = 0;
  // Forzar un nuevo poll de Open-Meteo (no esperar 30 min).
  _lastWeatherFetchMs = 0;
  app.debug(`[IHM-GPS] recovery hook: shelter+weather marked for immediate refresh`);
  // Disparo inmediato del refresh del shelter (no esperar al próximo tick).
  try { _maybeRefreshShelter(); } catch { /* defensive */ }
}

function _evaluateGpsLost(lat: number | null, lng: number | null) {
  const now = Date.now();
  if (lat != null && lng != null && isFinite(lat) && isFinite(lng)) {
    const wasLost = _gpsLostAlarmActive;
    _gpsLastValidMs = now;
    _gpsNoFixSinceMs = 0;
    // Rev358: persistir la última posición conocida (cada ~60s).
    if (now - _lastKnownGpsPersistedAt > LASTKNOWN_PERSIST_INTERVAL_MS) {
      _lastKnownGpsCache = { lat, lng, ts: now };
      _lastKnownGpsPersistedAt = now;
      ihmCache.set("lastKnownGpsPos", _lastKnownGpsCache).catch(() => { /* non-critical */ });
    }
    if (_gpsLostAlarmActive) {
      // Recuperación: GPS volvió → cerrar alarma.
      _gpsLostAlarmActive = false;
      try { _piAlarmStopImmediate('gps_lost'); } catch { /* defensive */ }
      try {
        const delta: Delta = { context: ("vessels." + app.selfId) as Context,
          updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
            path: "notifications.signalk-mareas-ihm.gpsLost" as any,
            value: { state: "normal", method: [] as string[], message: _nt("GPS recuperado", "GPS recovered") }
          }]}] };
        app.handleMessage(plugin.id, delta);
      } catch { /* non-critical */ }
      app.debug(`[IHM-GPS] alarma GPS-lost CERRADA (GPS recuperado)`);
    }
    // Rev358: hook de recuperación — re-evaluar shelter + weather aunque NO
    // hubiera alarma activa (puede que hubiera GPS stale silencioso bajo
    // GPS_LOST_TIMEOUT_MS que dejó shelter sin actualizar).
    if (wasLost) { _onGpsRecovered(lat, lng); }
    return;
  }
  // No hay GPS válido ahora. Solo alarmar si estamos anchored Y llevamos
  // suficiente tiempo sin GPS. Sin fix desde el arranque, se cuenta desde el
  // primer tick sin fix (Rev901): el mismo margen de 60 s.
  if (_gpsNoFixSinceMs === 0) _gpsNoFixSinceMs = now;
  if (!anchorWatch.anchored) return;
  // Rev354: respeta el toggle del usuario. Si está deshabilitada, no dispara.
  if (anchorWatch.gpsLostAlarmEnabled === false) return;
  const elapsed = now - (_gpsLastValidMs || _gpsNoFixSinceMs);
  if (elapsed < GPS_LOST_TIMEOUT_MS) return;
  if (_gpsLostAlarmActive) { // ya activa: Telegram hasta que llegue (Rev901)
    try { _telegramAlarm("gps_lost", false, () => formatTelegramMessage("gps_lost", { elapsedSec: Math.round(elapsed / 1000) }, _currentLang)); } catch { /* defensive */ }
    return;
  }
  _gpsLostAlarmActive = true;
  app.debug(`[IHM-GPS] alarma GPS-lost ABIERTA (${Math.round(elapsed / 1000)}s sin GPS, fondeado)`);
  try {
    const gpsMethods = anchorWatch.audioEnabled !== false
      ? ["visual", "sound", "push"]
      : ["visual", "push"];
    // Rev732: mensaje en EN para push WilhelmSK/notifications SK estándar.
    const message = _nt(`Posición GPS perdida (${Math.round(elapsed / 1000)} s sin señal)`, `GPS position lost (${Math.round(elapsed / 1000)}s without fix)`);
    const delta: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: "notifications.signalk-mareas-ihm.gpsLost" as any,
        value: { state: "alarm", method: gpsMethods, message }
      }]}] };
    app.handleMessage(plugin.id, delta);
  } catch { /* non-critical */ }
  // Pi audio: reusar el bucle existente con kind 'gps_lost'. Sin OGG dedicado
  // aún → fallback a espeak con la frase configurada (Rev353 añadiría OGG).
  try { _piAlarmStart('gps_lost'); } catch { /* defensive */ }
  // Telegram push.
  try { _telegramAlarm("gps_lost", true, () => formatTelegramMessage("gps_lost", { elapsedSec: Math.round(elapsed / 1000) }, _currentLang)); } catch { /* defensive */ }
}

// Rev468: salida intencional del fondeo → auto-lift (desarma la vigilancia).
// Rev903 (decisión Carlos tras la auditoría D01 y Rev900-902): una sola
// regla. Fuera del círculo de alarma y AVANZANDO DE PROA (COG a menos de 45°
// de la proa) a más de 0,5 kn durante 15 s seguidos → auto-lift, con motor o
// sin él, también con la alarma de garreo sonando (salir sin pulsar levar es
// lo normal). Por qué:
//  - Un barco que garrea nunca avanza de proa: va de costado o de popa.
//  - Fondeado sí avanza de proa a ratos (bornea a vela con rachas, sube hacia
//    el ancla con viento contra marea), pero sin salir del círculo. Dentro
//    del círculo nunca hay auto-lift: desarmar en falso deja sin vigilancia.
// Sin rumbo o sin COG no se puede saber si va de proa: queda la regla
// histórica Rev468, SOG > 3 kn durante 60 s. Salir marcha atrás = se leva a mano.
const _INTENTIONAL_BOW_FIRST_MIN_SOG_KT = 0.5;
const _INTENTIONAL_BOW_FIRST_DUR_MS = 15_000;
const _INTENTIONAL_BOW_FIRST_MAX_DEG = 45;
const _INTENTIONAL_DEP_SOG_KT = 3.0;         // sin rumbo/COG
const _INTENTIONAL_DEP_DUR_MS = 60_000;
const _NAV_DATA_MAX_AGE_MS = 30_000;
let _intentionalDepartureSinceMs: number | null = null;
let _lastIntentionalTrigger: "bow" | "sog" | null = null;
/* Rev902: ¿avanza de proa? true / false, o null si falta rumbo o COG (o son
   viejos). Se emparejan verdadero con verdadero y magnético con magnético
   para no meter la declinación. */
function _movingBowFirst(): boolean | null {
  const read = (path: string): number | null => {
    try {
      const v: any = app.getSelfPath(path);
      const raw = (v && typeof v === "object") ? v.value : v;
      if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
      const ts = (v && typeof v === "object" && v.timestamp) ? Date.parse(v.timestamp) : NaN;
      if (Number.isFinite(ts) && Date.now() - ts > _NAV_DATA_MAX_AGE_MS) return null;
      return raw;
    } catch { return null; }
  };
  for (const [hdgPath, cogPath] of [
    ["navigation.headingTrue", "navigation.courseOverGroundTrue"],
    ["navigation.headingMagnetic", "navigation.courseOverGroundMagnetic"],
  ]) {
    const hdg = read(hdgPath);
    const cog = read(cogPath);
    if (hdg == null || cog == null) continue;
    let diff = Math.abs(hdg - cog) % (2 * Math.PI);
    if (diff > Math.PI) diff = 2 * Math.PI - diff;
    return diff * 180 / Math.PI <= _INTENTIONAL_BOW_FIRST_MAX_DEG;
  }
  return null;
}
function _checkIntentionalDeparture(sogKt: number, distM: number, alarmRadiusM: number): boolean {
  if (!anchorWatch.anchored) { _intentionalDepartureSinceMs = null; return false; }
  const nowMs = monotonicNowMs();
  const bowFirst = _movingBowFirst();
  let candidate: "bow" | "sog" | null = null;
  if (bowFirst === true) {
    if (distM > alarmRadiusM && sogKt > _INTENTIONAL_BOW_FIRST_MIN_SOG_KT) candidate = "bow";
  } else if (bowFirst === null) {
    if (sogKt > _INTENTIONAL_DEP_SOG_KT) candidate = "sog";
  }
  // bowFirst === false (de costado o de popa) nunca es salida.
  if (candidate == null) { _intentionalDepartureSinceMs = null; return false; }
  if (_intentionalDepartureSinceMs == null) _intentionalDepartureSinceMs = nowMs;
  const needMs = candidate === "bow" ? _INTENTIONAL_BOW_FIRST_DUR_MS : _INTENTIONAL_DEP_DUR_MS;
  if ((nowMs - _intentionalDepartureSinceMs) < needMs) return false;
  _lastIntentionalTrigger = candidate;
  return true;
}
async function _autoLiftAnchorIntentional(sogKt: number) {
  const trig = _lastIntentionalTrigger;
  app.debug(`[IHM-AUTOLIFT] Salida detectada (${trig}): SOG=${sogKt.toFixed(2)} kn${trig === "bow" ? ", fuera del círculo avanzando de proa" : " sin rumbo/COG"} → auto-lift`);
  // Replica el flujo de POST /api/anchor-watch/lift sin response HTTP.
  _saveAisAckPending();
  /* Rev736: registrar en activityLog antes de limpiar la posición. Sin req
     (es una acción interna disparada por el evaluador). userAlias = null
     porque nadie manualmente pidió la salida — fue el sistema. */
  const _prevPos = anchorWatch.anchorPosition ? { lat: anchorWatch.anchorPosition.lat, lng: anchorWatch.anchorPosition.lng } : null;
  _pushActivity({ action: "auto-lift", userAlias: null, position: _prevPos, note: `SOG ${sogKt.toFixed(1)} kn${trig === "bow" ? ", fuera del círculo de proa" : " sostenido"}` });
  _setAnchored(false);
  anchorWatch.anchorPosition = null;
  anchorWatch.anchorOwnerAlias = null;       // Rev592
  anchorWatch.anchorOwnerSetAtMs = null;     // Rev592
  anchorWatch.swingRadiusOverride = null;
  anchorWatch.chainDeployed = null;
  anchorWatch.aisAlarmEnabled = false;
  anchorWatch.garreoAlarmEnabled = false;
  _lastAisNotifSig = null;
  _intentionalDepartureSinceMs = null;
  _restartAnchorWatchTimer();
  _restartGustTimer();
  try { await ihmCache.set("anchorWatch", anchorWatch); } catch { /* persist non-critical */ }
  clearDragAlarm();
  // Limpieza de paths como en el endpoint /lift.
  try {
    const clearValues: any[] = [
      { path: "environment.anchor.mareasIhm.watchEnabled", value: false },
      { path: "environment.anchor.mareasIhm.anchorCommand", value: false },
      { path: "environment.anchor.mareasIhm.garreoAlarmCommand", value: false },
      { path: "environment.anchor.mareasIhm.aisAlarmCommand", value: false },
      { path: "environment.anchor.mareasIhm.aisAlarmEnabled", value: false },
      { path: "environment.anchor.mareasIhm.dragging", value: false },
      { path: "environment.anchor.mareasIhm.swingRadiusMax", value: null },
      { path: "environment.anchor.mareasIhm.swingRadiusNow", value: null },
      { path: "environment.anchor.mareasIhm.chain", value: null },
      { path: "environment.anchor.mareasIhm.alarmRadius", value: null },
      { path: "environment.anchor.mareasIhm.distanceToAnchor", value: null },
      { path: "environment.anchor.mareasIhm.aisAlarmStatus", value: "Auto-lift" },
      // Rev721: canónicos SK apagados al levar (interop con Hoekens/Y2K/WilhelmSK).
      ...canonicalAnchorClearValues(),
    ];
    const d: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: clearValues as any }] };
    app.handleMessage(plugin.id, d);
    _canonicalAnchorStateEmitted = "off"; // Rev775: no re-emitir null cíclico
    // Notificacion explicita del auto-lift.
    const msg = trig === "bow"
      ? `Auto-lift: outside the alarm circle moving bow first at ${sogKt.toFixed(1)} kn (departure assumed)`
      : `Auto-lift: SOG ${sogKt.toFixed(1)} kn sustained (departure assumed)`;
    const notifDelta: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [
        { path: "notifications.signalk-mareas-ihm.anchorDrag" as any, value: { state: "normal", method: [] as string[], message: _nt("Fondeo levado automáticamente (salida)", "Auto-lift (departure)") } },
        { path: "notifications.signalk-mareas-ihm.autoLift" as any, value: { state: "alert", method: ["visual"] as string[], message: msg } },
      ]}] };
    app.handleMessage(plugin.id, notifDelta);
  } catch { /* never break */ }
  // Telegram opcional.
  try { _sendTelegram("autolift", formatTelegramMessage("autolift", { sogKt }, _currentLang)); } catch { /* non-critical */ }
}

function evaluateAnchorWatch() {
  // === STAGE 1: Always read GPS + project bow + record track point ===
  // Track is recorded REGARDLESS of anchor state — we want to capture the
  // aproche al fondeo (boat creeping in to drop anchor) at high resolution,
  // not just the swing once anchored.
  let lat: number | null = null, lng: number | null = null;
  let posTimestamp: string | null = null;
  try {
    const pos = app.getSelfPath("navigation.position");
    if (pos && typeof pos === "object") {
      lat = (pos as any).value?.latitude ?? (pos as any).latitude ?? null;
      lng = (pos as any).value?.longitude ?? (pos as any).longitude ?? null;
      posTimestamp = (pos as any).timestamp ?? null;
    }
  } catch { /* no position */ }

  /* Rev737 (Hoekens catch-up): GPS glitch filter por velocidad implícita.
     Si el fix implica una velocidad > umbral respecto al último aceptado,
     lo descartamos hasta 5 veces (streak); tras 5 concedemos movimiento
     real. Sólo aplicable con GPS válido y filtro > 0. */
  if (lat != null && lng != null && isFinite(lat) && isFinite(lng)) {
    const nowMs = Date.now();
    const g = _gpsGlitchCheck(lat, lng, nowMs);
    if (g.accept) {
      _lastAcceptedGpsPos = { lat, lng, ts: nowMs };
      _gpsGlitchStreak = 0;
      _gpsGlitchClear(app, plugin.id);
    } else {
      _gpsGlitchStreak++;
      _gpsGlitchNotify(app, plugin.id, g.impliedKt ?? 0);
      // Rechazar el fix — para efectos del anchor watch usamos el último
      // aceptado en lugar del nuevo.
      if (_lastAcceptedGpsPos) {
        lat = _lastAcceptedGpsPos.lat;
        lng = _lastAcceptedGpsPos.lng;
      }
      app.debug(`[IHM-GPS-GLITCH] rejected fix — implied ${g.impliedKt?.toFixed(1)} kn > ${_gpsGlitchMaxKt} kn (streak ${_gpsGlitchStreak}/${GPS_GLITCH_MAX_STREAK})`);
    }
  }

  // Rev356: SK mantiene navigation.position.value cacheado en memoria aunque
  // el GPS hardware se haya desconectado. Si solo miramos lat/lng obtenemos
  // siempre las últimas conocidas → la detección "GPS perdido" jamás dispara.
  // Solución: comparar `pos.timestamp` con ahora; si es stale > GPS_STALE_MS,
  // tratamos lat/lng como null a efectos de detección.
  const GPS_STALE_MS = 30_000;
  let gpsIsLive = lat != null && lng != null && isFinite(lat) && isFinite(lng);
  if (gpsIsLive && posTimestamp) {
    const ts = Date.parse(posTimestamp);
    if (!isNaN(ts) && Date.now() - ts > GPS_STALE_MS) {
      gpsIsLive = false;
    }
  }
  // Rev352: alarma pérdida GPS. Si tenemos lat/lng válidos Y frescos,
  // refrescamos _gpsLastValidMs. Si llevamos más de GPS_LOST_TIMEOUT_MS
  // sin GPS y estamos fondeados (caso de seguridad: necesitamos saber dónde
  // está el barco para detectar garreo), emitimos alarma. Cuando GPS vuelve,
  // se autocierra (state="normal") en el mismo flujo.
  _evaluateGpsLost(gpsIsLive ? lat : null, gpsIsLive ? lng : null);
  // Rev356: si el GPS está stale, no propagamos coords cacheadas al resto
  // del evaluator (track, dragging, etc.) — preferimos comportarse como "sin
  // GPS" que como "GPS bueno con coords falsas".
  if (!gpsIsLive) { lat = null; lng = null; }

  // Rev355: refresco periódico del shelter (cada 24h) para barcos fondeados
  // que llevan días sin moverse. Evita que la máscara cacheada se quede
  // obsoleta. No-op si _shelterManualEdited=true o si han pasado <24h.
  try { _maybeRefreshShelter(); } catch { /* defensive */ }

  let bowLat: number | null = null;
  let bowLng: number | null = null;
  let dLen = 12;
  if (lat != null && lng != null) {
    const _hdgR = _readHeadingRad(app); // Rev901 (D16)
    const hdg = _hdgR ?? 0;
    let bowOff = 0;
    try { const v = app.getSelfPath("sensors.gps.fromBow"); bowOff = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0); } catch {}
    try { const v = app.getSelfPath("design.length"); if (typeof v === "object") dLen = (v as any).value?.overall ?? (v as any).overall ?? 12; else if (typeof v === "number") dLen = v; } catch {}
    if (!bowOff || bowOff <= 0) bowOff = dLen * 0.35;
    if (_hdgR == null) bowOff = 0; // sin rumbo no se proyecta la proa
    bowLat = lat + (bowOff * Math.cos(hdg)) / 111320;
    bowLng = lng + (bowOff * Math.sin(hdg)) / (111320 * Math.cos(lat * Math.PI / 180));
    _recordTrackPoint(bowLat, bowLng);
  }

  // Bug 13 (Deploy 2): compute approach data every tick — used in state SSE
  // so the visor's depth+chain bar updates live. Cheap (single SK read + math).
  try { _lastApproach = _computeApproachData(); } catch { /* non-critical */ }

  // Rev141: dispara el grounding evaluator también desde el loop de 5 s para
  // que "Estado sonda" + "Sonda mínima esperada" reaccionen rápido cuando la
  // sonda se va o vuelve — antes solo corría dentro de updateTides cada 60 s.
  // Fire-and-forget (es async) y catch silencioso para no romper este tick.
  // Rev475 paso 3 (C-13): single-flight. requestGroundingEvaluation() lee
  // forecast/tz frescos en cada iteracion, garantiza serializacion y coalesce.
  try { requestGroundingEvaluation().catch(() => { /* ignore */ }); } catch { /* non-critical */ }

  // === STAGE 2: Anchor watch logic (only when anchored & enabled) ===
  if (!anchorWatch.anchored || !anchorWatch.anchorPosition || !anchorWatch.enabled) {
    if (anchorDragAlarmActive) { clearDragAlarm(); }
    // Publish watchEnabled=false and clear command paths when not anchored.
    // Rev775 (feedback Pablo — autostate roto por null cíclico): los canónicos
    // navigation.anchor.* SOLO se emiten en la TRANSICIÓN anchored→lift,
    // no en cada tick. Los internos environment.anchor.mareasIhm.* sí
    // van cada tick porque son nuestros (nadie fuera los consume).
    try {
      const clearValues: Array<{ path: Path; value: any }> = [
        { path: "environment.anchor.mareasIhm.watchEnabled" as Path, value: false },
        { path: "environment.anchor.mareasIhm.anchorCommand" as Path, value: false },
        { path: "environment.anchor.mareasIhm.garreoAlarmCommand" as Path, value: false },
        { path: "environment.anchor.mareasIhm.aisAlarmCommand" as Path, value: false },
      ];
      /* Rev776 (feedback Pablo tras 2.10.2): al arrancar el plugin sin
         fondeo, _canonicalAnchorStateEmitted era `null` → el primer
         tick "not anchored" emitía position=null igualmente y autostate
         lo contaba como leva. Ahora: solo emitir en la transición REAL
         "on"→"off" (venimos de fondear). Al arranque en null pasamos
         directo a "off" sin publicar nada. Semántica canónica limpia:
         publicamos position al fondear, null 1 vez al levar de verdad,
         silencio en cualquier otro caso. */
      if (_canonicalAnchorStateEmitted === "on") {
        for (const v of canonicalAnchorClearValues()) {
          clearValues.push({ path: v.path as Path, value: v.value });
        }
        _canonicalAnchorStateEmitted = "off";
      } else if (_canonicalAnchorStateEmitted === null) {
        _canonicalAnchorStateEmitted = "off"; // marca implícita, no emite
      }
      const d: Delta = { context: ("vessels." + app.selfId) as Context,
        updates: [{ timestamp: new Date().toISOString() as Timestamp, values: clearValues as any }] };
      app.handleMessage(plugin.id, d);
    } catch { /* non-critical */ }
    return;
  }
  if (bowLat == null || bowLng == null) return; // anchored but no GPS — bail out

  // Rev883: re-narrow para TypeScript. `_autoLiftAnchorIntentional` más abajo
  // puede haber puesto anchorPosition=null en un tick anterior (o el bloque
  // Rev468/751 la limpiará justo después). Este guard re-establece el
  // narrowing para todos los usos posteriores de anchorPosition.lat/lng.
  if (!anchorWatch.anchorPosition) return;

  const dist = haversineM(bowLat, bowLng, anchorWatch.anchorPosition.lat, anchorWatch.anchorPosition.lng);

  // === PREDICTIVE SWING (compute BEFORE garreo so we have fresh radiusBow) ===
  try {
    const extremesForPred = lastForecast?.extremes ?? [];
    _lastPredictiveSwing = computePredictiveSwing(extremesForPred);
  } catch { /* predictive calc non-critical */ }

  // Rev151: fallback ROBUSTO contra NaN. El patrón anterior
  //   anchorWatch.swingRadiusOverride ?? lastAnchorCalc?.swingRadiusMax ?? 30
  // se rompía cuando `lastAnchorCalc.swingRadiusMax === NaN` (caso típico: sin
  // sonda válida, sin marea computada, o hBow=0). En JS `?? ` SOLO hace
  // fallback en null/undefined — NO en NaN. Resultado: alarmRadius queda en
  // NaN y `dist > NaN === false`, la alarma NUNCA salta aunque el barco se
  // haya garreado 150 m fuera del círculo.
  const _pickFiniteRadius = (...candidates: Array<number | null | undefined>): number => {
    for (const c of candidates) {
      if (typeof c === "number" && Number.isFinite(c) && c > 0) return c;
    }
    return 30; // último recurso defensivo (radio mínimo razonable)
  };


  // === GARREO DETECTION & RING SIZING ===
  // Bugs 4+5+6 (Deploy 1, 2026-05-02):
  //  - Borneo ring (frontend) and alarm threshold both use the PREDICTED MAX in the
  //    lookahead window, not the "now" snapshot. This means we plan for the worst
  //    tide-driven swing growth in the next 12h, not the current snapshot.
  //  - Alarm = radiusTotalMax + aExtra (was radiusBowNow + aExtra). The user's
  //    boat-occupation-zone (radiusTotal = radiusBow + LOA) is what we compare to,
  //    plus the user-configurable safety margin. This guarantees alarm > borneo_ring
  //    by aExtra metres always — fixing the bug where, with LOA > aExtra, the alarm
  //    ring could fall INSIDE the borneo ring (false sense of safety).
  //  - Bug 6: dragging warn state is re-emitted EVERY tick (no dedup), so KIP/OP
  //    Notifications pick up a fresh value every minute (via the [HH:MM] prefix
  //    changing the delta value). Same pattern as the AIS notification (the dedup
  //    we removed there). Without this, dismissing the alarm in KIP made it never
  //    re-trigger even with the boat still outside the radius.
  // Rev151: usar _pickFiniteRadius — descarta NaN. _lastPredictiveSwing puede
  // existir pero tener radiusTotalMaxInWindow=NaN si los extremos de marea
  // venían mal; igual blindamos.
  // Rev331 (item 9 fix real): CAMBIO DE PRIORIDAD. Antes el predictivo
  // prevalecía sobre el override manual del usuario → si el usuario REDUCÍA
  // el radio en el slider, la lógica seguía usando el predictivo (más grande)
  // y la alarma NUNCA saltaba aunque el barco estuviera fuera del nuevo
  // radio reducido. El override manual REFLEJA LA VOLUNTAD del usuario y
  // debe prevalecer. El predictivo queda como fallback informativo cuando
  // el usuario no ha tocado el slider.
  const radiusTotalForRing: number = _pickFiniteRadius(
    anchorWatch.swingRadiusOverride,                          // 1º manual
    _lastPredictiveSwing?.radiusTotalMaxInWindow,             // 2º predictivo
    lastAnchorCalc?.swingRadiusMax,                           // 3º cálculo inicial
  );
  const alarmRadius = radiusTotalForRing + anchorWatch.alarmRadiusExtra;

  // === Rev468: Auto-lift por salida intencional ===
  // Rev903: fuera del círculo de alarma avanzando de proa > 0,5 kn 15 s (ver
  // _checkIntentionalDeparture). Va aquí porque necesita alarmRadius.
  // Notificación clara del desarme: si fue garreo real, el usuario vuelve.
  try {
    let sogMsForLift = 0;
    try {
      const v = app.getSelfPath("navigation.speedOverGround");
      sogMsForLift = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0);
    } catch {}
    const sogKtForLift = sogMsForLift * 1.94384;
    if (_checkIntentionalDeparture(sogKtForLift, dist, alarmRadius)) {
      _autoLiftAnchorIntentional(sogKtForLift);
      return; // ya no estamos anchored — salir de evaluateAnchorWatch.
    }
  } catch { /* never break on auto-lift */ }

  // Hysteresis (Deploy 1.1): once dragging, stay dragging until dist drops
  // CLEARLY back inside (alarmRadius - 2m). Once cleared, only re-trigger
  // when dist exceeds alarmRadius + 2m. The 4m deadband absorbs GPS noise
  // and prevents alarm/normal flip-flop at the boundary.
  let dragging: boolean;
  if (anchorDragAlarmActive) {
    dragging = dist > alarmRadius - DRAG_HYSTERESIS_M;
  } else {
    dragging = dist > alarmRadius + DRAG_HYSTERESIS_M;
  }

  // Rev156: DEBOUNCING — usuario reportó "alarma de ancla de repente y
  // quitándose sola" cuando el barco no ha garreado. Causa habitual: blip
  // del GPS (precisión ±5-10m con 4G/Tailscale degradado) cerca del borde
  // del alarmRadius dispara una falsa positiva, y al siguiente tick GPS
  // vuelve a valor real y se quita sola. Solución: exigir 2 ticks
  // consecutivos (10s con tick de 5s) por encima del umbral antes de
  // declarar dragging real. Si en algún tick intermedio sale, contador a 0.
  if (dragging && !anchorDragAlarmActive) {
    _dragCandidateTicks++;
    if (_dragCandidateTicks < 2) {
      app.debug(`[IHM-GARREO] candidato dragging tick ${_dragCandidateTicks}/2 (esperando confirmación, dist=${dist.toFixed(1)}m)`);
      dragging = false; // todavía no, esperamos confirmación
    }
  } else if (!dragging) {
    _dragCandidateTicks = 0; // reset al primer tick limpio
  }

  // Rev145: log SIEMPRE que estemos anchored — antes solo si dragging, así no
  // podías saber por qué no disparaba. journalctl -u signalk -f | grep IHM-GARREO
  // te muestra cada tick los valores reales: si dist nunca supera alarmRadius,
  // el problema es el radio (predictive demasiado grande / chain mal). Si
  // dist sí supera pero enabled=false / silenced, es flag.
  app.debug(`[IHM-GARREO] dist=${dist.toFixed(1)}m alarm=${alarmRadius.toFixed(1)}m drag=${dragging} enabled=${anchorWatch.garreoAlarmEnabled} silenced=${_isGarreoSilenced()} active=${anchorDragAlarmActive}`);

  // Garreo alarm publishing.
  // Re-emit policy (Deploy 1.1): emit IMMEDIATELY on the dragging transition,
  // then re-emit once per minute while still dragging. Distances are rounded
  // to whole metres so the delta value stays stable within the minute even if
  // the boat moves a bit (otherwise SK clients re-trigger on every 5s tick).
  if (dragging && anchorWatch.garreoAlarmEnabled && !_isGarreoSilenced()) {
    const nowMs = Date.now();
    const isFirstEmit = !anchorDragAlarmActive;
    const minuteElapsed = nowMs - _lastDragEmitMs >= DRAG_REEMIT_MS;
    anchorDragAlarmActive = true;
    // Rev42: start Pi audio engine on FIRST transition. Independent of any
    // browser. Only stop on dragging→clear or alarm disable.
    // Rev44: skipped if user has silenced via OP/KIP/visor ACK.
    if (isFirstEmit) _piAlarmStart('garreo');
    // Rev166: Telegram push con distancia y radio para que el usuario decida
    // si volver al barco. Rev901 (D08): en cada tick mientras dure, hasta que
    // llegue y luego cada 10 min (_telegramAlarm).
    try {
      const distM = Math.round(dist);
      const radM  = Math.round(alarmRadius);
      _telegramAlarm("garreo", isFirstEmit, () => formatTelegramMessage("garreo", { distM, radM }, _currentLang));
    } catch { /* non-critical */ }
    if (isFirstEmit || minuteElapsed) {
      _lastDragEmitMs = nowMs;
      try {
        let sogMs = 0;
        try {
          const v = app.getSelfPath("navigation.speedOverGround");
          sogMs = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0);
        } catch {}
        const sogKt = sogMs * 1.94384;
        // Rev732 (feedback @jeyrb "text was all in Spanish" en push
        // WilhelmSK): mensajes de notifications canónicas van en inglés
        // por defecto — WilhelmSK y demás clientes son internacionales
        // y EN es lingua franca. Los mensajes internos del visor siguen
        // en español (el UI del visor tiene sistema i18n propio).
        const velLabel = sogKt < 0.3 ? _nt("baja", "low") : (sogKt < 0.8 ? _nt("media", "medium") : _nt("alta", "high"));
        const overshootR = Math.max(0, Math.round(dist - radiusTotalForRing));
        const localTime = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
        const message = _nt(`[${localTime}] PELIGRO: el ancla garrea a velocidad ${velLabel}, ${overshootR} m fuera del radio de borneo`,
                            `[${localTime}] DANGER: Anchor dragging at ${velLabel} speed, ${overshootR} m past max swing radius`);
        // Rev49: pseudo-transition for KIP/OP. KIP de-dups by path+state and
        // does NOT re-fire sound on subsequent alarm emissions even with
        // different message. Workaround: emit normal briefly, then alarm
        // 250ms later. KIP sees the transition as a fresh event and fires
        // sound. Only do this on the cadenced re-emit (every 30s); first
        // emit is already a fresh transition from normal.
        const emitAlarm = () => {
          // Rev203 (B-01 root cause fix): filter "sound" out of the SK delta
          // `method` array when global mute is active. This is what makes KIP,
          // OpenPlotter Notifications and any other SK client respect the mute
          // — without this they keep playing their OWN audio on every re-emit
          // even after _piAlarmStopAll() killed paplay/espeak. The incident of
          // "alarm stuck for 2 minutes after systemctl restart" was external
          // SK clients reacting to deltas with "sound" still in the method.
          const garreoMethods = anchorWatch.audioEnabled !== false
            ? ["visual", "sound", "push"]
            : ["visual", "push"];
          const d: Delta = {
            context: ("vessels." + app.selfId) as Context,
            updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
              path: "notifications.signalk-mareas-ihm.anchorDrag" as any,
              value: { state: "alarm", method: garreoMethods, message },
            }]}],
          };
          app.handleMessage(plugin.id, d);
          // Rev721: el espejo canónico lo añade el wrapper de
          // handleMessage automáticamente (notifications.navigation.anchor).
        };
        // Rev913: se repite la misma alarma, sin el "normal" de 1 s que
        // metía Rev49 para que KIP volviera a pitar. Alert Center lo tomaba
        // por alarma resuelta + alarma nueva (dos Telegram cada 30 s), y
        // OpenPlotter abría una ventana nueva cada vez. El altavoz de la Pi
        // no depende de esto y sigue sonando hasta el ACK.
        emitAlarm();
      } catch { /* non-critical */ }
    }
  } else if (!dragging && anchorDragAlarmActive) {
    clearDragAlarm();
    _lastDragEmitMs = 0;
    // Rev335: stop ya lo hace clearDragAlarm() vía _piAlarmStopImmediate.
  } else if (!anchorWatch.garreoAlarmEnabled && anchorDragAlarmActive) {
    clearDragAlarm(); // garreo was disabled while dragging
    _lastDragEmitMs = 0;
    // Rev335: stop ya lo hace clearDragAlarm() vía _piAlarmStopImmediate.
  }
  // Rev205 (B-01 safety net): mantener el override timer sincronizado con las
  // condiciones. Si hay garreo activo Y el audio está muteado, armar 60s. Si
  // cualquiera de las dos condiciones cae (garreo se resuelve OR usuario
  // desmuta), cancelar.
  if (anchorDragAlarmActive && !anchorWatch.audioEnabled) {
    _scheduleGarreoMuteOverride();
  } else {
    _cancelGarreoMuteOverride();
  }

  // Publish anchor watch data to SK
  try {
    const watchValues = [
      { path: "environment.anchor.mareasIhm.watchEnabled" as Path, value: true },
      // Sprint E: Command paths for KIP Boolean Control widgets
      { path: "environment.anchor.mareasIhm.anchorCommand" as Path, value: anchorWatch.anchored },
      { path: "environment.anchor.mareasIhm.garreoAlarmCommand" as Path, value: anchorWatch.garreoAlarmEnabled },
      { path: "environment.anchor.mareasIhm.aisAlarmCommand" as Path, value: anchorWatch.aisAlarmEnabled },
      { path: "environment.anchor.mareasIhm.anchorLat" as Path, value: anchorWatch.anchorPosition.lat },
      { path: "environment.anchor.mareasIhm.anchorLon" as Path, value: anchorWatch.anchorPosition.lng },
      // Rev331 (item 13): timestamp ISO del drop. Consumido por:
      //   - visor frontend para contador bottom bar
      //   - KIP/Freeboard widgets que muestren "fondeado desde HH:MM"
      //   - integraciones domótica que necesiten saber tiempo total de fondeo
      { path: "environment.anchor.mareasIhm.anchoredSince" as Path,
        value: anchorWatch.anchoredSinceMs ? new Date(anchorWatch.anchoredSinceMs).toISOString() : null },
      // === New semantic paths (all numeric, meters) ===
      { path: "environment.anchor.mareasIhm.distanceToAnchor" as Path, value: Math.round(dist * 10) / 10 },
      { path: "environment.anchor.mareasIhm.alarmRadius" as Path, value: Math.round(alarmRadius * 10) / 10 },
      { path: "environment.anchor.mareasIhm.dragging" as Path, value: dragging },
      // === Legacy string paths (deprecated — kept for KIP widget compatibility) ===
      { path: "environment.anchor.mareasIhm.swingRadiusMax" as Path, value: `${Math.round(radiusTotalForRing * 10) / 10} m` },
      { path: "environment.anchor.mareasIhm.swingRadiusNow" as Path, value: `${Math.round(radiusTotalForRing * 10) / 10} m` },
    ];

    // Rev721 (feedback usuario "otras apps de fondeo comparten los mismos
    // paths SK, excepto Mareas IHM — al levar en una se aplica a todas"):
    // publicamos también los paths canónicos navigation.anchor.* así el
    // estado del fondeo se sincroniza con Hoekens/Y2K/anchor-alarm y lo
    // consumen apps externas como WilhelmSK (iOS/iPadOS push).
    // Referencia Signal K vocab: navigation.anchor.position, .state,
    // .maxRadius, .currentRadius, .distanceFromBow, .bearingTrue,
    // .apparentBearing, .watchZone, .meta.
    try {
      const anchorLat = anchorWatch.anchorPosition.lat;
      const anchorLon = anchorWatch.anchorPosition.lng;
      const maxRadiusM = Math.round(alarmRadius * 10) / 10;
      // dist ya se calculó como haversineM(bowLat, bowLng, anchor) — es
      // la distancia proa→ancla. Otras apps usan currentRadius indistinta-
      // mente para "distancia actual del barco al ancla", así que publica-
      // mos el mismo valor en currentRadius y en distanceFromBow.
      const currRadiusM = Math.round(dist * 10) / 10;
      watchValues.push(
        { path: "navigation.anchor.position" as Path, value: { latitude: anchorLat, longitude: anchorLon } as any },
        { path: "navigation.anchor.maxRadius" as Path, value: maxRadiusM as any },
        { path: "navigation.anchor.currentRadius" as Path, value: currRadiusM as any },
        { path: "navigation.anchor.distanceFromBow" as Path, value: currRadiusM as any },
        { path: "navigation.anchor.watchZone" as Path, value: { type: "circle", radius: maxRadiusM } as any },
        // meta describe las zonas alarm/normal — permite que otras apps
        // pinten el anillo con los mismos umbrales que nosotros.
        { path: "navigation.anchor.meta" as Path, value: {
            zones: [
              { state: "normal", lower: 0, upper: maxRadiusM },
              { state: "emergency", lower: maxRadiusM },
            ],
          } as any },
        // "on" mientras estemos anchored y el watch esté activo (siempre
        // true aquí — este bloque solo corre cuando anchorWatch.anchored).
        { path: "navigation.anchor.state" as Path, value: "on" as any },
      );
      if (typeof bowLat === "number" && typeof bowLng === "number") {
        const brg = bearingRad(bowLat, bowLng, anchorLat, anchorLon);
        watchValues.push({ path: "navigation.anchor.bearingTrue" as Path, value: brg as any });
        // Rev721: apparentBearing = bearingTrue - headingTrue (mod 2π).
        // Solo si tenemos rumbo real (no COG) — algunas apps lo esperan.
        let hdgTrue: number | null = null;
        try {
          const v = app.getSelfPath("navigation.headingTrue");
          const raw = typeof v === "object" ? ((v as any).value ?? null) : (typeof v === "number" ? v : null);
          if (typeof raw === "number" && Number.isFinite(raw)) hdgTrue = raw;
        } catch { /* no heading — skip apparentBearing */ }
        if (hdgTrue !== null) {
          const appB = ((brg - hdgTrue) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
          watchValues.push({ path: "navigation.anchor.apparentBearing" as Path, value: appB as any });
        }
      }
      // Rev775: marcar estado emitido "on" para que la próxima transición
      // a not-anchored dispare canonicalAnchorClearValues() (position=null
      // + state=off) UNA sola vez, no cíclicamente.
      _canonicalAnchorStateEmitted = "on";
    } catch (e: any) { app.debug(`[IHM] canonical anchor publish failed: ${e?.message ?? e}`); }

    // Rev733: resolución de cadena desplegada con prioridad
    // external (path del usuario, e.g. windlass counter) > estimated
    // (geometría barco estático) > manual (input del popup Fondeo).
    try {
      // 1) External — path opcional que el usuario puede publicar desde
      //    un contador NMEA2000 vía sk-path-mapper, Home Assistant, etc.
      let extM: number | null = null;
      try {
        const raw = app.getSelfPath("environment.anchor.chainLength");
        const shape = _classifyShape(raw);
        if (shape.hasValue && typeof shape.sampleValue === "number"
            && shape.ageMs != null && shape.ageMs < 60_000
            && Number.isFinite(shape.sampleValue) && shape.sampleValue > 0) {
          extM = shape.sampleValue;
        }
      } catch { /* no external chain */ }
      anchorWatch.chainDeployedExternalM = extM;

      // 2) Estimated — triángulo rectángulo con barco estático y cadena
      //    tensada. Sólo si SOG < 0.3 kn sostenido 30 s y ≥60 s desde
      //    el drop (no capturar mientras aún damos atrás).
      const nowMs = Date.now();
      let sogKt = 0;
      try {
        const v = app.getSelfPath("navigation.speedOverGround");
        const s = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0);
        sogKt = s * 1.94384;
      } catch { /* no SOG */ }
      const STATIC_SOG_KT = 0.3;
      const STATIC_DUR_MS = 30_000;
      const MIN_SINCE_DROP_MS = 60_000;
      if (sogKt < STATIC_SOG_KT) {
        if (anchorWatch.chainStaticSinceMs == null) anchorWatch.chainStaticSinceMs = nowMs;
      } else {
        anchorWatch.chainStaticSinceMs = null;
      }
      const staticElapsed = anchorWatch.chainStaticSinceMs != null
        ? (nowMs - anchorWatch.chainStaticSinceMs) : 0;
      const sinceDropMs = anchorWatch.anchoredSinceMs != null
        ? (nowMs - anchorWatch.anchoredSinceMs) : 0;
      const canEstimate = staticElapsed >= STATIC_DUR_MS
                       && sinceDropMs >= MIN_SINCE_DROP_MS
                       && dist > 0
                       && typeof anchorWatch.depthAtDropM === "number"
                       && anchorWatch.depthAtDropM > 0;
      if (canEstimate) {
        const bowH = (lastAnchorCalc && typeof lastAnchorCalc.hBow === "number") ? lastAnchorCalc.hBow : 0;
        // Corrección de marea desde el drop: si sube, h aumenta; si baja,
        // h disminuye. Fallback a 0 si no tenemos alguna de las dos.
        let tideDelta = 0;
        if (typeof anchorWatch.tideAtDropM === "number") {
          try {
            const t = app.getSelfPath("environment.tide.heightNow");
            const v = typeof t === "object" ? ((t as any).value ?? null) : t;
            if (typeof v === "number" && Number.isFinite(v)) {
              tideDelta = v - anchorWatch.tideAtDropM;
            }
          } catch { /* no tide */ }
        }
        const h = Math.max(0, (anchorWatch.depthAtDropM ?? 0) + bowH + tideDelta);
        const CATENARY_FACTOR = 1.05; // ~5% margen por curvatura mínima aun tensada
        const lEst = Math.sqrt(dist * dist + h * h) * CATENARY_FACTOR;
        anchorWatch.chainDeployedEstimatedM = Math.round(lEst * 10) / 10;
      }

      // 3) Manual — lo que meta el user por el popup Fondeo (persistido en
      //    anchorWatch.chainDeployed, sin sobreescribir aquí).
      anchorWatch.chainDeployedManualM = anchorWatch.chainDeployed;

      // Resolución con prioridad:
      let effChain: number | null = null;
      let source: "external" | "estimated" | "manual" | null = null;
      if (extM != null) { effChain = extM; source = "external"; }
      else if (anchorWatch.chainDeployedEstimatedM != null) { effChain = anchorWatch.chainDeployedEstimatedM; source = "estimated"; }
      else if (anchorWatch.chainDeployedManualM != null && anchorWatch.chainDeployedManualM > 0) { effChain = anchorWatch.chainDeployedManualM; source = "manual"; }
      anchorWatch.chainDeployedSource = source;

      watchValues.push(
        { path: "environment.anchor.mareasIhm.chainDeployedM" as Path, value: effChain as any },
        { path: "environment.anchor.mareasIhm.chainDeployedSource" as Path, value: source as any },
      );
    } catch (e: any) { app.debug(`[IHM-CHAIN] estimation failed: ${e?.message ?? e}`); }

    if (anchorWatch.chainDeployed) {
      watchValues.push({ path: "environment.anchor.mareasIhm.chain" as Path, value: `${anchorWatch.chainDeployed} m` } as any);
    }

    // === PREDICTIVE PATHS: always published (toggle only affects UI rendering) ===
    if (_lastPredictiveSwing) {
      const ps = _lastPredictiveSwing;
      watchValues.push(
        { path: "environment.anchor.mareasIhm.radiusBowNow" as Path, value: ps.radiusBowNow },
        { path: "environment.anchor.mareasIhm.radiusTotalNow" as Path, value: ps.radiusTotalNow },
        { path: "environment.anchor.mareasIhm.radiusBowMaxInWindow" as Path, value: ps.radiusBowMaxInWindow },
        { path: "environment.anchor.mareasIhm.radiusTotalMaxInWindow" as Path, value: ps.radiusTotalMaxInWindow },
        { path: "environment.anchor.mareasIhm.radiusIncreaseInWindow" as Path, value: ps.radiusIncreaseInWindow },
        { path: "environment.anchor.mareasIhm.radiusMaxTime" as Path, value: ps.radiusMaxTime ?? "–" },
        { path: "environment.anchor.mareasIhm.verticalNow" as Path, value: ps.verticalNow },
        { path: "environment.anchor.mareasIhm.chainLength" as Path, value: ps.chainLength },
        { path: "environment.anchor.mareasIhm.lookaheadHours" as Path, value: ps.lookaheadHours },
        { path: "environment.anchor.mareasIhm.depthBelowSurface" as Path, value: ps.depthBelowSurface },
        { path: "environment.anchor.mareasIhm.draftUsed" as Path, value: ps.draft },
        { path: "environment.anchor.mareasIhm.bowHeight" as Path, value: ps.bowHeight },
        { path: "environment.anchor.mareasIhm.LOA" as Path, value: ps.loa },
      );
    }

    // AIS: always check targets, but only notify if aisAlarmEnabled
    watchValues.push({ path: "environment.anchor.mareasIhm.aisAlarmEnabled" as Path, value: anchorWatch.aisAlarmEnabled } as any);
    try {
      const vessels = (app as any).getPath?.("vessels") ?? {};
      const selfId = app.selfId;
      const selfMmsi = _getSelfMmsi(); // Rev834
      // Build aisInZone with both name (for display) AND mmsiClean (for ACK matching).
      // Filtering by MMSI directly avoids the fragile name→MMSI re-lookup that broke
      // ACKs when targets shared names or when name was empty.
      const aisInZone: { name: string; mmsiClean: string; dAis: number }[] = [];
      // Threshold = my swing radius + my safety margin. We add the TARGET'S length
      // per-iteration below: collision risk is when target's hull (not just centre)
      // could intersect my swing circle.
      const baseAlarmR = radiusTotalForRing + anchorWatch.alarmRadiusExtra;
      for (const [id, vessel] of Object.entries(vessels)) {
        if (id === selfId || id === "self") continue;
        /* Rev834: además de selfId, filtrar por MMSI extraído. Motores online
           republican con id "urn:mrn:imo:mmsi:<mmsi>" que puede no coincidir
           con app.selfId (UUID) → sin este filtro el propio barco entraba
           como target y pedía ACK. */
        if (selfMmsi && _extractMmsi(id) === selfMmsi) continue;
        const v = vessel as any;
        const pos = v?.navigation?.position?.value;
        if (!Number.isFinite(pos?.latitude) || !Number.isFinite(pos?.longitude)) continue; // Rev901 (D14): 0 es válido
        const dAis = haversineM(anchorWatch.anchorPosition.lat, anchorWatch.anchorPosition.lng, pos.latitude, pos.longitude);
        // Per-target threshold: add target length (fallback 10m for Class B AIS
        // that doesn't broadcast dimensions — typical pleasure boat / sailboat).
        let targetLen = 10;
        try {
          const dl = v?.design?.length;
          if (dl) {
            const overall = dl?.value?.overall ?? dl?.overall;
            if (typeof overall === "number" && overall > 0) targetLen = overall;
            else if (typeof dl === "number" && dl > 0) targetLen = dl;
          }
        } catch {}
        if (dAis < baseAlarmR + targetLen) {
          const mmsiClean = id.replace(/^urn:mrn:imo:mmsi:/, "").replace(/^urn:mrn:signalk:uuid:/, "");
          aisInZone.push({ name: v?.name ?? id.substring(0, 8), mmsiClean, dAis });
        }
      }
      const aisStatus = aisInZone.length > 0 ? aisInZone.map(t => t.name).join(", ") : "OK";
      watchValues.push({ path: "environment.anchor.mareasIhm.aisAlarmStatus" as Path, value: aisStatus } as any);

      // Rev57: maintain per-MMSI "first time seen in zone" so we can require
      // sustained presence before alarming (grace period). Cleanup any MMSIs
      // that have left the zone so the next entry starts a fresh countdown.
      const _nowMs = Date.now();
      const _currentMmsiSet = new Set(aisInZone.map(t => t.mmsiClean));
      for (const m of _aisFirstInZoneAt.keys()) {
        if (!_currentMmsiSet.has(m)) _aisFirstInZoneAt.delete(m);
      }
      for (const t of aisInZone) {
        if (!_aisFirstInZoneAt.has(t.mmsiClean)) {
          _aisFirstInZoneAt.set(t.mmsiClean, _nowMs);
        }
      }
      // Rev905 (D1) / Rev908: el ACK cae solo si el blanco se acerca a tu ancla
      // AIS_ACK_CLOSER_M más de lo que se ha acercado tu barco.
      {
        const byMmsi = new Map(aisInZone.map(t => [t.mmsiClean, t]));
        const acked = anchorWatch.aisAckedMMSIs ?? [];
        const keep: string[] = [];
        for (const m of acked) {
          const t = byMmsi.get(m);
          let why: string | null = null;
          if (t && Number.isFinite(dist)) {
            const base = _aisAckBaselineM.get(m);
            if (base == null) _aisAckBaselineM.set(m, { target: t.dAis, own: dist });
            else {
              const closer = (base.target - t.dAis) - (base.own - dist);
              if (closer >= AIS_ACK_CLOSER_M) why = `closer: ${Math.round(base.target)} m -> ${Math.round(t.dAis)} m from the anchor (own boat ${Math.round(base.own)} m -> ${Math.round(dist)} m)`;
            }
          }
          if (why) {
            _aisAckBaselineM.delete(m);
            app.debug(`[IHM-AIS] ACK of ${m} dropped (${why})`);
          } else {
            keep.push(m);
          }
        }
        for (const m of Array.from(_aisAckBaselineM.keys())) if (!keep.includes(m)) _aisAckBaselineM.delete(m);
        if (keep.length !== acked.length) {
          anchorWatch.aisAckedMMSIs = keep;
          _lastAisNotifSig = null;
          ihmCache.set("anchorWatch", anchorWatch).catch(() => { /* non-critical */ });
          try { broadcastSSE("ais-ack"); } catch { /* defensive */ }
        }
      }
      const ackedSet = new Set(anchorWatch.aisAckedMMSIs ?? []);
      const unackedInZone = aisInZone.filter(t => !ackedSet.has(t.mmsiClean));
      // Apply grace periods:
      //   - drop grace: suppress *all* AIS alarms for AIS_DROP_GRACE_MS after drop
      //   - per-target grace: only consider targets that have been in zone
      //     for at least AIS_ALARM_GRACE_MS (filters transit traffic)
      const inDropGrace = _anchorDroppedAt > 0 && (_nowMs - _anchorDroppedAt) < AIS_DROP_GRACE_MS;
      const matureUnackedInZone = inDropGrace ? [] : unackedInZone.filter(t => {
        const firstSeen = _aisFirstInZoneAt.get(t.mmsiClean);
        return firstSeen !== undefined && (_nowMs - firstSeen) >= AIS_ALARM_GRACE_MS;
      });

      // Notification policy:
      //   - warn  : ALWAYS re-emit every tick. Persistence > dedup. Until the
      //             user ACKs in our plugin (which removes MMSI from unackedInZone),
      //             the alarm must keep ringing in KIP/OpenPlotter even if the user
      //             dismissed it locally there. The [HH:MM] prefix changes the value
      //             every minute so SK clients see a fresh value at minute granularity.
      //   - normal: dedup by signature. No need to spam "zona libre" every 5s.
      let desiredState: 'warn' | 'normal';
      let desiredMessage: string;
      let desiredSig: string;
      // Rev48: include !_isAisSilenced() in alert condition. During silence
      // window, force state=normal so KIP/OP UI properly silences. Otherwise
      // we keep emitting alert to SK and KIP keeps showing it as active.
      // Rev52: AIS borneo intrusion downgraded from 'alarm' to 'warn'. User
      // feedback: KIP/OP play a brutal nuclear-grade tone for 'alarm' state
      // that is too stressful for what is, after all, a *potential* collision
      // risk (target inside swing radius, but no actual contact yet). 'warn'
      // still triggers a KIP/OP sound, just the less aggressive warn tone.
      // Garreo and grounding stay at 'alarm' (genuinely critical events).
      /* Rev732 (feedback @jeyrb "text was all in Spanish" en push
         WilhelmSK): mensajes AIS en EN para que WilhelmSK y otros
         clientes internacionales muestren texto legible. */
      if (matureUnackedInZone.length > 0 && anchorWatch.aisAlarmEnabled && !_isAisSilenced()) {
        desiredState = 'warn';
        const localTime = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
        desiredMessage = _nt(`[${localTime}] Barco AIS dentro de tu zona de borneo: ${matureUnackedInZone.map(t => t.name).join(", ")}`,
                             `[${localTime}] AIS in swing zone: ${matureUnackedInZone.map(t => t.name).join(", ")}`);
        desiredSig = 'warn'; // marker only — we always emit regardless
      } else {
        desiredState = 'normal';
        const ackedCount = aisInZone.length - unackedInZone.length;
        if (!anchorWatch.aisAlarmEnabled) {
          desiredSig = 'normal:disabled';
          desiredMessage = _nt("Alarma AIS desactivada", "AIS alarm disabled");
        } else if (inDropGrace) {
          // Rev57: anchor just dropped — quiet window for skipper review.
          const remainSec = Math.ceil((AIS_DROP_GRACE_MS - (_nowMs - _anchorDroppedAt)) / 1000);
          desiredSig = 'normal:drop-grace:' + Math.floor(remainSec / 5);
          desiredMessage = _nt(`Recién fondeado (${remainSec} s): revisa el AIS`, `Post-drop grace (${remainSec}s) — review AIS`);
        } else if (unackedInZone.length > 0) {
          // Targets in zone but not yet "mature" (still in 30s grace)
          desiredSig = 'normal:grace:' + unackedInZone.length;
          desiredMessage = _nt(`Evaluando ${unackedInZone.length} barco(s) en la zona`, `Evaluating ${unackedInZone.length} target(s) in zone`);
        } else if (ackedCount > 0) {
          desiredSig = 'normal:all-acked:' + ackedCount;
          desiredMessage = _nt(`${ackedCount} barco(s) con ACK: zona bajo control`, `${ackedCount} target(s) ACK — zone under control`);
        } else {
          desiredSig = 'normal:zone-clear';
          desiredMessage = _nt("Zona AIS despejada", "AIS zone clear");
        }
      }

      // Rev50: smarter AIS emit logic.
      //   - normal→warn transition: emit immediately, start Pi audio.
      //   - warn→normal: emit immediately.
      //   - Sustained warn: re-emit every AIS_REEMIT_MS (Rev913: same state,
      //     no brief normal in between).
      //   - normal sustained: don't re-spam (dedup as before).
      // Rev52: state was 'alarm', now 'warn' — see comment above.
      const wasWarn = _lastAisNotifSig === 'warn';
      const isWarn = desiredState === 'warn';
      const aisNowMs = Date.now();
      let aisShouldEmit = false;
      if (isWarn && !wasWarn) {
        // Fresh transition into warn
        aisShouldEmit = true;
        _lastAisEmitMs = aisNowMs;
      } else if (!isWarn && wasWarn) {
        // Transition out of warn
        aisShouldEmit = true;
      } else if (isWarn && wasWarn) {
        // Sustained warn — re-emit periodically (same state)
        if (aisNowMs - _lastAisEmitMs >= AIS_REEMIT_MS) {
          aisShouldEmit = true;
          _lastAisEmitMs = aisNowMs;
        }
      } else {
        // Sustained normal — only emit if signature changed (e.g. ACK count change)
        if (desiredSig !== _lastAisNotifSig) aisShouldEmit = true;
      }
      if (aisShouldEmit) {
        _lastAisNotifSig = desiredSig;
        // Rev913: la alarma AIS mantenida se repite tal cual, sin el
        // "normal" de 1 s (ver garreo).
        // Direct emit (transition or first time)
        // Rev203: filter "sound" from method when global mute is on (only
        // applies to warn; normal state already has empty method).
        // Rev722: "push" añadido para WilhelmSK push nativo iOS.
        let aisDirectMethods: string[] = [];
        if (desiredState === 'warn') {
          aisDirectMethods = anchorWatch.audioEnabled !== false
            ? ["visual", "sound", "push"]
            : ["visual", "push"];
        }
        watchValues.push({
          path: "notifications.signalk-mareas-ihm.aisAnchorAlarm" as any,
          value: {
            state: desiredState,
            method: aisDirectMethods,
            message: desiredMessage,
          },
        } as any);
      }
      // Rev42/44: Pi audio engine for AIS — start when transitioning into warn
      // state, stop when leaving. Skipped if user-silenced. Independent of browser.
      if (desiredState === 'warn' && !_isAisSilenced()) {
        _piAlarmStart('ais');
        // Rev166: Telegram push para AIS dentro de radio borneo.
        // Rev909: respaldo si alert-center ya lo manda a Telegram.
        if (!_alertCenterSendsTelegram("ais")) _sendTelegram("ais", formatTelegramMessage("ais", {}, _currentLang));
      } else {
        _piAlarmStop('ais');
      }
    } catch (e: any) {
      // Rev146 (audit fix): logueamos al menos para que un fallo silencioso
      // de la detección AIS no pase desapercibido sin pista en journalctl.
      try { app.debug(`[IHM-AIS] check failed: ${e?.message ?? e}`); } catch {}
    }

    const d: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: watchValues as any }] };
    app.handleMessage(plugin.id, d);
  } catch { /* non-critical */ }
}

function clearDragAlarm() {
  anchorDragAlarmActive = false;
  _lastDragEmitMs = 0; // reset so next dragging episode emits immediately
  // Rev335 (Crítico #1): garreo es safety-critical, no flapping-prone (la
  // histéresis de 4m + el debounce de 2 ticks de entrada ya filtran ruido).
  // Hasta Rev334 esto NO se hacía aquí — el caller (evaluateAnchorWatch)
  // llamaba _piAlarmStop('garreo') que difiere 15s. Resultado: cuando el
  // barco volvía dentro del radio, el SK delta state:"normal" salía al
  // instante (mobile/Windows callaban) pero el audio Pi (paplay/espeak)
  // seguía sonando 15s. Además, los call-sites de clearDragAlarm fuera de
  // evaluateAnchorWatch (line 2688 "no anchored", endpoints /drop /lift,
  // cancel-silence) NO llamaban a _piAlarmStop en absoluto → audio Pi
  // colgado indefinido. Ahora todos los caminos paran el audio garreo YA.
  try { _piAlarmStopImmediate('garreo'); } catch { /* defensive */ }
  try {
    const delta: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: "notifications.signalk-mareas-ihm.anchorDrag" as any,
        value: { state: "normal", method: [] as string[], message: _nt("Fondeo: dentro del radio seguro", "Anchor watch: within safe radius") }
      }]}] };
    app.handleMessage(plugin.id, delta);
  } catch { /* non-critical */ }
}

// Start anchor watch evaluation. Rev331 (perf fix): intervalo ADAPTIVO.
// Antes era 2s siempre (Rev319), lo que mantenía la CPU al 26% en reposo
// aunque NO hubiera fondeo. Ahora:
//   - FONDEADO: 2s (necesario para baja latencia track + garreo)
//   - NAVEGANDO/PARADO sin ancla: 10s (suficiente para grabar track normal
//     y reaccionar al drop con el endpoint dispara evaluate inmediato).
// Se reconfigura tras cada drop/lift llamando a _restartAnchorWatchTimer().
const ANCHOR_WATCH_INTERVAL_ANCHORED_MS = 2000;
const ANCHOR_WATCH_INTERVAL_UNANCHORED_MS = 10000;
function _restartAnchorWatchTimer() {
  if (anchorWatchIntervalId) clearInterval(anchorWatchIntervalId);
  const intervalMs = anchorWatch.anchored
    ? ANCHOR_WATCH_INTERVAL_ANCHORED_MS
    : ANCHOR_WATCH_INTERVAL_UNANCHORED_MS;
  anchorWatchIntervalId = setInterval(evaluateAnchorWatch, intervalMs);
  app.debug(`[IHM-PERF] anchorWatch interval set to ${intervalMs}ms (anchored=${anchorWatch.anchored})`);
}
if (anchorWatchIntervalId) clearInterval(anchorWatchIntervalId);
_restartAnchorWatchTimer();

// Rev916: every 30 s, one fix per other boat into the backend history (all
// sources, also the boats republished from the online AIS feeds).
const _aisAnchorHistTick = () => {
  try {
    const now = Date.now();
    const vessels = (app as any).getPath?.("vessels") ?? {};
    const selfMmsi = _getSelfMmsi();
    for (const [id, vessel] of Object.entries(vessels)) {
      if (id === app.selfId || id === "self") continue;
      const key = _aisHistKey(id);
      if (!key || (selfMmsi && key === selfMmsi)) continue;
      const pos = (vessel as any)?.navigation?.position?.value;
      if (Number.isFinite(pos?.latitude) && Number.isFinite(pos?.longitude)) {
        const h = (vessel as any)?.navigation?.headingTrue?.value;
        _aisAnchorHistory.add(key, pos.latitude, pos.longitude, now, Number.isFinite(h) ? h : null);
      }
    }
    _aisAnchorHistory.prune(now);
    // Rev920: own true wind and heading.
    if (!_ownHistLoaded) {
      _ownHistLoaded = true;
      try { const f = _ownHistFile(); if (f && fs.existsSync(f)) _ownHistory.load(JSON.parse(fs.readFileSync(f, "utf8")), now); } catch { /* start empty */ }
    }
    const sv = (p: string) => { try { const v = app.getSelfPath(p); return (v && typeof v === "object") ? (v as any).value : v; } catch { return undefined; } };
    const hdg = trueHeading(sv("navigation.headingTrue"), sv("navigation.headingMagnetic"), sv("navigation.magneticVariation"));
    const twsRaw = sv("environment.wind.speedTrue");
    _ownHistory.add({
      t: now,
      tws: typeof twsRaw === "number" && Number.isFinite(twsRaw) ? twsRaw : null,
      twd: trueWindDirection(sv("environment.wind.directionTrue"), hdg, sv("environment.wind.angleTrueWater")),
      hdg,
    });
    if (now - _ownHistSavedMs > 5 * 60_000) _ownHistSave();
  } catch { /* never break the plugin */ }
};
if (_aisAnchorHistTimer) clearInterval(_aisAnchorHistTimer);
_aisAnchorHistTimer = setInterval(_aisAnchorHistTick, AIS_HIST_STEP_MS);
_aisAnchorHistTick();
// Rev926: wind + tide anchor estimate, every 10 min (first after 2 min).
const _windTideExtremes = async (): Promise<Extreme[]> => {
  if (_extremesCache && Date.now() - _extremesCache.at < 30 * 60_000) return _extremesCache.ex;
  try {
    const port = (app as any)?.config?.settings?.port ?? process.env.PORT ?? 3000;
    const r = await fetch(`http://127.0.0.1:${port}/signalk-mareas-ihm/api/extremes`, { signal: AbortSignal.timeout(10_000) });
    const j: any = r.ok ? await r.json() : null;
    const ex: Extreme[] = (Array.isArray(j?.extremes) ? j.extremes : [])
      .map((e: any) => ({ t: Date.parse(e.time), v: Number(e.value), type: e.type === "High" ? "High" : "Low" }))
      .filter((e: Extreme) => Number.isFinite(e.t) && Number.isFinite(e.v));
    if (ex.length) _extremesCache = { at: Date.now(), ex };
    return ex;
  } catch { return _extremesCache?.ex ?? []; }
};
const _windTideTick = async () => {
  try {
    const now = Date.now();
    const own = (app.getSelfPath("navigation.position") as any)?.value ?? app.getSelfPath("navigation.position");
    if (!Number.isFinite(own?.latitude) || !Number.isFinite(own?.longitude)) return;
    const extremes = await _windTideExtremes();
    const wind = _ownHistory.get(now - 24 * 3600_000);
    const vessels = (app as any).getPath?.("vessels") ?? {};
    const selfMmsi = _getSelfMmsi();
    for (const [id, vessel] of Object.entries(vessels)) {
      if (id === app.selfId || id === "self") continue;
      const key = _aisHistKey(id);
      if (!key || (selfMmsi && key === selfMmsi)) continue;
      const v: any = vessel;
      const pos = v?.navigation?.position?.value;
      const sogKn = (Number(v?.navigation?.speedOverGround?.value) || 0) * 1.94384;
      if (!Number.isFinite(pos?.latitude) || sogKn > 0.5) continue;
      const dLat = (pos.latitude - own.latitude) * 111320, dLng = (pos.longitude - own.longitude) * 111320 * Math.cos(own.latitude * Math.PI / 180);
      if (Math.hypot(dLat, dLng) > 5000) continue;
      const ctx = id.startsWith("vessels.") ? id : `vessels.${id}`;
      let fixes = await fetchVesselTrack(app, ctx, now - 24 * 3600_000, now, 30);
      if (!fixes || fixes.length < 20) fixes = _aisAnchorHistory.get(key);
      const since = Date.parse(v?.navigation?.anchor?.estimate?.value?.since ?? "");
      fixes = currentAnchorage(fixes, Number.isFinite(since) ? since : null);
      _windTide.set(key, { ...estimateWindTide(fixes, wind, extremes), at: now });
      await new Promise((r) => setTimeout(r, 200));   // Rev928: let Signal K breathe between boats
    }
    for (const [k, r] of _windTide) if (now - r.at > 50 * 60_000) _windTide.delete(k);
  } catch (e: any) { app.debug(`[IHM-WINDTIDE] ${e?.message ?? e}`); }
};
if (_windTideTimer) clearInterval(_windTideTimer);
_windTideTimer = setInterval(() => { void _windTideTick(); }, 20 * 60_000);   // Rev928: every 20 min
setTimeout(() => { void _windTideTick(); }, 2 * 60_000);

// Rev922: after a restart, fill the last 3 h from the Track API (boats within
// ~10 km), so our estimate does not start empty. The tracks plugin may start
// after us: try for 3 minutes.
(async () => {
  for (let i = 0; i < 12; i++) {
    try {
      const pos = (app.getSelfPath("navigation.position") as any)?.value ?? app.getSelfPath("navigation.position");
      if (Number.isFinite(pos?.latitude) && Number.isFinite(pos?.longitude)) {
        const dLat = 0.09, dLng = 0.09 / Math.cos(pos.latitude * Math.PI / 180);
        const now = Date.now();
        const tracks = await fetchTracksInBox(app, [pos.longitude - dLng, pos.latitude - dLat, pos.longitude + dLng, pos.latitude + dLat], now - 3 * 3600_000, now, 30);
        if (tracks) {
          let n = 0;
          for (const [ctx, fx] of tracks) { _aisAnchorHistory.seed(_aisHistKey(ctx), fx, now); n++; }
          app.debug(`[IHM-AIS-HIST] seeded ${n} boats from the Track API`);
          return;
        }
      }
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 15_000));
  }
})();

// === Open-Meteo weather poller (Rev58, Deploy 4a) ===
// Polls weather every WEATHER_POLL_MS when GPS position is available.
// Emits standard SK paths (wind/pressure/waves) so KIP / OP can render natively,
// plus a structured forecast object on a custom path for the visor + the
// upcoming coast/shelter scoring (Deploy 4b).
const WEATHER_POLL_MS = 30 * 60 * 1000;
const WEATHER_INITIAL_DELAY_MS = 8000; // wait for GNSS to settle on plugin start

let _lastWeatherFetchMs = 0;
let _lastWeather: WeatherForecast | null = null;
let _lastAdvisory: WeatherAdvisory | null = null;
// Rev608 (BUG grave reportado por amigo de Carlos y por él mismo: "recibo
// mensajes weatherAdvisory con state=warn incluso con el interruptor de Mala
// condición climática apagado desde hace días, susto de muerte al cargar SK").
// Causa raíz: el toggle de alarma weather vivía SOLO en localStorage del
// frontend; el backend emitía _emitWeatherAdvisory con state=warn cada poll
// sin comprobar nada. Ahora el estado se persiste en el backend y el emit
// respeta el flag: si el usuario lo tiene desactivado, el path se sigue
// publicando pero con state=normal + method=[] (no dispara alarma en SK ni
// en Notifications viewer). Default: ON (compat con instalaciones previas).
let _weatherAdvisoryEnabled = true;
let _lastShelter: ShelterAssessment | null = null;
const _weatherThresholds: AdvisoryThresholds = { ...DEFAULT_ADVISORY_THRESHOLDS };
// Rev68: auto-detected shelter mask + provenance, so we can later compare it
// against user manual edits ("coherence") and decide whether to revert to AUTO
// when the boat drifts or the manual mask diverges too much.
let _lastAutoShelter: AutoShelterResult | null = null;
let _shelterManualEdited: boolean = false;

function _emitWeatherDeltas(fc: WeatherForecast) {
  // Rev59 (CRITICAL): emit ONLY under our plugin's namespace.
  // Previously we emitted to `environment.wind.speedTrue`, `environment.outside.*`
  // and `environment.water.swell.*`. Those are SK-standard paths that the
  // server's signalk-derived-data plugin (and on-board sensors) populate from
  // REAL boat instrumentation (apparent-wind + COG/SOG → true wind, barometric
  // sensor, etc.). Stamping Open-Meteo forecast values on top corrupted
  // autopilot/instruments. From now on weather data lives only in our own
  // path tree; the user can subscribe to these in KIP if they want a
  // forecast widget, but nothing that consumes the SK-standard paths is
  // disturbed.
  const cur = fc.current;
  const values: any[] = [
    { path: "environment.weather.mareasIhm.wind.speedKt" as any,    value: cur.windSpeedKt },
    { path: "environment.weather.mareasIhm.wind.dirDeg" as any,     value: cur.windDirDeg },
    { path: "environment.weather.mareasIhm.wind.gustKt" as any,     value: cur.windGustKt },
    { path: "environment.weather.mareasIhm.pressureHpa" as any,     value: cur.pressureHpa },
    { path: "environment.weather.mareasIhm.tempC" as any,           value: cur.tempC },
    { path: "environment.weather.mareasIhm.wave.heightM" as any,    value: cur.waveHeightM },
    { path: "environment.weather.mareasIhm.wave.periodSec" as any,  value: cur.wavePeriodSec },
    { path: "environment.weather.mareasIhm.wave.dirDeg" as any,     value: cur.waveDirDeg },
    { path: "environment.weather.mareasIhm.swell.heightM" as any,   value: cur.swellHeightM },
    { path: "environment.weather.mareasIhm.swell.dirDeg" as any,    value: cur.swellDirDeg },
    { path: "environment.weather.mareasIhm.swell.periodSec" as any, value: cur.swellPeriodSec },
    { path: "environment.weather.mareasIhm.pressureTrend3hHpa" as any, value: fc.pressureTrend3hHpa },
    // Structured 24h forecast (used by visor + Deploy 4b coast/shelter scoring)
    { path: "environment.weather.mareasIhm.forecast24h" as any, value: {
      fetchedAt: fc.fetchedAt,
      position: fc.position,
      hours: fc.next24h,
      peak6h: fc.peak6h,
      peak12h: fc.peak12h,
      pressureTrend3hHpa: fc.pressureTrend3hHpa,
    }},
  ];
  try {
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: values as any }],
    };
    app.handleMessage(plugin.id, delta);
  } catch (e: any) {
    app.debug(`[IHM-WX] emit deltas failed: ${e?.message}`);
  }
}

function _emitWeatherAdvisory(adv: WeatherAdvisory) {
  try {
    // Rev608 (BUG grave, feedback Carlos + amigo Abraio): si el usuario
    // desactivó "Mala condición climática", NUNCA emitir state=warn ni
    // method=[visual] — se seguiría publicando el path pero con state=normal
    // para que las apps SK muestren el dato SIN dispararlo como notificación.
    const wantWarn = adv.level === "warn" && _weatherAdvisoryEnabled;
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: "notifications.signalk-mareas-ihm.weatherAdvisory" as any,
        value: {
          state: wantWarn ? "warn" : "normal",
          method: wantWarn ? ["visual"] as string[] : [] as string[],
          message: adv.message,
        },
      }] as any }],
    };
    app.handleMessage(plugin.id, delta);
  } catch (e: any) {
    app.debug(`[IHM-WX] emit advisory failed: ${e?.message}`);
  }
}

// Rev60 (4B): emit shelter assessment delta + advisory if grade is D/F.
// We keep the shelter advisory on a SEPARATE notification path from the weather
// one so users can independently subscribe/silence each in KIP.
function _emitShelterDeltas(sh: ShelterAssessment) {
  try {
    const values: any[] = [
      { path: "environment.weather.mareasIhm.shelter.grade" as any,        value: sh.grade },
      { path: "environment.weather.mareasIhm.shelter.worstExposureKt" as any, value: sh.worstExposureKt },
      { path: "environment.weather.mareasIhm.shelter.exposedHourCount" as any, value: sh.exposedHourCount },
      { path: "environment.weather.mareasIhm.shelter.configured" as any,   value: sh.configured },
      { path: "environment.weather.mareasIhm.shelter" as any, value: sh },
    ];
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: values as any }],
    };
    app.handleMessage(plugin.id, delta);
    // Notification: warn for D, alert for F. Skip if mask not configured
    // (user hasn't set up shelter sectors, no point alarming them).
    const state =
      !sh.configured ? "normal" :
      sh.grade === "F" ? "warn" :
      sh.grade === "D" ? "warn" :
      "normal";
    const noteDelta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: "notifications.signalk-mareas-ihm.shelterAdvisory" as any,
        value: {
          state,
          method: state === "warn" ? ["visual"] as string[] : [] as string[],
          message: sh.message,
        },
      }] as any }],
    };
    app.handleMessage(plugin.id, noteDelta);
  } catch (e: any) {
    app.debug(`[IHM-SHELTER] emit failed: ${e?.message}`);
  }
}

async function updateWeather() {
  try {
    // Rev358: usar _bestEffortPosition para que el weather siga refrescándose
    // aunque el GPS se pierda momentáneamente. La pérdida de GPS NO debe
    // romper la previsión meteo (no depende del fix actual exacto, solo
    // necesita la zona donde estamos).
    const bep = _bestEffortPosition();
    const lat = bep.lat, lng = bep.lng;
    if (bep.source !== "live") {
      app.debug(`[IHM-WX] using ${bep.source} position (${lat.toFixed(5)}, ${lng.toFixed(5)}) — SK has no fresh GPS`);
    }
    const fc = await fetchWeather(lat, lng, ihmCache, app);
    if (!fc) return;
    _lastWeather = fc;
    _lastWeatherFetchMs = Date.now();
    _emitWeatherDeltas(fc);
    const adv = buildAdvisory(fc, _weatherThresholds, _currentLang);
    _lastAdvisory = adv;
    _emitWeatherAdvisory(adv);
    app.debug(`[IHM-WX] ${adv.level === "warn" ? "ADVISORY" : "ok"}: ${adv.message}`);
    // Rev60: shelter assessment uses the same forecast we just fetched
    const mask = anchorWatch.shelterMask && anchorWatch.shelterMask.length === SHELTER_SECTOR_COUNT
      ? anchorWatch.shelterMask : emptyShelterMask();
    const sh = assessShelter(fc, mask, _currentLang);
    _lastShelter = sh;
    _emitShelterDeltas(sh);
    app.debug(`[IHM-SHELTER] grade=${sh.grade} worst=${sh.worstExposureKt}kt configured=${sh.configured}`);
  } catch (e: any) {
    app.debug(`[IHM-WX] poll failed: ${e?.message}`);
  }
}

// Rev68: fire-and-forget auto-detect helper. Used on anchor drop and on
// manual /auto-detect requests. Falls back silently if Overpass is down.
// Rev355: tracker del último auto-detect exitoso. Permite refresco periódico
// para barcos que llevan días fondeados sin que el usuario haga drop nuevo.
let _lastAutoDetectMs = 0;
async function _autoDetectShelterIfPossible(lat: number, lng: number): Promise<void> {
  try {
    const result = await detectShelterFromCoastline(lat, lng, ihmCache, app);
    if (!result || isAutoShelterError(result)) {
      app.debug(`[IHM-SHELTER-AUTO] background detect failed (no usable result)`);
      return;
    }
    _lastAutoShelter = result;
    _lastAutoDetectMs = Date.now();
    // Only overwrite the mask if the user hasn't manually edited it since
    // the last drop. Otherwise we keep their custom layout.
    if (!_shelterManualEdited) {
      anchorWatch.shelterMask = [...result.mask];
      await ihmCache.set("anchorWatch", anchorWatch).catch(() => {});
      _recomputeShelter();
      broadcastSSE("shelter");
    }
  } catch (e: any) {
    app.debug(`[IHM-SHELTER-AUTO] background detect failed: ${e?.message}`);
  }
}

// Rev355: refresco periódico del shelter para barcos fondeados que llevan
// días sin movimiento. El auto-detect original solo se dispara en drop/move/
// anchor-confirm — si el barco lleva 3 días en el mismo sitio, la máscara
// cacheada nunca se renueva. Cada 24h disparamos una verificación si:
//   - Estamos fondeados.
//   - El usuario NO ha tocado la máscara manualmente.
//   - El cache OSM puede haber sido invalidado por TTL (24h).
// Si Overpass falla, _autoDetectShelterIfPossible loggea silencioso y reintenta
// en el próximo tick. La función _maybeRefreshShelter se llama desde
// evaluateAnchorWatch (cada 2-5s) pero solo actúa cada SHELTER_REFRESH_INTERVAL_MS.
/* Rev809 (feedback Carlos 2026-07-31 "la brújula cambia orientación en el
   mismo sitio entre horas distintas"): 24h → 7 días. En zonas de coastline
   compleja (cabos, islas), re-descargar OSM cada 24h hacía flipear sectores
   fronterizos entre visitas. Con 7 días la probabilidad de ver cambios
   entre sesiones del mismo fondeadero baja drásticamente, sin renunciar
   al refresco automático para barcos que llevan >1 semana sin moverse. */
const SHELTER_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 7d
// Rev357: sentinel separado para evitar disparar repetidamente mientras hay
// uno en vuelo, pero permitir reintento rápido (1h) si Overpass falla.
let _shelterRefreshInFlight = false;
let _lastShelterRefreshAttemptMs = 0;
const SHELTER_REFRESH_RETRY_MS = 60 * 60 * 1000; // 1h tras fallo
/* Rev832 (feedback Carlos "manual solo si estamos en el mismo sitio; si nos
   movemos se obvia y pasa a full automático"): distancia (en metros) más
   allá de la cual asumimos que el barco se ha movido a un sitio nuevo y hay
   que descartar los edits manuales y re-detectar. 300 m ~ mismo puerto pero
   cambia si el barco se re-fondea al lado o le llevan al muelle. */
const SHELTER_LOCATION_MOVE_M = 300;
function _haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function _maybeRefreshShelter() {
  if (!anchorWatch.anchored || !anchorWatch.anchorPosition) return;
  if (_shelterRefreshInFlight) return;
  const now = Date.now();
  const lat = anchorWatch.anchorPosition.lat;
  const lng = anchorWatch.anchorPosition.lng;
  /* Rev832: chequeo previo al flag manualEdited — si el barco se ha movido
     más de SHELTER_LOCATION_MOVE_M respecto al origen del último auto-detect,
     descartamos manual y forzamos re-detección aunque la última fuera reciente. */
  const lastOrigin = _lastAutoShelter?.origin;
  if (lastOrigin) {
    const moveM = _haversineM(lastOrigin.lat, lastOrigin.lng, lat, lng);
    if (moveM > SHELTER_LOCATION_MOVE_M) {
      if (_shelterManualEdited) {
        app.debug(`[IHM-SHELTER-AUTO] boat moved ${Math.round(moveM)}m > ${SHELTER_LOCATION_MOVE_M}m -> discarding manual edits, re-detecting`);
        _shelterManualEdited = false;
      }
      if (_lastShelterRefreshAttemptMs && now - _lastShelterRefreshAttemptMs < SHELTER_REFRESH_RETRY_MS) return;
      _lastShelterRefreshAttemptMs = now;
      _shelterRefreshInFlight = true;
      _autoDetectShelterIfPossible(lat, lng)
        .finally(() => { _shelterRefreshInFlight = false; });
      return;
    }
  }
  /* Path original: refresco por antigüedad (7 días), respetando manual edits. */
  if (_shelterManualEdited) return;
  // Si el último ÉXITO fue hace <7d Y no ha habido fallo reciente, salir.
  if (now - _lastAutoDetectMs < SHELTER_REFRESH_INTERVAL_MS) return;
  // Si tenemos un intento reciente que falló (no llegamos al success), esperar
  // al menos 1h antes de reintentar (no hacer hammer al Overpass).
  if (_lastShelterRefreshAttemptMs && now - _lastShelterRefreshAttemptMs < SHELTER_REFRESH_RETRY_MS) return;
  _lastShelterRefreshAttemptMs = now;
  _shelterRefreshInFlight = true;
  app.debug(`[IHM-SHELTER-AUTO] periodic refresh starting (anchored, no manual edit, last success ${_lastAutoDetectMs ? Math.round((now - _lastAutoDetectMs) / 60_000) + 'min ago' : 'never'})`);
  _autoDetectShelterIfPossible(lat, lng)
    .finally(() => { _shelterRefreshInFlight = false; });
}

// Recompute shelter from cached forecast without hitting Open-Meteo. Called
// when the user updates the shelter mask so the visor sees the new grade
// immediately, not waiting for the next 30-min poll.
function _recomputeShelter() {
  if (!_lastWeather) return;
  const mask = anchorWatch.shelterMask && anchorWatch.shelterMask.length === SHELTER_SECTOR_COUNT
    ? anchorWatch.shelterMask : emptyShelterMask();
  _lastShelter = assessShelter(_lastWeather, mask, _currentLang);
  _emitShelterDeltas(_lastShelter);
}

// Restore persisted thresholds (if any) before the first poll fires
(async () => {
  try {
    const saved = (await ihmCache.get("weatherThresholds")) as Partial<AdvisoryThresholds> | undefined;
    if (saved && typeof saved === "object") {
      if (typeof saved.windWarnKt === "number" && saved.windWarnKt > 0) _weatherThresholds.windWarnKt = saved.windWarnKt;
      if (typeof saved.gustWarnKt === "number" && saved.gustWarnKt > 0) _weatherThresholds.gustWarnKt = saved.gustWarnKt;
      if (typeof saved.waveWarnM === "number" && saved.waveWarnM > 0) _weatherThresholds.waveWarnM = saved.waveWarnM;
      if (typeof saved.pressureDropWarnHpa3h === "number" && saved.pressureDropWarnHpa3h > 0)
        _weatherThresholds.pressureDropWarnHpa3h = saved.pressureDropWarnHpa3h;
    }
    // Rev608: persistir estado del toggle "Mala condición climática".
    const advOn = await ihmCache.get("weatherAdvisoryEnabled");
    if (advOn === false) _weatherAdvisoryEnabled = false;
    else if (advOn === true) _weatherAdvisoryEnabled = true;
    // Rev608: si el toggle está OFF al arrancar, publicar YA una notification
    // en state=normal para blanquear cualquier "warn" que hubiese quedado
    // publicada desde antes del reinicio. Sin esto, el amigo de Carlos ve
    // "rachas 37kt @ 22h" en amarillo al abrir SK aunque el toggle esté OFF.
    if (!_weatherAdvisoryEnabled) {
      try {
        const clearDelta: Delta = {
          context: ("vessels." + app.selfId) as Context,
          updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
            path: "notifications.signalk-mareas-ihm.weatherAdvisory" as any,
            value: { state: "normal", method: [] as string[], message: "Advisory disabled by user" },
          }] as any }],
        };
        app.handleMessage(plugin.id, clearDelta);
      } catch { /* non-critical */ }
    }
  } catch { /* defaults already loaded */ }
})();

if (weatherPollerId) clearInterval(weatherPollerId);
setTimeout(() => { updateWeather(); }, WEATHER_INITIAL_DELAY_MS);
weatherPollerId = setInterval(updateWeather, WEATHER_POLL_MS);

// --- EXPRESS ROUTES: Visor de Fondeo ---

// Rev166: UA-based device dispatch. Mobile/tablet user-agents get the
// touch-first frontend (mobile.html). Everyone else (desktop browsers,
// Pi monitor on local Firefox, etc.) gets the original mapafondeo.html
// designed for 1920×1080. The `?desktop=1` query parameter forces the
// desktop UI even on mobile, useful for QA. `/mobile` route forces the
// mobile UI regardless of UA.
function _isMobileUA(req: any): boolean {
  const ua: string = String(req?.headers?.["user-agent"] || "");
  // Match common mobile/tablet UAs. iPad in iOS13+ identifies as desktop
  // Mac so we also accept TouchEvent indicators via "Mobile" token.
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet/i.test(ua);
}
function _resolveFile(filename: string): string | null {
  const candidates = [
    path.join(__dirname, filename),
    path.join(__dirname, "..", "public", filename),
    path.resolve(__dirname, "..", "public", filename),
  ];
  for (const f of candidates) {
    try { if (fs.existsSync(f)) return path.resolve(f); } catch { /* next */ }
  }
  return null;
}

// Rev184: visor unificado — `mobile.html` es la única UI activa, también
// en desktop / Pi monitor / tablet. La separación UA-dispatch quedó
// obsoleta: el usuario considera la UI mobile más depurada que la antigua
// mapafondeo.html. ?desktop=1 sigue accesible por compatibilidad para
// inspeccionar la antigua.
// Rev384: forzar revalidacion del HTML en cada navegacion. Antes el browser
// servia mobile.html cacheado (Express por defecto deja LastModified/ETag,
// pero algunos browsers cachean agresivamente y NO revalidan). Resultado:
// hago deploy, el archivo nuevo va al Pi, pero el browser sigue ejecutando
// codigo viejo. Causa de >=3 iteraciones perdidas en el modal Wave history.
// no-cache + must-revalidate fuerza al browser a chequear con el server cada
// vez (con If-Modified-Since/If-None-Match -> 304 si igual, 200 si cambio).
function _setHtmlNoCacheHeaders(res: any) {
  res.set("Cache-Control", "no-cache, no-store, must-revalidate, max-age=0");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
}

/* Rev541+Rev543 (diagnóstico GPT+Gemini): /visorfondeo SIEMPRE sirve
   mobile.html. Eliminada la bifurcación `?desktop=1` que mantenía vivo el
   visor desktop legacy. Rev543: además FORZAMOS que la URL incluya ?v=<build>
   redirigiendo 302 si no coincide con el build actual. Esto garantiza que
   el navegador descargue mobile.html fresco tras cualquier deploy, sin
   depender de headers de cache que algunos navegadores móviles ignoran.
   Resultado: NO hay destello "versión antigua → actual" porque la primera
   respuesta visible siempre tiene la URL canonical de la versión actual. */
function _currentBuildId(): string {
  if (!_buildInfo) return "0";
  return `${_buildInfo.timestamp || ""}+${_buildInfo.gitHash || ""}`;
}
function _sendMobile(req: any, res: any) {
  const cur = _currentBuildId();
  if (req.query?.v !== cur) {
    _setHtmlNoCacheHeaders(res);
    /* Rev544: Vary:* + Clear-Site-Data le dice al navegador que borre TODO
       su cache asociado a este origen (cache HTTP, storage, bfcache cuando
       esté soportado). Ataca el bfcache que mantenía snapshot DOM de la
       versión vieja entre restarts. */
    res.setHeader("Vary", "*");
    res.setHeader("Clear-Site-Data", '"cache"');
    return res.redirect(302, `/signalk-mareas-ihm/visorfondeo?v=${encodeURIComponent(cur)}`);
  }
  const file = _resolveFile("mobile.html");
  if (!file) return res.status(404).send("mobile.html not found");
  _setHtmlNoCacheHeaders(res);
  res.setHeader("Vary", "*");
  res.setHeader("X-Mareas-UI", "mobile");
  res.setHeader("X-Mareas-Build", cur);
  return res.sendFile(file);
}
expressApp.get("/signalk-mareas-ihm/visorfondeo", _sendMobile);

/* Rev541: URLs legacy redirigen 308 a /visorfondeo. Mantiene bookmarks
   antiguos sin renderizar el documento viejo (308 vs <meta refresh>). */
function _redirectToVisor(_req: any, res: any) {
  _setHtmlNoCacheHeaders(res);
  return res.redirect(308, "/signalk-mareas-ihm/visorfondeo");
}
expressApp.get("/signalk-mareas-ihm/mapafondeo",      _redirectToVisor);
expressApp.get("/signalk-mareas-ihm/mapafondeo.html", _redirectToVisor);
expressApp.get("/signalk-mareas-ihm/mobile",          _redirectToVisor);

// Rev460: pagina inspector IMU (Sprint H V0). Auto-refresh 1s, sin cache.
expressApp.get("/signalk-mareas-ihm/imu-debug", (_req: any, res: any) => {
  const file = _resolveFile("imu-debug.html");
  if (file) { _setHtmlNoCacheHeaders(res); return res.sendFile(file); }
  res.status(404).send("imu-debug.html not found");
});

// Rev464: dashboard del motor wave nav (Sprint H V1). Visualiza gates,
// confidence, dirección con flecha compass, sparkline RMS, diagnostics.
expressApp.get("/signalk-mareas-ihm/wave-debug", (_req: any, res: any) => {
  const file = _resolveFile("wave-debug.html");
  if (file) { _setHtmlNoCacheHeaders(res); return res.sendFile(file); }
  res.status(404).send("wave-debug.html not found");
});

// Rev178: servir el README.md del plugin para el modal de Instrucciones.
// El README es la fuente única de verdad — evita duplicar contenido.
expressApp.get("/signalk-mareas-ihm/readme", (_req: any, res: any) => {
  // Buscar README.md en varias rutas conocidas (npm-pack vs dev-checkout)
  const candidates = [
    path.join(__dirname, "..", "README.md"),
    path.join(__dirname, "..", "..", "README.md"),
    path.resolve(__dirname, "..", "..", "README.md"),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        return res.sendFile(path.resolve(f));
      }
    } catch { /* next */ }
  }
  res.status(404).send("README.md not found");
});

// Rev522: CHANGELOG.md servido para el botón "Versiones" del modal Instrucciones
// (TidesView). Antes el contenido del botón vivía hardcoded en TidesView y
// quedaba huérfano entre releases. Ahora fetcheamos este endpoint y el modal
// siempre refleja el plugin instalado.
expressApp.get("/signalk-mareas-ihm/CHANGELOG.md", (_req: any, res: any) => {
  const candidates = [
    path.join(__dirname, "CHANGELOG.md"),                     // dist/CHANGELOG.md (npm-pack)
    path.join(__dirname, "..", "CHANGELOG.md"),               // root del package (dev)
    path.resolve(__dirname, "..", "..", "CHANGELOG.md"),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        return res.sendFile(path.resolve(f));
      }
    } catch { /* next */ }
  }
  res.status(404).send("CHANGELOG.md not found");
});

// Rev527: fragmento ES del manual (texto que vivía en docs/INSTRUCCIONES_MODAL_v3.html).
// TidesView lo fetchea cuando _lang==='es' y lo renderiza inline en lugar del
// JSX hardcoded EN. Resultado: castellano completo cuando el visor está en ES.
expressApp.get("/signalk-mareas-ihm/instrucciones_es.html", (_req: any, res: any) => {
  const candidates = [
    path.join(__dirname, "instrucciones_es.html"),
    path.join(__dirname, "..", "public", "instrucciones_es.html"),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache");
        return res.sendFile(path.resolve(f));
      }
    } catch { /* next */ }
  }
  res.status(404).send("instrucciones_es.html not found");
});



// Rev166: Telegram diagnose + test endpoint. Permite que el frontend
// (móvil) muestre "Telegram OK" o "no configurado" y mande un mensaje
// de prueba sin esperar a una alarma real.
expressApp.get("/signalk-mareas-ihm/api/telegram/status", async (_req: any, res: any) => {
  // Rev898: el asistente necesita el usuario del bot para el enlace «Abrir mi bot».
  if (_telegramBotToken && !_telegramBotUsername) {
    const me = await _telegramApi(_telegramBotToken, "getMe", "", 6000);
    if (me?.ok) _telegramBotUsername = String(me.result?.username ?? "");
  }
  const eff = _telegramEffectiveChatId();
  res.json({
    configured: !!(_telegramBotToken && eff),
    chatIdSet: !!eff,
    chatIdSource: _telegramChatId ? "schema" : (_telegramChatIdCached ? "auto-detect" : null),
    tokenSet: !!_telegramBotToken,
    botUsername: _telegramBotUsername || null,
  });
});
// Rev898: asistente del bot, paso 2. Comprueba el token con Telegram (getMe)
// y lo guarda; así el usuario sabe al momento si lo copió bien.
expressApp.post("/signalk-mareas-ihm/api/telegram/setup-token", requireControlAccess, async (req: any, res: any) => {
  const en = _currentLang === "en";
  const token = String(req?.body?.token ?? "").trim();
  if (!/^\d+:[\w-]{20,}$/.test(token)) {
    return res.status(400).json({ error: en
      ? "That doesn't look like a bot token. Copy the whole line BotFather gives you (numbers:letters)."
      : "Eso no parece un token de bot. Copia la línea entera que te da BotFather (números:letras)." });
  }
  const me = await _telegramApi(token, "getMe", "", 8000);
  if (!me) {
    return res.status(502).json({ error: en
      ? "Telegram doesn't answer. Check the boat's internet connection."
      : "Telegram no contesta. Revisa la conexión a internet del barco." });
  }
  if (!me.ok) {
    return res.status(400).json({ error: (en ? "Telegram rejects this token: " : "Telegram rechaza este token: ") + String(me.description ?? "") });
  }
  if (typeof (app as any).savePluginOptions !== "function") {
    return res.status(500).json({ error: "SK server too old — savePluginOptions API unavailable" });
  }
  const rp = (app as any).readPluginOptions?.() ?? {};
  const cfg = { ...(rp.configuration ?? {}), telegramBotToken: token };
  (app as any).savePluginOptions({ ...cfg, enabled: rp.enabled !== false }, async (err: any) => {
    if (err) { res.status(500).json({ error: String(err?.message ?? err) }); return; }
    // Bot nuevo: el chat detectado era del anterior; hay que volver a conectar.
    if (token !== _telegramBotToken) {
      _telegramChatIdCached = "";
      try { await ihmCache.set("telegramChatIdAuto", ""); } catch { /* ignore */ }
    }
    _telegramBotToken = token;
    _telegramBotUsername = String(me.result?.username ?? "");
    console.log(`[IHM-TELEGRAM] setup: token OK, bot @${_telegramBotUsername}`);
    res.json({ ok: true, username: _telegramBotUsername, name: String(me.result?.first_name ?? "") });
  });
});
// Rev898: asistente del bot, paso 3. Espera (long poll de 20 s) a que el
// usuario pulse Iniciar en su bot; el visor la vuelve a llamar hasta 2 min.
expressApp.post("/signalk-mareas-ihm/api/telegram/wait-chat", requireControlAccess, async (_req: any, res: any) => {
  const en = _currentLang === "en";
  if (!_telegramBotToken) {
    return res.status(400).json({ error: en ? "No bot token saved." : "No hay token del bot guardado." });
  }
  const r = await _telegramFindChat(_telegramBotToken, 20, "setup");
  // Telegram admite una sola espera a la vez: si el plugin acaba de
  // reiniciarse tras guardar el token está buscando el chat y contesta
  // "Conflict". No es un fallo: el visor vuelve a llamar.
  if (r.error && /conflict/i.test(r.error)) return res.json({ ok: false });
  if (r.error) return res.status(502).json({ error: `Telegram: ${r.error}` });
  if (!r.chat) return res.json({ ok: false });
  _telegramChatIdCached = r.chat.id;
  try { await ihmCache.set("telegramChatIdAuto", r.chat.id); } catch { /* ignore */ }
  console.log(`[IHM-TELEGRAM] setup: chat connected (${r.chat.name || r.chat.id})`);
  delete _telegramLastSent["startup"];
  _sendTelegram("startup", formatTelegramMessage("startup_connected", { chatId: r.chat.id }, _currentLang));
  res.json({ ok: true, chatId: r.chat.id, name: r.chat.name });
});
expressApp.post("/signalk-mareas-ihm/api/telegram/test", requireControlAccess, async (_req: any, res: any) => {
  const en = _currentLang === "en";
  if (!_telegramBotToken) {
    return res.status(400).json({ error: en ? "No bot token saved." : "No hay token del bot guardado." });
  }
  // Rev897: el chat ID solo se buscaba al arrancar el plugin. Si el usuario
  // manda /start después, lo buscamos aquí.
  if (!_telegramEffectiveChatId()) {
    const id = await _telegramDiscoverChatId("test");
    if (!id) {
      return res.status(400).json({ error: en
        ? "No chat found. Send /start to your bot from Telegram and test again."
        : "No hay chat. Manda /start a tu bot desde Telegram y vuelve a probar." });
    }
    _telegramChatIdCached = id;
    try { await ihmCache.set("telegramChatIdAuto", id); } catch { /* ignore */ }
  }
  // Bypass throttle for explicit user test
  delete _telegramLastSent["test"];
  // Rev897 (feedback Diego): esperar la respuesta de Telegram. Antes
  // contestaba ok aunque Telegram rechazara el envío (token malo, chat sin
  // /start, bot bloqueado) y el usuario no sabía por qué no llegaba nada.
  let done = false;
  const finish = (r: TelegramResult) => {
    if (done) return;
    done = true;
    console.log(`[IHM-TELEGRAM] test: ${r.ok ? "OK" : `FAILED ${r.status ?? ""} ${r.description ?? ""}`}`);
    if (r.ok) res.json({ ok: true });
    else res.status(502).json({ ok: false, error: `Telegram: ${r.description || "sin respuesta"}`, status: r.status });
  };
  _sendTelegram("test", formatTelegramMessage("test", { revision: PLUGIN_REVISION }, _currentLang), finish);
  setTimeout(() => finish({ ok: false, status: null, description: "timeout" }), 10_000);
});
// Force re-discover of chat_id by polling getUpdates. Llama el móvil después
// de que el usuario mande /start al bot.
expressApp.post("/signalk-mareas-ihm/api/telegram/discover", requireControlAccess, async (_req: any, res: any) => {
  if (!_telegramBotToken) {
    return res.status(400).json({ error: "Token no configurado en el schema del plugin" });
  }
  const id = await _telegramDiscoverChatId("manual");
  if (!id) {
    return res.json({ ok: false, message: "Sin mensajes recientes. Manda /start a tu bot desde Telegram y vuelve a pulsar." });
  }
  _telegramChatIdCached = id;
  try { await ihmCache.set("telegramChatIdAuto", id); } catch { /* ignore */ }
  _sendTelegram("startup", formatTelegramMessage("startup_connected", { chatId: id }, _currentLang));
  res.json({ ok: true, chatId: id });
});

// Sprint F: /mareas route — serves React app with auto-redirect to TidesView
expressApp.get("/signalk-mareas-ihm/mareas", (_req: any, res: any) => {
  const candidates = [
    path.join(__dirname, "index.html"),
    path.join(__dirname, "..", "public", "index.html"),
    path.resolve(__dirname, "..", "public", "index.html"),
  ];
  for (const f of candidates) {
    try { if (fs.existsSync(f)) return res.sendFile(path.resolve(f)); } catch { /* next */ }
  }
  res.status(404).send("index.html not found");
});

// MBTiles catalog
expressApp.get("/signalk-mareas-ihm/api/mbtiles", async (_req: any, res: any) => {
  // Rev670 (feedback Carlos "en cartas offline dar información del tamaño que
  // ocupan"): tamaño de cada .mbtiles + total del directorio.
  const fs = await import("fs");
  const pathMod = await import("path");
  const humanBytes = (b: number | null): string | null => {
    if (b == null || !isFinite(b)) return null;
    if (b > 1024 * 1024 * 1024) return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (b > 1024 * 1024) return `${Math.round(b / 1024 / 1024)} MB`;
    if (b > 1024) return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
  };
  const list = Array.from(tilesets.values()).map(ts => {
    let sizeBytes: number | null = null;
    try {
      const fp = pathMod.join(mbtilesDir, ts.meta.filename);
      sizeBytes = fs.statSync(fp).size;
    } catch { /* ignore */ }
    return {
      ...ts.meta,
      tileUrl: `/signalk-mareas-ihm/tiles/${ts.meta.id}/{z}/{x}/{y}.${ts.meta.format}`,
      sizeBytes,
      sizeHuman: humanBytes(sizeBytes),
    };
  });
  let dirSizeBytes: number | null = null;
  try {
    const out = (await execText(`du -sb "${mbtilesDir}" 2>/dev/null`, 3000)).trim();
    const m = out.match(/^(\d+)/);
    if (m) dirSizeBytes = Number(m[1]);
  } catch { /* ignore */ }
  res.json({
    tilesets: list,
    mbtilesDir,
    defaultId: list[0]?.id ?? null,
    dirSizeBytes,
    dirSizeHuman: humanBytes(dirSizeBytes),
  });
});

// MBTiles config (change directory)
expressApp.post("/signalk-mareas-ihm/api/mbtiles/config", requireControlAccess, async (req: any, res: any) => {
  const dir = String(req?.body?.mbtilesDir ?? "").trim();
  if (!dir) return res.status(400).json({ error: "missing mbtilesDir" });
  mbtilesDir = dir;
  await ihmCache.set("mbtilesDir", dir);
  scanMBTiles();
  const list = Array.from(tilesets.values()).map(ts => ({ ...ts.meta }));
  res.json({ ok: true, mbtilesDir, tilesets: list });
});

// Rev343: SW self-destruct endpoint.
// Histórico: una versión vieja del plugin registró `sw-chart-cache.js` como
// service worker bajo scope /signalk-mareas-ihm/. Ese SW interceptaba TODAS
// las requests (incluidas tiles), intentaba servir desde su cache propio,
// fallaba con timeout 15-16s, y caía a network — resultado: cada carga del
// visor tardaba 16-25s exactos en QA del usuario.
//
// El código actual NO registra ningún SW, pero los SWs son persistentes en el
// browser: una vez instalados, siguen vivos aunque el sitio deje de servirlos.
// Cuando el navegador refresca el SW activo (~24h o tras `update()`), busca
// su script. Si recibe 404, el SW puede quedar igualmente activo. Si recibe un
// script que llama a `self.registration.unregister()`, el zombie se autoborra.
//
// Servimos ese script self-destruct para usuarios con la versión vieja
// instalada. Headers: no-cache para que el browser SIEMPRE pida la versión
// nueva, no se quede con el SW viejo en su cache.
expressApp.get("/signalk-mareas-ihm/sw-chart-cache.js", (_req: any, res: any) => {
  res.set("Content-Type", "application/javascript");
  res.set("Cache-Control", "no-cache, no-store, must-revalidate");
  res.set("Service-Worker-Allowed", "/");
  res.send(`// Rev343: SW self-destruct (zombie cleanup)
// Versión vieja del plugin registraba este SW como cache de cartas. Causaba
// timeouts de 15-16s en todas las requests. Ya no se usa. Este script se
// auto-desregistra y limpia sus caches para liberar al browser.
self.addEventListener("install", (e) => { self.skipWaiting(); });
self.addEventListener("activate", async (e) => {
  e.waitUntil((async () => {
    try {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    } catch (_) { /* ignore */ }
    try { await self.registration.unregister(); } catch (_) { /* ignore */ }
    try {
      const clients = await self.clients.matchAll();
      for (const c of clients) { try { c.navigate(c.url); } catch (_) {} }
    } catch (_) { /* ignore */ }
  })());
});
// Si por algún motivo el SW sigue activo entre install y unregister, dejamos
// pasar TODAS las requests directo a network sin interceptar nada — así nada
// de tráfico se ralentiza mientras el browser tramita el unregister.
self.addEventListener("fetch", (e) => { /* no-op: pass through to network */ });
`);
});

// Tile serving — exact match only. Missing tiles return transparent pixel.
// Leaflet's minNativeZoom/maxNativeZoom handles zoom continuity (scaling native tiles).
const TRANSPARENT_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNjN9GQAAAAlwSFlzAAAWJQAAFiUBSVIk8AAAAA0lEQVQI12P4z8BQDwAEgAF/QualIQAAAABJRU5ErkJggg==", "base64");

expressApp.get("/signalk-mareas-ihm/tiles/:set/:z/:x/:y.:ext", (req: any, res: any) => {
  const ts = tilesets.get(req.params.set);
  if (!ts) { app.debug(`[IHM-TILE] 404 set not found: ${req.params.set}`); return res.status(404).send("Tileset not found"); }
  const z = parseInt(req.params.z), x = parseInt(req.params.x);
  const y = parseInt(req.params.y);
  if (isNaN(z) || isNaN(x) || isNaN(y)) return res.status(400).send("Invalid coords");
  // Convert XYZ to TMS if needed
  const tmsY = ts.meta.tms ? (1 << z) - 1 - y : y;
  const fmt = ts.meta.format === "jpg" ? "jpeg" : ts.meta.format;
  try {
    const row = ts.db.prepare("SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=?").get(z, x, tmsY);
    if (row) {
      res.set("Content-Type", `image/${fmt}`);
      res.set("Cache-Control", "public, max-age=15552000, immutable");
      return res.send(row.tile_data);
    }
    /* Rev347c: miss → 404 en lugar de TRANSPARENT_PNG 200. El frontend (MBLayer
       custom en mobile.html) tiene retry recursivo que necesita onerror para
       disparar el siguiente intento al parent zoom. Si devolviéramos 200, el
       Image.onload siempre se dispara y el retry nunca arranca → tiles vacías
       en gaps internos del MBtile. 404 es la respuesta correcta y semántica:
       "esta tile no existe". Leaflet por sí solo dispararía tileerror — pero
       como usamos GridLayer custom con createTile, manejamos manualmente. */
    res.set("Cache-Control", "no-store");
    return res.status(404).end();
  } catch (e: any) {
    /* Rev346: ANTES devolvía status 500 "Tile read error" cuando SQLite fallaba.
       Eso dispara `tileerror` en Leaflet y la capa entera puede quedar en estado
       "roto" — síntoma "carta repetida sin orden" que el usuario recordó del
       histórico. Cambio a TRANSPARENT_PNG 200: Leaflet recibe una imagen válida
       aunque sea vacía y la capa sigue funcionando para las tiles que sí cargan.
       El error se loguea para diagnóstico pero NO se propaga al cliente. */
    app.debug(`[IHM-TILE] Error z${z} x${x} y${y}(tms:${tmsY}): ${e?.message}`);
    try {
      res.set("Content-Type", "image/png");
      res.set("Cache-Control", "no-store");
      return res.send(TRANSPARENT_PNG);
    } catch { /* socket already closed */ }
  }
});

// ── Batimetría proxy (CORS bypass para servidor de tiles externo) ──
// Rev340: agente HTTPS con keepAlive permanente al upstream Navionics. Sin
// esto cada tile pagaba handshake TCP+TLS nuevo (~200-500ms en red marina).
// QA log Rev339 mostró navtiles a 256-850ms cada una, dominado por handshake.
// Con keepAlive el handshake se paga UNA VEZ y el resto de tiles reutilizan
// la conexión TLS → tiempo por tile baja a ~50-150ms. maxSockets=10 es
// prudente: suficiente para absorber ráfagas de pan/zoom sin enfadar al
// rate-limiter de Navionics (que con 100 sockets simultáneos devuelve 429).
const navionicsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 10,
});

// Rev340: cache RAM de tiles servidas. Map iterado en orden de inserción +
// re-set en HIT para LRU aproximado. 800 tiles × ~25KB = ~20 MB en RAM,
// trivial en Pi 4-8 GB. Sobrevive a pan/zoom de un puerto típico (300-500
// tiles únicas) sin evictar. Pierde todo en restart del plugin — aceptable;
// el cache HTTP del browser hace el resto del trabajo entre sesiones.
const _navtileRamCache: Map<string, { buf: Buffer; ct: string }> = new Map();
const NAVTILE_RAM_MAX = 800;

// Rev340: in-flight coalescing — si dos requests piden la misma tile
// simultáneamente (pasa en pan agresivo con varias capas activas), reusamos
// la misma Promise. Sin esto, las dos disparan https.get a Navionics
// independientemente → doble ancho de banda + posible 429 rate-limit.
const _navtileInFlight: Map<string, Promise<{ buf: Buffer; ct: string }>> = new Map();

// Rev340: rev bumpable de los ETags servidos al cliente. Cuando se detecte
// que Navionics actualizó la cartografía, subir a "v2" para invalidar TODOS
// los caches de cliente (devolver 200 con cuerpo en lugar de 304). Cartografía
// Navionics se actualiza con frecuencia anual o mayor, así que "v1" es estable
// para uso náutico recreativo.
const NAVTILES_REV = "v1";

let _chTokenCache: { token: string; bearer: string; ts: number } | null = null;
const CHART_TOKEN_TTL = 5 * 60 * 1000; // 5 minutes

function fetchChartTokens(): Promise<{ token: string; bearer: string }> {
  if (_chTokenCache && (Date.now() - _chTokenCache.ts < CHART_TOKEN_TTL)) {
    return Promise.resolve({ token: _chTokenCache.token, bearer: _chTokenCache.bearer });
  }
  return new Promise((resolve, reject) => {
    const req = https.get("https://maps.garmin.com/marine/api/getNavionicsTokens", {
      headers: { "Origin": "https://maps.garmin.com", "Referer": "https://maps.garmin.com/" }
    }, (resp) => {
      let data = "";
      resp.on("data", (c: string) => data += c);
      resp.on("end", () => {
        try {
          const j = JSON.parse(data);
          const token = j.configuration_token || "";
          const bearer = j.access_token || "";
          if (!token) return reject(new Error("No token"));
          _chTokenCache = { token, bearer, ts: Date.now() };
          resolve({ token, bearer });
        } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

expressApp.get("/signalk-mareas-ihm/api/nav-token", async (_req: any, res: any) => {
  try {
    const t = await fetchChartTokens();
    res.json(t);
  } catch (e: any) {
    res.status(502).json({ error: e?.message || "Token fetch failed" });
  }
});

// Rev340: helper para fetch upstream UNA tile + cache en RAM. Promise para
// in-flight coalescing.
function _fetchNavtileUpstream(cacheKey: string, z: string, x: string, y: string, layer: string): Promise<{ buf: Buffer; ct: string }> {
  const existing = _navtileInFlight.get(cacheKey);
  if (existing) return existing;
  const p = (async () => {
    const { token, bearer } = await fetchChartTokens();
    const tileUrl = `https://tile1.navionics.com/viewer/api/v1/tile/${z}/${x}/${y}?config=${token}&transparent=true&ugc=true&layer=${layer}&du=1&sd=2&sa=false`;
    return await new Promise<{ buf: Buffer; ct: string }>((resolve, reject) => {
      const req2 = https.get(tileUrl, {
        agent: navionicsAgent,                  // Rev340: keepAlive
        headers: {
          "Authorization": `Bearer ${bearer}`,
          "Referer": "https://maps.garmin.com/",
          "Origin": "https://maps.garmin.com",
        },
        timeout: 15_000,
      }, (tileResp) => {
        if (!tileResp.statusCode || tileResp.statusCode >= 400) {
          tileResp.resume();
          reject(new Error(`Navionics ${tileResp.statusCode}`));
          return;
        }
        const ct = String(tileResp.headers["content-type"] || "image/png");
        const chunks: Buffer[] = [];
        tileResp.on("data", (c: Buffer) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        tileResp.on("end", () => resolve({ buf: Buffer.concat(chunks), ct }));
        tileResp.on("error", reject);
      });
      req2.on("timeout", () => req2.destroy(new Error("Navionics timeout")));
      req2.on("error", reject);
      req2.end();
    });
  })()
    .then((result) => {
      // LRU eviction: si superamos cap, descartamos el más antiguo (primer key).
      if (_navtileRamCache.size >= NAVTILE_RAM_MAX) {
        const firstKey = _navtileRamCache.keys().next().value;
        if (firstKey) _navtileRamCache.delete(firstKey);
      }
      _navtileRamCache.set(cacheKey, result);
      return result;
    })
    .finally(() => { _navtileInFlight.delete(cacheKey); });
  _navtileInFlight.set(cacheKey, p);
  return p;
}

expressApp.get("/signalk-mareas-ihm/navtiles/:z/:x/:y.png", async (req: any, res: any) => {
  /* Rev317: guard res.headersSent en todos los error paths. */
  const sendFallback = () => {
    if (res.headersSent) {
      try { res.end(); } catch { /* socket already closed */ }
      return;
    }
    try { res.status(502).set("Content-Type","image/png").send(TRANSPARENT_PNG); } catch { /* ignore */ }
  };

  const z = req.params.z, x = req.params.x, y = req.params.y;
  // Rev340: sanitiza layer (defensividad, no security crítica — solo se pasa a URL upstream).
  const layer = String(req.query.layer || "1").replace(/[^0-9a-zA-Z_-]/g, "");
  const cacheKey = `${z}-${x}-${y}-${layer}`;
  const etag = `W/"navtiles-${NAVTILES_REV}-${cacheKey}"`;

  // Rev343 (post-diagnóstico SW zombie): vuelta a immutable agresivo. Rev342
  // había puesto `no-store` por hipótesis equivocada (creíamos que F5 era lento
  // por disk cache del browser). El QA real descubrió que la causa era un
  // SERVICE WORKER zombie de versión vieja del plugin (sw-chart-cache.js)
  // que interceptaba toda request bajo /signalk-mareas-ihm/, intentaba servir
  // desde su cache propio, fallaba con timeout 15-16s, y caía a network. Tras
  // desregistrar el SW el F5 va en el acto. Rev343 además protege contra el
  // zombie via el endpoint /sw-chart-cache.js que sirve un script self-destruct.
  // Con eso, recuperamos el modelo de caché ideal: cliente cachea fuerte
  // (immutable 180 días), server responde 304 instantáneo si revalida.
  res.set("Cache-Control", "public, max-age=15552000, immutable");
  res.set("ETag", etag);

  const inm = req.headers["if-none-match"];
  if (typeof inm === "string" && inm.includes(etag)) {
    res.status(304).end();
    return;
  }

  // Rev340 fix pan/zoom: tile en RAM cache → respuesta inmediata (<5ms).
  // LRU bump: delete + set para mover al final del Map (LRU aproximado).
  const cached = _navtileRamCache.get(cacheKey);
  if (cached) {
    _navtileRamCache.delete(cacheKey);
    _navtileRamCache.set(cacheKey, cached);
    res.set("Content-Type", cached.ct);
    res.send(cached.buf);
    return;
  }

  // Cache miss → fetch upstream con keepAlive Agent. In-flight coalescing
  // dentro de _fetchNavtileUpstream evita pedir 2 veces la misma tile.
  try {
    const result = await _fetchNavtileUpstream(cacheKey, z, x, y, layer);
    if (res.headersSent) return;
    res.set("Content-Type", result.ct);
    res.send(result.buf);
  } catch {
    sendFallback();
  }
});

// ═══════════════ SSE (Server-Sent Events) for multi-device sync ═══════════════
// sseClients + sseBroadcastTimer declared in forward declarations (accessible by stop())

// Rev458: sunrise/sunset y wx +6h calculados en backend (SoT). Antes cada
// device hacia su propio fetch a open-meteo / calculo solar, lo que daba:
//   - Espera al primer poll para tener bPos (cliente).
//   - Cache propio por device (incoherente cross-device).
//   - Carga repetida del open-meteo.
// Ahora todo en /api/anchor-watch/state. Los devices solo pintan.
function _solarTimesAt(date: Date, lat: number, lng: number): { sunrise: Date; sunset: Date } | null {
  const rad = Math.PI / 180;
  const jan1 = Date.UTC(date.getUTCFullYear(), 0, 1);
  const dayOfYear = Math.floor((date.getTime() - jan1) / 86400000) + 1;
  const fracYear = (2 * Math.PI / 365) * (dayOfYear - 1 + (date.getUTCHours() - 12) / 24);
  const eqTime = 229.18 * (0.000075 + 0.001868 * Math.cos(fracYear) - 0.032077 * Math.sin(fracYear) - 0.014615 * Math.cos(2 * fracYear) - 0.040849 * Math.sin(2 * fracYear));
  const decl = 0.006918 - 0.399912 * Math.cos(fracYear) + 0.070257 * Math.sin(fracYear) - 0.006758 * Math.cos(2 * fracYear) + 0.000907 * Math.sin(2 * fracYear) - 0.002697 * Math.cos(3 * fracYear) + 0.00148 * Math.sin(3 * fracYear);
  const zenith = 90.833 * rad;
  const cosH = (Math.cos(zenith) - Math.sin(lat * rad) * Math.sin(decl)) / (Math.cos(lat * rad) * Math.cos(decl));
  if (cosH > 1 || cosH < -1) return null;
  const H = Math.acos(cosH) / rad;
  const noonMin = 720 - 4 * lng - eqTime;
  const sunriseMin = noonMin - 4 * H;
  const sunsetMin = noonMin + 4 * H;
  const dayMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0);
  return {
    sunrise: new Date(dayMs + sunriseMin * 60000),
    sunset: new Date(dayMs + sunsetMin * 60000),
  };
}
// Cache wx +6h. Refresh max cada 30 min y cuando bPos cambie > 5km.
type Wx6hPoint = { windKt: number | null; tempC: number | null; code: number | null; isDay: boolean };
type Wx6hCache = { ts: number; lat: number | null; lng: number | null; now: Wx6hPoint | null; plus6: Wx6hPoint | null };
const _wx6hCache: Wx6hCache = { ts: 0, lat: null, lng: null, now: null, plus6: null };
let _wx6hFetchInFlight = false;
/* Rev876: BackoffScheduler para Open-Meteo weather fetch. La cache
   TTL de 30 min + fire-and-forget cada 5 s desde /api/state/full
   causaba spam de intentos cada 5 s si el fetch fallaba (cache queda
   stale, in-flight=false, siguiente tick reintenta). Con backoff:
   fallo transitorio → 1-10 min, HTTP 429 → 15-60 min. Reutiliza el
   helper Rev875 compartido con los 3 clientes AIS. */
const _wx6hBackoff = new BackoffScheduler({
  normalMinMs: 60_000,
  normalMaxMs: 10 * 60_000,
  rateLimitMinMs: 15 * 60_000,
  rateLimitMaxMs: 60 * 60_000,
});
let _wx6hNextAllowedMs = 0;
async function _fetchWx6h(lat: number, lng: number): Promise<void> {
  if (_wx6hFetchInFlight) return;
  if (Date.now() < _wx6hNextAllowedMs) return; // Rev876: en backoff
  _wx6hFetchInFlight = true;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(4)}&hourly=temperature_2m,wind_speed_10m,weather_code,is_day&wind_speed_unit=kn&forecast_days=2&timezone=auto`;
    /* Rev871: AbortController con timeout 10s. Sin timeout, un servidor
       lento (Open-Meteo saturado, 4G del barco a 5 KB/s, TCP handshake
       colgado) dejaba _wx6hFetchInFlight=true bloqueando futuros
       intentos hasta que el TCP timeout del kernel disparara (~2 min). */
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    let r: any;
    try {
      r = await (globalThis as any).fetch(url, { signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!r || !r.ok) {
      /* Rev876: dispara backoff según el código HTTP. */
      if (r && r.status === 429) _wx6hBackoff.onRateLimit();
      else _wx6hBackoff.onTransientError();
      _wx6hNextAllowedMs = Date.now() + _wx6hBackoff.nextDelay();
      return;
    }
    const j: any = await r.json();
    if (!j || !j.hourly || !Array.isArray(j.hourly.time)) return;
    const times: string[] = j.hourly.time;
    const nowMs = Date.now();
    const target = nowMs + 6 * 3600 * 1000;
    let nowIdx = -1, p6Idx = -1;
    for (let i = 0; i < times.length; i++) {
      const t = new Date(times[i]).getTime();
      if (nowIdx < 0 && t >= nowMs - 30 * 60 * 1000) nowIdx = i;
      if (p6Idx < 0 && t >= target) { p6Idx = i; break; }
    }
    if (nowIdx < 0) nowIdx = 0;
    if (p6Idx < 0) p6Idx = Math.min(nowIdx + 6, times.length - 1);
    const mk = (i: number): Wx6hPoint => ({
      windKt: j.hourly.wind_speed_10m?.[i] ?? null,
      tempC: j.hourly.temperature_2m?.[i] ?? null,
      code: j.hourly.weather_code?.[i] ?? null,
      isDay: j.hourly.is_day ? !!j.hourly.is_day[i] : true,
    });
    _wx6hCache.ts = nowMs;
    _wx6hCache.lat = lat;
    _wx6hCache.lng = lng;
    _wx6hCache.now = mk(nowIdx);
    _wx6hCache.plus6 = mk(p6Idx);
    /* Rev876: fetch exitoso end-to-end → reset backoff. */
    _wx6hBackoff.onSuccess();
    _wx6hNextAllowedMs = 0;
  } catch {
    /* Rev876: exception (network drop, DNS, abort por timeout) →
       backoff transitorio. Cache existente se mantiene. */
    _wx6hBackoff.onTransientError();
    _wx6hNextAllowedMs = Date.now() + _wx6hBackoff.nextDelay();
  } finally {
    _wx6hFetchInFlight = false;
  }
}

// SSE_SCHEMA_VERSION + SERVER_INSTANCE_ID viven arriba del archivo (cerca de
// PLUGIN_REVISION) porque _readValidatedPosition y la migración de cache los
// consumen antes de plugin.start.

// ═══════════════════════════════════════════════════════════════════════════
// Rev477 (C-03, C-04, C-07, C-08, C-11): FSM Physics/Config/Notification.
//
// Separa estrictamente 3 dimensiones de estado que antes se mezclaban:
//   1. PHYSICS: lo que sabemos AHORA del estado físico (independiente de
//      configuración o botones de alarma).
//   2. CONFIG: lo que quiere el usuario (alarmas on/off, márgenes, snooze).
//   3. NOTIFICATION: cómo estamos alertando (visual, audio, snooze).
//
// Reglas inflexibles:
//   - physics.state = "safe" SOLO si dataHealth=fresh Y physicalRisk explícitamente false.
//   - Ausencia de datos → physics.state = "unknown" (NUNCA "safe" por defecto).
//   - Apagar alarma → solo cambia config + notification, NO toca physics.
//   - Pérdida sensor durante danger → physics permanece "unknown" + safetyLatch.active=true.
//   - Snooze → notification.audibleRequested=false aunque physics=danger.
//   - "En movimiento" → operationalMode="moving" pero NO limpia alarma activa.
// ═══════════════════════════════════════════════════════════════════════════
type GroundingPhysicsState = "safe" | "danger" | "unknown";
type GroundingDataHealth = "fresh" | "stale" | "missing" | "degraded" | "missing-calibration" | "invalid" | "conflict";
type GroundingOperationalMode = "anchored" | "moving" | "unknown";
type GroundingNotificationState = "inactive" | "active" | "snoozed" | "latched";
interface GroundingState {
  physics: {
    state: GroundingPhysicsState;
    depthBelowSurfaceM: number | null;
    expectedMinDepthM: number | null;
    currentPhysicalUnderKeelM: number | null;       // agua bajo quilla AHORA (lo que muestra el sounder)
    expectedMinPhysicalUnderKeelM: number | null;   // peor caso ventana 12h
    clearanceToEffectiveThresholdM: number | null;  // diferencia con umbral conservador (effectiveDraft - expectedMinDepth)
    nextLowTimeIso: string | null;
    dataHealth: GroundingDataHealth;
    operationalMode: GroundingOperationalMode;
  };
  config: {
    alarmEnabled: boolean;
    safetyMarginM: number;
    minutesBefore: number;
    draftM: number | null;
  };
  notification: {
    state: GroundingNotificationState;
    audibleRequested: boolean;
    snoozedUntilMs: number | null;
  };
  safetyLatch: {
    active: boolean;
    activatedAtIso: string | null;
    reasonCode: string | null;
  };
  // Metadatos para frontend mismatch detection (Rev478 sube schemaVersion).
  schemaVersion: number;
}
function _buildGroundingFSM(): GroundingState | null {
  const gr: any = _currentGroundingRisk;
  if (!gr) return null;
  // PHYSICS state según realidad:
  //   - danger si physicalRisk === true.
  //   - safe si physicalRisk === false Y datos frescos (depthNow, expectedMinDepth presentes).
  //   - unknown en cualquier otro caso (incluye sensor perdido, sin marea, latch active).
  let physicsState: GroundingPhysicsState;
  let dataHealth: GroundingDataHealth = "fresh";
  if (_safetyLatch.active) {
    physicsState = "unknown"; // Latch activo = no sabemos la realidad ahora
    dataHealth = "degraded";
  } else if (gr.physicalRisk === true) {
    physicsState = "danger";
  } else if (gr.physicalRisk === false && gr.depthNow != null && gr.expectedMinDepth != null) {
    physicsState = "safe";
  } else {
    physicsState = "unknown";
    if (gr.depthNow == null) dataHealth = "missing";
    else if (gr.depthQuality === "stale") dataHealth = "stale";
    else if (gr.depthQuality === "missing-calibration") dataHealth = "missing-calibration";
    else if (gr.depthQuality === "conflict") dataHealth = "conflict";
  }
  // currentPhysicalUnderKeelM = depthNow - baseDraft. Es el agua REAL bajo la quilla AHORA.
  const draftM = (typeof gr.baseDraft === "number" && typeof gr.safetyMargin === "number")
    ? (gr.baseDraft - gr.safetyMargin) : null;
  const currentUnderKeel = (gr.depthNow != null && draftM != null)
    ? Math.round((gr.depthNow - draftM) * 100) / 100 : null;
  const expectedMinUnderKeel = (gr.expectedMinDepth != null && draftM != null)
    ? Math.round((gr.expectedMinDepth - draftM) * 100) / 100 : null;
  const clearanceToThreshold = (gr.expectedMinDepth != null && gr.effectiveDraft != null)
    ? Math.round((gr.expectedMinDepth - gr.effectiveDraft) * 100) / 100 : null;
  // NOTIFICATION state
  // Rev480: snoozedUntilMs viene de DOS fuentes: gr.snoozedUntil (legacy, set
  // por el evaluator) y _groundingSilencedUntil (Rev480, set por endpoint
  // silence-alarm kind=grounding). Tomar el más alto (el snooze más largo gana).
  const snoozeCandidateA = (typeof gr.snoozedUntil === "number" && gr.snoozedUntil > Date.now())
    ? gr.snoozedUntil : 0;
  const snoozeCandidateB = (_groundingSilencedUntil > Date.now())
    ? _groundingSilencedUntil : 0;
  const snoozeMs = Math.max(snoozeCandidateA, snoozeCandidateB);
  const snoozedUntilMs = snoozeMs > 0 ? snoozeMs : null;
  let notifState: GroundingNotificationState;
  let audibleRequested: boolean;
  if (_safetyLatch.active) {
    notifState = "latched";
    audibleRequested = !!gr.enabled; // latched solo emite audio si alarma está habilitada
  } else if (snoozedUntilMs != null) {
    notifState = "snoozed";
    audibleRequested = false; // C-07: snooze SIEMPRE cancela audible
  } else if (gr.notifyRisk === true) {
    notifState = "active";
    audibleRequested = true;
  } else {
    notifState = "inactive";
    audibleRequested = false;
  }
  return {
    physics: {
      state: physicsState,
      depthBelowSurfaceM: gr.depthNow ?? null,
      expectedMinDepthM: gr.expectedMinDepth ?? null,
      currentPhysicalUnderKeelM: currentUnderKeel,
      expectedMinPhysicalUnderKeelM: expectedMinUnderKeel,
      clearanceToEffectiveThresholdM: clearanceToThreshold,
      nextLowTimeIso: gr.nextLowTime ?? null,
      dataHealth,
      operationalMode: gr.operationalMode ?? "unknown",
    },
    config: {
      alarmEnabled: !!gr.enabled,
      safetyMarginM: typeof gr.safetyMargin === "number" ? gr.safetyMargin : 0.5,
      minutesBefore: 60, // se popula desde alarmaConfig en Rev478
      draftM,
    },
    notification: {
      state: notifState,
      audibleRequested,
      snoozedUntilMs,
    },
    safetyLatch: {
      active: !!_safetyLatch.active,
      activatedAtIso: _safetyLatch.activatedAtIso,
      reasonCode: _safetyLatch.reasonCode,
    },
    schemaVersion: SSE_SCHEMA_VERSION,
  };
}

function getAnchorWatchState() {
  let lat: number | null = null, lng: number | null = null;
  let gpsAgeMs: number | null = null;
  // Rev478 (C-12): helper único con validación timestamp. ANTES leíamos
  // navigation.position sin validar y publicábamos coords FALSAS al visor cuando
  // el GPS estaba muerto pero SK conservaba last-known en memoria. Ahora si la
  // posición es stale → null y el frontend gestiona "sin GPS".
  const validated = _readValidatedPosition(app, 60_000);
  if (validated) {
    lat = validated.lat;
    lng = validated.lng;
    gpsAgeMs = validated.ageMs;
  }

  // Derive operational radii from predictive model (fallback to override/calc).
  // Bug 4+5 (Deploy 1): alarmRadius uses radiusTotalMaxInWindow + aExtra to
  // match the formula used in evaluateAnchorWatch — keeps the SSE 'dragging'
  // field consistent with what actually triggers the SK notification.
  let stDLen = 12;
  try { const v = app.getSelfPath("design.length"); if (typeof v === "object") stDLen = (v as any).value?.overall ?? (v as any).overall ?? 12; else if (typeof v === "number") stDLen = v; } catch {}
  // Rev151: helper local — descarta NaN. Mismo motivo que en evaluateAnchorWatch.
  const _pickFiniteSSE = (...candidates: Array<number | null | undefined>): number => {
    for (const c of candidates) {
      if (typeof c === "number" && Number.isFinite(c) && c > 0) return c;
    }
    return 30;
  };
  const fallbackTotal = _pickFiniteSSE(
    _lastPredictiveSwing?.radiusTotalMaxInWindow,
    anchorWatch.swingRadiusOverride,
    lastAnchorCalc?.swingRadiusMax,
  );
  const radiusTotalNow: number = _pickFiniteSSE(_lastPredictiveSwing?.radiusTotalNow, fallbackTotal);
  const radiusBowNow: number = _pickFiniteSSE(_lastPredictiveSwing?.radiusBowNow, Math.max(0, fallbackTotal - stDLen));
  const radiusTotalForAlarm: number = fallbackTotal;
  const alarmRadius = radiusTotalForAlarm + anchorWatch.alarmRadiusExtra;
  let currentDistance: number | null = null;
  let dragging = false;
  if (anchorWatch.anchored && anchorWatch.anchorPosition && lat != null && lng != null) {
    // Distance from BOW to anchor (same as evaluateAnchorWatch)
    const _hdgR = _readHeadingRad(app); // Rev901 (D16)
    const hdgState = _hdgR ?? 0;
    let bowOffState = 0;
    try { const v = app.getSelfPath("sensors.gps.fromBow"); bowOffState = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0); } catch {}
    let dLenState = 12;
    try { const v = app.getSelfPath("design.length"); if (typeof v === "object") dLenState = (v as any).value?.overall ?? (v as any).overall ?? 12; else if (typeof v === "number") dLenState = v; } catch {}
    if (!bowOffState || bowOffState <= 0) bowOffState = dLenState * 0.35;
    if (_hdgR == null) bowOffState = 0; // sin rumbo no se proyecta la proa
    const bowLatState = lat + (bowOffState * Math.cos(hdgState)) / 111320;
    const bowLngState = lng + (bowOffState * Math.sin(hdgState)) / (111320 * Math.cos(lat * Math.PI / 180));
    currentDistance = haversineM(bowLatState, bowLngState, anchorWatch.anchorPosition.lat, anchorWatch.anchorPosition.lng);
    // Rev338 (fix QA Rev336): SOURCE OF TRUTH es anchorDragAlarmActive, no
    // un cálculo paralelo. El cálculo independiente que había antes ignoraba
    // el debounce _dragCandidateTicks (2 ticks) y la pre-limpieza explícita
    // que hacen los handlers de slider (/swing-radius, /alarm-extra, /chain).
    // Bug observado: al ajustar el slider, mi Rev336 hacía clearDragAlarm()
    // (anchorDragAlarmActive=false, audio Pi para), pero el state devolvía
    // dragging=true porque dist seguía > alarmRadius+2. El frontend
    // mobile/Windows re-armaba su audio loop al instante → la alarma seguía
    // sonando aunque el flag interno era false. evaluateAnchorWatch es la
    // única autoridad sobre el flag; el state lo refleja.
    dragging = anchorDragAlarmActive;
  }

  let tideResume = "", groundingStatus = "";
  let cog: number | null = null, hdg: number | null = null;
  let dLen: number | null = null, dBeam: number | null = null;
  try { const v = app.getSelfPath("environment.tide.resume"); tideResume = (typeof v === "object" ? (v as any).value : v) ?? ""; } catch {}
  try { const v = app.getSelfPath("environment.tide.vessel.groundingStatus"); groundingStatus = (typeof v === "object" ? (v as any).value : v) ?? ""; } catch {}
  // Rev484 hotfix-2: si SK no esta publicando groundingStatus (latch activo
  // sin actualizar el path, evaluator congelado, etc.) pero hay riesgo fisico
  // o latch activo, generar fallback. Sin esto el bottom-bar SONDA queda en
  // blanco aunque haya alarma sonando = peor UX posible.
  if (!groundingStatus || (typeof groundingStatus === "string" && groundingStatus.trim().length === 0)) {
    const gr: any = _currentGroundingRisk || {};
    const en = _currentLang === "en";
    if (_safetyLatch.active) {
      groundingStatus = en ? "GROUNDING RISK (LATCHED)" : "RIESGO DE VARADA (LATCH)";
    } else if (gr.physicalRisk === true || gr.risk === true) {
      groundingStatus = en ? "GROUNDING RISK" : "RIESGO DE VARADA";
    } else if (_currentAlarmaEnabled === false) {
      groundingStatus = en ? "ALARM OFF" : "ALARMA OFF";
    } else if (gr.physicalRisk === false) {
      groundingStatus = en ? "NO RISK" : "SIN RIESGO";
    }
  }
  try { const v = app.getSelfPath("navigation.courseOverGroundTrue"); cog = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {}
  try { const v = app.getSelfPath("navigation.headingTrue"); hdg = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {}
  if (hdg == null) { try { const v = app.getSelfPath("navigation.headingMagnetic"); hdg = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {} }
  try { const v = app.getSelfPath("design.length"); if (typeof v === "object") { dLen = (v as any).value?.overall ?? (v as any).overall ?? null; } else if (typeof v === "number") dLen = v; } catch {}
  try { const v = app.getSelfPath("design.beam"); dBeam = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {}

  let fromBow: number | null = null;
  try { const v = app.getSelfPath("sensors.gps.fromBow"); fromBow = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {}

  let bkeelResume = "";
  try { const v = app.getSelfPath("environment.tide.finalExpctDepthBKeelResume"); bkeelResume = (typeof v === "object" ? (v as any).value : v) ?? ""; } catch {}

  const tideEvents: Array<{ type: string; time: string; height: number }> = [];
  try {
    const paths = [
      { type: "high", timePath: "environment.tide.timeNextHigh", hPath: "environment.tide.heightNextHigh" },
      { type: "low", timePath: "environment.tide.timeNextLow", hPath: "environment.tide.heightNextLow" },
      { type: "high", timePath: "environment.tide.timeLastHigh", hPath: "environment.tide.heightLastHigh" },
      { type: "low", timePath: "environment.tide.timeLastLow", hPath: "environment.tide.heightLastLow" },
    ];
    for (const p of paths) {
      const tv = app.getSelfPath(p.timePath); const hv = app.getSelfPath(p.hPath);
      const t = typeof tv === "object" ? (tv as any).value : tv;
      const h = typeof hv === "object" ? (hv as any).value : typeof hv === "number" ? hv : null;
      if (t && h != null) tideEvents.push({ type: p.type, time: String(t), height: h });
    }
  } catch {}

  const rawState = {
    anchored: anchorWatch.anchored,
    anchorPosition: anchorWatch.anchorPosition,
    anchoredSinceMs: anchorWatch.anchoredSinceMs, // Rev331 item 13: contador frontend
    boatPosition: (lat != null && lng != null) ? { lat, lng } : null,
    // Rev478 (C-12): edad real del fix GPS en ms. null si no hay posición fresca.
    // Permite al visor mostrar "GPS de hace Xs" o avisar si supera umbral.
    gpsAgeMs,
    // New semantic fields (numeric, meters)
    radiusBowNow: Math.round(radiusBowNow * 10) / 10,
    radiusTotalNow: Math.round(radiusTotalNow * 10) / 10,
    alarmRadius: Math.round(alarmRadius * 10) / 10,
    // Legacy field (deprecated — visor should use radiusTotalNow)
    swingRadiusMax: Math.round(radiusTotalNow * 10) / 10,
    alarmRadiusExtra: anchorWatch.alarmRadiusExtra,
    currentDistance,
    dragging,
    alarmActive: anchorDragAlarmActive,
    gpsLost: _gpsLostAlarmActive,  // Rev352: bandera de alarma GPS para el frontend
    gpsLostAlarmEnabled: anchorWatch.gpsLostAlarmEnabled !== false,  // Rev354: estado del toggle (default true)
    tideResume,
    bkeelResume,
    groundingAlarm: groundingStatus,
    groundingStatus,
    cog,
    heading: hdg ?? cog,
    designLength: stDLen,
    designBeam: dBeam ?? 4,
    fromBow: fromBow ?? (dLen ? dLen / 2 : 6),
    chainRecommended: lastAnchorCalc?.chainL ?? null,
    chainDeployed: anchorWatch.chainDeployed,
    // Rev733: cadena efectiva resuelta por prioridad + fuente + temp agua.
    chainDeployedEffective: anchorWatch.chainDeployedExternalM ?? anchorWatch.chainDeployedEstimatedM ?? anchorWatch.chainDeployedManualM ?? anchorWatch.chainDeployed ?? null,
    chainDeployedSource: anchorWatch.chainDeployedSource ?? null,
    waterTemperatureK: (() => {
      try {
        const v = app.getSelfPath("environment.water.temperature");
        const raw = typeof v === "object" ? (v as any).value : v;
        return (typeof raw === "number" && Number.isFinite(raw)) ? raw : null;
      } catch { return null; }
    })(),
    swingRadiusOverride: anchorWatch.swingRadiusOverride,
    anchorHistory: anchorWatch.anchorHistory?.slice(0, 20) ?? [],
    tideEvents,
    aisAlarmEnabled: anchorWatch.aisAlarmEnabled,
    garreoAlarmEnabled: anchorWatch.garreoAlarmEnabled,
    predictiveRingEnabled: anchorWatch.predictiveRingEnabled,
    lookaheadHours: anchorWatch.lookaheadHours,
    // Rev191 (B-01): backend-authoritative audio mute. Visors that find this
    // false on poll/SSE silence themselves immediately. Visors do NOT
    // auto-unmute on true — each browser tab needs its own gesture.
    audioEnabled: anchorWatch.audioEnabled !== false,
    // Rev206 (B-02): timestamp ms hasta el que AIS está snoozeado en backend.
    // Cero si no hay snooze activo. Los visores sincronizan su countdown
    // desde aquí para mostrar el mismo tiempo restante en todos los devices.
    aisSilencedUntil: _isAisSilenced() ? _aisSilencedUntil : 0,
    // Rev485: expose groundingSilencedUntil para que el visor sincronice el
    // countdown del boton snooze cuando se silencia grounding (no solo AIS).
    groundingSilencedUntil: _isGroundingSilenced() ? _groundingSilencedUntil : 0,
    // Rev233: nombre de la estación de mareas activa (manual o auto) para
    // que el panel meteo pueda mostrarlo SIN hacer fetch adicional. Viaja
    // junto al state SSE cada 3s, así está disponible al instante.
    tideStationName: (lastForecast && lastForecast.station && lastForecast.station.name)
      ? String(lastForecast.station.name) : "",
    predictiveSwing: _lastPredictiveSwing,
    /* Rev578 (feedback Carlos): difundir estado del toggle por SSE para que
       cuando se active/desactive desde un dispositivo, los otros visores
       vean el cambio en tiempo real sin esperar al refresh manual. */
    securityLayerEnabled: getSecurityLayerEnabled(),
    /* Rev567/568 (feedback Carlos): bloque gps con HDOP + nº satélites +
       fixQuality string (Fix / DFix / No fix) para el widget bottom-bar
       "GPS". Frontend muestra precisión en metros (HDOP × σUERE 5m) + Fix
       label, color por fiabilidad. Si los paths SK no existen, null. */
    gps: (function(){
      const readN = (p: string): number | null => {
        try {
          const v = app.getSelfPath(p) as any;
          if (v == null) return null;
          if (typeof v === "object") {
            const x = v.value ?? v;
            return typeof x === "number" && isFinite(x) ? x : null;
          }
          return typeof v === "number" && isFinite(v) ? v : null;
        } catch { return null; }
      };
      const readS = (p: string): string | null => {
        try {
          const v = app.getSelfPath(p) as any;
          if (v == null) return null;
          if (typeof v === "object") {
            const x = v.value ?? v;
            return typeof x === "string" && x ? x : null;
          }
          return typeof v === "string" && v ? v : null;
        } catch { return null; }
      };
      return {
        hdop:        readN("navigation.gnss.horizontalDilution"),
        satellites:  readN("navigation.gnss.satellites"),
        /* SK estándar `navigation.gnss.methodQuality` devuelve string como
           "GNSS Fix", "DGNSS fix", "No GPS", "Estimated". Si no existe,
           probamos fixQuality numérico (0=no, 1=GPS, 2=DGPS, 4=RTK, 5=Float
           RTK, 6=DR). El frontend normaliza a Fix/DFix/No fix. */
        fixMethod:   readS("navigation.gnss.methodQuality"),
        fixQuality:  readN("navigation.gnss.fixQuality"),
        fixType:     readN("navigation.gnss.type") ?? readN("navigation.gnss.fixType"),
      };
    })(),
    // Authoritative ACK list — frontends sync from this so multiple browser
    // windows / devices stay coherent. localStorage is just a transient cache.
    aisAckedMMSIs: anchorWatch.aisAckedMMSIs ?? [],
    aisFavoriteMMSIs: anchorWatch.aisFavoriteMMSIs ?? [],  // Rev397
    // Bug 1 + 10 (Deploy 2): track points sourced from backend so all devices
    // see the same boat history. ~90KB max at 3000 points; broadcast each SSE
    // tick (~3s) — pi/networks handle it fine, optimise later if needed.
    trackPoints,
    // Bug 13 (Deploy 2): live approach data — depth + recommended chain + risk
    // when SOG < 2.5 kt. Frontend shows a header bar with this info during the
    // aproche al fondeo (boat creeping in to drop anchor).
    approach: _lastApproach,
    // Deploy 3a: grounding alarm active flag — frontend uses to trigger audio.
    // True when alarm is enabled in config AND grounding risk is real.
    // Rev484 hotfix-1: respeta _isGroundingSilenced() para que el snooze del
    // usuario suprima la sirena del visor (el evaluator sigue calculando risk
    // pero el frontend deja de pitar 5 min). Sin esto, la sirena vuelve cada
    // 60s tras expirar el grace mute aunque el usuario haya pulsado snooze.
    groundingActive: !!(_currentAlarmaEnabled && _currentGroundingRisk?.risk && !_isGroundingSilenced()),
    // Rev471: snapshot del riesgo de varada para que el bottom-bar pueda
    // mostrar deficit en cm + hora del evento critico (mas util que la sonda
    // actual cuando hay riesgo).
    groundingDetail: _currentGroundingRisk ? {
      risk: !!_currentGroundingRisk.risk,
      physicalRisk: !!(_currentGroundingRisk as any).physicalRisk,
      expectedMinDepthM: (_currentGroundingRisk as any).expectedMinDepth ?? null,
      // Rev488 (feedback Vicente): "Bajará máximo X cm" — la magnitud que el
      // navegante usa para decidir si fondea con margen suficiente. El evaluator
      // ya lo calcula como remainingDrop = tideNow - nextLowHeight. Lo exponemos
      // siempre (no solo cuando hay riesgo) para que el bottom-bar muestre el
      // sub-label permanente.
      remainingDropM: (_currentGroundingRisk as any).remainingDrop ?? null,
      depthNowM: (_currentGroundingRisk as any).depthNow ?? null,
      effectiveDraftM: (_currentGroundingRisk as any).effectiveDraft ?? null,
      safetyMarginM: (_currentGroundingRisk as any).safetyMargin ?? null,
      nextLowTimeIso: (_currentGroundingRisk as any).nextLowTime ?? null,
      timeUntilMin: (_currentGroundingRisk as any).timeUntil ?? null,
      operationalMode: (_currentGroundingRisk as any).operationalMode ?? null, // Rev475 paso 5 (C-21)
      safetyLatchActive: !!_safetyLatch.active,                                   // Rev475 paso 8 (C-02)
      safetyLatchReason: _safetyLatch.reasonCode,
      safetyLatchActivatedAtIso: _safetyLatch.activatedAtIso,
    } : null,
    // Rev477 (C-03 + C-04 + C-07 + C-08 + C-11): FSM Physics/Config/Notification
    // como contrato V2 inequívoco. Coexiste con groundingDetail (legacy) para
    // backward compat C-22. Rev479 frontend migrará a consumir 'grounding'.
    grounding: _buildGroundingFSM(),
    // Rev458: sunrise / sunset y prevision meteo +6h calculados en backend
    // para que TODOS los devices reciban lo mismo al instante (R6/Q-N SoT).
    sun: ((): { sunriseIso: string; sunsetIso: string } | null => {
      if (lat == null || lng == null) return null;
      const t = _solarTimesAt(new Date(), lat, lng);
      if (!t) return null;
      return { sunriseIso: t.sunrise.toISOString(), sunsetIso: t.sunset.toISOString() };
    })(),
    wx6h: ((): { now: Wx6hPoint | null; plus6: Wx6hPoint | null; ts: number } | null => {
      if (lat == null || lng == null) return null;
      // Lanza fetch en background si cache stale (>30 min) o posicion movida >5km.
      const stale = (Date.now() - _wx6hCache.ts) > 30 * 60 * 1000;
      const moved = _wx6hCache.lat == null || _wx6hCache.lng == null ||
        Math.abs(_wx6hCache.lat - lat) > 0.05 || Math.abs(_wx6hCache.lng - lng) > 0.05;
      if (stale || moved) _fetchWx6h(lat, lng); // fire-and-forget
      if (!_wx6hCache.plus6) return null;
      return { now: _wx6hCache.now, plus6: _wx6hCache.plus6, ts: _wx6hCache.ts };
    })(),
    // Rev467: snapshot del motor wave nav para que mobile.html lo pinte en
    // el bottom-bar sin hacer un fetch separado a /api/wave/nav.
    wave: _lastWaveNav ? {
      status: _lastWaveNav.status,
      motionBand: _lastWaveNav.motionBand,
      motionRmsDeg: _lastWaveNav.motionRmsDeg,
      periodEncountered: _lastWaveNav.periodEncountered,
      periodTrue: _lastWaveNav.periodTrue,
      directionTrue: _lastWaveNav.directionTrue,
      relativeAxisDeg: _lastWaveNav.relativeAxisDeg,
      relativeAxisAmbiguous: _lastWaveNav.relativeAxisAmbiguous,
      confidence: _lastWaveNav.confidence,
      rejectionReason: _lastWaveNav.rejectionReason,
      // Rev654 (feedback Carlos): exponer duración actual del buffer para que
      // el widget muestre "IMU… Xs/Ys" durante el warmup — así el usuario
      // sabe que está calentando, no colgado.
      bufferDurSec: (_lastWaveNav as any).diagnostics?.bufferDurSec ?? null,
      bufferGateSec: _WAVE_NAV_GATE_MIN_BUF_MS / 1000,
    } : null,
    // Rev644: flag para que el visor pinte banner rojo si el bug crítico
    // del plugin @signalk/set-system-time está activo — corrompe IMU cada 60s.
    setSystemTimePluginActive: _setSystemTimePluginActive,
    // Rev655 (Sprint I-1): estado del fetch de marea para el visor.
    tideFetch: {
      status: _tideFetchState.status,
      attempts: _tideFetchState.attempts,
      source: _tideFetchState.source,
      maxAttempts: _tideRetryDelays.length,
    },
    // Rev657 (Sprint J-1): flag rápido para que el visor decida si abrir el
    // wizard fullscreen o no. El estado completo se pide vía /api/wizard/state
    // cuando el frontend lo necesita.
    wizardCompleted: _wizardCompletedCache,
    // Rev478 (C-17): schemaVersion=2 introduce campo `grounding` (FSM) y
    // `gpsAgeMs`. Frontend cacheado con expected=1 debe forzar reload.
    schemaVersion: SSE_SCHEMA_VERSION,
    serverInstanceId: SERVER_INSTANCE_ID,
    serverTimeMs: Date.now(),
    generatedAt: new Date().toISOString(),
  };
  // Rev478 (C-29): deep clone defensivo. Aunque JSON.stringify ya aísla en
  // Node single-threaded, devolver una copia profunda asegura que cualquier
  // consumer que retenga el snapshot (frontend cache, tests, futuras refactor)
  // no pueda mutar accidentalmente estado interno como anchorWatch.anchorHistory
  // o _currentGroundingRisk. structuredClone (node ≥17) es ~3× más rápido que
  // JSON.parse(JSON.stringify); fallback al método clásico si no disponible.
  try {
    return (typeof structuredClone === "function")
      ? structuredClone(rawState)
      : JSON.parse(JSON.stringify(rawState));
  } catch {
    // Si el clone falla (e.g. tipo no serializable colado), devuelve la referencia.
    // Mejor un payload sin defensa que un crash de SSE.
    return rawState;
  }
}

// Rev901 (auditoría D09): write() devuelve false cuando el cliente no lee,
// y se ignoraba. Un móvil que se queda sin cobertura sin cerrar el socket
// acumulaba en memoria un estado cada 10 s (y en cada evento). Por encima
// de este pendiente se corta; el visor se reconecta solo al volver.
const SSE_MAX_PENDING_BYTES = 2 * 1024 * 1024;
const SSE_MAX_CLIENTS = 30;
function _sseDrop(client: any, why: string) {
  sseClients.delete(client);
  try { client.destroy?.(); } catch { /* already closed */ }
  app.debug(`[SSE] client dropped (${why}); ${sseClients.size} left`);
}

/** Broadcast state to all SSE clients — fully crash-proof */
function broadcastSSE(eventName?: string) {
  if (sseClients.size === 0) return;
  let payload: string;
  try {
    const state = getAnchorWatchState();
    payload = `event: ${eventName || "state"}\ndata: ${JSON.stringify(state)}\n\n`;
  } catch (e) {
    app.debug(`[SSE] broadcastSSE state error: ${e}`);
    return; // Don't crash if state building fails
  }
  // Copy set to avoid modification during iteration
  const clients = Array.from(sseClients);
  for (const client of clients) {
    try {
      if ((client.writableLength ?? 0) > SSE_MAX_PENDING_BYTES) { _sseDrop(client, "not reading"); continue; }
      client.write(payload);
    } catch { sseClients.delete(client); }
  }
}

// SSE endpoint — clients connect here for real-time updates
expressApp.get("/signalk-mareas-ihm/api/sse", (req: any, res: any) => {
  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    // Prevent unhandled socket errors from crashing the server
    res.on("error", () => { sseClients.delete(res); });
    req.on("error", () => { sseClients.delete(res); });
    // Send initial state immediately
    try {
      const state = getAnchorWatchState();
      res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
      res.write(`event: connected\ndata: {"clients":${sseClients.size + 1}}\n\n`);
    } catch { /* initial write failed — client probably disconnected */ }
    // Rev901 (D09): tope de conexiones; sobra la más antigua (la que más
    // probablemente sea un móvil que se fue sin cerrar).
    while (sseClients.size >= SSE_MAX_CLIENTS) {
      const oldest = sseClients.values().next().value;
      _sseDrop(oldest, "too many clients");
    }
    sseClients.add(res);
    app.debug(`[SSE] Client connected (${sseClients.size} total)`);
    req.on("close", () => { sseClients.delete(res); });
  } catch (e) {
    app.debug(`[SSE] Connection setup error: ${e}`);
    try { res.end(); } catch { /* already closed */ }
  }
});

// Periodic SSE broadcast.
// Rev331 (perf + bugfix): cambiado de 3s ciego a "heartbeat de 10s + broadcast
// por cambio" (eventos específicos cubren mutaciones de state inmediatas).
//   - El broadcastSSE por evento (track, swing, calc, drop, lift, move,
//     alarm-extra, chain, ais-*, predictive-ring, audio, silence, shelter)
//     cubre TODOS los cambios reales con latencia <100ms cross-device.
//   - El tick lento de 10s sirve como heartbeat keep-alive y safety net.
//     Antes era 3s (ruido), Rev331a probé 15s pero combinado con el bug de
//     listeners frontend incompletos daba 30s de lag perceptible. 10s es el
//     compromiso correcto: detectable por usuario solo si algún evento
//     específico se perdió por la razón que sea.
if (sseBroadcastTimer) clearInterval(sseBroadcastTimer);
sseBroadcastTimer = setInterval(() => { try { broadcastSSE(); } catch { /* never crash from timer */ } }, 10000);

// Anchor watch state (REST fallback — kept for compatibility)
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/state", (_req: any, res: any) => {
  res.json(getAnchorWatchState());
});

// Rev58 (Deploy 4a): Weather snapshot for visor consumption.
// Returns the cached forecast + last advisory + freshness. Visor renders the
// small weather panel from this. Always responds 200 even if no data yet
// (object has explicit nulls so the front-end can show "—").
expressApp.get("/signalk-mareas-ihm/api/weather", (_req: any, res: any) => {
  res.json({
    forecast: _lastWeather,
    advisory: _lastAdvisory,
    fetchedAt: _lastWeather?.fetchedAt ?? null,
    ageSec: _lastWeatherFetchMs ? Math.floor((Date.now() - _lastWeatherFetchMs) / 1000) : null,
    thresholds: _weatherThresholds,
    attribution: _lastWeather?.attribution ?? "Weather © Open-Meteo (CC-BY 4.0)",
  });
});

// Rev105: viento real-time del barco vía SK paths.
//   - environment.wind.angleApparent (rad, +stbd / -port desde proa)
//   - environment.wind.speedApparent (m/s)
//   - navigation.headingMagnetic (rad)
// Devuelve dirección FROM en grados compass y velocidad en kt. Si falta
// cualquier path o el dato más viejo supera el TTL → null (frontend cae a
// Open-Meteo). TTL 30 s — los sensores fiables refrescan cada 1-2 s.
const _BOAT_WIND_TTL_MS = 30_000;
// Rev475 paso 4 (C-09): warning log si llega valor sin timestamp en path
// crítico. El audit C-28 confirmó que ningún path crítico actual devuelve
// número plano, así que esto es defensivo: si en el futuro cambia, lo vemos.
const _PATHS_CRITICAL_TIMESTAMP = new Set<string>([
  "navigation.position",
  "navigation.speedOverGround",
  "navigation.headingTrue",
  "navigation.headingMagnetic",
  "environment.depth.belowKeel",
  "environment.depth.belowSurface",
  "environment.depth.belowTransducer",
]);
const _skValNoTimestampWarnedFor = new Set<string>();
function _skVal(p: string): { v: number | null; ts: number } {
  try {
    const raw: any = app.getSelfPath(p);
    let v: number | null = null;
    let ts = 0;
    if (raw != null) {
      if (typeof raw === "object") {
        v = typeof raw.value === "number" ? raw.value : null;
        // Rev141: raw.timestamp puede venir como string ISO o como Date object
        // según versión de Signal K. Antes solo aceptábamos string → para
        // datos publicados por plugins que pasan Date al delta, ts=0 y la
        // detección de staleness aguas abajo no disparaba (bug Rev87 sonda).
        const rawTs = raw.timestamp;
        if (typeof rawTs === "string") {
          const t = Date.parse(rawTs);
          if (!isNaN(t)) ts = t;
        } else if (rawTs instanceof Date) {
          ts = rawTs.getTime();
        } else if (typeof rawTs === "number" && isFinite(rawTs)) {
          ts = rawTs;
        }
      } else if (typeof raw === "number") {
        v = raw;
        // C-09 defensivo: número plano sin timestamp en path crítico → warn una vez.
        if (_PATHS_CRITICAL_TIMESTAMP.has(p) && !_skValNoTimestampWarnedFor.has(p)) {
          _skValNoTimestampWarnedFor.add(p);
          app.debug(`[IHM-C09] Path crítico ${p} devolvió número plano (sin timestamp). Staleness no detectable. Considerar migrar a streambundle delta listener.`);
        }
      }
    }
    return { v, ts };
  } catch {
    return { v: null, ts: 0 };
  }
}

// Rev475 paso 4 (C-09): variante STRICT que rechaza ts<=0 (no-timestamp).
// Disponible para Rev476 cuando refactoricemos los call sites críticos.
function _skValStrict(p: string, maxAgeMs: number = 30_000): { v: number | null; ts: number; quality: "fresh" | "stale" | "no-timestamp" | "missing" } {
  const { v, ts } = _skVal(p);
  if (v == null) return { v: null, ts: 0, quality: "missing" };
  if (ts <= 0) return { v: null, ts: 0, quality: "no-timestamp" };
  if (Date.now() - ts > maxAgeMs) return { v: null, ts, quality: "stale" };
  return { v, ts, quality: "fresh" };
}

// === Rev141: lector de sonda VALIDADO ===
// Bug histórico (reportado Rev87): cuando la sonda se congela, SK sigue
// devolviendo el último `.value` con timestamp viejo. Los callers que solo
// leían `.value` (computePredictiveSwing, _computeApproachData, /api/anchor/calc,
// /api/chain) mostraban ese valor como si fuera live → visor en rojo con
// "SONDA CONGELADA" pero al mismo tiempo cifra de sonda visible e incoherente.
//
// Este helper centraliza la lectura aplicando DOS chequeos antes de exponer:
//   1) Staleness por timestamp (TTL_DEPTH_FRESH_MS). Sonda real reporta cada
//      1-2 s, 10 s sin update = problema.
//   2) Reliability (frozen ±2cm en 60s, spike >3x ratio, absurd >300m) vía
//      isDepthReliable() ya existente. Comparte depthHistory con el grounding
//      evaluator — la historia es robusta a oversampling.
// Devuelve vBS (belowSurface = con draft añadido si hace falta) y vRaw (valor
// crudo del path usado, sin draft, para `/api/anchor/calc` que lo necesita así).
const TTL_DEPTH_FRESH_MS = 5_000;
interface ValidatedDepth {
  vBS: number | null;
  vRaw: number | null;
  pathUsed: string;
  reason: "ok" | "stale" | "frozen" | "spike" | "null" | "zero" | "absurd" | "none" | "missing-calibration" | "conflict";
}

// Rev476 C-05 + C-06: lee offsets de calibración del transductor.
// Antes el código sumaba `draft` a belowTransducer ciegamente — solo correcto
// si el transductor está EN EL RAS de la quilla (poco común). En realidad:
//   belowSurface = belowTransducer + surfaceToTransducer
//   surfaceToTransducer = draft - transducerToKeel (si transductor está sobre la quilla)
// Si SK no publica ninguno, devolvemos null/null y el caller marca
// "missing-calibration" en lugar de calcular con offset asumido (cero).
type DepthOffsets = {
  transducerToKeelM: number | null;
  surfaceToTransducerM: number | null;
};
function _resolveDepthOffsets(): DepthOffsets {
  let t2k: number | null = null;
  let s2t: number | null = null;
  for (const p of ["design.transducerToKeel", "environment.depth.transducerToKeel"]) {
    try {
      const raw: any = app.getSelfPath(p);
      const v = raw && typeof raw === "object" ? raw.value : raw;
      if (typeof v === "number" && isFinite(v) && v >= 0 && t2k === null) t2k = v;
    } catch { /* ignore */ }
  }
  for (const p of ["environment.depth.surfaceToTransducer", "design.surfaceToTransducer"]) {
    try {
      const raw: any = app.getSelfPath(p);
      const v = raw && typeof raw === "object" ? raw.value : raw;
      if (typeof v === "number" && isFinite(v) && v >= 0 && s2t === null) s2t = v;
    } catch { /* ignore */ }
  }
  return { transducerToKeelM: t2k, surfaceToTransducerM: s2t };
}

// Rev476 C-19: tolerance for conflict detection between simultaneous sources.
const DEPTH_CONFLICT_TOLERANCE_M = 0.5;

function _readDepthValidated(draft: number): ValidatedDepth {
  // Rev476: si llaman desde scope distinto al de definición, usar la ref top-level.
  // (Aquí estamos dentro de la definición, así que ejecutamos el cuerpo real).
  const now = Date.now();
  // Rev476 C-05 + C-06 + C-19 + C-20:
  // - Conversión correcta de belowTransducer con offsets reales (no asumir 0).
  // - Si missing calibration y NO hay otra fuente → reason "missing-calibration".
  // - Si dos fuentes frescas en frames distintos difieren > tolerance → "conflict".
  // - Si primaria stale y alternativa fresca → preferir fresca (C-20).
  const offsets = _resolveDepthOffsets();
  // Convertir belowTransducer a belowSurface según offsets disponibles.
  // Devuelve null si no se puede convertir con calibración explícita.
  const convertTransducer = (vRaw: number): number | null => {
    if (offsets.surfaceToTransducerM != null) {
      return vRaw + offsets.surfaceToTransducerM;
    }
    if (offsets.transducerToKeelM != null) {
      return vRaw + (draft - offsets.transducerToKeelM);
    }
    return null; // missing-calibration
  };
  // Orden: prioridad belowSurface > belowKeel > belowTransducer.
  // Cada item: path, función de conversión a belowSurface.
  const sources: Array<{ p: string; conv: (v: number) => number | null }> = [
    { p: "environment.depth.belowSurface", conv: (v) => v },
    { p: "environment.depth.belowKeel", conv: (v) => v + draft },
    { p: "environment.depth.belowTransducer", conv: convertTransducer },
  ];
  let firstStalePath = "";
  let primaryStale = false;
  let pickedSrc: { p: string; vRaw: number; vBS: number } | null = null;
  for (const { p, conv } of sources) {
    const s = _skVal(p);
    if (s.v === null || s.v <= 0) continue;
    if (s.ts > 0 && now - s.ts > TTL_DEPTH_FRESH_MS) {
      if (!firstStalePath) { firstStalePath = p; primaryStale = (pickedSrc == null); }
      continue;
    }
    const vBS = conv(s.v);
    if (vBS == null) {
      // belowTransducer sin calibración disponible. NO usar fallback ciego.
      if (!firstStalePath) firstStalePath = p;
      continue;
    }
    if (pickedSrc == null) {
      pickedSrc = { p, vRaw: s.v, vBS };
    } else {
      // C-19: dos fuentes frescas. Chequear coherencia.
      if (Math.abs(pickedSrc.vBS - vBS) > DEPTH_CONFLICT_TOLERANCE_M) {
        return { vBS: null, vRaw: pickedSrc.vRaw, pathUsed: `${pickedSrc.p}↔${p}`, reason: "conflict" };
      }
      // Coherentes — mantenemos el primero (mayor prioridad).
    }
  }
  if (pickedSrc) {
    const q = isDepthReliable(pickedSrc.vBS, pickedSrc.p);
    if (!q.reliable) {
      return { vBS: null, vRaw: pickedSrc.vRaw, pathUsed: pickedSrc.p, reason: q.reason as ValidatedDepth["reason"] };
    }
    return { vBS: pickedSrc.vBS, vRaw: pickedSrc.vRaw, pathUsed: pickedSrc.p, reason: "ok" };
  }
  // Sin fuente válida. Distinguir stale (datos viejos) vs missing-calibration vs nada.
  if (firstStalePath === "environment.depth.belowTransducer" && offsets.transducerToKeelM == null && offsets.surfaceToTransducerM == null) {
    return { vBS: null, vRaw: null, pathUsed: firstStalePath, reason: "missing-calibration" };
  }
  if (firstStalePath) return { vBS: null, vRaw: null, pathUsed: firstStalePath, reason: "stale" };
  return { vBS: null, vRaw: null, pathUsed: "none", reason: "none" };
}
// Rev476: asignar refs top-level para que otras funciones en otro scope (e.g.
// evaluateAndPublishGroundingRisk) puedan llamar este helper sin scope issues.
_readDepthValidatedRef = _readDepthValidated;
_resolveDepthOffsetsRef = _resolveDepthOffsets;
function _getBoatWind(): {
  dirFromDeg: number;
  speedKt: number;
  ageMs: number;
  headingMagDeg: number;
  apparentAngleDeg: number;
  apparentSpeedKt: number;
} | null {
  const ang = _skVal("environment.wind.angleApparent");
  const spd = _skVal("environment.wind.speedApparent");
  const hdg = _skVal("navigation.headingMagnetic");
  if (ang.v == null || spd.v == null || hdg.v == null) return null;
  const now = Date.now();
  const oldest = Math.min(ang.ts || now, spd.ts || now, hdg.ts || now);
  const ageMs = now - oldest;
  if (oldest > 0 && ageMs > _BOAT_WIND_TTL_MS) return null;
  // Absolute FROM compass (magnetic frame) = (heading + apparentAngle) mod 2π.
  // Cuando el barco está fondeado, apparent ≈ true → ground wind aceptable.
  // En navegación habrá desfase por la velocidad del barco — el usuario lo sabe.
  const sumRad = (hdg.v + ang.v + 4 * Math.PI) % (2 * Math.PI);
  const apparentAngleDeg = (ang.v * 180 / Math.PI + 540) % 360 - 180; // [-180, +180]
  return {
    dirFromDeg: sumRad * 180 / Math.PI,
    speedKt: spd.v * 1.94384,
    ageMs,
    headingMagDeg: ((hdg.v * 180 / Math.PI) + 360) % 360,
    apparentAngleDeg,
    apparentSpeedKt: spd.v * 1.94384,
  };
}

// Rev140: buffer rolling 10 min de speedApparent para calcular racha cuando
// SK no publica environment.wind.gust. Estándar meteorológico: gust = pico
// del viento sostenido en últimos 10 min. Muestreo a 1 Hz desde el polling
// del bridge (suficiente para detectar rachas reales en un fondeo).
/* Rev567 (feedback Carlos: "racha de los últimos 23 minutos"): ventana
   ampliada de 10 → 23 min para que la celda de bottom-bar Viento muestre
   pico relevante de la última media hora aprox. (estándar meteorológico
   suele ser 10 min, pero Carlos quiere ventana más amplia para fondeo). */
const _GUST_WINDOW_MS = 23 * 60 * 1000;
const _gustBuffer: { ts: number; kt: number }[] = [];
function _gustSample() {
  const w = _getBoatWind();
  if (!w) return;
  const now = Date.now();
  _gustBuffer.push({ ts: now, kt: w.speedKt });
  // Limpia muestras fuera de la ventana de 10 min.
  while (_gustBuffer.length > 0 && now - _gustBuffer[0].ts > _GUST_WINDOW_MS) {
    _gustBuffer.shift();
  }
  _capArr(_gustBuffer, 6000);   // Rev890
}
function _getGustKt(): number | null {
  if (_gustBuffer.length === 0) return null;
  let max = -Infinity;
  for (const s of _gustBuffer) if (s.kt > max) max = s.kt;
  return isFinite(max) ? max : null;
}
// Rev146 (audit fix): guardar ref para limpiar en stop().
// Rev331 (perf): 1Hz → 5Hz (5000ms) por defecto. 1 Hz era overkill para una
// ventana de 10 min — bastan 12 muestras/min para detectar picos sostenidos
// de racha. Solo subimos a 1 Hz si el barco está fondeado (necesario para
// reaccionar rápido al cambio del viento que dispara alarma weather).
if (_gustSampleTimer) clearInterval(_gustSampleTimer);
const GUST_INTERVAL_ANCHORED_MS = 1000;
const GUST_INTERVAL_UNANCHORED_MS = 5000;
function _restartGustTimer() {
  if (_gustSampleTimer) clearInterval(_gustSampleTimer);
  const intervalMs = anchorWatch.anchored ? GUST_INTERVAL_ANCHORED_MS : GUST_INTERVAL_UNANCHORED_MS;
  _gustSampleTimer = setInterval(_gustSample, intervalMs);
  app.debug(`[IHM-PERF] gust sample interval set to ${intervalMs}ms (anchored=${anchorWatch.anchored})`);
}
_restartGustTimer();

// === Rev113: Wave detection desde attitude del barco (Fase 1) ===
// Buffer rodante de muestras pitch/roll/heading. Extracción de:
//   - Dirección dominante de oscilación (compass FROM, como LÍNEA — modulo
//     180°, porque sin análisis de fase no se puede distinguir port/stb
//     ni bow/stern de qué lado viene exactamente la ola)
//   - Período por zero-crossings del eje dominante
//   - Intensidad cualitativa por RMS angular
// SIN altura — eso es Fase 2 (integración doble de navigation.acceleration).
type WaveSample = { ts: number; pitchDeg: number; rollDeg: number; headingDeg: number };
const _waveBuffer: WaveSample[] = [];
// Rev465: buffer 180s (era 90s). Antes el _waveBuffer guardaba justo 90s y
// el gate "buffer >= 90s" oscilaba entre PASS y FAIL: la muestra mas vieja
// expiraba justo cuando rozaba el threshold → flicker active/buffer_warming.
// Ahora margen amplio: buffer 180s, gate exige 90s. Sin oscilacion.
const _WAVE_BUFFER_DUR_MS = 180_000;
const _WAVE_NAV_GATE_MIN_BUF_MS = 90_000;
const _WAVE_MIN_SAMPLES = 30;
// Rev331 (item 18b): offset de calibración IMU. Sumado al ángulo de las
// olas medidas por IMU. Útil cuando el chip está montado rotado respecto
// al eje longitudinal del barco (e.g. 40-50° clockwise observados por el
// usuario en pruebas reales). Se actualiza desde plugin.start() leyendo
// props.waveDirectionOffsetDeg. Default 0 (chip alineado proa-popa).
const _waveDirectionOffsetDeg: number = 0;
const _WAVE_SAMPLE_INTERVAL_MS = 200;     // 5 Hz
let _waveSampleTimer: NodeJS.Timeout | null = null;

function _waveStartSampling() {
  if (_waveSampleTimer) return;
  _waveSampleTimer = setInterval(() => {
    // Rev115: lee navigation.attitude como objeto composite (no leaves).
    const att = _readAttitudeFromSK();
    let yawRad = att.yawRad;
    // Si no hay yaw en attitude, fallback a navigation.headingMagnetic.
    if (yawRad == null) {
      yawRad = _skVal("navigation.headingMagnetic").v;
    }
    if (att.pitchRad == null || att.rollRad == null) return;
    const now = Date.now();
    const pitchDeg = att.pitchRad * 180 / Math.PI;
    const rollDeg = att.rollRad * 180 / Math.PI;
    const headingDeg = ((yawRad ?? 0) * 180 / Math.PI + 360) % 360;
    // Rev645 (mitigación bug @signalk/set-system-time — ver memoria):
    // el sampler corre a intervalos regulares de 200 ms via setInterval; si
    // el `now` (reloj de pared) da un salto > 500 ms respecto al último
    // sample, es casi seguro un ajuste de reloj (NTP + set-system-time)
    // que corrompe el `dt`. Descartar ese sample para no meter un ángulo
    // integrado sobre un intervalo falso. Es defensa; la solución real
    // es desactivar el plugin que ajusta el reloj (advertimos por banner).
    if (_waveBuffer.length > 0) {
      const dt = now - _waveBuffer[_waveBuffer.length - 1].ts;
      if (dt > 500 || dt < 0) {
        app.debug(`[IHM-WAVE] descartando sample con salto de reloj dt=${dt}ms (probable ajuste NTP / set-system-time)`);
        return;
      }
    }
    _waveBuffer.push({ ts: now, pitchDeg, rollDeg, headingDeg });
    while (_waveBuffer.length > 0 && now - _waveBuffer[0].ts > _WAVE_BUFFER_DUR_MS) {
      _waveBuffer.shift();
    }
    _capArr(_waveBuffer, 6000);   // Rev890
    // Rev640 (feedback Carlos + bug Pablo Rev636 "IMU Audit 0 samples"): con
    // Pypilot en modo "solo IMU" (OpenPlotter) el socket TCP 23322 no se
    // expone, y los buffers de audit sólo se alimentaban desde ese socket
    // (vía _pypilotHandleNameValue). Fallback automático: alimentamos también
    // el audit ATT desde SK deltas — así el IMU Audit refleja la actividad
    // real del sensor sea cual sea la vía de llegada.
    _recordImuAtt(pitchDeg, rollDeg, headingDeg);
    // Accel via SK (navigation.acceleration composite si lo publica algún
    // provider). Muchos usuarios no tienen accel expuesto por SK; en ese
    // caso _imuAuditAcc quedará vacío y los checks fallarán, que es la
    // información correcta ("sin datos de aceleración accesibles vía SK").
    const acc = app.getSelfPath("navigation.acceleration");
    const accVal = (acc && typeof acc === "object")
      ? ((acc as any).value ?? acc)
      : null;
    if (accVal && typeof accVal === "object") {
      const ax = Number((accVal as any).x);
      const ay = Number((accVal as any).y);
      const az = Number((accVal as any).z);
      if (isFinite(ax) && isFinite(ay) && isFinite(az)) {
        _recordImuAcc(ax, ay, az);
      }
    }
  }, _WAVE_SAMPLE_INTERVAL_MS);
  app.debug("[IHM-WAVE] sampling iniciado @5Hz sobre navigation.attitude composite (+ audit fallback SK)");
}
function _waveStopSampling() {
  if (_waveSampleTimer) { clearInterval(_waveSampleTimer); _waveSampleTimer = null; }
  _waveBuffer.length = 0;
}

function _waveIntensityBand(rmsDeg: number): string {
  if (rmsDeg < 0.5) return "calma";
  if (rmsDeg < 1.5) return "rizada";
  if (rmsDeg < 3.0) return "moderada";
  if (rmsDeg < 6.0) return "agitada";
  return "fuerte";
}

function _waveStats() {
  const n = _waveBuffer.length;
  if (n < _WAVE_MIN_SAMPLES) return null;
  let sumP = 0, sumR = 0, sumH = 0;
  for (const s of _waveBuffer) { sumP += s.pitchDeg; sumR += s.rollDeg; sumH += s.headingDeg; }
  const meanP = sumP / n;
  const meanR = sumR / n;
  const meanH = sumH / n;
  let sqP = 0, sqR = 0;
  for (const s of _waveBuffer) {
    sqP += (s.pitchDeg - meanP) ** 2;
    sqR += (s.rollDeg - meanR) ** 2;
  }
  const rmsP = Math.sqrt(sqP / n);
  const rmsR = Math.sqrt(sqR / n);
  const rmsCombined = Math.sqrt(rmsP * rmsP + rmsR * rmsR);

  // Axis angle en frame del barco: 0° = head/stern, 90° = abeam.
  const axisRad = Math.atan2(rmsR, rmsP);
  const axisDegBoat = axisRad * 180 / Math.PI;
  let compassDeg = (meanH + axisDegBoat + 360) % 360;
  // Rev331 (item 18): el eje pitch/roll es AMBIGUO 180° (línea, no sentido).
  // El usuario reportó que con viento de proa firme, el plugin anunciaba olas
  // "del resguardo" (popa) en vez de "del viento" (proa). Solución: si hay
  // viento real medible >5 kt (leído del bus SK estándar), elegir entre
  // compassDeg y compassDeg+180 la opción más cercana al "from" del viento.
  // Las olas de viento PROPAGAN downwind → vienen FROM la misma dirección
  // que el viento.
  try {
    const wsRaw = app.getSelfPath("environment.wind.speedTrue.value");
    const wdRaw = app.getSelfPath("environment.wind.directionTrue.value");
    const wsMs = typeof wsRaw === "number" ? wsRaw : null;
    const wdRad = typeof wdRaw === "number" ? wdRaw : null;
    const wKt = wsMs != null ? wsMs * 1.9438 : null;
    const wFromDeg = wdRad != null ? (wdRad * 180 / Math.PI + 360) % 360 : null;
    if (wKt != null && wKt > 5 && wFromDeg != null) {
      const alt = (compassDeg + 180) % 360;
      // Distancia angular mínima (módulo 360, máximo 180):
      const dA = Math.abs(((compassDeg - wFromDeg + 540) % 360) - 180);
      const dB = Math.abs(((alt - wFromDeg + 540) % 360) - 180);
      if (dB < dA) compassDeg = alt;
    }
  } catch { /* sin viento real disponible, dejamos el sesgo del eje */ }
  // Rev331 (item 18b): offset configurable por usuario para compensar
  // calibración IMU/mounting (ej. chip rotado 40-50° respecto al eje
  // longitudinal del barco). Se setea desde el schema del plugin.
  if (Number.isFinite(_waveDirectionOffsetDeg) && _waveDirectionOffsetDeg !== 0) {
    compassDeg = (compassDeg - _waveDirectionOffsetDeg + 360) % 360;
  }

  // Período por zero-crossings del eje dominante (DC removed).
  const useRoll = rmsR > rmsP;
  let crossings = 0;
  let firstCrossTs = 0, lastCrossTs = 0;
  let prevV = useRoll ? (_waveBuffer[0].rollDeg - meanR) : (_waveBuffer[0].pitchDeg - meanP);
  for (let i = 1; i < n; i++) {
    const v = useRoll ? (_waveBuffer[i].rollDeg - meanR) : (_waveBuffer[i].pitchDeg - meanP);
    if ((v > 0 && prevV <= 0) || (v < 0 && prevV >= 0)) {
      crossings++;
      if (firstCrossTs === 0) firstCrossTs = _waveBuffer[i].ts;
      lastCrossTs = _waveBuffer[i].ts;
    }
    prevV = v;
  }
  let periodSec: number | null = null;
  if (crossings >= 4 && lastCrossTs > firstCrossTs) {
    const span = (lastCrossTs - firstCrossTs) / 1000;
    periodSec = span / (crossings / 2);
  }

  return {
    dirFromDeg: compassDeg,
    dirAxisOnly: true,                 // recordatorio: línea (ambigua front/back, port/stb)
    periodSec,
    intensity: _waveIntensityBand(rmsCombined),
    rmsDeg: rmsCombined,
    rmsRollDeg: rmsR,
    rmsPitchDeg: rmsP,
    headingDeg: meanH,
    samples: n,
    bufferDurMs: Date.now() - _waveBuffer[0].ts,
  };
}

// === Rev117: Fase 2 — Altura de ola por doble integración de acceleration ===
// Algoritmo:
//   1. Sample accel.{x,y,z} a 10 Hz desde navigation.acceleration.*.
//   2. EMA low-pass → componente gravedad por eje. Resto → linear accel.
//   3. Detecto automáticamente eje vertical (max |mean|).
//   4. Integro accel → vel → pos con HP filter en cada etapa (evita drift).
//   5. σ(pos vertical, ventana 60 s) → H_s ≈ 4 × σ (significant wave height).
// Limitación: válido solo con BARCO FONDEADO (sin propulsión / sin gobernar).
// Warmup ~30 s para que los EMA estabilicen.
type AccelSample = { ts: number; ax: number; ay: number; az: number };
type PosSample = { ts: number; pos: number };
const _accelBuffer: AccelSample[] = [];
const _posBuffer: PosSample[] = [];
const _ACCEL_BUFFER_DUR_MS = 120_000;
const _POS_BUFFER_DUR_MS = 60_000;
const _ACCEL_SAMPLE_INTERVAL_MS = 100;
const _WAVE_HP_FC = 0.05;                  // High-pass corte 0.05 Hz (período 20 s)
const _WAVE_HEIGHT_WARMUP_MS = 30_000;
const _MEAN_BOOTSTRAP_SAMPLES = 50;        // Primeros 5 s: media simple

let _accelSampleTimer: NodeJS.Timeout | null = null;
let _accelStartMs = 0;
let _accelLastTs = 0;
let _meanInitSamples = 0;
let _meanInitialized = false;
let _meanAx = 0, _meanAy = 0, _meanAz = 0;
let _velX = 0, _velY = 0, _velZ = 0;
let _meanVelX = 0, _meanVelY = 0, _meanVelZ = 0;
let _posX = 0, _posY = 0, _posZ = 0;
let _meanPosX = 0, _meanPosY = 0, _meanPosZ = 0;
let _verticalAxis: "x" | "y" | "z" | null = null;
let _verticalGravity = 0;

// Rev120: la integración se alimenta DIRECTAMENTE desde el bridge pypilot,
// sin round-trip por SK (SK rechaza navigation.acceleration por schema).
// Este es el "feed point": llamado desde _pypilotHandleNameValue cada vez que
// llega imu.accel. Si en el futuro otros publishers tienen accel en SK,
// podríamos añadir un poller que lo lea de _readAccelFromSK y llame a esto.
function _accelInit() {
  _accelStartMs = Date.now();
  // Rev146: arranca el poller SK-agnóstico. Cada 100 ms intenta leer
  // navigation.acceleration de SK; si el bridge pypilot está activo y
  // alimentando, el poller se auto-suprime (_lastAccelFedFromBridgeMs).
  // Así soportamos transparentemente IMU I2C nativo, BNO055, MPU9250, etc.
  // mientras no rompemos el flujo del bridge para los usuarios actuales.
  if (_accelFromSKTimer) clearInterval(_accelFromSKTimer);
  _accelFromSKTimer = setInterval(_accelFromSKTick, _ACCEL_SAMPLE_INTERVAL_MS);
}
function _feedAccelSample(ax: number, ay: number, az: number) {
  const now = Date.now();
  const dt = _accelLastTs ? (now - _accelLastTs) / 1000 : 0;
  _accelLastTs = now;
  if (dt <= 0 || dt > 1) return;
  _accelBuffer.push({ ts: now, ax, ay, az });
  while (_accelBuffer.length > 0 && now - _accelBuffer[0].ts > _ACCEL_BUFFER_DUR_MS) {
    _accelBuffer.shift();
  }
  _capArr(_accelBuffer, 4000);   // Rev890
  // Bootstrap: primeros N samples → media simple (acelera convergencia).
  if (!_meanInitialized) {
    _meanInitSamples++;
    _meanAx = ((_meanInitSamples - 1) * _meanAx + ax) / _meanInitSamples;
    _meanAy = ((_meanInitSamples - 1) * _meanAy + ay) / _meanInitSamples;
    _meanAz = ((_meanInitSamples - 1) * _meanAz + az) / _meanInitSamples;
    if (_meanInitSamples >= _MEAN_BOOTSTRAP_SAMPLES) _meanInitialized = true;
    return;
  }
  // EMA low-pass para gravedad.
  const alpha = Math.min(1, 2 * Math.PI * _WAVE_HP_FC * dt);
  _meanAx = (1 - alpha) * _meanAx + alpha * ax;
  _meanAy = (1 - alpha) * _meanAy + alpha * ay;
  _meanAz = (1 - alpha) * _meanAz + alpha * az;
  const linAx = ax - _meanAx;
  const linAy = ay - _meanAy;
  const linAz = az - _meanAz;
  // Integro a velocidad.
  _velX += linAx * dt;
  _velY += linAy * dt;
  _velZ += linAz * dt;
  // HP en velocidad.
  _meanVelX = (1 - alpha) * _meanVelX + alpha * _velX;
  _meanVelY = (1 - alpha) * _meanVelY + alpha * _velY;
  _meanVelZ = (1 - alpha) * _meanVelZ + alpha * _velZ;
  const hpVelX = _velX - _meanVelX;
  const hpVelY = _velY - _meanVelY;
  const hpVelZ = _velZ - _meanVelZ;
  // Integro a posición.
  _posX += hpVelX * dt;
  _posY += hpVelY * dt;
  _posZ += hpVelZ * dt;
  // HP en posición.
  _meanPosX = (1 - alpha) * _meanPosX + alpha * _posX;
  _meanPosY = (1 - alpha) * _meanPosY + alpha * _posY;
  _meanPosZ = (1 - alpha) * _meanPosZ + alpha * _posZ;
  // Detección eje vertical = max |mean accel|.
  const absMx = Math.abs(_meanAx), absMy = Math.abs(_meanAy), absMz = Math.abs(_meanAz);
  let vPos: number;
  if (absMx >= absMy && absMx >= absMz) { vPos = _posX - _meanPosX; _verticalAxis = "x"; _verticalGravity = _meanAx; }
  else if (absMy >= absMz) { vPos = _posY - _meanPosY; _verticalAxis = "y"; _verticalGravity = _meanAy; }
  else { vPos = _posZ - _meanPosZ; _verticalAxis = "z"; _verticalGravity = _meanAz; }
  _posBuffer.push({ ts: now, pos: vPos });
  while (_posBuffer.length > 0 && now - _posBuffer[0].ts > _POS_BUFFER_DUR_MS) {
    _posBuffer.shift();
  }
  _capArr(_posBuffer, 2000);   // Rev890
}
function _accelStopSampling() {
  if (_accelSampleTimer) { clearInterval(_accelSampleTimer); _accelSampleTimer = null; }
  // Rev146: el poller SK-agnóstico también se para con el resto.
  if (_accelFromSKTimer) { clearInterval(_accelFromSKTimer); _accelFromSKTimer = null; }
  _accelBuffer.length = 0; _posBuffer.length = 0;
  _meanInitialized = false; _meanInitSamples = 0;
  _meanAx = _meanAy = _meanAz = 0;
  _velX = _velY = _velZ = 0;
  _meanVelX = _meanVelY = _meanVelZ = 0;
  _posX = _posY = _posZ = 0;
  _meanPosX = _meanPosY = _meanPosZ = 0;
  _accelLastTs = 0; _accelStartMs = 0;
  _verticalAxis = null; _verticalGravity = 0;
}

function _waveHeightStats() {
  const warmupRemainMs = Math.max(0, _WAVE_HEIGHT_WARMUP_MS - (Date.now() - _accelStartMs));
  if (warmupRemainMs > 0 || _posBuffer.length < 50) {
    return {
      heightSigM: null, heightMaxM: null,
      verticalAxis: _verticalAxis, verticalGravity: _verticalGravity,
      heightSamples: _posBuffer.length, warmupRemainMs,
    };
  }
  let sum = 0;
  for (const s of _posBuffer) sum += s.pos;
  const meanP = sum / _posBuffer.length;
  let sq = 0, maxAbs = 0;
  for (const s of _posBuffer) {
    const d = s.pos - meanP;
    sq += d * d;
    if (Math.abs(d) > maxAbs) maxAbs = Math.abs(d);
  }
  const sigma = Math.sqrt(sq / _posBuffer.length);
  return {
    heightSigM: 4 * sigma,
    heightMaxM: 2 * maxAbs,
    verticalAxis: _verticalAxis,
    verticalGravity: _verticalGravity,
    heightSamples: _posBuffer.length,
    warmupRemainMs: 0,
  };
}

// === Rev123: Historial de ola por bins de 15 min desde anchor drop ===
// Cada 30 s muestreamos _waveStats + _waveHeightStats y acumulamos en el bin
// actual (15 min). Al cerrar un bin lo metemos en _waveHistBins (anillo de 96
// = 24 h). Persistencia en ihmCache.waveHistory para sobrevivir reinicios.
// Reset cada vez que el ancla se echa (capítulo nuevo de fondeo).
type WaveHistBin = {
  binStartMs: number;
  rmsSamples: number[];
  heightSigSamples: number[];
  heightMaxSamples: number[];
  periodSamples: number[];
};
// Rev379: bin 15→5 min para mas resolucion temporal (usuario lo pidio).
// MAX_BINS 96→288 (24h × 12 bins/h). Bins viejos en cache (delta 15min) se
// quedan mezclados con nuevos (delta 5min) durante el periodo de transicion;
// el ring buffer los rota fuera en pocas horas. Sin crash.
const _WAVE_HIST_BIN_MS = 5 * 60 * 1000;
const _WAVE_HIST_MAX_BINS = 288;
const _WAVE_HIST_SAMPLE_INTERVAL_MS = 30_000;
let _waveHistBins: WaveHistBin[] = [];
let _waveHistCurrent: WaveHistBin | null = null;
let _waveHistTimer: NodeJS.Timeout | null = null;
let _waveHistAnchorMs = 0;
let _waveHistPersistDirty = false;

function _waveHistMean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let s = 0;
  for (const v of arr) s += v;
  return s / arr.length;
}
function _waveHistIntensityBand(rms: number): string {
  if (rms < 0.5) return "calma";
  if (rms < 1.5) return "rizada";
  if (rms < 3.0) return "moderada";
  if (rms < 6.0) return "agitada";
  return "fuerte";
}

function _waveHistorySample() {
  const stats = _waveStats();
  const height = _waveHeightStats();
  if (!stats) return;
  const now = Date.now();
  if (!_waveHistCurrent || now - _waveHistCurrent.binStartMs >= _WAVE_HIST_BIN_MS) {
    if (_waveHistCurrent && _waveHistCurrent.rmsSamples.length > 0) {
      _waveHistBins.push(_waveHistCurrent);
      while (_waveHistBins.length > _WAVE_HIST_MAX_BINS) _waveHistBins.shift();
    }
    _waveHistCurrent = {
      binStartMs: now,
      rmsSamples: [],
      heightSigSamples: [],
      heightMaxSamples: [],
      periodSamples: [],
    };
  }
  _waveHistCurrent.rmsSamples.push(stats.rmsDeg);
  if (typeof stats.periodSec === "number" && stats.periodSec > 0) {
    _waveHistCurrent.periodSamples.push(stats.periodSec);
  }
  if (typeof height.heightSigM === "number") _waveHistCurrent.heightSigSamples.push(height.heightSigM);
  if (typeof height.heightMaxM === "number") _waveHistCurrent.heightMaxSamples.push(height.heightMaxM);
  _waveHistPersistDirty = true;
}

function _waveHistoryReset(anchorMs: number) {
  _waveHistBins = [];
  _waveHistCurrent = null;
  _waveHistAnchorMs = anchorMs;
  _waveHistPersistDirty = true;
  app.debug(`[IHM-WAVE-HIST] reset @ anchor drop ${new Date(anchorMs).toISOString()}`);
  ihmCache.set("waveHistory", { bins: [], current: null, anchorMs }).catch(() => { /* ignore */ });
}

function _waveHistoryStart() {
  if (_waveHistTimer) return;
  ihmCache.get("waveHistory").then((cached: any) => {
    if (cached && typeof cached === "object" && Array.isArray(cached.bins)) {
      _waveHistBins = cached.bins;
      _waveHistCurrent = cached.current ?? null;
      _waveHistAnchorMs = cached.anchorMs ?? 0;
      app.debug(`[IHM-WAVE-HIST] restored ${_waveHistBins.length} bins from cache`);
    }
  }).catch(() => { /* ignore */ });
  _waveHistTimer = setInterval(() => {
    _waveHistorySample();
    if (_waveHistPersistDirty) {
      _waveHistPersistDirty = false;
      ihmCache.set("waveHistory", {
        bins: _waveHistBins,
        current: _waveHistCurrent,
        anchorMs: _waveHistAnchorMs,
      }).catch(() => { /* ignore */ });
    }
  }, _WAVE_HIST_SAMPLE_INTERVAL_MS);
}

function _waveHistoryStop() {
  if (_waveHistTimer) { clearInterval(_waveHistTimer); _waveHistTimer = null; }
}

function _waveHistFormatBin(b: WaveHistBin, isCurrent: boolean = false) {
  const rmsAvg = _waveHistMean(b.rmsSamples);
  return {
    binStartMs: b.binStartMs,
    binEndMs: b.binStartMs + _WAVE_HIST_BIN_MS,
    count: b.rmsSamples.length,
    rmsAvgDeg: rmsAvg,
    rmsMaxDeg: b.rmsSamples.length > 0 ? Math.max.apply(null, b.rmsSamples) : 0,
    heightSigAvgM: _waveHistMean(b.heightSigSamples),
    heightSigMaxM: b.heightSigSamples.length > 0 ? Math.max.apply(null, b.heightSigSamples) : 0,
    heightPeakMaxM: b.heightMaxSamples.length > 0 ? Math.max.apply(null, b.heightMaxSamples) : 0,
    periodAvgSec: _waveHistMean(b.periodSamples),
    intensityMode: _waveHistIntensityBand(rmsAvg),
    isCurrent,
  };
}

expressApp.get("/signalk-mareas-ihm/api/wave/history", (_req: any, res: any) => {
  const bins = _waveHistBins.map((b) => _waveHistFormatBin(b, false));
  const currentBin = (_waveHistCurrent && _waveHistCurrent.rmsSamples.length > 0)
    ? _waveHistFormatBin(_waveHistCurrent, true)
    : null;
  res.json({
    bins,
    currentBin,
    anchorDroppedAt: _waveHistAnchorMs,
    binDurMs: _WAVE_HIST_BIN_MS,
    binsCount: bins.length + (currentBin ? 1 : 0),
    maxBins: _WAVE_HIST_MAX_BINS,
  });
});

_waveHistoryStart();
_waveHistoryStopOuter = _waveHistoryStop;

// ═══════════════════════════════════════════════════════════════════════════
// Rev460 — Sprint H V0: Auditoría IMU (paso previo a wave-in-motion).
// Buffers rolling de últimas N muestras de attitude / accel / gyro con
// timestamps de cada paquete que entra por el bridge pypilot. Expone:
//   - sampleRate medido por canal (instantáneo y medio últimas 10s)
//   - signos: media, std, last value
//   - bias check: |meanPitch|, |meanRoll| con barco "supuestamente quieto"
//   - g-vector check: módulo medio de accel debe ser ~9.81; signo de z
// Para que el usuario verifique los SIGNOS antes de programar V1.
// ═══════════════════════════════════════════════════════════════════════════
type ImuChan3 = { ts: number; x: number; y: number; z: number };
type ImuChanAtt = { ts: number; pitch: number; roll: number; heading: number };
const _imuAuditAtt: ImuChanAtt[] = [];
const _imuAuditAcc: ImuChan3[] = [];
const _imuAuditGyr: ImuChan3[] = [];
const _IMU_AUDIT_DUR_MS = 30_000;
function _trimImuAudit<T extends { ts: number }>(arr: T[], now: number): void {
  while (arr.length > 0 && now - arr[0].ts > _IMU_AUDIT_DUR_MS) arr.shift();
  _capArr(arr, 3000);   // Rev890
}
function _recordImuAtt(pitchDeg: number, rollDeg: number, headingDeg: number): void {
  const now = Date.now();
  _imuAuditAtt.push({ ts: now, pitch: pitchDeg, roll: rollDeg, heading: headingDeg });
  _trimImuAudit(_imuAuditAtt, now);
}
function _recordImuAcc(ax: number, ay: number, az: number): void {
  const now = Date.now();
  _imuAuditAcc.push({ ts: now, x: ax, y: ay, z: az });
  _trimImuAudit(_imuAuditAcc, now);
}
function _recordImuGyr(gx: number, gy: number, gz: number): void {
  const now = Date.now();
  _imuAuditGyr.push({ ts: now, x: gx, y: gy, z: gz });
  _trimImuAudit(_imuAuditGyr, now);
}
function _statsOf(values: number[]): { mean: number; std: number; min: number; max: number; last: number | null } {
  const n = values.length;
  if (n === 0) return { mean: 0, std: 0, min: 0, max: 0, last: null };
  let sum = 0, min = values[0], max = values[0];
  for (const v of values) { sum += v; if (v < min) min = v; if (v > max) max = v; }
  const mean = sum / n;
  let sq = 0;
  for (const v of values) sq += (v - mean) * (v - mean);
  return { mean, std: Math.sqrt(sq / n), min, max, last: values[n - 1] };
}
function _hzOf<T extends { ts: number }>(arr: T[], windowMs = 10_000): number {
  const now = Date.now();
  const cutoff = now - windowMs;
  let count = 0;
  for (let i = arr.length - 1; i >= 0; i--) {
    if (arr[i].ts < cutoff) break;
    count++;
  }
  if (count < 2) return 0;
  const span = arr[arr.length - 1].ts - arr[arr.length - count].ts;
  if (span <= 0) return 0;
  return (count - 1) / (span / 1000);
}
function _getImuAuditReport(lastMs?: number): any {
  const now = Date.now();
  const cutoff = (typeof lastMs === "number" && lastMs > 0) ? (now - lastMs) : 0;
  const fAtt = cutoff > 0 ? _imuAuditAtt.filter(s => s.ts >= cutoff) : _imuAuditAtt;
  const fAcc = cutoff > 0 ? _imuAuditAcc.filter(s => s.ts >= cutoff) : _imuAuditAcc;
  const fGyr = cutoff > 0 ? _imuAuditGyr.filter(s => s.ts >= cutoff) : _imuAuditGyr;
  const pitches = fAtt.map(s => s.pitch);
  const rolls   = fAtt.map(s => s.roll);
  const headings = fAtt.map(s => s.heading);
  const axs = fAcc.map(s => s.x);
  const ays = fAcc.map(s => s.y);
  const azs = fAcc.map(s => s.z);
  const gxs = fGyr.map(s => s.x);
  const gys = fGyr.map(s => s.y);
  const gzs = fGyr.map(s => s.z);
  // Modulo medio del vector accel — deberia ser ~9.81 con barco quieto.
  const aStatsX = _statsOf(axs);
  const aStatsY = _statsOf(ays);
  const aStatsZ = _statsOf(azs);
  let gMag = 0;
  if (fAcc.length) {
    gMag = Math.sqrt(aStatsX.mean ** 2 + aStatsY.mean ** 2 + aStatsZ.mean ** 2);
  }
  // Deduce eje up del chip = el de mayor |mean| con barco quieto.
  let upAxis: "x" | "y" | "z" = "z";
  let upSign: 1 | -1 = 1;
  const absMeans = { x: Math.abs(aStatsX.mean), y: Math.abs(aStatsY.mean), z: Math.abs(aStatsZ.mean) };
  if (absMeans.x > absMeans.y && absMeans.x > absMeans.z) { upAxis = "x"; upSign = aStatsX.mean > 0 ? 1 : -1; }
  else if (absMeans.y > absMeans.z) { upAxis = "y"; upSign = aStatsY.mean > 0 ? 1 : -1; }
  else { upAxis = "z"; upSign = aStatsZ.mean > 0 ? 1 : -1; }
  // Rev640: fuente activa del audit. `pypilot-tcp` cuando llegan mensajes por
  // el socket 23322; `sk-deltas` cuando el buffer se está alimentando vía el
  // sampler SK (caso Pypilot en modo "solo IMU" de OpenPlotter — no expone
  // TCP pero sí publica navigation.attitude por SK); `none` si ninguno.
  const pypilotFresh = _pypilotLastMsgMs > 0 && (now - _pypilotLastMsgMs) < 5000;
  const audit_source: "pypilot-tcp" | "sk-deltas" | "none" =
    pypilotFresh ? "pypilot-tcp"
    : (fAtt.length > 0 ? "sk-deltas" : "none");
  return {
    nowMs: now,
    pluginRev: PLUGIN_REVISION,
    windowMs: (typeof lastMs === "number" && lastMs > 0) ? lastMs : _IMU_AUDIT_DUR_MS,
    pypilotConnected: pypilotFresh,
    pypilotLastMsgAgeMs: _pypilotLastMsgMs > 0 ? now - _pypilotLastMsgMs : null,
    auditSource: audit_source,
    waveBufferSize: _waveBuffer.length,
    attitude: {
      samples: fAtt.length,
      hz10s: _hzOf(fAtt),
      pitchDeg: _statsOf(pitches),
      rollDeg: _statsOf(rolls),
      headingDeg: _statsOf(headings),
    },
    accel: {
      samples: fAcc.length,
      hz10s: _hzOf(fAcc),
      x: aStatsX,
      y: aStatsY,
      z: aStatsZ,
      gMagMean: gMag,
      upAxis,
      upSign,
    },
    gyro: {
      samples: fGyr.length,
      hz10s: _hzOf(fGyr),
      x: _statsOf(gxs),
      y: _statsOf(gys),
      z: _statsOf(gzs),
    },
    interpretation: {
      bias_pitch_ok: Math.abs(_statsOf(pitches).mean) < 1.5,
      bias_roll_ok: Math.abs(_statsOf(rolls).mean) < 1.5,
      gravity_ok: gMag > 9.0 && gMag < 10.5,
      sampleRate_ok: _hzOf(_imuAuditAtt) >= 8,
      attitudeIsCompensated_hint: (Math.abs(_statsOf(pitches).mean) < 1.5 && Math.abs(_statsOf(rolls).mean) < 1.5)
        ? "Probably YES (means near zero)"
        : "Probably NO — chip might be tilted vs boat axes",
    },
  };
}
expressApp.get("/signalk-mareas-ihm/api/imu/debug", (_req: any, res: any) => {
  res.json(_getImuAuditReport());
});

// ═══════════════════════════════════════════════════════════════════════════
// Rev475 paso 1 — C-28 prerequisito: audit de la forma real del payload SK.
//
// Antes de aplicar C-09 (rechazar lecturas sin timestamp), necesitamos
// confirmar qué forma devuelve realmente `app.getSelfPath()` para paths
// críticos en la instalación del usuario. Si devuelve solo números planos,
// invalidar números planos eliminaría todos los datos válidos.
//
// Este endpoint inspecciona la forma EN VIVO de cada path crítico:
//   - shape: "object-with-value-and-timestamp" | "object-without-timestamp" |
//            "object-value-only" | "number-plain" | "string" | "null" | "other"
//   - hasTimestamp: boolean
//   - timestampType: "string-iso" | "Date" | "number-ms" | "missing"
//   - sampleValue: el valor real (truncado si es grande)
//
// Tras desplegar Rev475, el usuario abre este endpoint y manda el JSON.
// Con eso decidimos:
//   - Si TODOS los paths críticos devuelven {value, timestamp} → C-09 OK
//     tal como está descrito en el plan (rechazar números planos).
//   - Si ALGUNO devuelve número plano → migrar a app.streambundle deltas
//     antes de C-09.
// ═══════════════════════════════════════════════════════════════════════════
const _SK_PATHS_TO_AUDIT = [
  "navigation.position",
  "navigation.speedOverGround",
  "navigation.courseOverGroundTrue",
  "navigation.headingTrue",
  "navigation.headingMagnetic",
  "environment.depth.belowKeel",
  "environment.depth.belowSurface",
  "environment.depth.belowTransducer",
  "environment.depth.transducerToKeel",
  "environment.depth.surfaceToTransducer",
  "design.draft",
  "design.length",
  "design.beam",
  "environment.wind.speedTrue",
  "environment.wind.directionTrue",
  "environment.wind.speedApparent",
  "environment.wind.angleApparent",
];
function _classifyShape(raw: any): {
  shape: string;
  hasTimestamp: boolean;
  timestampType: string;
  hasValue: boolean;
  valueType: string;
  sampleValue: any;
  sampleTimestamp: any;
  ageMs: number | null;
} {
  if (raw == null) {
    return { shape: "null", hasTimestamp: false, timestampType: "missing", hasValue: false, valueType: "undefined", sampleValue: null, sampleTimestamp: null, ageMs: null };
  }
  if (typeof raw === "number") {
    return { shape: "number-plain", hasTimestamp: false, timestampType: "missing", hasValue: true, valueType: "number", sampleValue: raw, sampleTimestamp: null, ageMs: null };
  }
  if (typeof raw === "string") {
    return { shape: "string", hasTimestamp: false, timestampType: "missing", hasValue: true, valueType: "string", sampleValue: raw, sampleTimestamp: null, ageMs: null };
  }
  if (typeof raw === "object") {
    const hasValue = "value" in raw;
    const hasTs = "timestamp" in raw && raw.timestamp != null;
    const t = raw.timestamp;
    let tsType = "missing";
    let ageMs: number | null = null;
    if (typeof t === "string") {
      tsType = "string-iso";
      const tMs = Date.parse(t);
      if (!isNaN(tMs)) ageMs = Date.now() - tMs;
    } else if (t instanceof Date) {
      tsType = "Date";
      ageMs = Date.now() - t.getTime();
    } else if (typeof t === "number" && isFinite(t)) {
      tsType = "number-ms";
      ageMs = Date.now() - t;
    }
    const v = raw.value;
    const valueType = v == null ? "null" : (typeof v);
    let shape: string;
    if (hasValue && hasTs) shape = "object-with-value-and-timestamp";
    else if (hasValue) shape = "object-value-only";
    else if (hasTs) shape = "object-without-value";
    else shape = "object-other";
    // Truncar sampleValue para evitar JSON enormes (e.g. position con value object)
    let sample = v;
    if (v != null && typeof v === "object") {
      try { sample = JSON.parse(JSON.stringify(v)); } catch { sample = "[unserializable]"; }
    }
    return { shape, hasTimestamp: hasTs, timestampType: tsType, hasValue, valueType, sampleValue: sample, sampleTimestamp: t ?? null, ageMs };
  }
  return { shape: "other", hasTimestamp: false, timestampType: "missing", hasValue: false, valueType: typeof raw, sampleValue: String(raw), sampleTimestamp: null, ageMs: null };
}
expressApp.get("/signalk-mareas-ihm/api/_skshape", (_req: any, res: any) => {
  const report: any = {
    rev: PLUGIN_REVISION,
    timestamp: new Date().toISOString(),
    purpose: "C-28 audit: forma real del payload getSelfPath() para paths críticos. Manda este JSON al developer para validar C-09.",
    paths: {},
  };
  for (const path of _SK_PATHS_TO_AUDIT) {
    try {
      const raw = app.getSelfPath(path);
      report.paths[path] = _classifyShape(raw);
    } catch (e: any) {
      report.paths[path] = { error: e?.message ?? String(e) };
    }
  }
  // Resumen executive
  const summary = {
    totalPaths: _SK_PATHS_TO_AUDIT.length,
    withTimestamp: 0,
    withoutTimestamp: 0,
    plainNumber: 0,
    nullOrMissing: 0,
    timestampTypes: {} as Record<string, number>,
  };
  for (const p of Object.values(report.paths) as any[]) {
    if (p.error || p.shape === "null") summary.nullOrMissing++;
    else if (p.shape === "number-plain") summary.plainNumber++;
    else if (p.hasTimestamp) summary.withTimestamp++;
    else summary.withoutTimestamp++;
    if (p.timestampType) summary.timestampTypes[p.timestampType] = (summary.timestampTypes[p.timestampType] ?? 0) + 1;
  }
  report.summary = summary;
  report.verdict = summary.plainNumber === 0 && summary.withoutTimestamp === 0
    ? "✅ C-09 SEGURO: todos los paths con datos tienen timestamp. Rechazar números planos es OK."
    : "⚠ C-09 INSEGURO: hay paths con datos sin timestamp. Migrar a app.streambundle deltas antes de C-09.";
  res.json(report);
});

expressApp.get("/signalk-mareas-ihm/api/wave/boat", (_req: any, res: any) => {
  const stats = _waveStats();
  const heightStats = _waveHeightStats();
  if (!stats) {
    res.json({
      available: false,
      source: null,
      samples: _waveBuffer.length,
      samplesNeeded: _WAVE_MIN_SAMPLES,
      bufferDurSec: _waveBuffer.length > 0 ? (Date.now() - _waveBuffer[0].ts) / 1000 : 0,
      ...heightStats,
    });
    return;
  }
  // Rev637 (feedback Carlos "el widget Olas no da datos pero el mapa sigue
  // mintiendo 'Fuerte 63s'"): mismo guard que /api/wave/nav — si el periodo
  // está fuera del rango físico de olas (2-20 s) o el RMS es despreciable,
  // el movimiento NO representa olas y no debemos publicarlo como tal. Antes
  // solo /api/wave/nav aplicaba este filtro; ahora ambos endpoints son
  // coherentes → widget bottom-bar + flecha del mapa + wx-wave del popup
  // Abrigo + shelter grade dejan de mostrar "Fuerte" cuando en realidad es
  // ruido de sensor o vibración de pantalán.
  const periodOutOfRange = typeof stats.periodSec === "number" &&
                           (stats.periodSec < 2 || stats.periodSec > 20);
  const noSignificantMotion = typeof stats.rmsDeg === "number" && stats.rmsDeg < 0.3;
  // Rev642: priorizamos noMotion sobre periodOutOfRange — cuando el barco
  // está literalmente quieto, el "periodo raro" es artefacto del análisis
  // sobre ruido, no una condición real. Coherente con /api/wave/nav.
  const rejectionReason: string | null = noSignificantMotion ? "noMotion"
                                       : (periodOutOfRange ? "periodOutOfRange" : null);
  if (rejectionReason) {
    res.json({
      available: true,
      source: "boat-imu",
      intensity: null,
      periodSec: null,
      dirFromDeg: null,
      dirAxisOnly: false,
      rejectionReason,
      rmsDeg: stats.rmsDeg,
      rmsRollDeg: stats.rmsRollDeg,
      rmsPitchDeg: stats.rmsPitchDeg,
      headingDeg: stats.headingDeg,
      samples: stats.samples,
      bufferDurMs: stats.bufferDurMs,
      ...heightStats,
    });
    return;
  }
  res.json({ available: true, source: "boat-imu", rejectionReason: null, ...stats, ...heightStats });
});

// ═══════════════════════════════════════════════════════════════════════════
// Rev462 — Sprint H V1: Motion estimator en NAVEGACIÓN.
//
// Reusa _waveBuffer (pitch/roll/heading @ 5Hz) y le añade:
//   - Hard gates de contaminación (heading change, heel drift, yaw rate, surf,
//     buffer warming, sample rate). Si falla un gate → status="not_available"
//     + rejectionReason explicito; no publicamos numeros engañosos.
//   - Soft penalizadores (motor on, viento inestable, pico debil) reducen
//     confidence pero permiten publicar.
//   - Buffer de contexto navegacional @1Hz para detectar cambios de rumbo,
//     viradas, surf, etc.
// Salidas via SK deltas en environment.outside.waves.estimate.*
// + endpoint REST /api/wave/nav para debug.
// ═══════════════════════════════════════════════════════════════════════════
type NavCtxSample = { ts: number; sogMs: number | null; cogDeg: number | null; headingDeg: number | null; yawRateRadS: number | null };
const _navCtxBuffer: NavCtxSample[] = [];
const _NAV_CTX_DUR_MS = 90_000;
const _NAV_CTX_SAMPLE_MS = 1000;
let _navCtxTimer: NodeJS.Timeout | null = null;
function _navCtxStartSampling() {
  if (_navCtxTimer) return;
  _navCtxTimer = setInterval(() => {
    const now = Date.now();
    const sog = _skVal("navigation.speedOverGround");
    const cog = _skVal("navigation.courseOverGroundTrue");
    const hdgT = _skVal("navigation.headingTrue");
    const hdgM = _skVal("navigation.headingMagnetic");
    // yaw rate: ultimas 2 muestras gyro (eje Z chip) si tenemos audit fresco.
    let yawRateRadS: number | null = null;
    if (_imuAuditGyr.length >= 2) {
      const last = _imuAuditGyr[_imuAuditGyr.length - 1];
      const prev = _imuAuditGyr[_imuAuditGyr.length - 2];
      // gyro.z chip ≈ yaw rate boat si chip esta nivelado en boat.
      yawRateRadS = (last.z + prev.z) / 2;
    }
    const headingRad = (hdgT.v != null) ? hdgT.v : hdgM.v;
    _navCtxBuffer.push({
      ts: now,
      sogMs: sog.v,
      cogDeg: cog.v != null ? (cog.v * 180 / Math.PI) % 360 : null,
      headingDeg: headingRad != null ? ((headingRad * 180 / Math.PI) + 360) % 360 : null,
      yawRateRadS,
    });
    while (_navCtxBuffer.length > 0 && now - _navCtxBuffer[0].ts > _NAV_CTX_DUR_MS) _navCtxBuffer.shift();
    _capArr(_navCtxBuffer, 3000);   // Rev890
  }, _NAV_CTX_SAMPLE_MS);
}
function _navCtxStopSampling() {
  if (_navCtxTimer) { clearInterval(_navCtxTimer); _navCtxTimer = null; }
  _navCtxBuffer.length = 0;
}

// Helpers para los gates.
function _angDiffDeg(a: number, b: number): number {
  let d = a - b; while (d > 180) d -= 360; while (d < -180) d += 360; return d;
}
function _stdOf(values: number[]): number {
  const n = values.length; if (n < 2) return 0;
  let sum = 0; for (const v of values) sum += v;
  const mean = sum / n;
  let sq = 0; for (const v of values) sq += (v - mean) * (v - mean);
  return Math.sqrt(sq / n);
}
function _engineOn(): boolean {
  // Heurística: cualquier propulsion.X.revolutions > 5 Hz ó propulsion.X.state === "running"
  try {
    const props = (app as any).getPath?.("vessels.self.propulsion") ?? {};
    for (const k of Object.keys(props)) {
      const e = props[k];
      const rev = e?.revolutions?.value;
      if (typeof rev === "number" && rev > 5) return true;
      const st = e?.state?.value;
      if (typeof st === "string" && (st === "running" || st === "started")) return true;
    }
  } catch { /* ignore */ }
  return false;
}

type WaveNavResult = {
  status: "active" | "not_available";
  algorithm: "imu-v2-motion-doppler";
  motionBand: string | null;
  motionRmsDeg: number | null;
  periodEncountered: number | null;
  periodTrue: number | null;
  relativeAxisDeg: number | null;
  relativeAxisAmbiguous: boolean;
  directionTrue: number | null;
  confidence: number;
  confidenceDirection: number;
  confidencePeriodTrue: number;
  rejectionReason: string | null;
  dopplerReason: string | null;
  disclaimer: string;
  diagnostics?: any;
};

// === Rev466 (Sprint H V2): PCA pitch/roll para eje dominante robusto. ===
// Construye la matriz de covarianza 2x2 de pitch/roll desmediados y devuelve
// el eigenvector dominante (eje de máxima varianza). Mejora respecto a
// atan2(rmsR, rmsP) porque considera la CORRELACIÓN cruzada: olas que llegan
// en diagonal correlacionan pitch y roll, lo cual el método antiguo ignora.
//
// Output:
//   axisDegBoat: 0° = eje proa-popa (pitch dominante), 90° = eje traves (roll).
//   dominance: λ_max / (λ_max + λ_min), 0-1. >0.7 = eje claro; <0.55 = casi
//     isotropico (ola venia o ruido sin direccion).
function _pcaPitchRoll(): { axisDegBoat: number; dominance: number } {
  const n = _waveBuffer.length;
  if (n < 2) return { axisDegBoat: 0, dominance: 0 };
  let sumP = 0, sumR = 0;
  for (const s of _waveBuffer) { sumP += s.pitchDeg; sumR += s.rollDeg; }
  const meanP = sumP / n, meanR = sumR / n;
  let cPP = 0, cRR = 0, cPR = 0;
  for (const s of _waveBuffer) {
    const dp = s.pitchDeg - meanP;
    const dr = s.rollDeg - meanR;
    cPP += dp * dp;
    cRR += dr * dr;
    cPR += dp * dr;
  }
  cPP /= n; cRR /= n; cPR /= n;
  const trace = cPP + cRR;
  const det = cPP * cRR - cPR * cPR;
  const inner = (trace * trace) / 4 - det;
  const discr = Math.sqrt(Math.max(0, inner));
  const lMax = trace / 2 + discr;
  const lMin = trace / 2 - discr;
  // Eigenvector dominante. Si cPR != 0: (lMax - cRR, cPR) normalizado.
  // Si cPR == 0: el eje dominante es el del componente con mayor varianza.
  let vP: number, vR: number;
  if (Math.abs(cPR) > 1e-9) {
    vP = lMax - cRR;
    vR = cPR;
  } else {
    vP = cPP >= cRR ? 1 : 0;
    vR = cPP >= cRR ? 0 : 1;
  }
  // Normalizar para que el "0°=pitch dom" cuadre con convencion del codigo
  // anterior. atan2(vR, vP) → angulo desde el eje pitch (proa-popa) hacia
  // el eje roll (traves).
  const axisRad = Math.atan2(Math.abs(vR), Math.abs(vP));
  const axisDegBoat = axisRad * 180 / Math.PI;
  const dominance = (lMax + lMin) > 0 ? lMax / (lMax + lMin) : 0;
  return { axisDegBoat, dominance };
}

// === Rev466 (Sprint H V2): Doppler closed-form para periodTrue. ===
// Resuelve T² − T_enc·T + β·T_enc = 0 donde β = 2π·U/g, U = V·cos(μ),
// μ = ángulo entre heading del barco y dirección de PROPAGACIÓN de la ola.
// Validado por GPT y Gemini desde primeros principios.
//
// Casos:
//   - Head sea (U<0): solución única positiva T = (T_enc + √D) / 2.
//   - Following sea (U>0) con D>0: 2 soluciones positivas → ambigüedad → null.
//   - Following sea con D<0: sin solución real → null.
//   - V cercano a 0: T_true = T_enc (no hay Doppler significativo).
//
// Argumentos en SI: T_enc en seg, V en m/s, ángulos en rad (compass true).
function _doppler(
  T_enc: number | null,
  V: number | null,
  headingTrueRad: number | null,
  waveFromTrueRad: number | null,
): { T_true: number | null; reason: string | null; geometryScore: number } {
  if (T_enc == null || !isFinite(T_enc) || T_enc <= 0) {
    return { T_true: null, reason: "no_T_enc", geometryScore: 0 };
  }
  if (V == null || !isFinite(V) || V < 0.25) {
    // Barco prácticamente quieto (<0.5 kt): no hay Doppler significativo.
    return { T_true: T_enc, reason: null, geometryScore: 0.5 };
  }
  if (headingTrueRad == null || waveFromTrueRad == null) {
    return { T_true: null, reason: "no_geometry", geometryScore: 0 };
  }
  const wavePropRad = waveFromTrueRad + Math.PI; // dir de propagación = from + 180°
  let mu = wavePropRad - headingTrueRad;
  // Normalizar a [-π, π] solo para diagnóstico; cos(μ) no necesita normalización.
  while (mu > Math.PI) mu -= 2 * Math.PI;
  while (mu < -Math.PI) mu += 2 * Math.PI;
  const U = V * Math.cos(mu);
  const g = 9.81;
  const beta = 2 * Math.PI * U / g;
  const D = T_enc * T_enc - 4 * T_enc * beta;
  // Geometría score: penaliza ángulos cercanos a través (μ≈±90°) donde
  // cos(μ)≈0 hace al Doppler trivial pero también insensible al error de
  // dirección. Mejor score en head/following sea claros.
  const geometryScore = Math.abs(Math.cos(mu));
  if (D < 0) {
    return { T_true: null, reason: "doppler_no_real_solution", geometryScore };
  }
  const sqrtD = Math.sqrt(D);
  if (U < 0) {
    // Head sea: T1 positivo, T2 negativo, una solución única válida.
    const T_true = (T_enc + sqrtD) / 2;
    if (T_true <= 0 || T_true > 30) {
      return { T_true: null, reason: "T_true_out_of_range", geometryScore };
    }
    return { T_true, reason: null, geometryScore };
  } else if (U > 0) {
    // Following sea: dos soluciones positivas posibles → ambiguo.
    return { T_true: null, reason: "ambiguous_following_sea", geometryScore };
  } else {
    // μ = ±90°, U = 0
    return { T_true: T_enc, reason: null, geometryScore };
  }
}

function _computeWaveNav(): WaveNavResult {
  const base: WaveNavResult = {
    status: "not_available",
    algorithm: "imu-v2-motion-doppler",
    motionBand: null,
    motionRmsDeg: null,
    periodEncountered: null,
    periodTrue: null,
    relativeAxisDeg: null,
    relativeAxisAmbiguous: true,
    directionTrue: null,
    confidence: 0,
    confidenceDirection: 0,
    confidencePeriodTrue: 0,
    rejectionReason: null,
    dopplerReason: null,
    disclaimer: "motion-derived, not certified",
  };
  // Gate 1: buffer warmup
  if (_waveBuffer.length < _WAVE_MIN_SAMPLES) {
    return { ...base, rejectionReason: "buffer_warming" };
  }
  const bufDurMs = Date.now() - _waveBuffer[0].ts;
  if (bufDurMs < _WAVE_NAV_GATE_MIN_BUF_MS) {
    return { ...base, rejectionReason: "buffer_warming" };
  }
  // Gate 2: sample rate
  const sampleRateHz = (_waveBuffer.length - 1) / (bufDurMs / 1000);
  if (sampleRateHz < 4) { // pypilot tipicamente 10Hz; bajo umbral conservador
    return { ...base, rejectionReason: "low_sample_rate" };
  }
  // Gate 3: turning (heading change en 60s)
  let headingChange60s = 0;
  if (_navCtxBuffer.length >= 2) {
    const now = Date.now();
    const recent = _navCtxBuffer[_navCtxBuffer.length - 1];
    let past = _navCtxBuffer[0];
    for (const s of _navCtxBuffer) if (now - s.ts > 55_000 && now - s.ts < 70_000) past = s;
    if (recent.headingDeg != null && past.headingDeg != null) {
      headingChange60s = Math.abs(_angDiffDeg(recent.headingDeg, past.headingDeg));
    }
  }
  if (headingChange60s > 20) {
    return { ...base, rejectionReason: "turning", diagnostics: { headingChange60s } };
  }
  // Gate 4: heel drift (mean roll cambio entre 1ª y ultima mitad del buffer)
  const half = Math.floor(_waveBuffer.length / 2);
  let rollEarlyMean = 0, rollLateMean = 0;
  for (let i = 0; i < half; i++) rollEarlyMean += _waveBuffer[i].rollDeg;
  for (let i = half; i < _waveBuffer.length; i++) rollLateMean += _waveBuffer[i].rollDeg;
  rollEarlyMean /= half; rollLateMean /= (_waveBuffer.length - half);
  const heelDrift = Math.abs(rollLateMean - rollEarlyMean);
  if (heelDrift > 5) {
    return { ...base, rejectionReason: "heel_drift", diagnostics: { heelDrift } };
  }
  // Gate 5: yaw rate inestable (RMS yawRate > 3°/s = 0.052 rad/s)
  const yawSamples = _navCtxBuffer.filter(s => s.yawRateRadS != null).map(s => s.yawRateRadS as number);
  const yawRateRms = _stdOf(yawSamples);
  if (yawSamples.length > 5 && (yawRateRms * 180 / Math.PI) > 3) {
    return { ...base, rejectionReason: "yaw_unstable", diagnostics: { yawRateRmsDegPerSec: yawRateRms * 180 / Math.PI } };
  }
  // Gate 6: surf / aceleraciones SOG variables (std SOG en 30s > 0.7 m/s)
  const sogRecent = _navCtxBuffer.filter(s => s.sogMs != null && (Date.now() - s.ts) < 30_000).map(s => s.sogMs as number);
  const sogStd = _stdOf(sogRecent);
  if (sogRecent.length > 5 && sogStd > 0.7) {
    return { ...base, rejectionReason: "surf_or_transient", diagnostics: { sogStd } };
  }
  // === Pasaron todos los hard gates. Compute outputs ===
  const stats = _waveStats();
  if (!stats) {
    return { ...base, rejectionReason: "stats_unavailable" };
  }
  // Soft penalizadores → confidence
  let confidence = 1.0;
  let confidenceDirection = 1.0;
  // Penalizar tasa de muestreo baja
  if (sampleRateHz < 8) confidence *= 0.7;
  // Penalizar motor on
  if (_engineOn()) confidence *= 0.65;
  // Penalizar bufferDuration corto
  if (bufDurMs < 120_000) confidence *= 0.85;
  // Penalizar viento inestable / sin TWD → solo afecta direction
  let twdStable = false;
  try {
    const ws = app.getSelfPath("environment.wind.speedTrue.value");
    if (typeof ws === "number" && ws >= 5 / 1.94384) twdStable = true; // >=5kt
  } catch { /* ignore */ }
  if (!twdStable) confidenceDirection *= 0.5;
  // Rev466 (V2): eje dominante via PCA. Mejor que atan2(rmsR, rmsP) cuando
  // pitch/roll correlacionan (olas diagonales).
  const pca = _pcaPitchRoll();
  const axisDegBoat = pca.axisDegBoat;
  const axisDominance = pca.dominance;
  // Penalizar axis ambiguity (dominance baja → eje poco claro).
  // PCA dominance: 0.5 = isotrópico (sin eje), 1.0 = línea pura.
  if (axisDominance < 0.7) confidenceDirection *= 0.6;
  if (axisDominance < 0.55) confidenceDirection *= 0.3;  // casi isotropico
  // Clamp
  confidence = Math.max(0, Math.min(1, confidence));
  confidenceDirection = Math.max(0, Math.min(1, confidence * confidenceDirection));
  // Outputs
  let motionBand: string | null = stats.intensity;
  const motionRmsDeg = stats.rmsDeg;
  let periodEncountered: number | null = stats.periodSec;
  const relativeAxisDeg = axisDegBoat;
  // Rev463: filtros fisicos para evitar publicar ruido como dato.
  const noSignificantMotion = motionRmsDeg < 0.3;
  const periodOutOfRange = periodEncountered != null && (periodEncountered < 2 || periodEncountered > 20);
  if (noSignificantMotion || periodOutOfRange) {
    periodEncountered = null;
  }
  if (noSignificantMotion) {
    confidenceDirection = 0;
  }
  // Rev632 (bug report Pablo: F por olas del IMU con viento 0 kn y meteo plato):
  // Su IMU en puerto reporta rmsRoll=14.76° y rmsPitch=9.73° con periodSec=34s
  // (fuera de rango de olas reales) → algoritmo etiquetaba motionBand="fuerte"
  // aunque el periodo se descartara. Un movimiento con periodo NO válido no
  // debe reportarse como olas; probablemente es vibración, ruido de sensor,
  // pantalán o mala calibración. Degradamos motionBand a null cuando:
  //   - periodEncountered no plausible (periodOutOfRange), o
  //   - no hay periodo válido y RMS alto (ruido puro).
  // Nota: el frontend interpreta motionBand=null como "sin dato de olas".
  const periodNotUsable = periodOutOfRange || noSignificantMotion;
  if (periodNotUsable) {
    motionBand = null;
    confidenceDirection = 0;
  }
  const relativeAxisAmbiguous = noSignificantMotion || confidenceDirection < 0.6;
  const directionTrue = (!noSignificantMotion && confidenceDirection >= 0.6 && stats.dirFromDeg != null) ? stats.dirFromDeg : null;

  // Rev466 (V2): Doppler closed-form. Solo si tenemos T_enc, V, heading, dir.
  let periodTrue: number | null = null;
  let dopplerReason: string | null = null;
  let confidencePeriodTrue = 0;
  if (periodEncountered != null && directionTrue != null) {
    const sogVal = _skVal("navigation.speedOverGround").v;
    const hdgT = _skVal("navigation.headingTrue").v ?? _skVal("navigation.headingMagnetic").v;
    const waveFromRad = directionTrue * Math.PI / 180;
    const dop = _doppler(periodEncountered, sogVal, hdgT, waveFromRad);
    periodTrue = dop.T_true;
    dopplerReason = dop.reason;
    if (periodTrue != null) {
      // confidencePeriodTrue = confidenceDirection × geometryScore × confidence
      confidencePeriodTrue = Math.max(0, Math.min(1, confidence * confidenceDirection * dop.geometryScore));
    }
  } else if (periodEncountered == null) {
    dopplerReason = "no_T_enc";
  } else {
    dopplerReason = "no_direction";
  }
  return {
    status: "active",
    algorithm: "imu-v2-motion-doppler",
    motionBand,
    motionRmsDeg,
    periodEncountered,
    periodTrue,
    relativeAxisDeg,
    relativeAxisAmbiguous,
    directionTrue,
    confidence,
    confidenceDirection,
    confidencePeriodTrue,
    // Rev642 (bug widget Olas Carlos): cuando NO hay movimiento significativo,
    // el "periodOutOfRange" es un artefacto matemático del PCA sobre ruido
    // residual — no una condición real. Priorizamos noMotion para que el
    // widget muestre "🟢 Calma" en lugar de "— dato no fiable —" cuando
    // literalmente el barco está quieto (RMS < 0.3°).
    rejectionReason: noSignificantMotion ? "noMotion" : (periodOutOfRange ? "periodOutOfRange" : null),
    dopplerReason,
    disclaimer: "motion-derived, not certified",
    diagnostics: {
      pluginRev: PLUGIN_REVISION,
      bufferDurSec: bufDurMs / 1000,
      sampleRateHz,
      headingChange60s,
      heelDrift,
      yawRateRmsDegPerSec: yawSamples.length ? yawRateRms * 180 / Math.PI : null,
      sogStd: sogRecent.length ? sogStd : null,
      engineOn: _engineOn(),
      twdStable,
      axisDominance,
      pcaAxisDeg: pca.axisDegBoat,    // V2: PCA-based axis (vs legacy atan2)
      rawPeriodEncountered: stats.periodSec,
      noSignificantMotion,
      periodOutOfRange,
    },
  };
}

// Cache + publish loop
let _lastWaveNav: WaveNavResult | null = null;
const _WAVE_NAV_PUBLISH_MS = 5000;
let _waveNavPublishTimer: NodeJS.Timeout | null = null;
function _publishWaveNavDeltas(r: WaveNavResult) {
  const base = "environment.outside.waves.estimate";
  const values: Array<{ path: string; value: any }> = [
    { path: `${base}.status`, value: r.status },
    { path: `${base}.algorithm`, value: r.algorithm },
    { path: `${base}.motionBand`, value: r.motionBand },
    { path: `${base}.motionRmsDeg`, value: r.motionRmsDeg },
    { path: `${base}.periodEncountered`, value: r.periodEncountered },
    { path: `${base}.periodTrue`, value: r.periodTrue },                  // V2
    { path: `${base}.relativeAxis`, value: r.relativeAxisDeg },
    { path: `${base}.relativeAxisAmbiguous`, value: r.relativeAxisAmbiguous },
    { path: `${base}.directionTrue`, value: r.directionTrue },
    { path: `${base}.confidence`, value: r.confidence },
    { path: `${base}.confidenceDirection`, value: r.confidenceDirection },
    { path: `${base}.confidencePeriodTrue`, value: r.confidencePeriodTrue }, // V2
    { path: `${base}.rejectionReason`, value: r.rejectionReason },
    { path: `${base}.dopplerReason`, value: r.dopplerReason },              // V2
    { path: `${base}.disclaimer`, value: r.disclaimer },
  ];
  try {
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{
        timestamp: new Date().toISOString() as Timestamp,
        values: values as any,
      }],
    };
    app.handleMessage(plugin.id, delta);
  } catch (e) {
    app.debug(`[IHM-WAVE-NAV] publish error: ${e}`);
  }
}
function _waveNavStart() {
  if (_waveNavPublishTimer) return;
  _navCtxStartSampling();
  _waveNavPublishTimer = setInterval(() => {
    try {
      const r = _computeWaveNav();
      _lastWaveNav = r;
      _publishWaveNavDeltas(r);
    } catch (e) {
      app.debug(`[IHM-WAVE-NAV] compute error: ${e}`);
    }
  }, _WAVE_NAV_PUBLISH_MS);
}
function _waveNavStop() {
  if (_waveNavPublishTimer) { clearInterval(_waveNavPublishTimer); _waveNavPublishTimer = null; }
  _navCtxStopSampling();
}

expressApp.get("/signalk-mareas-ihm/api/wave/nav", (_req: any, res: any) => {
  res.json(_lastWaveNav ?? _computeWaveNav());
});

// Arrancar el sampling siempre — depende de navigation.attitude que puede venir
// del bridge pypilot, de un IMU I2C local, o de cualquier otro plugin SK.
_waveStartSampling();
_accelInit();
// Rev462: V1 motion estimator nav (publica deltas SK cada 5s).
_waveNavStart();
// Engancha el outer handle para que plugin.stop() pueda parar los setIntervals.
_waveStopSamplingOuter = () => { _waveStopSampling(); _accelStopSampling(); _waveNavStop(); };

// === Rev106: Pypilot IMU bridge ===
// pypilot publica el IMU completo en su servidor TCP (port 23322) pero solo
// expone a SK lo básico (attitude). El acelerómetro (.accel) NO se publica,
// y es justo lo que necesitamos para integrar a altura de ola por heave.
// Este bridge se conecta cuando el usuario lo habilita en la config del
// plugin, se suscribe al watch de pypilot, y republica como deltas SK SOLO
// los paths que NO están ya siendo publicados por otra fuente (auto-detect).
//
// Protocolo pypilot (JSON-line sobre TCP):
//   - Cliente envía:  {"<path>": {"watch": <period_sec>}}\n
//   - Servidor envía: {"<path>": <value>}\n  (o {"<path>": {"value": <v>}})
//   - Múltiples paths en cada lado posible.
// Rev107: ampliada la lista de watches con paths conocidos de pypilot para
// debug: además de accel/gyro, pitch/roll/heading que SÍ existen seguro en
// pypilot — si llegan estos sabemos que el protocolo es correcto y que las
// que no llegan es porque pypilot no las publica (ej. accel en builds antiguos).
// Rev891: + imu.heel, which the IMU manager's pypilot source used to watch on
// its own (second) socket; that source is now fed from here.
const PYPILOT_WATCHES = ["imu.accel", "imu.gyro", "imu.pitch", "imu.roll", "imu.heading", "imu.heel"];
const PYPILOT_RECONNECT_MS = 5_000;
const PYPILOT_RAW_DEBUG_MS = 30_000;        // dump primeros 30 s de raw data al log
let _pypilotSocket: Socket | null = null;
let _pypilotBuffer = "";
let _pypilotConnected = false;
let _pypilotReconnect: NodeJS.Timeout | null = null;
let _pypilotLastMsgMs = 0;
let _pypilotHost = "";
let _pypilotPort = 23322;
let _pypilotEnabled = false;

let _pypilotConnectMs = 0;
let _pypilotRawSamples: string[] = [];      // expuesto en /api/pypilot/status

function _pypilotIsPathFresh(skPath: string, maxAgeMs = 10_000): boolean {
  try {
    const raw: any = app.getSelfPath(skPath);
    if (!raw) return false;
    const tsStr = (typeof raw === "object" && typeof raw.timestamp === "string") ? raw.timestamp : undefined;
    if (!tsStr) return false;
    const ts = Date.parse(tsStr);
    if (isNaN(ts)) return false;
    return (Date.now() - ts) < maxAgeMs;
  } catch { return false; }
}

function _pypilotEmitDelta(values: Array<{ path: string; value: any }>) {
  if (!values.length) return;
  try {
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{
        timestamp: new Date().toISOString() as Timestamp,
        values: values as any,
      }],
    };
    app.handleMessage(plugin.id, delta);
  } catch (e: any) {
    app.debug(`[IHM-PYPILOT] emit delta failed: ${e?.message || e}`);
  }
}

// Rev109 → Rev115: handler único name+value. Conversión a SK convention:
//   - imu.accel (G) → navigation.acceleration.{x,y,z} en m/s².
//   - imu.gyro (deg/s) → navigation.gyro.{x,y,z} en rad/s.
//
// pitch/roll/heading NO se republican: el plugin oficial de pypilot ya publica
// navigation.attitude como objeto composite ($source=pypilot, value={pitch,
// roll, yaw}). Hacerlo nosotros aquí solo introduce duplicados con $source
// distinto y NO resuelve el problema del lector — esos leaves no están
// disponibles vía REST; hay que leer el parent (ver _readAttitudeFromSK).
const PYPILOT_G_TO_MS2 = 9.80665;
const PYPILOT_DEG_TO_RAD = Math.PI / 180;

// Rev149 (bug fix): estas variables se usan en `_pypilotHandleNameValue`
// (más abajo) y en `_accelFromSKTick`. Antes estaban declaradas DESPUÉS de
// `_pypilotHandleNameValue`, provocando TDZ ReferenceError en runtime. Las
// muevo arriba con `var` para evitar futuros TDZ — `var` se hoista con
// undefined inicial, no entra en TDZ.
var _accelFromSKTimer: NodeJS.Timeout | null = null;
let _lastAccelFedFromBridgeMs: number = 0;
const _ACCEL_BRIDGE_FRESH_MS = 1500;

// Rev121: cache de attitude para alimentar Fase 1 directamente desde el bridge
// (bypass del SK polling). Cuando llegan imu.pitch/roll/heading actualizamos
// estos valores y pushamos un sample al _waveBuffer si tenemos los 3 cacheados.
const _bridgeAtt: { pitchDeg: number | null; rollDeg: number | null; headingDeg: number | null } = {
  pitchDeg: null, rollDeg: null, headingDeg: null,
};
function _maybeBridgePushAttitude() {
  if (_bridgeAtt.pitchDeg == null || _bridgeAtt.rollDeg == null || _bridgeAtt.headingDeg == null) return;
  const now = Date.now();
  // Rev460: alimentar siempre el audit (sin dedup) para medir tasa real.
  _recordImuAtt(_bridgeAtt.pitchDeg, _bridgeAtt.rollDeg, (_bridgeAtt.headingDeg + 360) % 360);
  // Dedup wave buffer: ignora si acabamos de meter una sample (<80 ms).
  if (_waveBuffer.length > 0 && now - _waveBuffer[_waveBuffer.length - 1].ts < 80) return;
  _waveBuffer.push({
    ts: now,
    pitchDeg: _bridgeAtt.pitchDeg,
    rollDeg: _bridgeAtt.rollDeg,
    headingDeg: (_bridgeAtt.headingDeg + 360) % 360,
  });
  while (_waveBuffer.length > 0 && now - _waveBuffer[0].ts > _WAVE_BUFFER_DUR_MS) {
    _waveBuffer.shift();
  }
  _capArr(_waveBuffer, 6000);   // Rev890
}
function _pypilotHandleNameValue(name: string, value: any) {
  _pypilotLastMsgMs = Date.now();
  // Rev891: feed the IMU manager's passive pypilot source (no 2nd socket).
  try { _imuManager?.ingestPypilot(_pypilotHost, name, value); } catch { /* never break the bridge */ }
  const values: Array<{ path: string; value: any }> = [];
  if (name === "imu.accel") {
    // Rev120: alimenta DIRECTAMENTE la integración (sin round-trip por SK,
    // que rechaza navigation.acceleration por schema). También emitimos a SK
    // por si otros plugins consumen — si falla silenciosamente, no afecta a
    // nuestra wave detection.
    const vec = Array.isArray(value) ? value : null;
    if (vec && vec.length >= 3) {
      const ax = Number(vec[0]) * PYPILOT_G_TO_MS2;
      const ay = Number(vec[1]) * PYPILOT_G_TO_MS2;
      const az = Number(vec[2]) * PYPILOT_G_TO_MS2;
      _feedAccelSample(ax, ay, az);
      _recordImuAcc(ax, ay, az);
      // Rev146: marca el feed para que el poller SK-agnóstico sepa cuándo
      // suprimir (evita double-feed cuando bridge pypilot y otro publisher
      // coexisten).
      _lastAccelFedFromBridgeMs = Date.now();
      if (!_pypilotIsPathFresh("navigation.acceleration")) {
        values.push({
          path: "navigation.acceleration",
          value: { x: ax, y: ay, z: az },
        });
      }
    }
  } else if (name === "imu.pitch") {
    // Rev121: alimenta directamente Fase 1 (wave attitude buffer) — bypass SK.
    const v = Number(value);
    if (Number.isFinite(v)) { _bridgeAtt.pitchDeg = v; _maybeBridgePushAttitude(); }
  } else if (name === "imu.roll") {
    const v = Number(value);
    if (Number.isFinite(v)) { _bridgeAtt.rollDeg = v; _maybeBridgePushAttitude(); }
  } else if (name === "imu.heading") {
    const v = Number(value);
    if (Number.isFinite(v)) { _bridgeAtt.headingDeg = v; _maybeBridgePushAttitude(); }
  } else if (name === "imu.gyro") {
    const vec = Array.isArray(value) ? value : null;
    if (vec && vec.length >= 3) {
      const gx = Number(vec[0]) * PYPILOT_DEG_TO_RAD;
      const gy = Number(vec[1]) * PYPILOT_DEG_TO_RAD;
      const gz = Number(vec[2]) * PYPILOT_DEG_TO_RAD;
      _recordImuGyr(gx, gy, gz);
      if (!_pypilotIsPathFresh("navigation.rateOfTurn")) {
        // navigation.gyro tampoco es schema oficial — usamos un path composite
        // similar para uniformidad.
        values.push({ path: "navigation.gyro", value: { x: gx, y: gy, z: gz } });
      }
    }
  }
  // imu.pitch / imu.roll / imu.heading se ignoran: pypilot plugin oficial ya
  // publica navigation.attitude composite. Nuestro sampler lee desde ahí.
  if (values.length) _pypilotEmitDelta(values);
}

// Rev115: helper para leer navigation.attitude. Pypilot publica como objeto
// composite con value:{pitch,roll,yaw}, NO como leaves individuales. SK no
// expone los sub-paths como leaves accesibles, por eso _skVal("navigation
// .attitude.pitch") devolvía null aunque los datos existían.
function _readAttitudeFromSK(): { pitchRad: number | null; rollRad: number | null; yawRad: number | null } {
  try {
    const raw: any = app.getSelfPath("navigation.attitude");
    if (raw && typeof raw === "object") {
      const v = (raw.value && typeof raw.value === "object") ? raw.value : raw;
      const p = (typeof v.pitch === "number") ? v.pitch : null;
      const r = (typeof v.roll === "number") ? v.roll : null;
      const y = (typeof v.yaw === "number") ? v.yaw : null;
      if (p != null || r != null || y != null) {
        return { pitchRad: p, rollRad: r, yawRad: y };
      }
    }
  } catch { /* ignore */ }
  return { pitchRad: null, rollRad: null, yawRad: null };
}

// Rev146: lectura de aceleración desde SK, agnóstica de la fuente. Funciona
// con CUALQUIER plugin que publique navigation.acceleration (BNO055 directo,
// MPU9250, IMU I2C nativo de OpenPlotter via pypilot localhost, TinyPilot
// dedicado vía nuestro bridge TCP, etc.). El handler del bridge pypilot
// llama directo a _feedAccelSample para latencia mínima; ESTA función
// existe como fallback para fuentes externas.
//
// Maneja los tres shapes SK que hemos visto en producción:
//   - composite: { value: { x, y, z }, timestamp, $source }
//   - leaves directos: navigation.acceleration.x.value, .y.value, .z.value
//   - parent con value plano (raras instalaciones de plugins viejos).
function _readAccelFromSK(): { ax: number | null; ay: number | null; az: number | null } {
  const extract = (node: any): number | null => {
    if (typeof node === "number") return node;
    if (node && typeof node === "object" && typeof node.value === "number") return node.value;
    return null;
  };
  try {
    const raw: any = app.getSelfPath("navigation.acceleration");
    if (raw && typeof raw === "object") {
      const v = (raw.value && typeof raw.value === "object") ? raw.value : raw;
      const ax = extract(v.x);
      const ay = extract(v.y);
      const az = extract(v.z);
      if (ax != null || ay != null || az != null) return { ax, ay, az };
    }
  } catch { /* ignore */ }
  // Fallback: leaves directos (publishers que sí los expongan así).
  return {
    ax: _skVal("navigation.acceleration.x").v,
    ay: _skVal("navigation.acceleration.y").v,
    az: _skVal("navigation.acceleration.z").v,
  };
}

// Rev149 (bug fix): declaraciones movidas ARRIBA en el fichero (línea ~3911)
// porque `_lastAccelFedFromBridgeMs` se USABA en `_pypilotHandleNameValue`
// (línea ~3954) ANTES de su declaración con `let`, provocando TDZ
// ReferenceError al arrancar el plugin si el bridge pypilot entregaba data
// en ese momento — eso abortaba la carga del módulo, dejando `let
// _garreoSilencedUntil = 0` sin ejecutar (línea ~4648), y CUALQUIER tick
// posterior de `evaluateAnchorWatch` reventaba en `_isGarreoSilenced`
// con el mismo TDZ. Resultado: rutas no registradas (404 en /api/shelter,
// /api/imu/status, /api/wind/boat, /api/env/sensors) y pánico cada 5 s.
// Las definiciones se mantienen abajo solo para la función auxiliar.
function _accelFromSKTick() {
  // Bridge mando: si ha metido data fresca, no leemos SK.
  if (Date.now() - _lastAccelFedFromBridgeMs < _ACCEL_BRIDGE_FRESH_MS) return;
  const a = _readAccelFromSK();
  if (a.ax == null && a.ay == null && a.az == null) return;
  _feedAccelSample(a.ax ?? 0, a.ay ?? 0, a.az ?? 0);
}

function _pypilotConnect() {
  if (!_pypilotEnabled || !_pypilotHost) return;
  if (_pypilotSocket) return;
  if (_pypilotReconnect) { clearTimeout(_pypilotReconnect); _pypilotReconnect = null; }
  app.debug(`[IHM-PYPILOT] connecting to ${_pypilotHost}:${_pypilotPort}`);
  const sock = new Socket();
  sock.setKeepAlive(true, 10_000);
  sock.setTimeout(60_000);
  _pypilotSocket = sock;
  _pypilotBuffer = "";
  sock.connect(_pypilotPort, _pypilotHost, () => {
    _pypilotConnected = true;
    _pypilotConnectMs = Date.now();
    _pypilotRawSamples = [];
    app.debug(`[IHM-PYPILOT] connected, sending watches: ${PYPILOT_WATCHES.join(", ")}`);
    // Rev111: formato real confirmado del source de pypilot/client.py:
    //   self.connection.write('watch=' + pyjson.dumps(self.wwatches) + '\n')
    // Donde wwatches es un dict {path: true|period_seconds|false}.
    // Es UNA sola línea con TODOS los watches en un dict JSON.
    //   true        → envía cada cambio
    //   <number>    → polling cada N segundos
    //   false       → cancela el watch
    // Las respuestas vienen como `<path>=<json_value>\n` (handler ya las parsea).
    try {
      const watchDict: Record<string, boolean> = {};
      for (const w of PYPILOT_WATCHES) watchDict[w] = true;
      sock.write(`watch=${JSON.stringify(watchDict)}\n`);
    } catch { /* ignore */ }
  });
  sock.on("data", (chunk: Buffer) => {
    const txt = chunk.toString("utf8");
    if (Date.now() - _pypilotConnectMs < PYPILOT_RAW_DEBUG_MS) {
      const lines = txt.split("\n");
      for (const l of lines) {
        const t = l.trim();
        if (!t) continue;
        if (_pypilotRawSamples.length < 30) _pypilotRawSamples.push(t.slice(0, 200));
      }
    }
    _pypilotBuffer += txt;
    if (_pypilotBuffer.length > 256 * 1024) _pypilotBuffer = _pypilotBuffer.slice(-64 * 1024);   // Rev890: no newline ever -> bounded
    const parts = _pypilotBuffer.split("\n");
    _pypilotBuffer = parts.pop() || "";
    for (const line of parts) {
      const t = line.trim();
      if (!t) continue;
      // Rev109: parser texto plano. Ignora errores del server. El valor tras
      // el primer '=' es JSON literal — escalar, vector o dict.
      if (t.startsWith("error=")) continue;
      const eqIdx = t.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = t.substring(0, eqIdx).trim();
      const valueStr = t.substring(eqIdx + 1);
      let value: any = valueStr;
      try { value = JSON.parse(valueStr); }
      catch { /* no JSON, conservar como string raw */ }
      _pypilotHandleNameValue(name, value);
    }
  });
  sock.on("error", (err: Error) => {
    app.debug(`[IHM-PYPILOT] socket error: ${err.message}`);
  });
  sock.on("timeout", () => {
    app.debug(`[IHM-PYPILOT] socket timeout (60 s sin datos), reconnecting`);
    try { sock.destroy(); } catch { /* ignore */ }
  });
  sock.on("close", () => {
    _pypilotConnected = false;
    _pypilotSocket = null;
    if (_pypilotEnabled) {
      _pypilotReconnect = setTimeout(_pypilotConnect, PYPILOT_RECONNECT_MS);
    }
  });
}

function _pypilotDisconnect() {
  _pypilotDisconnectCount++;
  // Rev127: stack trace para identificar quién lo llama y cuándo. Si vemos
  // que disconnect se dispara espontáneamente sabremos por dónde mirar.
  _pypilotLastDisconnectStack = (new Error("disconnect-trace")).stack?.split("\n").slice(1, 5).join(" | ") || "";
  app.debug(`[IHM-PYPILOT] disconnect #${_pypilotDisconnectCount} called from: ${_pypilotLastDisconnectStack}`);
  _pypilotEnabled = false;
  if (_pypilotReconnect) { clearTimeout(_pypilotReconnect); _pypilotReconnect = null; }
  if (_pypilotSocket) {
    try { _pypilotSocket.destroy(); } catch { /* ignore */ }
    _pypilotSocket = null;
  }
  _pypilotConnected = false;
}

// Rev127: self-healing — cada 30 s, si el estado está vacío pero el fichero
// de respaldo tiene config válida, re-aplica. Soluciona el caso "algo resetea
// el estado a enabled=false y nunca se recupera".
// Rev146 (audit fix): ref guardada para limpiar en stop().
if (_pypilotSelfHealTimer) clearInterval(_pypilotSelfHealTimer);
_pypilotSelfHealTimer = setInterval(() => {
  if (_pypilotEnabled && _pypilotConnected) return;          // todo bien
  if (_pypilotEnabled && (_pypilotSocket || _pypilotReconnect)) return;  // reconexión en curso
  const fsConfig = _loadPypilotConfig();
  if (fsConfig && fsConfig.host && fsConfig.enabled) {
    app.debug(`[IHM-PYPILOT] self-heal: estado caído (enabled=${_pypilotEnabled} host="${_pypilotHost}"), re-aplicando del fichero`);
    _pypilotApplyConfig(true, fsConfig.host, fsConfig.port);
  }
}, 30_000);

// Rev124: persistencia config pypilot via fs sync (bypass ihmCache que tiene
// problemas de scope en este try-block). Escritura inmediata + lectura
// síncrona en cada init. Sobrevive a reinicios del plugin.
function _pypilotConfigFile(): string {
  return path.join(app.getDataDirPath(), "pypilot-config.json");
}
function _savePypilotConfig(config: { enabled: boolean; host: string; port: number }) {
  try {
    fs.writeFileSync(_pypilotConfigFile(), JSON.stringify(config, null, 2));
    app.debug(`[IHM-PYPILOT] config persistida a ${_pypilotConfigFile()}`);
  } catch (e: any) {
    app.debug(`[IHM-PYPILOT] save config failed: ${e?.message || e}`);
  }
}
function _loadPypilotConfig(): { enabled: boolean; host: string; port: number } | null {
  try {
    const fp = _pypilotConfigFile();
    if (!fs.existsSync(fp)) return null;
    const raw = fs.readFileSync(fp, "utf8");
    const obj = JSON.parse(raw);
    if (obj && typeof obj.host === "string") {
      return {
        enabled: !!obj.enabled,
        host: String(obj.host),
        port: Number(obj.port) || 23322,
      };
    }
  } catch (e: any) {
    app.debug(`[IHM-PYPILOT] load config failed: ${e?.message || e}`);
  }
  return null;
}

// Rev127: contadores diag para detectar quién resetea el estado.
let _pypilotApplyCount = 0;
let _pypilotDisconnectCount = 0;
let _pypilotLastDisconnectStack = "";

// Aplica una configuración pypilot: reconecta si los valores cambian.
function _pypilotApplyConfig(enabled: boolean, host: string, port: number) {
  _pypilotApplyCount++;
  app.debug(`[IHM-PYPILOT] applyConfig #${_pypilotApplyCount} enabled=${enabled} host="${host}" port=${port}`);
  const same = _pypilotEnabled === enabled && _pypilotHost === host && _pypilotPort === port;
  if (same && (enabled === !!_pypilotSocket)) return;
  _pypilotDisconnect();
  _pypilotEnabled = enabled;
  _pypilotHost = host;
  _pypilotPort = port;
  if (enabled && host) {
    _pypilotConnect();
  }
}

// Initialize bridge from plugin config. Re-callable if user toggles settings.
// Rev124: persistencia via fs sync (bypass ihmCache). Si SK config vacía,
// leemos el JSON de respaldo inmediatamente y aplicamos. Si SK nos pasa
// config válida, sobrescribimos el JSON para próximas veces.
function _pypilotInit(props: any) {
  const enabled = Boolean(props?.pypilotEnabled);
  const host = String(props?.pypilotHost ?? "").trim();
  const port = Math.max(1, Math.min(65535, Number(props?.pypilotPort) || 23322));
  app.debug(`[IHM-PYPILOT] init invocado con props.pypilotEnabled=${enabled} host="${host}" port=${port}`);
  if (host) {
    app.debug(`[IHM-PYPILOT] aplicando config de SK + persistiendo a ${_pypilotConfigFile()}`);
    _pypilotApplyConfig(enabled, host, port);
    _savePypilotConfig({ enabled, host, port });
    return;
  }
  app.debug(`[IHM-PYPILOT] SK config vacía → intentando fallback ${_pypilotConfigFile()}`);
  const saved = _loadPypilotConfig();
  if (saved && saved.host) {
    app.debug(`[IHM-PYPILOT] fallback fs OK: ${saved.host}:${saved.port} enabled=${saved.enabled}`);
    _pypilotApplyConfig(saved.enabled, saved.host, saved.port);
    return;
  }
  // Rev644 (feedback Pablo + Carlos: "el bridge pypilot viene apagado por
  // defecto — todo el sistema de olas queda mudo hasta que el usuario
  // descubra el toggle en Plugin Config"). Auto-detect: probe rápido a
  // localhost:23322. Si abre el socket TCP en <1500 ms, asumimos que hay
  // pypilot local corriendo y auto-enable el bridge. Persiste la config
  // para no re-probar cada arranque. Cero side-effects si el socket no
  // responde: bridge queda como estaba (apagado, esperando config manual).
  app.debug(`[IHM-PYPILOT] fallback fs FAIL. Probando auto-detect en localhost:23322…`);
  const probe = new Socket();
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    try { probe.destroy(); } catch { /* ignore */ }
    app.debug(`[IHM-PYPILOT] auto-detect: timeout (no hay pypilot en localhost). Bridge queda apagado.`);
  }, 1500);
  probe.once("connect", () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { probe.destroy(); } catch { /* ignore */ }
    app.debug(`[IHM-PYPILOT] auto-detect OK → activando bridge localhost:23322 y persistiendo.`);
    _pypilotApplyConfig(true, "localhost", 23322);
    _savePypilotConfig({ enabled: true, host: "localhost", port: 23322 });
  });
  probe.once("error", () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    app.debug(`[IHM-PYPILOT] auto-detect: no responde (ECONNREFUSED / no route). Bridge queda apagado.`);
  });
  probe.connect(23322, "localhost");
}

// Rev126: endpoint diagnóstico — expone la causa raíz del problema "tengo
// que dar Save tras cada deploy". Las vars _pypilotLastInitProps/Ms vienen
// declaradas en outer scope para que start() las asigne.
// Rev106: enganchar los forward-decls del outer scope a las funciones reales.
// Esto se evalúa una vez al cargar el módulo (cuando se ejecuta el try-block
// expressApp). A partir de ahí, start() y stop() pueden invocar el bridge.
_pypilotInitOuter = _pypilotInit;
_pypilotBridgeHostOuter = () => (_pypilotEnabled && _pypilotHost) ? _pypilotHost : "";
_pypilotDisconnectOuter = _pypilotDisconnect;

expressApp.get("/signalk-mareas-ihm/api/pypilot/status", (_req: any, res: any) => {
  res.json({
    enabled: _pypilotEnabled,
    host: _pypilotHost,
    port: _pypilotPort,
    connected: _pypilotConnected,
    connectedSinceMs: _pypilotConnectMs ? Date.now() - _pypilotConnectMs : null,
    lastMsgAgeMs: _pypilotLastMsgMs ? Date.now() - _pypilotLastMsgMs : null,
    watches: PYPILOT_WATCHES,
    rawSamples: _pypilotRawSamples,           // Rev107: primeras N líneas crudas para debug
  });
});

// Rev126: diagnóstico — qué vio el plugin la última vez que SK lo arrancó,
// qué hay en el JSON de respaldo, dónde está el fichero. Permite ver si la
// causa raíz es "SK no persiste props" o "el JSON no se está leyendo".
expressApp.get("/signalk-mareas-ihm/api/pypilot/diag", (_req: any, res: any) => {
  let fileExists = false;
  let fileContent: any = null;
  let fileSize: number | null = null;
  try {
    const fp = _pypilotConfigFile();
    if (fs.existsSync(fp)) {
      fileExists = true;
      const stat = fs.statSync(fp);
      fileSize = stat.size;
      fileContent = JSON.parse(fs.readFileSync(fp, "utf8"));
    }
  } catch (e: any) {
    fileContent = `READ_ERROR: ${e?.message || e}`;
  }
  res.json({
    configFile: _pypilotConfigFile(),
    fileExists,
    fileSize,
    fileContent,
    lastInitMs: _pypilotLastInitMs,
    lastInitAgeMs: _pypilotLastInitMs ? Date.now() - _pypilotLastInitMs : null,
    lastInitProps: _pypilotLastInitProps,
    currentRuntime: {
      enabled: _pypilotEnabled,
      host: _pypilotHost,
      port: _pypilotPort,
      connected: _pypilotConnected,
    },
    // Rev127: contadores para detectar resets espontáneos
    applyCount: _pypilotApplyCount,
    disconnectCount: _pypilotDisconnectCount,
    lastDisconnectStack: _pypilotLastDisconnectStack,
  });
});

// Rev147: ImuManager status — devuelve fuente activa, fuentes detectadas,
// calidades, edad de muestras y config. Pensado para un "wizard" de primera
// instalación en el visor: el usuario puede ver de un vistazo qué tiene
// disponible y forzar una fuente concreta si quiere.
expressApp.get("/signalk-mareas-ihm/api/imu/status", (_req: any, res: any) => {
  if (!_imuManager) {
    res.json({ available: false, reason: "ImuManager not started yet" });
    return;
  }
  res.json(_imuManager.status());
});

// Rev147: trigger manual del auto-detect. UI puede llamar a esto cuando el
// usuario aprieta "Buscar IMU otra vez" tras cambiar el cableado o IP.
expressApp.post("/signalk-mareas-ihm/api/imu/scan", requireControlAccess, async (_req: any, res: any) => {
  if (!_imuManager) {
    res.status(503).json({ ok: false, error: "ImuManager not ready" });
    return;
  }
  try {
    await _imuManager.triggerAutoDetect();
    res.json({ ok: true, status: _imuManager.status() });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message ?? String(e) });
  }
});

expressApp.get("/signalk-mareas-ihm/api/wind/boat", (_req: any, res: any) => {
  const w = _getBoatWind();
  if (!w) {
    res.json({ available: false, source: null });
    return;
  }
  /* Rev567 (feedback Carlos: "racha de los últimos 23 minutos"): añadidos
     campos gustKt + gustAvailable al endpoint /wind/boat — antes sólo
     existían en /env/sensors así que el widget de viento del bottom-bar
     no podía pintar la racha. Prioridad: sensor estándar SK
     environment.wind.gust; fallback al rolling max del speedKt en la
     ventana 23 min (_gustBuffer / _getGustKt). */
  let gustKt: number | null = null;
  let gustAvailable = false;
  try {
    const now = Date.now();
    const gust = _skVal("environment.wind.gust");
    if (typeof gust.v === "number" && (gust.ts === 0 || now - gust.ts < 60_000)) {
      gustKt = gust.v * 1.94384;
      gustAvailable = true;
    } else {
      /* Rev571 (feedback Carlos: "no sale del tiron"): threshold 30→5
         muestras para que aparezca tras 5 s del arranque, no 30 s. */
      const rolling = _getGustKt();
      if (rolling != null && _gustBuffer.length >= 5) {
        gustKt = rolling;
        gustAvailable = true;
      }
    }
  } catch { /* defensive */ }
  res.json({
    available: true,
    source: "boat",
    dirFromDeg: w.dirFromDeg,
    speedKt: w.speedKt,
    gustKt,
    gustAvailable,
    ageMs: w.ageMs,
    headingMagDeg: w.headingMagDeg,
    apparentAngleDeg: w.apparentAngleDeg,
    ttlMs: _BOAT_WIND_TTL_MS,
  });
});

// Rev140: lecturas de sensores SK distintos del viento — racha,
// temp aire (environment.outside.temperature en Kelvin) y temp agua
// (environment.water.temperature en Kelvin). Devolvemos cada flag de
// disponibilidad independiente: temp aire puede estar fresca pero temp
// agua no, etc. TTL liberal porque estas magnitudes cambian despacio.
expressApp.get("/signalk-mareas-ihm/api/env/sensors", (_req: any, res: any) => {
  const now = Date.now();
  const TTL_TEMP_MS = 300_000;
  const TTL_GUST_MS = 60_000;

  const TTL_PRESSURE_MS = 600_000;
  const out: {
    tempAirC: number | null; tempAirAvailable: boolean;
    tempWaterC: number | null; tempWaterAvailable: boolean;
    gustKt: number | null; gustAvailable: boolean;
    pressureHpa: number | null; pressureAvailable: boolean;
    ttlTempMs: number; ttlGustMs: number; ttlPressureMs: number;
  } = {
    tempAirC: null, tempAirAvailable: false,
    tempWaterC: null, tempWaterAvailable: false,
    gustKt: null, gustAvailable: false,
    pressureHpa: null, pressureAvailable: false,
    ttlTempMs: TTL_TEMP_MS, ttlGustMs: TTL_GUST_MS, ttlPressureMs: TTL_PRESSURE_MS,
  };

  const air = _skVal("environment.outside.temperature");
  if (typeof air.v === "number" && (air.ts === 0 || now - air.ts < TTL_TEMP_MS)) {
    out.tempAirC = air.v - 273.15;
    out.tempAirAvailable = true;
  }
  const water = _skVal("environment.water.temperature");
  if (typeof water.v === "number" && (water.ts === 0 || now - water.ts < TTL_TEMP_MS)) {
    out.tempWaterC = water.v - 273.15;
    out.tempWaterAvailable = true;
  }
  // Presión atmosférica: estándar SK environment.outside.pressure en Pa. Algunos
  // plugins emiten en navigation.atmosphericPressure (no estándar) — intentamos
  // ambos. Conversión Pa → hPa = /100. TTL 10 min porque cambia despacio.
  const press = _skVal("environment.outside.pressure");
  let pPa = (typeof press.v === "number" && (press.ts === 0 || now - press.ts < TTL_PRESSURE_MS)) ? press.v : null;
  if (pPa == null) {
    const press2 = _skVal("navigation.atmosphericPressure");
    if (typeof press2.v === "number" && (press2.ts === 0 || now - press2.ts < TTL_PRESSURE_MS)) pPa = press2.v;
  }
  if (pPa != null && pPa > 50000 && pPa < 110000) { // sanity check 500-1100 hPa
    out.pressureHpa = pPa / 100;
    out.pressureAvailable = true;
  }
  // Gust: prioridad al path SK estándar environment.wind.gust si algún plugin
  // lo emite; si no, calculamos racha como pico de speedApparent en los
  // últimos 10 min (estándar meteorológico). El badge "Veleta" sale en ambos
  // casos porque la fuente es el sensor del barco en los dos.
  const gust = _skVal("environment.wind.gust");
  if (typeof gust.v === "number" && (gust.ts === 0 || now - gust.ts < TTL_GUST_MS)) {
    out.gustKt = gust.v * 1.94384;
    out.gustAvailable = true;
  } else {
    /* Rev571 (feedback Carlos: "no sale del tiron"): threshold bajado de
       30→5 muestras (~5s) para que la racha aparezca casi al instante tras
       el arranque del plugin. Con solo 5 muestras el rolling max ya es
       informativo (al menos refleja viento de los últimos segundos). */
    const rolling = _getGustKt();
    if (rolling != null && _gustBuffer.length >= 5) {
      out.gustKt = rolling;
      out.gustAvailable = true;
    }
  }
  res.json(out);
});

// Force a refresh — useful for visor "actualizar" button or testing.
expressApp.post("/signalk-mareas-ihm/api/weather/refresh", requireControlAccess, async (_req: any, res: any) => {
  await updateWeather();
  res.json({ ok: true, advisory: _lastAdvisory, fetchedAt: _lastWeather?.fetchedAt ?? null });
});

// Rev834: self MMSI — get/set. Devuelve el MMSI del propio barco y la
// fuente (config manual / selfId / SK / ninguna). Se usa en el wizard para
// que el usuario confirme el MMSI y, si no se detecta, lo introduzca a
// mano. El filtro AIS (evaluator + list builder + _aisDBUpdate) se apoya
// en este valor para NO mostrar el propio barco como target.
expressApp.get("/signalk-mareas-ihm/api/config/self-mmsi", (_req: any, res: any) => {
  const mmsi = _getSelfMmsi();
  const source = _getSelfMmsiSource();
  res.json({ mmsi, source, override: _selfMmsiOverride });
});
expressApp.post("/signalk-mareas-ihm/api/config/self-mmsi", requireControlAccess, async (req: any, res: any) => {
  const raw = req?.body?.mmsi;
  if (raw == null || raw === "") {
    _selfMmsiOverride = null;
    _invalidateSelfMmsiCache();
    try { await ihmCache.set("selfMmsi", ""); } catch { /* ignore */ }
    return res.json({ ok: true, mmsi: _getSelfMmsi(), source: _getSelfMmsiSource() });
  }
  const s = String(raw).trim();
  if (!/^\d{9}$/.test(s)) {
    return res.status(400).json({ ok: false, error: "invalid_mmsi", message: "MMSI must be 9 digits" });
  }
  _selfMmsiOverride = s;
  _invalidateSelfMmsiCache();
  try { await ihmCache.set("selfMmsi", s); } catch { /* ignore */ }
  /* Rev834: si el MMSI recién configurado ya estaba en _aisKnownDB como target
     (falso positivo previo), lo eliminamos para que no siga apareciendo en el
     listado / no vuelva a disparar alarmas. */
  if (_aisKnownDB[s]) {
    delete _aisKnownDB[s];
    _aisKnownDBDirty = true;
  }
  /* Rev835: propagar el MMSI al bus SignalK como delta self, para que
     otros consumidores (Freeboard, WilhelmSK, KIP, plugins terceros) tengan
     el mismo valor y el próximo restart lo lea desde SK directamente sin
     necesitar el override manual. */
  try {
    const delta: any = {
      context: ("vessels." + app.selfId),
      updates: [{
        timestamp: new Date().toISOString(),
        values: [{ path: "", value: { mmsi: s } }],
      }],
    };
    app.handleMessage(plugin.id, delta);
    app.debug(`[IHM-SELF-MMSI] published to SK self: ${s}`);
  } catch (e: any) {
    app.debug(`[IHM-SELF-MMSI] publish to SK failed: ${e?.message ?? e}`);
  }
  res.json({ ok: true, mmsi: _getSelfMmsi(), source: _getSelfMmsiSource() });
});

/* Rev835 (feedback Carlos "copia todos los campos que tenemos en SignalK; y
   si no hay campo en SK, y lo escribimos en el wizard, rellenamos el dato de
   SK"): Vessel Base Data unificado. Espeja el bloque "Vessel Base Data" de
   la UI admin de SignalK (Name, MMSI, Call Sign, Ship Type, Draft, Length,
   Beam, Height, GPS Distance From Bow, GPS Distance From Center). GET lee
   los valores actuales del bus. POST publica deltas self para los campos
   que el usuario nos pase — SK pasa a ser la fuente única de verdad. */
type _VbdFieldSpec = { key: string; skPath: string; type: "string" | "number"; publishAs?: "self-root" | "path"; };
const _VBD_FIELDS: _VbdFieldSpec[] = [
  { key: "name",       skPath: "name",                       type: "string", publishAs: "self-root" },
  { key: "mmsi",       skPath: "mmsi",                       type: "string", publishAs: "self-root" },
  { key: "callsign",   skPath: "communication.callsignVhf",  type: "string", publishAs: "self-root" },
  { key: "shipType",   skPath: "design.aisShipType",         type: "number" },
  { key: "draft",      skPath: "design.draft",               type: "number" },
  { key: "length",     skPath: "design.length.overall",      type: "number" },
  { key: "beam",       skPath: "design.beam",                type: "number" },
  { key: "height",     skPath: "design.airHeight",           type: "number" },
  { key: "fromBow",    skPath: "sensors.gps.fromBow",        type: "number" },
  { key: "fromCenter", skPath: "sensors.gps.fromCenter",     type: "number" },
];
function _skUnwrap(v: any): any {
  if (v == null) return null;
  if (typeof v !== "object") return v;
  /* Unwrap patrones habituales. */
  if ("overall" in v && (v as any).overall != null) return (v as any).overall;
  if ("maximum" in v && (v as any).maximum != null) return (v as any).maximum;
  if ("current" in v && (v as any).current != null) return (v as any).current;
  if ("id" in v && typeof (v as any).id === "number") return (v as any).id;
  return v;
}
function _skReadPath(path: string): any {
  /* Rev837 (feedback Carlos "sigue sin chupar el dato de SK" para length):
     SK server no siempre resuelve paths con punto DENTRO de un value objeto
     (p.ej. "design.length.overall" devuelve null porque design.length.value
     es un objeto {overall:9}, y overall no es un sub-path SK real). Estrategia:
     1) Prueba el path completo.
     2) Si null y contiene ".", ve cortando el último segmento y baja manualmente
        por el objeto (value.subKey.subKey…). */
  try {
    const raw: any = (app as any).getSelfPath?.(path);
    if (raw != null) {
      if (typeof raw === "object" && "value" in raw) {
        const v = (raw as any).value;
        return _skUnwrap(v);
      }
      return raw;
    }
    /* Fallback: reducir el path pieza a pieza. */
    const parts = path.split(".");
    for (let cut = parts.length - 1; cut >= 1; cut--) {
      const base = parts.slice(0, cut).join(".");
      const rest = parts.slice(cut);
      const rawBase: any = (app as any).getSelfPath?.(base);
      if (rawBase == null) continue;
      let node: any = (typeof rawBase === "object" && "value" in rawBase) ? (rawBase as any).value : rawBase;
      for (const k of rest) {
        if (node == null || typeof node !== "object") { node = null; break; }
        node = (node as any)[k];
      }
      if (node != null) return _skUnwrap(node);
    }
    return null;
  } catch { return null; }
}
expressApp.get("/signalk-mareas-ihm/api/config/vessel-base", (_req: any, res: any) => {
  const out: Record<string, { value: any; hasValue: boolean }> = {};
  for (const f of _VBD_FIELDS) {
    const v = _skReadPath(f.skPath);
    const hasValue = v != null && v !== "" && !(typeof v === "number" && !isFinite(v));
    out[f.key] = { value: hasValue ? v : null, hasValue };
  }
  res.json({ fields: out, selfId: (app as any).selfId ?? null });
});
/* Rev842 (feedback Carlos "solo refresca si se hace un restart del server"):
   editar el archivo baseDeltas.json a mano NO basta — SK server solo relee
   ese fichero al arrancar. Para que el cambio aparezca en admin UI SIN
   restart hay que:
   1. Actualizar el `app.config.baseDeltaEditor` in-memory (mismo objeto que
      lee admin UI).
   2. Persistir con `baseDeltaEditor.save()` para que sobreviva el próximo
      reboot.
   3. Reemitir los deltas al bus con `$source: 'defaults'` para que el árbol
      vivo también refleje el cambio. Es el mismo patrón exacto que usa la
      función interna sendBaseDeltas() de SK server. */
function _skBaseDeltasPath(): string {
  const dataDir = app.getDataDirPath();
  return path.join(path.dirname(path.dirname(dataDir)), "baseDeltas.json");
}
/* Nombre canónico AIS ITU-R M.1371 usado por SK schema. */
function _aisShipTypeCanonName(code: number): string {
  const map: Record<number, string> = {
    30: "Fishing", 31: "Towing", 32: "Towing (long/wide)",
    33: "Dredging or underwater ops", 34: "Diving ops", 35: "Military ops",
    36: "Sailing", 37: "Pleasure Craft",
    50: "Pilot Vessel", 51: "Search and Rescue vessel", 52: "Tug",
    53: "Port Tender", 54: "Anti-pollution equipment", 55: "Law Enforcement",
    58: "Medical Transport",
  };
  if (map[code]) return map[code];
  if (code >= 40 && code <= 49) return "High Speed Craft";
  if (code >= 60 && code <= 69) return "Passenger";
  if (code >= 70 && code <= 79) return "Cargo";
  if (code >= 80 && code <= 89) return "Tanker";
  return "Other";
}
/* Rev893 (B-A1): forma canónica SK de cada campo, la misma que escribe el
   admin UI (serverroutes.js): eslora {overall}, calado {maximum}, tipo AIS
   {id, name}. Antes la eslora iba a 'design.length.overall' = número (el
   wrap comparaba con 'design.length' y no se aplicaba nunca) y el calado y
   el tipo salían sin envolver en el delta en vivo. */
function _vbdCanonical(skPath: string, value: any): { path: string; value: any } {
  if (skPath === "design.length.overall") return { path: "design.length", value: { overall: value } };
  if (skPath === "design.draft") return { path: "design.draft", value: { maximum: value } };
  if (skPath === "design.aisShipType") return { path: "design.aisShipType", value: { id: value, name: _aisShipTypeCanonName(value) } };
  return { path: skPath, value };
}
/* Aplica los cambios al baseDeltaEditor del server (in-memory) + persiste
   al archivo + re-emite al bus con source 'defaults'. Todo atómico. */
async function _applyBaseDeltaEdit(
  selfRootValues: Record<string, any>,
  pathValues: Array<{ path: string; value: any }>,
): Promise<void> {
  const editor: any = (app as any)?.config?.baseDeltaEditor;
  if (!editor || typeof editor.setSelfValue !== "function") {
    /* Fallback: SK viejo sin editor expuesto → escribir al archivo directamente.
       (Requerirá restart para verse en admin UI, pero al menos persiste.) */
    app.debug(`[IHM-VBD] baseDeltaEditor no disponible; fallback a escribir archivo`);
    return;
  }
  /* --- Self-root fields (name, mmsi, callsign). --- */
  if (selfRootValues.name != null) editor.setSelfValue("name", selfRootValues.name);
  if (selfRootValues.mmsi != null) editor.setSelfValue("mmsi", selfRootValues.mmsi);
  if (selfRootValues.callsign != null) {
    /* Rev893 (B-A1): como el admin UI de SK - "communication" sin punto va
       al objeto raíz (path ''). La entrada punteada antigua
       'communication.callsignVhf' = string chocaba al arrancar con la de la
       raíz ("Cannot create property 'meta' on string"): se quita. */
    editor.setSelfValue("communication", { callsignVhf: selfRootValues.callsign });
    editor.removeSelfValue("communication.callsignVhf");
  }
  /* --- Path values, ya en forma canónica (_vbdCanonical). --- */
  for (const pv of pathValues) {
    editor.setSelfValue(pv.path, pv.value);
    if (pv.path === "design.length") editor.removeSelfValue("design.length.overall");   // Rev893
  }
  /* Rev843: usar el propio módulo config.js de signalk-server (misma función
     interna que llama admin UI). handleMessage("defaults", …) hecho desde el
     plugin no llegaba a mover el $source defaults del bus (SK lo re-etiqueta
     como mareas-ihm) → admin UI mostraba el valor viejo. sendBaseDeltas()
     del server ejecuta en el contexto correcto y sí actualiza. */
  let usedInternalHelper = false;
  try {
    const { createRequire } = await import("module");
    const req = createRequire(import.meta.url);
    /* Resolver relative al proceso SK server, no al plugin. */
    const cfgPath = req.resolve("signalk-server/dist/config/config.js", { paths: [process.cwd(), "/usr/lib/node_modules", "/usr/local/lib/node_modules"] });
    const skConfig: any = req(cfgPath);
    if (typeof skConfig.sendBaseDeltas === "function") {
      skConfig.sendBaseDeltas(app);
      usedInternalHelper = true;
    }
    if (typeof skConfig.writeBaseDeltasFile === "function") {
      try { await skConfig.writeBaseDeltasFile(app); }
      catch { skConfig.writeBaseDeltasFile(app); /* algunos returns void */ }
    }
    /* Refrescar VESSEL_INFO (name/mmsi/uuid) igual que el endpoint admin. */
    try {
      (app as any).emit?.("serverevent", {
        type: "VESSEL_INFO",
        data: {
          name: editor.getSelfValue?.("name"),
          mmsi: editor.getSelfValue?.("mmsi"),
          uuid: editor.getSelfValue?.("uuid"),
        },
      });
    } catch { /* opcional */ }
  } catch (e: any) {
    app.debug(`[IHM-VBD] sk config module require failed: ${e?.message ?? e}`);
  }
  /* Fallbacks si el helper interno no está disponible: escribir el archivo
     directo + reemitir deltas al bus (el segundo probablemente no mueva el
     source defaults, pero al menos el archivo persiste). */
  if (!usedInternalHelper) {
    try {
      if (typeof editor.saveSync === "function") editor.saveSync(_skBaseDeltasPath());
      else if (typeof editor.save === "function") editor.save(_skBaseDeltasPath()).catch(() => {});
    } catch (e: any) {
      app.debug(`[IHM-VBD] baseDeltaEditor.save fallback failed: ${e?.message ?? e}`);
    }
    try {
      const copy = JSON.parse(JSON.stringify(editor.deltas ?? []));
      for (const delta of copy) {
        try { app.handleMessage("defaults", delta); } catch { /* per-delta safe */ }
      }
    } catch (e: any) {
      app.debug(`[IHM-VBD] re-emit defaults fallback failed: ${e?.message ?? e}`);
    }
  }
}
expressApp.post("/signalk-mareas-ihm/api/config/vessel-base", requireControlAccess, async (req: any, res: any) => {
  const body = req?.body ?? {};
  if (!body || typeof body !== "object") {
    return res.status(400).json({ ok: false, error: "invalid_body" });
  }
  const selfRootValues: Record<string, any> = {};
  const pathValues: Array<{ path: string; value: any }> = [];
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const f of _VBD_FIELDS) {
    if (!(f.key in body)) continue;
    let raw: any = body[f.key];
    if (raw === "" || raw == null) { skipped.push(f.key); continue; }
    if (f.type === "number") {
      const n = Number(raw);
      if (!isFinite(n)) { skipped.push(f.key); continue; }
      raw = n;
    } else {
      raw = String(raw).trim();
      if (!raw) { skipped.push(f.key); continue; }
      /* Validación específica para MMSI: 9 dígitos. */
      if (f.key === "mmsi" && !/^\d{9}$/.test(raw)) { skipped.push(f.key); continue; }
    }
    if (f.publishAs === "self-root") {
      selfRootValues[f.key] = raw;
    } else {
      pathValues.push(_vbdCanonical(f.skPath, raw));
    }
    applied.push(f.key);
  }
  /* Envío 1 (runtime, inmediato): valores en la raíz self (name, mmsi,
     callsign). Rev893: el indicativo va como communication.callsignVhf
     dentro del objeto raíz (identidad SK = path "" + objeto). */
  if (Object.keys(selfRootValues).length > 0) {
    try {
      const rootValue: Record<string, any> = {};
      if (selfRootValues.name != null) rootValue.name = selfRootValues.name;
      if (selfRootValues.mmsi != null) rootValue.mmsi = selfRootValues.mmsi;
      if (selfRootValues.callsign != null) rootValue.communication = { callsignVhf: selfRootValues.callsign };
      const d: any = {
        context: ("vessels." + app.selfId),
        updates: [{
          timestamp: new Date().toISOString(),
          values: [{ path: "", value: rootValue }],
        }],
      };
      app.handleMessage(plugin.id, d);
    } catch (e: any) { app.debug(`[IHM-VBD] self-root delta failed: ${e?.message ?? e}`); }
  }
  /* Envío 2 (runtime, inmediato): valores por path (design.*, sensors.*). */
  if (pathValues.length > 0) {
    try {
      const d: any = {
        context: ("vessels." + app.selfId),
        updates: [{
          timestamp: new Date().toISOString(),
          values: pathValues,
        }],
      };
      app.handleMessage(plugin.id, d);
    } catch (e: any) { app.debug(`[IHM-VBD] path delta failed: ${e?.message ?? e}`); }
  }
  /* Envío 3 (persistente + admin UI sin restart): actualizar el
     baseDeltaEditor del server, persistir al archivo y reemitir defaults.
     Ver _applyBaseDeltaEdit. */
  if (Object.keys(selfRootValues).length > 0 || pathValues.length > 0) {
    try {
      await _applyBaseDeltaEdit(selfRootValues, pathValues);
      app.debug(`[IHM-VBD] baseDelta editor + file updated (root=${Object.keys(selfRootValues).length}, paths=${pathValues.length})`);
    } catch (e: any) {
      app.debug(`[IHM-VBD] baseDeltaEditor apply failed: ${e?.message ?? e}`);
    }
  }
  /* Si el usuario mandó MMSI, actualizar el override interno para que el
     filtro AIS lo aplique inmediatamente (sin esperar a que SK re-emita). */
  if (applied.includes("mmsi")) {
    _selfMmsiOverride = String(body.mmsi).trim();
    _invalidateSelfMmsiCache();
    try { await ihmCache.set("selfMmsi", _selfMmsiOverride); } catch { /* ignore */ }
    if (_selfMmsiOverride && _aisKnownDB[_selfMmsiOverride]) {
      delete _aisKnownDB[_selfMmsiOverride];
      _aisKnownDBDirty = true;
    }
  }
  res.json({ ok: true, applied, skipped });
});
/* Rev893 (B-A1): versiones anteriores dejaron en baseDeltas.json
   'communication.callsignVhf' = string y 'design.length.overall' = número.
   SK funde antes el objeto raíz (communication: {callsignVhf}) y al aplicar
   la entrada punteada revienta con "Cannot create property 'meta' on string"
   en cada arranque. Se pasan a la forma del admin UI y se quitan; el
   arranque siguiente ya sale limpio. */
(() => {
  try {
    const editor: any = (app as any)?.config?.baseDeltaEditor;
    if (!editor || typeof editor.getSelfValue !== "function" || typeof editor.removeSelfValue !== "function") return;
    const fixed: string[] = [];
    const cs = editor.getSelfValue("communication.callsignVhf");
    if (cs != null) {
      const comm = editor.getSelfValue("communication");
      const commObj = comm && typeof comm === "object" ? comm : {};
      if (!commObj.callsignVhf) editor.setSelfValue("communication", { ...commObj, callsignVhf: String(cs) });
      editor.removeSelfValue("communication.callsignVhf");
      fixed.push("communication.callsignVhf");
    }
    const lo = editor.getSelfValue("design.length.overall");
    if (lo != null) {
      const len = editor.getSelfValue("design.length");
      const lenObj = len && typeof len === "object" ? len : {};
      if (lenObj.overall == null && isFinite(Number(lo))) editor.setSelfValue("design.length", { ...lenObj, overall: Number(lo) });
      editor.removeSelfValue("design.length.overall");
      fixed.push("design.length.overall");
    }
    if (!fixed.length) return;
    const file = _skBaseDeltasPath();
    if (typeof editor.saveSync === "function" && fs.existsSync(file)) editor.saveSync(file);
    console.log(`[IHM-VBD] baseDeltas.json: ${fixed.join(", ")} moved to the admin UI shape (B-A1)`);
  } catch (e: any) {
    app.debug(`[IHM-VBD] baseDeltas migration failed: ${e?.message ?? e}`);
  }
})();

// Rev60 (4B): shelter assessment + mask editing endpoints.
expressApp.get("/signalk-mareas-ihm/api/shelter", (_req: any, res: any) => {
  res.json({
    assessment: _lastShelter,
    mask: anchorWatch.shelterMask ?? emptyShelterMask(),
    /* Rev78: expose auto-detected mask so the visor can mark which sectors
       are MANUAL overrides (those that differ between user's current mask
       and the last auto-detected one). */
    autoMask: _lastAutoShelter?.mask ?? null,
    /* Rev821 (feedback GPT/Gemini + Carlos): observabilidad del último
       auto-detect. Sin estos datos el usuario no puede saber qué coord
       exacta y cuándo se calculó, y las discusiones se convierten en
       adivinanza. Incluye:
       - autoDetectPos: coord GPS usada en el último cálculo real.
       - autoDetectMs: timestamp epoch ms del último éxito.
       - autoDetectSource: "overpass" (fetch nuevo), "cache" (hit) o "stale-cache" (fallback tras fallo). */
    autoDetectPos: (_lastAutoShelter && (_lastAutoShelter as any).origin) ? {
      lat: (_lastAutoShelter as any).origin.lat,
      lng: (_lastAutoShelter as any).origin.lng,
    } : null,
    autoDetectMs: _lastAutoDetectMs || null,
    autoDetectSource: (_lastAutoShelter as any)?.source ?? null,
    /* Rev832: expuesto para que la UI decida si dispara auto-detect al abrir
       la ventana (skip si el usuario editó la rosa a mano). */
    manualEdited: _shelterManualEdited,
    sectorCount: SHELTER_SECTOR_COUNT,
    sectorLabels: ["N","NNE","NE","ENE","E","ESE","SE","SSE","S","SSW","SW","WSW","W","WNW","NW","NNW"],
  });
});

// Body: { mask: boolean[16] } — set all 16 sectors at once. Persisted as part
// of anchorWatch state, recomputes assessment immediately against last forecast.
expressApp.post("/signalk-mareas-ihm/api/shelter/mask", requireControlAccess, async (req: any, res: any) => {
  const m = req?.body?.mask;
  if (!Array.isArray(m) || m.length !== SHELTER_SECTOR_COUNT) {
    return res.status(400).json({ error: `mask must be an array of ${SHELTER_SECTOR_COUNT} booleans` });
  }
  anchorWatch.shelterMask = m.map((v: any) => !!v);
  _shelterManualEdited = true;
  await ihmCache.set("anchorWatch", anchorWatch).catch(() => {});
  _recomputeShelter();
  broadcastSSE("shelter");
  /* Rev834 (feedback Carlos "flicker Detectado -> Marcado"): devolver
     manualEdited=true en la respuesta para que el visor lo aplique al cache
     local en el mismo tick del render, sin esperar al siguiente SSE. */
  res.json({ ok: true, mask: anchorWatch.shelterMask, assessment: _lastShelter, manualEdited: true });
});

// Toggle a single sector. Body: { index: 0..15 } — flips that sector.
expressApp.post("/signalk-mareas-ihm/api/shelter/toggle", requireControlAccess, async (req: any, res: any) => {
  const idx = Number(req?.body?.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= SHELTER_SECTOR_COUNT) {
    return res.status(400).json({ error: `index must be 0..${SHELTER_SECTOR_COUNT - 1}` });
  }
  if (!Array.isArray(anchorWatch.shelterMask) || anchorWatch.shelterMask.length !== SHELTER_SECTOR_COUNT) {
    anchorWatch.shelterMask = emptyShelterMask();
  }
  anchorWatch.shelterMask[idx] = !anchorWatch.shelterMask[idx];
  _shelterManualEdited = true;
  await ihmCache.set("anchorWatch", anchorWatch).catch(() => {});
  _recomputeShelter();
  broadcastSSE("shelter");
  res.json({ ok: true, mask: anchorWatch.shelterMask, assessment: _lastShelter, manualEdited: true });
});

// Rev68/Rev69/Rev70: auto-detect shelter from OSM coastline at current GPS /
// anchor position. Replaces shelterMask with auto-detected one, clears
// manual-edited flag. On Overpass failure, returns 503 with details.
// Accepts optional `dist` (nm) in body or query string to override the
// default 0.75 nm — useful for narrow anchorages or open coasts.
expressApp.post("/signalk-mareas-ihm/api/shelter/auto-detect", requireControlAccess, async (req: any, res: any) => {
  try {
    let lat: number | undefined;
    let lng: number | undefined;
    if (anchorWatch.anchorPosition) {
      lat = anchorWatch.anchorPosition.lat;
      lng = anchorWatch.anchorPosition.lng;
    } else {
      const pos: any = app.getSelfPath("navigation.position.value") || app.getSelfPath("navigation.position");
      lat = pos?.latitude ?? pos?.value?.latitude;
      lng = pos?.longitude ?? pos?.value?.longitude;
    }
    if (typeof lat !== "number" || typeof lng !== "number") {
      return res.status(400).json({ ok: false, error: "no GPS / anchor position available" });
    }
    // Override shelter distance from body or query (clamped to sensible range)
    const distRaw = Number(req?.body?.dist ?? req?.query?.dist);
    const distNm = isFinite(distRaw) && distRaw > 0
      ? Math.min(3, Math.max(0.2, distRaw))
      : undefined;
    const result = await detectShelterFromCoastline(lat, lng, ihmCache, app, distNm);
    if (isAutoShelterError(result)) {
      return res.status(503).json({
        ok: false,
        error: result.reason,
        attempts: result.attempts,
        position: { lat, lng },
      });
    }
    _lastAutoShelter = result;
    anchorWatch.shelterMask = [...result.mask];
    _shelterManualEdited = false;
    await ihmCache.set("anchorWatch", anchorWatch).catch(() => {});
    _recomputeShelter();
    broadcastSSE("shelter");
    res.json({
      ok: true,
      mask: anchorWatch.shelterMask,
      assessment: _lastShelter,
      auto: result,
    });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

// Adjust advisory thresholds at runtime. Body: { windWarnKt?, gustWarnKt?,
// waveWarnM?, pressureDropWarnHpa3h? }. Persisted to cache.
expressApp.post("/signalk-mareas-ihm/api/weather/thresholds", requireControlAccess, async (req: any, res: any) => {
  const b = req?.body ?? {};
  if (typeof b.windWarnKt === "number" && b.windWarnKt > 0) _weatherThresholds.windWarnKt = b.windWarnKt;
  if (typeof b.gustWarnKt === "number" && b.gustWarnKt > 0) _weatherThresholds.gustWarnKt = b.gustWarnKt;
  if (typeof b.waveWarnM === "number" && b.waveWarnM > 0) _weatherThresholds.waveWarnM = b.waveWarnM;
  if (typeof b.pressureDropWarnHpa3h === "number" && b.pressureDropWarnHpa3h > 0)
    _weatherThresholds.pressureDropWarnHpa3h = b.pressureDropWarnHpa3h;
  await ihmCache.set("weatherThresholds", _weatherThresholds).catch(() => {});
  // Re-evaluate advisory with new thresholds against the latest forecast
  if (_lastWeather) {
    _lastAdvisory = buildAdvisory(_lastWeather, _weatherThresholds, _currentLang);
    _emitWeatherAdvisory(_lastAdvisory);
  }
  res.json({ ok: true, thresholds: _weatherThresholds });
});

// Rev608 (BUG grave): endpoint para activar/desactivar la emisión de
// weatherAdvisory como notification 'warn'. Persistido en cache.
// - GET  → devuelve estado actual.
// - POST body: { enabled: bool } → cambia y re-emite advisory con el nuevo
//   estado (limpia el 'warn' anterior si se desactiva).
expressApp.get("/signalk-mareas-ihm/api/weather/advisory-enabled", (_req: any, res: any) => {
  res.set("Cache-Control", "no-store");
  res.json({ enabled: _weatherAdvisoryEnabled });
});
expressApp.post("/signalk-mareas-ihm/api/weather/advisory-enabled", requireControlAccess, async (req: any, res: any) => {
  const desired = req?.body?.enabled === true || req?.body?.enabled === "true";
  _weatherAdvisoryEnabled = desired;
  try { await ihmCache.set("weatherAdvisoryEnabled", desired); } catch {}
  // Re-emit con el nuevo flag: si se desactiva → estado 'normal' se propaga
  // y limpia el 'warn' viejo que quedó en SK/KIP tras el último poll.
  if (_lastAdvisory) {
    _emitWeatherAdvisory(_lastAdvisory);
  } else {
    // No hay advisory calculado aún: publica delta vacío en 'normal'.
    try {
      const clearDelta: Delta = {
        context: ("vessels." + app.selfId) as Context,
        updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
          path: "notifications.signalk-mareas-ihm.weatherAdvisory" as any,
          value: { state: "normal", method: [] as string[], message: desired ? "Advisory enabled" : "Advisory disabled by user" },
        }] as any }],
      };
      app.handleMessage(plugin.id, clearDelta);
    } catch { /* non-critical */ }
  }
  res.json({ ok: true, enabled: _weatherAdvisoryEnabled });
});

// Track points (Bug 1 + 10, Deploy 2). Backend is source of truth — all
// devices get the same boat history.
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/track", (_req: any, res: any) => {
  res.json({ points: trackPoints });
});
expressApp.delete("/signalk-mareas-ihm/api/anchor-watch/track", requireControlAccess, async (_req: any, res: any) => {
  trackPoints = [];
  await ihmCache.set("trackPoints", trackPoints).catch(() => {});
  broadcastSSE("track-clear");
  res.json({ ok: true });
});

// === Bug 8 (Deploy 3a) → Rev101: Pi audio output selector via PulseAudio ===
// Lets the user pick which audio sink the Pi uses for BACKEND alarms.
//
// Rev101 — split policy: BACKEND sink (espeak + paplay from this plugin) is
// scoped via PULSE_SINK env per execFile. The SYSTEM DEFAULT sink is NOT
// touched, so the visor in Pi Chromium and any other app keep their routing.
//
// Auto-probe at startup picks USB first (typical boat USB-DAC → amplifier →
// horn), then analog jack (Pi 4 onboard), then HDMI. User override stored in
// ihmCache wins over auto-probe.
//
// Notes on permissions:
//   - SK runs as user `pi`. PulseAudio is per-user, so this should work.
//   - If SK was started before the user logged in (no session), pactl may
//     fail with "Connection refused". Fix: `loginctl enable-linger pi`.
//   - We pass XDG_RUNTIME_DIR explicitly because it's not always inherited.
let _backendSinkName: string | null = null;

// Rev162: volumen de alarmas independiente del volumen general del sistema.
// `paplay --volume N` aplica un gain SOLO a ese stream — no toca el sink
// global. Rango interno paplay: 0 = mute, 65536 = 100%, >65536 amplifica.
// Mapeo: pct 50..150  →  paplay 32768..98304. Cap a 100000 (~152%) por si
// el usuario mete un valor fuera de rango — más allá empieza a clipear.
// Rev163: el usuario pidió "si podemos ponerle más, mejor". Subimos a 250%.
// A partir de ~200% empieza a clipear los picos del OGG (los TTS suelen
// estar masterizados a -6 dBFS, 2x = +6dB → llega a 0 dBFS exacto, 2.5x
// satura). Pero clipping de voz es legible aún con distorsión — y para una
// alarma de seguridad eso es preferible a "no oirla". El limiter en ffmpeg
// (`alimiter`) suaviza los picos para que no chille metálico.
const ALARM_VOL_DEFAULT_PCT = 100;
const ALARM_VOL_MIN_PCT = 50;
const ALARM_VOL_MAX_PCT = 250;
let _alarmVolumePct: number = ALARM_VOL_DEFAULT_PCT;
async function _loadAlarmVolume() {
  try {
    const saved = await ihmCache.get("alarmVolumePct");
    if (typeof saved === "number" && Number.isFinite(saved)) {
      _alarmVolumePct = Math.min(ALARM_VOL_MAX_PCT, Math.max(ALARM_VOL_MIN_PCT, Math.round(saved)));
      app.debug(`[IHM-PI-AUDIO] alarm volume from cache: ${_alarmVolumePct}%`);
    }
  } catch { /* ignore */ }
}

const _PA_ENV = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/1000",
  };
  if (_backendSinkName) env.PULSE_SINK = _backendSinkName;
  return env;
};
/* Rev844 (K-03 Fase 1.5): env sin PULSE_SINK — usado por el retry real
   cuando el sink cacheado obsoleto puede estar contaminando la ruta. Se
   añade en Fase 1.5 pero el helper se declara aquí para reutilizarlo. */
const _PA_ENV_UNPINNED = (): NodeJS.ProcessEnv => {
  // Extraer PULSE_SINK explícitamente sin dejar restos en el env resultante.
  const { PULSE_SINK: _unused, ...rest } = process.env;
  const env: NodeJS.ProcessEnv = {
    ...rest,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || "/run/user/1000",
  };
  void _unused;
  return env;
};
/* Rev844 (K-03 Fase 1.1): helper unificado de spawn para tooling de audio.
   Aplica LC_ALL=C a los comandos cuyo stdout parseamos (pactl) porque el
   Pi corre con locale es_ES sin UTF-8 confirmado (K-02) — sin C-locale,
   pactl devuelve mensajes traducidos + encoding roto que rompen el
   parsing por match de patrón. Se aplica de forma opt-in (opts.forceCLocale)
   para no cambiar el comportamiento de paplay/espeak/ffmpeg, cuyo stdout
   no parseamos.  */
interface _SpawnAudioOpts {
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  forceCLocale?: boolean;   // aplicar LC_ALL=C (para pactl y similares)
}
function _spawnAudio(
  cmd: string,
  args: string[],
  opts: _SpawnAudioOpts,
  cb: (err: Error | null, stdout: string, stderr: string) => void,
): import("child_process").ChildProcess {
  const baseEnv = opts.env ?? _PA_ENV();
  const env: NodeJS.ProcessEnv = opts.forceCLocale
    ? { ...baseEnv, LC_ALL: "C", LANG: "C" }
    : baseEnv;
  return execFile(cmd, args, { env, timeout: opts.timeout ?? 5000 }, (err, stdout, stderr) => {
    cb(err as Error | null, String(stdout || ""), String(stderr || ""));
  });
}
function _runPactl(args: string[], cb: (err: Error | null, stdout: string) => void) {
  /* Rev844 (K-03 Fase 1.1): migrado a _spawnAudio con forceCLocale para
     que el parsing por regex de `pactl list sinks short` sea inmune al
     locale del sistema (K-02 double-encoding). Antes: mensajes en
     castellano potencialmente corruptos → match fallaba silencioso. */
  _spawnAudio("pactl", args, { env: _PA_ENV(), timeout: 5000, forceCLocale: true }, (err, stdout) => {
    cb(err, stdout);
  });
}
async function _probeBackendSink() {
  // User cache override wins over auto-probe.
  try {
    const saved = await ihmCache.get("backendSinkName");
    if (typeof saved === "string" && saved.trim()) {
      _backendSinkName = saved.trim();
      app.debug(`[IHM-PI-AUDIO] backend sink from cache: ${_backendSinkName}`);
      return;
    }
  } catch { /* ignore */ }
  _runPactl(["list", "short", "sinks"], (err, out) => {
    if (err) {
      app.debug(`[IHM-PI-AUDIO] backend sink probe failed: ${err.message}`);
      return;
    }
    const sinks = out.trim().split("\n").filter(Boolean).map(line => {
      const cols = line.split("\t");
      return cols[1] || cols[0];
    });
    const usb = sinks.find(s => /alsa_output\.usb/i.test(s));
    const analog = sinks.find(s => /alsa_output\.platform.*bcm2835/i.test(s) || /alsa_output\.platform.*headphones/i.test(s) || /analog-stereo/i.test(s));
    const hdmi = sinks.find(s => /hdmi/i.test(s));
    _backendSinkName = usb || analog || hdmi || sinks[0] || null;
    app.debug(`[IHM-PI-AUDIO] backend sink auto-probed: ${_backendSinkName} (priority USB→analog→HDMI; ${sinks.length} sinks total)`);
  });
}
/* Rev847 (K-03 Fase 1.5): probe fresco de sinks vía pactl. Se usa en cada
   disparo de alarma para tener la lista real y no depender del sink
   cacheado que podría estar obsoleto (aunque en la Fase 0 vimos que en
   este Pi el nombre es estable, en otros sistemas la re-enumeración USB
   puede añadir sufijos). Devuelve la lista de node.name de cada sink. */
function _probeSinksList(): Promise<string[]> {
  return new Promise((resolve) => {
    _runPactl(["list", "short", "sinks"], (err, out) => {
      if (err) { resolve([]); return; }
      const sinks = out.trim().split("\n").filter(Boolean).map(line => {
        const cols = line.split("\t");
        return cols[1] || cols[0];   // col 1 = node.name, col 0 = id numérico
      }).filter(Boolean);
      resolve(sinks);
    });
  });
}
/* Rev847 (K-03 Fase 1.5, modelo B aprobado por Carlos): resuelve el sink
   preferido + lista de fallbacks para reintento secuencial. Prioridad:
   1) Preferencia guardada del usuario en ihmCache "preferredSinkName" si
      sigue existiendo en la lista actual.
   2) Heurística USB > analog > HDMI > cualquiera.
   NUNCA cae al default de PipeWire ciego — en el Pi de Carlos el default
   es HDMI muerto (gap crítico Fable5 confirmado en Fase 0). */
interface _SinkResolution {
  primary: string | null;         // sink a usar en el primer intento
  fallbacks: string[];            // sinks a probar si el primary falla
  source: "preference" | "preference-missing" | "heuristic" | "empty";
  available: string[];            // lista completa de sinks vistos por pactl
}
async function _resolveSinkForPlayback(): Promise<_SinkResolution> {
  const available = await _probeSinksList();
  if (available.length === 0) {
    return { primary: null, fallbacks: [], source: "empty", available };
  }
  // 1. Preferencia del usuario (Fase 2 la expondremos en la UI; ya se
  //    respeta si el usuario la escribe en la cache manualmente).
  let preferredName: string | null = null;
  try {
    const saved = await ihmCache.get("preferredSinkName");
    if (typeof saved === "string" && saved.trim()) preferredName = saved.trim();
  } catch { /* ignore */ }
  /* Rev850: unificado con la key existente "backendSinkName" que la UI ya
     escribe desde el selector Config → Salida audio Pi (POST /api/audio/output).
     Mantengo también "preferredSinkName" por compatibilidad con setups que
     hayan usado el endpoint nuevo, pero backendSinkName gana. */
  let backendName: string | null = null;
  try {
    const saved = await ihmCache.get("backendSinkName");
    if (typeof saved === "string" && saved.trim()) backendName = saved.trim();
  } catch { /* ignore */ }
  const effectivePref = backendName || preferredName;
  if (effectivePref) {
    if (available.includes(effectivePref)) {
      const fallbacks = available.filter(s => s !== effectivePref);
      return { primary: effectivePref, fallbacks, source: "preference", available };
    }
    // Preferencia desapareció — notificamos y caemos a heurística.
    app.debug(`[IHM-PI-AUDIO] user-preferred sink '${effectivePref}' NOT in current sinks (${available.join(",")}), falling back to heuristic`);
  }
  // 2. Heurística. Mismo orden USB > analog > HDMI > any que hasta ahora.
  const usb = available.find(s => /alsa_output\.usb/i.test(s));
  const analog = available.find(s =>
    /alsa_output\.platform.*bcm2835/i.test(s) ||
    /alsa_output\.platform.*headphones/i.test(s) ||
    /analog-stereo/i.test(s));
  const hdmi = available.find(s => /hdmi/i.test(s));
  const primary = usb || analog || hdmi || available[0] || null;
  const fallbacks = available.filter(s => s !== primary);
  return {
    primary,
    fallbacks,
    source: preferredName ? "preference-missing" : "heuristic",
    available,
  };
}

// === Backend-side audio alarm engine (Deploy 3a v6, 2026-05-09 / Rev42) ===
// Plays alarms ON THE PI ITSELF via espeak (TTS) + paplay. Independent of any
// browser session — boat alarm rings even if visor/KIP/OP are all closed.
//
// Critical safety feature requested by user: "¿Sonará independientemente de
// que no tengamos la ventana abierta? Eso es de lo que se trata."
//
// Voice phrases in Spanish — clear, distinct so user identifies the alarm by
// ear without looking at any screen.
// Rev44: phrases per language. espeak mispronounces "garreo" (reads G as J)
// and "AIS" letter-by-letter ("a i s" sounds robotic). Replaced with phrases
// that pronounce cleanly:
//   - "alarma ancla" instead of "garreo"
//   - "tráfico cercano" instead of "AIS"
// User-suggested wording preferred over technical jargon.
// Rev49: shorter AIS phrase per user request — was too long & robotic before.
// Rev52/53: garreo phrase iterated to "ATENCION: ALARMA ANCLA" — user prefers
// the warning word *first* (grabs ear before context) and uppercase for
// espeak stress emphasis.
const PI_ALARM_PHRASES: Record<string, Record<string, string>> = {
  es: {
    garreo:    "ATENCION: ALARMA ANCLA",
    ais:       "Atención, posible colisión",
    grounding: "Riesgo de varada inminente",
    gps_lost:  "ATENCION: pérdida de GPS",
  },
  en: {
    garreo:    "ATTENTION: ANCHOR ALARM",
    ais:       "Possible collision",
    grounding: "Imminent grounding risk",
    gps_lost:  "ATTENTION: GPS lost",
  },
};
const PI_DROP_CONFIRM: Record<string, string> = {
  es: "Ancla fondeada",
  en: "Anchor down",
};
// Rev44: silence windows for emergency-grade alarms. Lets the user dismiss
// from any client (OP/KIP via standard SK PUT, or visor/REST endpoint) and
// have the backend stop re-emitting + stop Pi audio for the silence period.
// After the window the alarm resumes if the dragging/AIS condition persists.
const ALARM_SILENCE_DEFAULT_MIN = 5;
let _garreoSilencedUntil = 0;
let _aisSilencedUntil = 0;
// Rev480: snooze grounding. Antes el botón snooze del visor solo callaba AIS y
// el usuario reportaba "sirena loca de grounding no se apaga" (QA barco).
let _groundingSilencedUntil = 0;
function _isGarreoSilenced(): boolean { return _silenceActive(_garreoSilencedUntil, ALARM_SILENCE_MAX_MIN); }
function _isAisSilenced(): boolean { return _silenceActive(_aisSilencedUntil, ALARM_SILENCE_MAX_MIN); }
function _isGroundingSilenced(): boolean { return _silenceActive(_groundingSilencedUntil, ALARM_SILENCE_MAX_MIN); }
function _silenceGarreo(minutes: number) {
  _garreoSilencedUntil = Date.now() + minutes * 60_000;
  _piAlarmStop("garreo");
  // Reset emit-tracking state so that when the silence window ends and the
  // alarm condition still holds, it gets treated as a FRESH emit (re-starts
  // Pi audio, fires KIP/OP fresh notification).
  anchorDragAlarmActive = false;
  _lastDragEmitMs = 0;
  // Emit state:normal once so KIP/OP UI reflects acknowledgement immediately
  try {
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: "notifications.signalk-mareas-ihm.anchorDrag" as any,
        value: { state: "normal", method: [] as string[], message: _nt(`Silenciada ${minutes} min`, `Silenced ${minutes} min`) },
      }]}],
    };
    app.handleMessage(plugin.id, delta);
  } catch { /* defensive */ }
  app.debug(`[IHM-GARREO] silenced for ${minutes} min`);
}
function _silenceAis(minutes: number) {
  _aisSilencedUntil = Date.now() + minutes * 60_000;
  _piAlarmStop("ais");
  // Force fresh emit after silence window expires (see _silenceGarreo comment)
  _lastAisNotifSig = null;
  try {
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: "notifications.signalk-mareas-ihm.aisAnchorAlarm" as any,
        value: { state: "normal", method: [] as string[], message: _nt(`Silenciada ${minutes} min`, `Silenced ${minutes} min`) },
      }]}],
    };
    app.handleMessage(plugin.id, delta);
  } catch { /* defensive */ }
  app.debug(`[IHM-AIS] silenced for ${minutes} min`);
}
// Rev480: snooze grounding — para el audio Pi y reseta el sig para reemitir
// fresco cuando la ventana expire si el riesgo persiste. La FSM reflejará
// notification.state="snoozed" mientras dure (visto via _buildGroundingFSM).
// Rev901 (auditoría D11): antes ponía en normal otra ruta (groundingRisk)
// sin tocar lastGroundingNotifState, y el evaluador no miraba este silencio:
// al acabar no se reemitía nada. Ahora limpia la ruta de la alarma con el
// mismo helper que /api/snooze, y el evaluador cuenta este silencio.
function _silenceGrounding(minutes: number) {
  _groundingSilencedUntil = Date.now() + minutes * 60_000;
  emitNotificationClear();
  app.debug(`[IHM-GROUNDING] silenced for ${minutes} min`);
}
_groundingAlarmRef = {
  start: () => _piAlarmStart("grounding"),
  stop: () => _piAlarmStop("grounding"),
  silenced: _isGroundingSilenced,
};

// In-memory language cache, refreshed when /api/settings POST changes lang.
// Declaration lives near other plugin forward decls (Rev766); boot load here.
(async () => {
  try {
    const saved = await ihmCache.get("lang");
    if (saved === "en" || saved === "es") _currentLang = saved;
  } catch { /* ignore */ }
  // Rev421: load persisted units at boot
  try {
    const savedUnits = await ihmCache.get("units");
    if (isValidUnitSystem(savedUnits)) _currentUnits = savedUnits;
  } catch { /* ignore */ }
})();
// Rev47 → Rev54 → Rev55: 3-phase rhythm with per-kind cadence.
//   Phase 1: SIREN — 3 burst chained (~3.6s of paplay)
//   Phase 2: VOICE — 1 espeak announcement (~3-4s)
//   Phase 3: SILENCE — quiet stretch filling the rest of the cycle
//
// Per-kind cycle length (Rev55 — user split garreo from AIS for safety):
//   - garreo / grounding: 30s cycle (~22s silence). Critical safety events;
//     30s is short enough to wake a sleeping skipper.
//   - AIS: 60s cycle (~52s silence). Potential collision risk, longer gap
//     between cycles is more comfortable and still keeps user informed.
type AlarmPhase = "siren" | "voice" | "siren2" | "silence";
const PI_CYCLE_MS: Record<string, number> = {
  garreo:    30_000,
  grounding: 30_000,
  // Rev155: AIS baja de 60s a 30s. Usuario reportó "AIS en Pi sólo 1 vez vs
  // 20 en portátil" — el browser repite cada 30s, así que igualamos para
  // que la persona junto al Pi tampoco se quede dormida.
  ais:       30_000,
};
const _piAlarmTimers: Record<string, NodeJS.Timeout | null> = {};
const _piAlarmPhase: Record<string, AlarmPhase> = {};
let _piAlarmFailedOnce = false;

// System sound files for siren alternation. Rev49: REMOVED Front_Center.wav
// (it's a calibration file that LITERALLY says "Front Center" through speakers,
// not a siren — caused user to hear creepy female voice repeating "Center
// front"). Now we only use real alarm tones; if none are present we fall
// back to a SYNTHETIC tone via espeak punctuation.
//
// User can install proper sounds with:  sudo apt install sound-theme-freedesktop
const PI_SIREN_SOUNDS = [
  "/usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga",
  "/usr/share/sounds/freedesktop/stereo/dialog-warning.oga",
  "/usr/share/sounds/freedesktop/stereo/bell.oga",
];
// Rev53: synthesized siren is generated as a real WAV file written to /tmp,
// played with paplay (same path as system .oga sounds → reliable PulseAudio
// routing). Rev57: TWO distinct WAVs by kind:
//   _synthSirenPath → aggressive siren sweep for garreo / grounding (critical)
//   _synthBeepPath  → soft 3-beep pattern for AIS (less stressful)
// User feedback (Rev56): full siren for AIS was too aggressive — "haz un
// sonido menos agresivo mas beep beep beep y voz".
// Rev57 also FORCES synth-only: PI_SIREN_SOUNDS scan is bypassed because
// the user's `sound-theme-freedesktop` install broke PulseAudio playback of
// system .oga files on their Pi (other apps' sounds also broken). Synth
// WAVs always work since they're plain PCM written to /tmp.
let _synthSirenPath: string | null = null;
let _synthBeepPath: string | null = null;
function _writeWav(filePath: string, sampleRate: number, pcm: Buffer): boolean {
  try {
    const dataSize = pcm.length;
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write("WAVE", 8);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);                       // PCM
    header.writeUInt16LE(1, 22);                       // mono
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(sampleRate * 2, 28);          // byte rate
    header.writeUInt16LE(2, 32);                       // block align
    header.writeUInt16LE(16, 34);                      // bits per sample
    header.write("data", 36);
    header.writeUInt32LE(dataSize, 40);
    fs.writeFileSync(filePath, Buffer.concat([header, pcm]));
    return true;
  } catch { return false; }
}
function _ensureSynthSiren(): string | null {
  if (_synthSirenPath && fs.existsSync(_synthSirenPath)) return _synthSirenPath;
  try {
    const tmpPath = path.join(os.tmpdir(), "ihm-mareas-synth-siren.wav");
    const sampleRate = 22050;
    const durationSec = 1.0;
    const samples = Math.floor(sampleRate * durationSec);
    const pcm = Buffer.alloc(samples * 2);
    // Aggressive square-wave siren: sweep 900Hz↔1400Hz, audible over wind/diesel
    for (let i = 0; i < samples; i++) {
      const t = i / sampleRate;
      const sweep = Math.sin(2 * Math.PI * t / durationSec);
      const freq = 1150 + 250 * sweep;
      const phase = (2 * Math.PI * freq * t) % (2 * Math.PI);
      const sample = phase < Math.PI ? 28000 : -28000;
      pcm.writeInt16LE(sample, i * 2);
    }
    if (!_writeWav(tmpPath, sampleRate, pcm)) return null;
    _synthSirenPath = tmpPath;
    app.debug(`[IHM-PI-AUDIO] generated synth siren WAV at ${tmpPath}`);
    return tmpPath;
  } catch (e: any) {
    app.debug(`[IHM-PI-AUDIO] failed to generate synth siren: ${e?.message || e}`);
    return null;
  }
}
function _ensureSynthBeep(): string | null {
  if (_synthBeepPath && fs.existsSync(_synthBeepPath)) return _synthBeepPath;
  try {
    const tmpPath = path.join(os.tmpdir(), "ihm-mareas-synth-tuc-v102.wav");
    const sampleRate = 22050;
    /* Rev102: patrón "tuc tuc tuc" agresivo para AIS — el beep sinusoidal
       anterior (250 ms suave a 800 Hz) era inaudible en cubierta. Ahora
       3 pulsos cuadrados de 80 ms a 950 Hz, espaciados 270 ms, amplitud
       máxima. Total ~1.8 s. _piPlaySirenBurst lo reproduce UNA vez (no 3x). */
    const tucDurSec = 0.08;
    const tucGapSec = 0.27;
    const numTucs = 3;
    const trailSec = 0.4;
    const durationSec = numTucs * (tucDurSec + tucGapSec) + trailSec;
    const samples = Math.floor(sampleRate * durationSec);
    const pcm = Buffer.alloc(samples * 2);
    const freq = 950;
    const amp = 30000;
    for (let i = 0; i < samples; i++) {
      const t = i / sampleRate;
      let sample = 0;
      for (let k = 0; k < numTucs; k++) {
        const tucStart = k * (tucDurSec + tucGapSec);
        const tucEnd = tucStart + tucDurSec;
        if (t >= tucStart && t < tucEnd) {
          const localT = (t - tucStart) / tucDurSec;
          // Sharp attack (5 ms), linear release across remainder — perfil percusivo.
          const env = localT < 0.06 ? (localT / 0.06) : (1 - (localT - 0.06) / 0.94);
          const phase = (2 * Math.PI * freq * t) % (2 * Math.PI);
          sample = Math.round(amp * env * (phase < Math.PI ? 1 : -1));
          break;
        }
      }
      pcm.writeInt16LE(sample, i * 2);
    }
    if (!_writeWav(tmpPath, sampleRate, pcm)) return null;
    _synthBeepPath = tmpPath;
    app.debug(`[IHM-PI-AUDIO] generated AIS tuc-tuc-tuc WAV at ${tmpPath}`);
    return tmpPath;
  } catch (e: any) {
    app.debug(`[IHM-PI-AUDIO] failed to generate synth beep: ${e?.message || e}`);
    return null;
  }
}
// Per-kind sound file selector. AIS uses the soft beep; everything else gets
// the aggressive siren. Always synth-generated (no system .oga fallback).
function _resolveAlertFile(kind: string): string | null {
  if (kind === "ais") return _ensureSynthBeep();
  return _ensureSynthSiren();
}
function _piPlayVoice(phrase: string, kind?: string) {
  // Rev44: voice matches user's chosen language (es/en). Espeak voice codes:
  //   -v es = Spanish (Castilian)
  //   -v en = English (British default)
  // Rev198 (B-01 KO 2): track the espeak proc under `kind` so _piAlarmStopAll
  // can SIGTERM it when the user mutes. Previously espeak fallback voices
  // would keep talking after a mute because they weren't in _piActivePlay.
  const voice = _currentLang === "en" ? "en" : "es";
  const proc = execFile("espeak", ["-v", voice, "-s", "145", "-a", "200", phrase],
    { env: _PA_ENV(), timeout: 5000 },
    (err) => {
      if (err && !_piAlarmFailedOnce) {
        _piAlarmFailedOnce = true;
        app.debug(`[IHM-PI-AUDIO] espeak failed (install with: sudo apt install espeak): ${err.message}`);
      }
    });
  if (kind) _piTrackProc(kind, proc);
}

// Rev101: OGG voice playback (replaces espeak's robotic TTS with pre-recorded
// human-quality voice). Files named <kind>_<lang>.ogg in dist/sounds/ (copied
// at build from src/sounds/). Falls back to espeak with the same phrase if the
// OGG is missing — so the plugin still alarms even if the user hasn't dropped
// the voice files in yet.
function _piVoiceOggFile(kind: string, lang: string): string | null {
  try {
    const file = path.join(__dirname, "sounds", `${kind}_${lang}.ogg`);
    if (fs.existsSync(file)) return file;
  } catch { /* ignore */ }
  return null;
}
// Rev153: paplay con --device explícito. Algunos backends (PipeWire compat
// layer, ciertas builds de PulseAudio) ignoran PULSE_SINK env var. El flag
// --device se honra siempre. También loggeamos qué sink estamos pidiendo
// para que el usuario sepa si está siendo enviado al USB / HDMI / analog.
// Rev162-bis: NO usamos `paplay --volume`. PipeWire (OpenPlotter V4) ignora
// ese flag — el slider de volumen del usuario daba la sensación de funcionar
// (persistencia OK) pero el gain nunca llegaba al audio. En su lugar
// pre-amplificamos el OGG/WAV con `ffmpeg -af volume=N` y servimos el
// resultado cacheado en /tmp. Ver `_ensureGainedAudio`.
function _paplayArgs(file: string): string[] {
  if (_backendSinkName) return ["--device", _backendSinkName, file];
  return [file];
}

/* Rev857 (K-03 Fase 3.12, propuesta Fable5): sirena pre-renderizada como
   UN solo archivo WAV que contiene:
     - 250 ms de silencio INICIAL (DAC wakeup padding — resuelve la pérdida
       de los primeros ms de la primera alarma tras suspend del sink).
     - 3 copias de la sirena original con gaps de 200 ms entre ellas.
   Efecto:
     - UN solo paplay en vez de 3 setTimeout+execFile → menos susceptible a
       event loop lag, más limpio de matar en el cancel.
     - Amplificación de volumen aplicada en el mismo pipeline ffmpeg (no
       necesita paso extra por _ensureGainedAudio).
     - Elimina H7 de Gemini (ráfagas rápidas de proceso saturan DAC Jieli).
   Cachea por (archivo, volumen). Si ffmpeg falla o el archivo no se puede
   generar, devuelve null y _piPlaySirenBurst cae al patrón antiguo. */
const _sirenSequenceCache: Record<string, string> = {}; // "orig|pct" -> /tmp/...
async function _prerenderSirenSequence(sirenFile: string): Promise<string | null> {
  const vol = _alarmVolumePct;
  const key = `${sirenFile}|${vol}`;
  const cached = _sirenSequenceCache[key];
  if (cached) {
    try { if (fs.existsSync(cached)) return cached; } catch { /* re-render */ }
  }
  const PAD_START_MS = 250;   // Fable5: DAC wakeup padding
  const GAP_MS = 200;          // entre bursts (antes eran 1200ms setTimeout - dur siren)
  let durMs: number;
  try {
    const durSec = await _probeOggDuration(sirenFile);
    if (!Number.isFinite(durSec) || durSec <= 0) return null;
    durMs = Math.round(durSec * 1000);
  } catch { return null; }
  const delay1 = PAD_START_MS;
  const delay2 = PAD_START_MS + durMs + GAP_MS;
  const delay3 = delay2 + durMs + GAP_MS;
  const totalMs = delay3 + durMs + 100;   // +100ms trailing safe
  const factor = (vol / 100).toFixed(2);
  const volFilter = vol !== 100 ? `,volume=${factor}` : "";
  const base = path.basename(sirenFile, path.extname(sirenFile)).replace(/[^a-zA-Z0-9_-]/g, "_");
  const out = path.join(os.tmpdir(), `ihm-siren-seq-vol${vol}-${base}.wav`);
  /* Filtro: 3 copias de la sirena con adelay diferentes, mezcladas.
     Como los adelays no se solapan (siempre delayN > delayN-1 + durMs),
     amix suena las 3 secuencialmente. normalize=0 preserva volumen. */
  const filterComplex =
    `[0:a]adelay=${delay1}|${delay1}${volFilter}[b1];` +
    `[0:a]adelay=${delay2}|${delay2}${volFilter}[b2];` +
    `[0:a]adelay=${delay3}|${delay3}${volFilter}[b3];` +
    `[b1][b2][b3]amix=inputs=3:duration=longest:normalize=0[out]`;
  return new Promise((resolve) => {
    execFile("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-i", sirenFile,
      "-filter_complex", filterComplex,
      "-map", "[out]",
      "-c:a", "pcm_s16le",
      out,
    ], { timeout: 8000 }, (err) => {
      if (err) {
        app.debug(`[IHM-AUDIO] pre-render siren sequence FAILED: ${err.message} (fallback al patrón 3 execFile)`);
        resolve(null);
        return;
      }
      /* Verificar que el artefacto se generó y tiene tamaño razonable
         (Fable5: fallback obligatorio si render falla). */
      try {
        const stat = fs.statSync(out);
        if (stat.size < 1000) {   // umbral defensivo: < 1KB es sospechoso
          app.debug(`[IHM-AUDIO] pre-render siren artefact too small (${stat.size} bytes), fallback`);
          resolve(null);
          return;
        }
      } catch {
        resolve(null);
        return;
      }
      _sirenSequenceCache[key] = out;
      app.debug(`[IHM-AUDIO] pre-rendered siren sequence: ${out} (total ~${totalMs}ms, 250ms padding + 3x${durMs}ms bursts)`);
      resolve(out);
    });
  });
}
// Cache de archivos pre-amplificados. La clave incluye volumen actual; cuando
// el usuario mueve el slider invalidamos la cache para forzar re-encoding.
// El re-encoding tarda ~200-500ms por OGG en un Pi 4 — se hace una sola vez
// por (archivo, volumen) y luego paplay sirve instantáneo.
const _gainedAudioCache: Record<string, string> = {}; // "orig|pct" -> /tmp/...
function _gainedAudioOutPath(orig: string): string {
  const ext = path.extname(orig) || ".ogg";
  const base = path.basename(orig, ext).replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(os.tmpdir(), `ihm-vol${_alarmVolumePct}-${base}${ext}`);
}
async function _ensureGainedAudio(orig: string): Promise<string> {
  // Al 100% no hay nada que amplificar — usamos el original.
  if (_alarmVolumePct === 100) return orig;
  const key = `${orig}|${_alarmVolumePct}`;
  const cached = _gainedAudioCache[key];
  if (cached) {
    try { if (fs.existsSync(cached)) return cached; } catch { /* re-encode */ }
  }
  const out = _gainedAudioOutPath(orig);
  const factor = (_alarmVolumePct / 100).toFixed(2);
  return new Promise((resolve) => {
    const isWav = orig.toLowerCase().endsWith(".wav");
    const codec = isWav ? ["-c:a", "pcm_s16le"] : ["-c:a", "libvorbis", "-q:a", "5"];
    // Rev164: quitamos `alimiter` — el usuario reportó "creo que suena más
    // alto pero no puedo decir". El limiter recortaba los picos al 97% de
    // 0 dBFS, comprimiendo la sensación de "más fuerte". Sin limiter el
    // gain se percibe directo (puede clipear duramente si el OGG ya está
    // cerca de 0 dBFS, pero la voz es legible incluso con clip leve).
    const filterChain = `volume=${factor}`;
    execFile("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-i", orig,
      "-af", filterChain,
      ...codec,
      out,
    ], { timeout: 8000 }, (err: Error | null) => {
      if (err) {
        console.error(`[IHM-AUDIO] ffmpeg gain failed for ${orig}: ${err.message} — falling back to original (sin amplificar)`);
        resolve(orig);
        return;
      }
      _gainedAudioCache[key] = out;
      console.error(`[IHM-AUDIO] gained audio cached: ${out} (factor ${factor})`);
      resolve(out);
    });
  });
}
function _invalidateGainCache() {
  for (const k of Object.keys(_gainedAudioCache)) {
    try { fs.unlinkSync(_gainedAudioCache[k]); } catch { /* ignore */ }
    delete _gainedAudioCache[k];
  }
}
/* Rev857 (K-03 Fase 3.12): invalidar la cache de sirenas pre-renderizadas
   cuando cambia el volumen. */
function _invalidateSirenSequenceCache() {
  for (const k of Object.keys(_sirenSequenceCache)) {
    try { fs.unlinkSync(_sirenSequenceCache[k]); } catch { /* ignore */ }
    delete _sirenSequenceCache[k];
  }
}
/* Rev857 (K-03 Fase 3.13, feedback GPT+Fable5): pre-computar TODOS los
   artefactos de audio en background para que el primer disparo de alarma
   no tenga que esperar ~200-500ms de ffmpeg. Se llama:
   - Al arranque del plugin (tras cargar _alarmVolumePct).
   - Al cambio de volumen (invalida cache y re-computa).
   Fire-and-forget: los errores se loguean como debug pero no rompen el
   arranque del plugin. Ver también _prerenderSirenSequence. */
function _precomputeAudioAssets(): void {
  (async () => {
    const langs: Array<"es" | "en"> = ["es", "en"];
    const voiceKinds = ["garreo", "ais", "grounding", "anchor_down"];
    const tasks: Promise<void>[] = [];
    /* 1. Voice OGG amplificados por (kind × lang). */
    for (const lang of langs) {
      for (const kind of voiceKinds) {
        const ogg = _piVoiceOggFile(kind, lang);
        if (ogg) tasks.push(_ensureGainedAudio(ogg).then(() => { /* ignore returned path */ }));
      }
    }
    /* 2. Siren + beep synth amplificados. */
    const siren = _ensureSynthSiren();
    if (siren) tasks.push(_ensureGainedAudio(siren).then(() => {}));
    const beep = _ensureSynthBeep();
    if (beep) tasks.push(_ensureGainedAudio(beep).then(() => {}));
    /* 3. Sirena pre-renderizada como secuencia (garreo/grounding). */
    if (siren) tasks.push(_prerenderSirenSequence(siren).then(() => {}));
    /* Esperamos con Promise.allSettled — nunca rechaza; los fallos van
       a debug log via los propios helpers. */
    await Promise.allSettled(tasks);
    app.debug(`[IHM-AUDIO] pre-computed ${tasks.length} audio assets at vol=${_alarmVolumePct}%`);
  })().catch(() => { /* defensive — nunca romper el arranque */ });
}

// Rev165: medición de volumen real con `ffmpeg -af volumedetect`. Devuelve
// mean_volume y max_volume en dBFS (negativos; 0 = pico digital máximo).
// Sirve para diagnosticar si la pre-amplificación está llegando al archivo
// o si el problema está en el DAC (algunos USB Audio Class chips tienen AGC
// interno que normaliza la salida — los reportados como "UACDemoV1.0" de
// Jieli son sospechosos).
interface VolumeReport { meanDb: number | null; maxDb: number | null; }
function _measureVolume(file: string): Promise<VolumeReport> {
  return new Promise((resolve) => {
    execFile("ffmpeg", [
      "-hide_banner", "-nostats",
      "-i", file,
      "-af", "volumedetect",
      "-f", "null", "-",
    ], { timeout: 6000 }, (err: any, _stdout: string, stderr: string) => {
      const out: VolumeReport = { meanDb: null, maxDb: null };
      const text = String(stderr || (err && err.message) || "");
      const m = text.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
      const x = text.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
      if (m) out.meanDb = parseFloat(m[1]);
      if (x) out.maxDb = parseFloat(x[1]);
      resolve(out);
    });
  });
}

// Rev159: caché de duraciones reales de los OGG. Antes asumíamos un timeout
// fijo de 10s para paplay — con un OGG de 10s (garreo_es.ogg), paplay se
// mataba JUSTO cuando el audio terminaba, cortando los últimos 1-2s.
// Solución: medimos cada OGG al arrancar y ajustamos timeout = duración + 3s.
// Si ffprobe no está disponible, fallback al peor caso (15s) para ser
// seguros — más vale paplay tardando que voz cortada.
const _oggDurationCache: Record<string, number> = {}; // filepath → seconds
function _probeOggDuration(file: string): Promise<number> {
  if (_oggDurationCache[file] !== undefined) return Promise.resolve(_oggDurationCache[file]);
  return new Promise((resolve) => {
    execFile("ffprobe", [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1",
      file,
    ], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        console.error(`[IHM-AUDIO] ffprobe failed for ${file}: ${err.message}. Assumiendo 12s (worst-case)`);
        _oggDurationCache[file] = 12;
        resolve(12);
        return;
      }
      const dur = parseFloat(String(stdout).trim());
      if (!Number.isFinite(dur) || dur <= 0) {
        console.error(`[IHM-AUDIO] ffprobe devolvió duración inválida para ${file}: ${stdout}. Asumiendo 12s.`);
        _oggDurationCache[file] = 12;
        resolve(12);
        return;
      }
      _oggDurationCache[file] = dur;
      console.error(`[IHM-AUDIO] OGG duración ${file}: ${dur.toFixed(2)}s`);
      resolve(dur);
    });
  });
}
// Rev158/159: variante de _piPlayVoiceForKind que llama a `onDone` cuando
// la reproducción REALMENTE termina (duración del OGG + buffer corto).
// Rev159 mide la duración real del OGG con ffprobe en lugar de asumir 10s.
// Esto evita dos bugs:
//   - paplay timeout demasiado corto cortaba los últimos segundos del OGG.
//   - drain post-paplay demasiado largo introducía un gap audible entre
//     voz y sirena.
function _piPlayVoiceForKindWithCallback(kind: string, lang: string, onDone: () => void) {
  const lng: "es" | "en" = lang === "en" ? "en" : "es";
  const ogg = _piVoiceOggFile(kind, lng);
  if (!ogg) {
    console.error(`[IHM-AUDIO] no OGG for ${kind}_${lng}, espeak fallback`);
    const langPhrases = PI_ALARM_PHRASES[lng] || PI_ALARM_PHRASES.es;
    const phrase = langPhrases[kind] ?? (kind === "anchor_down" ? (PI_DROP_CONFIRM[lng] || PI_DROP_CONFIRM.es) : kind);
    _piPlayVoice(phrase, kind);
    setTimeout(onDone, 4000); // espeak ~3-4s
    return;
  }
  _probeOggDuration(ogg).then(async (durSec) => {
    const timeoutMs = Math.ceil(durSec * 1000) + 3000;
    const POST_DRAIN_MS = 300;
    const sinkInfo = _backendSinkName ? `sink=${_backendSinkName}` : "sink=default";
    const playFile = await _ensureGainedAudio(ogg);
    console.error(`[IHM-AUDIO] voice OGG → paplay ${playFile} (${sinkInfo}, vol=${_alarmVolumePct}%) [dur=${durSec.toFixed(1)}s timeout=${timeoutMs}ms]`);
    /* Rev844 (K-03 Fase 1.2/1.3): capturar la generación ANTES del spawn.
       Si al llegar el callback la generación cambió → cancelamos nosotros
       (kill-all o kill del kind) — nunca disparar retry ni onDone. */
    const genAtSpawn = _piCurrentGen(kind);
    const startMs = performance.now();
    const proc = execFile("paplay", _paplayArgs(playFile), { env: _PA_ENV(), timeout: timeoutMs }, (err, _stdout, stderr) => {
      const outcome = _classifyAudioOutcome(err as any, genAtSpawn, _piCurrentGen(kind), String(stderr || ""), startMs);
      /* Rev849: registrar todos los outcomes (excepto cancelled que sí lo
         registramos para observabilidad, pero no cuenta como failure). */
      _recordAudioAttempt({
        kind, sink: _backendSinkName, outcome: outcome.kind,
        elapsedMs: outcome.elapsedMs, generation: genAtSpawn, retryCount: 0,
        errorMsg: (outcome.kind === "exit_error" || outcome.kind === "spawn_error") ? (outcome as any).err?.message : undefined,
      });
      if (outcome.kind === "cancelled") {
        console.error(`[IHM-AUDIO] paplay OGG ${playFile} cancelled (gen changed ${genAtSpawn}→${_piCurrentGen(kind)}, ${outcome.elapsedMs}ms)`);
        /* Bug C fixed: NO llamar onDone, NO retry. La máquina ya avanzó
           de estado en el _piAlarmStopImmediate/_piKillActive. */
        return;
      }
      if (outcome.kind === "ok") {
        console.error(`[IHM-AUDIO] paplay OGG ${playFile} OK (${outcome.elapsedMs}ms)`);
        setTimeout(onDone, POST_DRAIN_MS);
        return;
      }
      /* timeout / spawn_error / exit_error — todos son FALLOS reales.
         Bug B fixed: el timeout de execFile ya NO se computa como éxito. */
      const reason = outcome.kind === "timeout"
        ? `timeout ${outcome.elapsedMs}ms`
        : (outcome.kind === "spawn_error" ? `spawn_error ${outcome.err.message}` : `exit_error ${(outcome as any).err?.message ?? "?"}`);
      console.error(`[IHM-AUDIO] paplay OGG ${playFile} FAILED on primary sink (${reason}). Trying fallback sinks...`);
      /* Rev847 (K-03 Fase 1.5, modelo B): fallback SECUENCIAL sobre los
         sinks disponibles resueltos por _resolveSinkForPlayback (fresh
         probe con pactl). Antes: retry sin --device caía al default de
         PipeWire → en el Pi de Carlos = HDMI muerto → paplay retornaba
         OK pero corneta muda (bug A + gap crítico Fable5). Ahora: cada
         intento va con --device explícito a un sink concreto validado
         por pactl. Si TODOS fallan → notification degradada + onDone
         (para no colgar la máquina de estados en fase voice). */
      _resolveSinkForPlayback().then((resolution) => {
        // Excluir el sink que ya falló del primer intento (era el _backendSinkName)
        const remaining = [resolution.primary, ...resolution.fallbacks]
          .filter((s): s is string => !!s)
          .filter(s => s !== _backendSinkName);
        if (remaining.length === 0) {
          console.error(`[IHM-AUDIO] paplay OGG ${playFile} no fallback sinks available. Available: [${resolution.available.join(",")}]. Skipping voice.`);
          try {
            app.handleMessage(plugin.id, {
              context: ("vessels." + app.selfId) as Context,
              updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
                path: "notifications.security.audioPipelineDegraded" as any,
                value: {
                  state: "warn",
                  method: ["visual"],
                  message: `[IHM-AUDIO] All Pi audio sinks failed. Primary: ${_backendSinkName ?? "?"}. Available: ${resolution.available.join(", ") || "none"}`,
                },
              }]}],
            });
          } catch { /* non-critical */ }
          setTimeout(onDone, POST_DRAIN_MS);
          return;
        }
        const trySink = (idx: number): void => {
          if (idx >= remaining.length) {
            console.error(`[IHM-AUDIO] paplay OGG ${playFile} FAILED on ALL ${remaining.length + 1} sinks. Skipping voice.`);
            try {
              app.handleMessage(plugin.id, {
                context: ("vessels." + app.selfId) as Context,
                updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
                  path: "notifications.security.audioPipelineDegraded" as any,
                  value: {
                    state: "warn",
                    method: ["visual"],
                    message: `[IHM-AUDIO] All Pi audio sinks failed. Tried: ${_backendSinkName ?? "?"} + [${remaining.join(", ")}]`,
                  },
                }]}],
              });
            } catch { /* non-critical */ }
            setTimeout(onDone, POST_DRAIN_MS);
            return;
          }
          const sink = remaining[idx];
          const retryGenAtSpawn = _piCurrentGen(kind);
          const retryStartMs = performance.now();
          console.error(`[IHM-AUDIO] paplay OGG ${playFile} → fallback attempt ${idx + 1}/${remaining.length} on sink ${sink}`);
          const retryProc = execFile("paplay", ["--device", sink, playFile], { env: _PA_ENV_UNPINNED(), timeout: timeoutMs }, (err2: any, _stdout2, stderr2) => {
            const retryOutcome = _classifyAudioOutcome(err2, retryGenAtSpawn, _piCurrentGen(kind), String(stderr2 || ""), retryStartMs);
            _recordAudioAttempt({
              kind, sink, outcome: retryOutcome.kind,
              elapsedMs: retryOutcome.elapsedMs, generation: retryGenAtSpawn, retryCount: idx + 1,
              errorMsg: (retryOutcome.kind === "exit_error" || retryOutcome.kind === "spawn_error") ? (retryOutcome as any).err?.message : undefined,
            });
            if (retryOutcome.kind === "cancelled") {
              console.error(`[IHM-AUDIO] paplay OGG retry ${playFile} cancelled`);
              return;   // NO seguir con más sinks — el usuario canceló
            }
            if (retryOutcome.kind === "ok") {
              console.error(`[IHM-AUDIO] paplay OGG retry ${playFile} OK on ${sink} (${retryOutcome.elapsedMs}ms)`);
              /* Rev847: promocionar este sink como nuevo _backendSinkName
                 para el próximo tick — así evitamos volver a probar el que
                 falla primero.  El auto-probe seguirá corriendo al arranque
                 pero en runtime esto es el aprendizaje rápido. */
              _backendSinkName = sink;
              setTimeout(onDone, POST_DRAIN_MS);
              return;
            }
            console.error(`[IHM-AUDIO] paplay OGG retry ${playFile} FAILED on ${sink} (${retryOutcome.kind}). Trying next...`);
            trySink(idx + 1);
          });
          _piTrackProc(kind, retryProc);
        };
        trySink(0);
      }).catch((e) => {
        console.error(`[IHM-AUDIO] paplay OGG ${playFile} sink resolution failed: ${e?.message ?? e}. Skipping voice.`);
        setTimeout(onDone, POST_DRAIN_MS);
      });
    });
    _piTrackProc(kind, proc);
  }).catch((e) => {
    /* Rev848 (K-03 Fase 1.6, bug D fix): red de seguridad para el outer
       .then(). Si _probeOggDuration se rompe por algo no anticipado, o si
       el handler async posterior (por ejemplo _ensureGainedAudio) lanza
       una excepción no capturada, la promise queda unhandled y la máquina
       de estados se cuelga PERMANENTEMENTE en fase `voice` hasta reboot.
       El .catch garantiza que SIEMPRE se llame onDone tras 4s de margen —
       el ciclo puede continuar aunque este step haya fallado. */
    console.error(`[IHM-AUDIO] voice OGG unhandled error for ${kind}: ${e?.message ?? e}. Fase voice se saltará (onDone en 4s).`);
    setTimeout(onDone, 4000);
  });
}
// Variante "fire-and-forget" mantenida para _piAnchorDropConfirm y otros
// callers que no necesitan saber cuándo termina.
function _piPlayVoiceForKind(kind: string, lang: string) {
  _piPlayVoiceForKindWithCallback(kind, lang, () => { /* nada */ });
}

// Rev57 → Rev102: per-kind alert sound.
//   - garreo / grounding → 3 bursts de sirena agresiva (1 s × 3, total ~3.6 s)
//   - AIS → patrón "tuc tuc tuc" ya integrado en un único WAV (~1.8 s),
//     reproducido UNA vez.
// WAVs synth-generated once and cached in /tmp.
function _piPlaySirenBurst(kind: string) {
  const file = _resolveAlertFile(kind);
  if (!file) return;
  // Rev162-bis: pre-amplificación con ffmpeg. La primera vez por (archivo,
  // volumen) tarda ~200ms — el AIS es 1.8s así que no se nota. Las
  // siguientes son instantáneas (cache hit). Para garreo el patrón es
  // 3 paplays consecutivos → cacheamos UNA vez al inicio del burst.
  /* Rev857 (K-03 Fase 3.12): AIS sigue con patrón simple (1 tono ya).
     Garreo/grounding intentan primero la sirena pre-renderizada (1 paplay);
     si el pre-render falla, caen al patrón antiguo de 3 execFile con
     _ensureGainedAudio para no dejar al barco sin sirena por un bug de
     ffmpeg (Fable5: fallback obligatorio). */
  if (kind === "ais") {
    _ensureGainedAudio(file).then((playFile) => {
      const genAtSpawn = _piCurrentGen(kind);
      const startMs = performance.now();
      const proc = execFile("paplay", _paplayArgs(playFile), { env: _PA_ENV(), timeout: 3000 }, (err, _stdout, stderr) => {
        const outcome = _classifyAudioOutcome(err as any, genAtSpawn, _piCurrentGen(kind), String(stderr || ""), startMs);
        _recordAudioAttempt({
          kind: `${kind}:siren`, sink: _backendSinkName, outcome: outcome.kind,
          elapsedMs: outcome.elapsedMs, generation: genAtSpawn, retryCount: 0,
          errorMsg: (outcome.kind === "exit_error" || outcome.kind === "spawn_error") ? (outcome as any).err?.message : undefined,
        });
        if (outcome.kind === "cancelled" || outcome.kind === "ok") return;
        console.error(`[IHM-AUDIO] paplay siren ais FAILED (${outcome.kind}${outcome.kind === "exit_error" || outcome.kind === "spawn_error" ? `: ${(outcome as any).err?.message ?? "?"}` : ""})`);
      });
      _piTrackProc(kind, proc);
    });
    return;
  }
  /* garreo / grounding: pre-render sirena secuencial con padding, o
     fallback al patrón antiguo de 3 execFile. */
  _prerenderSirenSequence(file).then((preRendered) => {
    if (preRendered) {
      /* Path elegante: 1 paplay con la secuencia completa (250ms padding +
         3 x siren + 2 x gap 200ms). Timeout 6s cubre ~3.5s reales + margen. */
      const genAtSpawn = _piCurrentGen(kind);
      const startMs = performance.now();
      const proc = execFile("paplay", _paplayArgs(preRendered), { env: _PA_ENV(), timeout: 6000 }, (err, _stdout, stderr) => {
        const outcome = _classifyAudioOutcome(err as any, genAtSpawn, _piCurrentGen(kind), String(stderr || ""), startMs);
        _recordAudioAttempt({
          kind: `${kind}:seq`, sink: _backendSinkName, outcome: outcome.kind,
          elapsedMs: outcome.elapsedMs, generation: genAtSpawn, retryCount: 0,
          errorMsg: (outcome.kind === "exit_error" || outcome.kind === "spawn_error") ? (outcome as any).err?.message : undefined,
        });
        if (outcome.kind === "cancelled" || outcome.kind === "ok") return;
        console.error(`[IHM-AUDIO] paplay siren seq ${kind} FAILED (${outcome.kind})`);
      });
      _piTrackProc(kind, proc);
      return;
    }
    /* Fallback obligatorio Fable5: si el pre-render no está disponible por
       cualquier razón (ffmpeg falla, archivo corrupto), caemos al patrón
       antiguo de 3 execFile con _ensureGainedAudio. Un fallo de render
       NO puede dejar al barco sin sirena. */
    _ensureGainedAudio(file).then((playFile) => {
      for (let i = 0; i < 3; i++) {
        const t = setTimeout(() => {
          const genAtSpawn = _piCurrentGen(kind);
          const startMs = performance.now();
          const burstProc = execFile("paplay", _paplayArgs(playFile), { env: _PA_ENV(), timeout: 1500 }, (err, _stdout, stderr) => {
            const outcome = _classifyAudioOutcome(err as any, genAtSpawn, _piCurrentGen(kind), String(stderr || ""), startMs);
            _recordAudioAttempt({
              kind: `${kind}:siren${i}`, sink: _backendSinkName, outcome: outcome.kind,
              elapsedMs: outcome.elapsedMs, generation: genAtSpawn, retryCount: 0,
              errorMsg: (outcome.kind === "exit_error" || outcome.kind === "spawn_error") ? (outcome as any).err?.message : undefined,
            });
            if (outcome.kind === "cancelled" || outcome.kind === "ok") return;
            console.error(`[IHM-AUDIO] paplay siren ${kind} burst${i} FAILED (${outcome.kind})`);
          });
          _piTrackProc(kind, burstProc);
        }, i * 1200);
        _piTrackBurstTimer(kind, t);
      }
    });
  });
}

function _piAlarmTick(kind: string) {
  const phase = _piAlarmPhase[kind] || "siren";
  let nextPhase: AlarmPhase;
  let delayMs: number;
  // Rev152: patrón pedido por el usuario para mayor agresividad audible:
  //   siren → voice → siren2 → silence → siren → ...
  // (antes era siren → voice → silence). Dos ráfagas de sirena por ciclo,
  // con la voz intercalada. Más imposible de ignorar.
  switch (phase) {
    case "siren":
      console.error(`[IHM-AUDIO] alarm tick ${kind} phase=siren (burst 1/2)`);
      _piPlaySirenBurst(kind);
      nextPhase = "voice";
      // Gap más generoso entre sirena y voz. PulseAudio en la Pi a veces
      // no libera el sink inmediatamente tras una sirena (especialmente con
      // HAT externas / USB DAC). El gap antiguo de 2.5s era demasiado
      // ajustado y la voz no se reproducía.
      //   AIS pattern (~1.8s) → 3500ms gap → voz
      //   garreo/grounding (3 bursts ~3.6s) → 5000ms gap → voz
      delayMs = (kind === "ais") ? 3500 : 5000;
      break;
    case "voice": {
      console.error(`[IHM-AUDIO] alarm tick ${kind} phase=voice`);
      // Rev158: paso a callback-based. El delay fijo no funcionaba porque
      // paplay reporta "OK" antes de que PulseAudio termine de drenar el
      // sink. La sirena2 disparaba mientras la voz aún sonaba. Ahora
      // _piPlayVoiceForKindWithCallback nos llama cuando paplay terminó
      // + 2.5s de drain → en ese momento adelantamos siren2.
      _piPlayVoiceForKindWithCallback(kind, _currentLang, () => {
        if (_piAlarmTimers[kind]) {
          clearTimeout(_piAlarmTimers[kind] as NodeJS.Timeout);
          _piAlarmPhase[kind] = "siren2";
          _piAlarmTick(kind);
        }
      });
      nextPhase = "siren2";
      // Fallback timeout — si el callback nunca dispara (paplay colgado),
      // el state-machine no se queda muerto.
      delayMs = 15_000;
      break;
    }
    case "siren2":
      console.error(`[IHM-AUDIO] alarm tick ${kind} phase=siren2 (burst 2/2)`);
      _piPlaySirenBurst(kind);
      nextPhase = "silence";
      // Esperar a que termine la segunda sirena antes del silencio.
      delayMs = (kind === "ais") ? 2500 : 4000;
      break;
    case "silence": {
      console.error(`[IHM-AUDIO] alarm tick ${kind} phase=silence`);
      const cycleMs = PI_CYCLE_MS[kind] ?? 30_000;
      nextPhase = "siren";
      // Rev157: activeMs actualizado al nuevo gap de 8s entre voice y siren2.
      //   AIS:        siren(3.5) + voice(8) + siren2(2.5) = 14s active
      //   garreo:     siren(5)   + voice(8) + siren2(4)   = 17s active
      // Resta del ciclo total queda como silencio.
      const activeMs = (kind === "ais") ? 14000 : 17000;
      delayMs = Math.max(2000, cycleMs - activeMs);
      break;
    }
  }
  _piAlarmPhase[kind] = nextPhase;
  _piAlarmTimers[kind] = setTimeout(() => _piAlarmTick(kind), delayMs);
}

function _piAlarmStart(kind: string) {
  // Rev203 (B-01 root cause fix): respect global mute on the Pi USB sink.
  // This works now (where Rev191-201 failed) because the SK delta `method`
  // array also drops "sound" when audioEnabled=false — so KIP / external
  // clients won't restart audio on their side either. Previous attempts
  // killed paplay but left the deltas with "sound", which let external
  // clients keep sounding (the "stuck alarm 2min after restart" incident).
  if (anchorWatch.audioEnabled === false) return;
  // Rev156: si había un stop diferido por flapping, cancelarlo.
  _piAlarmCancelPendingStop(kind);
  if (_piAlarmTimers[kind]) return;
  console.error(`[IHM-AUDIO] STARTING Pi audio loop for ${kind} (4-phase cycle: siren→voice→siren2→silence)`);
  _piAlarmPhase[kind] = "siren";
  _piAlarmTick(kind);
}

// Rev164: registro de procesos paplay/espeak ACTIVOS, indexado por kind.
// Cuando el usuario leva ancla queremos matar la reproducción en curso
// inmediatamente (antes era setTimeout que dejaba terminar la voz y
// engancharse al siguiente phase). El proceso se registra al lanzar
// paplay y se limpia al terminar (callback de execFile).
const _piActivePlay: Record<string, ChildProcess[]> = {};
// Rev164: burst timers (setTimeout que lanzan paplay en sirena de 3 bursts).
// Si matamos los procesos pero NO cancelamos estos timeouts, los siguientes
// bursts dispararían paplay nuevos. Almacenamos y los limpiamos juntos.
const _piBurstTimers: Record<string, NodeJS.Timeout[]> = {};
/* Rev849 (K-03 Fase 2.9): observabilidad. Anillo de últimos N intentos de
   audio para diagnóstico en producción sin necesidad de journalctl. Alimenta
   `GET /api/audio-health`. Cada entry se genera al terminar el callback de
   un paplay (éxito, cancelado o fallo). */
interface _AudioAttemptEntry {
  tsMs: number;
  kind: string;
  sink: string | null;             // sink usado (null si no llegó a arrancar)
  outcome: "ok" | "cancelled" | "timeout" | "spawn_error" | "exit_error";
  elapsedMs: number;
  generation: number;              // genAtSpawn
  retryCount: number;              // 0 = intento primario, 1 = 1er fallback, ...
  errorMsg?: string;
}
const _AUDIO_HISTORY_MAX = 20;
const _audioAttemptHistory: _AudioAttemptEntry[] = [];
/* Rev872: usamos var para hoisting — el watchdog Rev869 (dentro de
   start(), L1582) referencia _audioConsecutiveFailures antes de que
   esta línea se ejecute en runtime. Con `let` TypeScript quejaba en
   compile-time "Cannot find name". `var` es idiomático aquí — patrón
   forward-declaration común en el monolito. */
// eslint-disable-next-line no-var
var _audioConsecutiveFailures = 0;
// eslint-disable-next-line no-var
var _audioLastSuccessMs: number | null = null;
// eslint-disable-next-line no-var
var _audioLastFailureMs: number | null = null;
function _recordAudioAttempt(entry: Omit<_AudioAttemptEntry, "tsMs">) {
  const now = Date.now();
  const rec: _AudioAttemptEntry = { tsMs: now, ...entry };
  _audioAttemptHistory.unshift(rec);
  if (_audioAttemptHistory.length > _AUDIO_HISTORY_MAX) _audioAttemptHistory.length = _AUDIO_HISTORY_MAX;
  if (entry.outcome === "ok") {
    _audioConsecutiveFailures = 0;
    _audioLastSuccessMs = now;
  } else if (entry.outcome !== "cancelled") {
    _audioConsecutiveFailures++;
    _audioLastFailureMs = now;
  }
}
/* Rev849: event loop lag histogram. Coste ~cero. Se lee al servir
   /api/audio-health. Alto p99 = evaluator/geocoding/… bloqueando el thread
   → alarma llega tarde. */
// Type derived from the function's return, not from a named interface, because
// @types/node renamed `IntervalHistogram` → `ELDHistogram` in 26.5.0 while
// keeping `monitorEventLoopDelay`'s signature stable. Fresh CI installs
// resolve to 26.5.0 (broke build until this fix); local dev may still have
// 26.0.0 cached. `ReturnType<typeof …>` works on both.
let _eventLoopHistogram: ReturnType<typeof import("node:perf_hooks").monitorEventLoopDelay> | null = null;
try {
  const { monitorEventLoopDelay } = require("perf_hooks");
  const h = monitorEventLoopDelay({ resolution: 20 });
  h.enable();
  _eventLoopHistogram = h;
} catch { /* ignore — node antiguo */ }
/* Rev844 (K-03 Fase 1.2/1.3): token de generación por kind. Se incrementa
   al cancelar/matar el audio activo. Los callbacks de paplay/espeak capturan
   la generación en el momento del spawn; si al llegar el callback la
   generación ha cambiado, sabemos que fuimos NOSOTROS quien mató el proceso
   (cancelación) — y no debemos disparar retry, ni avanzar fase, ni llamar
   onDone. Resuelve el bug crítico "SIGKILL cancela pero levanta retry que
   reanuda audio" (identificado por GPT-5). También distingue timeout de
   execFile (SIGTERM automático) de nuestro SIGTERM/SIGKILL manual: si el
   generation coincide en el callback → fue Node el que envió SIGTERM por
   timeout, es un FALLO, no un éxito silencioso (bug B). */
const _piAudioGeneration: Record<string, number> = {};
function _piCurrentGen(kind: string): number {
  return _piAudioGeneration[kind] ?? 0;
}
function _piBumpGen(kind: string): number {
  const next = _piCurrentGen(kind) + 1;
  _piAudioGeneration[kind] = next;
  return next;
}
/* Discriminante tipado del resultado de un spawn de audio.
   'cancelled'   → cancelamos NOSOTROS (kill-all o kill del kind) antes de
                   que el proceso terminara. NO retry, NO onDone.
   'timeout'     → Node mató el proceso por opts.timeout. Fallo real.
   'spawn_error' → El binario no arrancó (ENOENT, EACCES). Fallo.
   'exit_error'  → El proceso arrancó y salió con exit code != 0. Fallo.
   'ok'          → Éxito real. */
type _AudioOutcome =
  | { kind: "cancelled"; elapsedMs: number }
  | { kind: "timeout"; elapsedMs: number }
  | { kind: "spawn_error"; err: Error; elapsedMs: number }
  | { kind: "exit_error"; err: Error; exitCode: number | null; stderr: string; elapsedMs: number }
  | { kind: "ok"; elapsedMs: number };
/* Clasificador. Recibe:
   - err: primer arg del callback de execFile.
   - genAtSpawn: generación capturada ANTES del spawn.
   - genNow: generación en el momento del callback.
   - stderr: opcional, para incluir en exit_error.
   - startMs: performance.now() del spawn.

   Distinción crítica que resuelve bugs B y C:
   1. Si genNow !== genAtSpawn → fue una cancelación nuestra
      (tanto SIGTERM manual como SIGKILL de rescate). NUNCA fallo.
   2. Si err.killed y signal === SIGTERM y generation coincide → timeout
      de execFile. FALLO (nunca éxito). */
function _classifyAudioOutcome(
  err: (Error & { killed?: boolean; signal?: NodeJS.Signals | null; code?: string | number | null }) | null,
  genAtSpawn: number,
  genNow: number,
  stderr: string,
  startMs: number,
): _AudioOutcome {
  const elapsedMs = Math.max(0, Math.round(performance.now() - startMs));
  if (genNow !== genAtSpawn) return { kind: "cancelled", elapsedMs };
  if (!err) return { kind: "ok", elapsedMs };
  // Node fija err.killed=true cuando execFile mata por timeout (SIGTERM por
  // defecto). Si no cancelamos nosotros y el signal es SIGTERM/SIGKILL, es
  // timeout de Node. Cubre bug B.
  if (err.killed && (err.signal === "SIGTERM" || err.signal === "SIGKILL")) {
    return { kind: "timeout", elapsedMs };
  }
  // ENOENT/EACCES → binario no encontrado o sin permisos.
  if (typeof err.code === "string" && (err.code === "ENOENT" || err.code === "EACCES")) {
    return { kind: "spawn_error", err, elapsedMs };
  }
  // Cualquier otro caso: el proceso salió con exit code != 0.
  const exitCode = typeof err.code === "number" ? err.code : null;
  return { kind: "exit_error", err, exitCode, stderr, elapsedMs };
}
function _piTrackProc(kind: string, proc: ChildProcess) {
  if (!_piActivePlay[kind]) _piActivePlay[kind] = [];
  _piActivePlay[kind].push(proc);
  proc.on("exit", () => {
    const arr = _piActivePlay[kind];
    if (!arr) return;
    const i = arr.indexOf(proc);
    if (i >= 0) arr.splice(i, 1);
  });
}
function _piTrackBurstTimer(kind: string, t: NodeJS.Timeout) {
  if (!_piBurstTimers[kind]) _piBurstTimers[kind] = [];
  _piBurstTimers[kind].push(t);
}
/* Rev846 (K-03 Fase 1.4, feedback Fable5): kill graceful con SIGTERM +
   200 ms → SIGKILL de rescate. Con las 3 correcciones de Fable5 sobre el
   patrón que propuso Gemini:
   1. Escuchar evento `exit` para cancelar el timer del rescate (no confiar
      en `proc.killed` que no significa "ha muerto").
   2. Tracking manual del estado con variable local `hasExited`.
   3. `unref()` sobre el TIMER, no sobre proc (así el proceso de Node no
      se queda esperando a que dispare).

   Motivación: SIGKILL directo corta abruptamente el stream y (según Gemini,
   parcialmente refutado por Fable5) puede dejar sockets en estado
   inconsistente en PipeWire durante ~ms; el graceful evita el corte brusco
   sin sacrificar la inmediatez ante procesos que ignoran SIGTERM. */
function _safeKillProc(proc: import("child_process").ChildProcess): void {
  if (!proc || proc.pid == null) return;
  let hasExited = false;
  // Fable5 fix #2: tracking manual, NO usar proc.killed.
  const onExit = () => { hasExited = true; };
  try { proc.once("exit", onExit); } catch { /* proc puede estar en estado no-listenable */ }
  try { proc.kill("SIGTERM"); } catch { /* ignore */ }
  // Fable5 fix #1: escuchar exit para cancelar el timer del rescate.
  // Fable5 fix #3: unref() sobre el TIMER (no sobre proc), así Node no
  // queda esperando el timeout si el proceso ya terminó.
  const rescueTimer = setTimeout(() => {
    if (hasExited) return;
    try { proc.kill("SIGKILL"); } catch { /* ignore */ }
  }, 200);
  try { (rescueTimer as any).unref?.(); } catch { /* ignore */ }
}
function _piKillActive(kind: string) {
  /* Rev844 (K-03 Fase 1.3): incrementar generation PRIMERO. Cualquier
     callback que llegue después (por el propio kill o por el callback
     nativo del proceso muerto) verá genNow != genAtSpawn y devolverá
     `cancelled`. Esto elimina el bug crítico C (SIGKILL → callback recibe
     error → retry → onDone → siren2). */
  _piBumpGen(kind);
  // Cancela los timers de burst pendientes (sirenas que aún no han disparado)
  const timers = _piBurstTimers[kind];
  if (timers && timers.length > 0) {
    for (const t of timers) { try { clearTimeout(t); } catch { /* ignore */ } }
    _piBurstTimers[kind] = [];
  }
  /* Rev846 (K-03 Fase 1.4): SIGTERM + 200 ms → SIGKILL de rescate en vez
     de SIGKILL directo. Ver _safeKillProc. Menos brusco para PipeWire sin
     sacrificar la inmediatez del silencio: 200 ms es imperceptible como
     retardo pero suficiente para que paplay libere su stream. */
  const arr = _piActivePlay[kind];
  if (!arr || arr.length === 0) return;
  for (const proc of arr) _safeKillProc(proc);
  _piActivePlay[kind] = [];
  console.error(`[IHM-AUDIO] killed active playback procs + pending bursts for ${kind} (gen ${_piCurrentGen(kind)})`);
}

// Rev156: stop-debounce. Cuando llega un _piAlarmStop por flapping del
// estado (target AIS sale brevemente del radio → state='normal' un tick →
// re-entra → state='warn'), no queremos matar el ciclo de audio: la voz se
// quedaba sonando 1 vez y luego silencio largo. Ahora cada stop programa
// un kill en 15s. Si llega un start antes, cancelamos el kill — audio
// continúa sin interrupción.
const _piAlarmPendingStop: Record<string, NodeJS.Timeout | null> = {};
function _piAlarmStop(kind: string) {
  if (!_piAlarmTimers[kind]) return;
  if (_piAlarmPendingStop[kind]) return; // stop ya en cola
  console.error(`[IHM-AUDIO] _piAlarmStop(${kind}) — diferido 15s (filtra flapping)`);
  _piAlarmPendingStop[kind] = setTimeout(() => {
    _piAlarmPendingStop[kind] = null;
    if (_piAlarmTimers[kind]) {
      clearTimeout(_piAlarmTimers[kind] as NodeJS.Timeout);
      _piAlarmTimers[kind] = null;
      delete _piAlarmPhase[kind];
      console.error(`[IHM-AUDIO] _piAlarmStop(${kind}) — confirmado (15s sin re-start), audio detenido`);
    }
  }, 15_000);
}
// Cancela un stop pendiente si llega un re-start dentro del periodo de debounce.
function _piAlarmCancelPendingStop(kind: string) {
  if (_piAlarmPendingStop[kind]) {
    clearTimeout(_piAlarmPendingStop[kind] as NodeJS.Timeout);
    _piAlarmPendingStop[kind] = null;
    console.error(`[IHM-AUDIO] _piAlarmStop(${kind}) cancelado — re-start dentro de debounce, audio continúa`);
  }
}

// Rev164: stop INMEDIATO sin debounce. Se llama cuando el usuario:
//   - leva ancla (botón LEVAR, /raise, /toggle, KIP PUT false)
//   - desactiva la alarma manualmente desde el toggle
//   - deshabilita el plugin
// Mata el paplay/espeak en curso, cancela timers, limpia phase. La voz NO
// termina su frase (deseado: silencio inmediato al levar).
function _piAlarmStopImmediate(kind: string) {
  // Mata paplay/espeak activos para ese kind
  _piKillActive(kind);
  // Cancela cualquier stop diferido
  if (_piAlarmPendingStop[kind]) {
    clearTimeout(_piAlarmPendingStop[kind] as NodeJS.Timeout);
    _piAlarmPendingStop[kind] = null;
  }
  // Cancela próximo tick programado
  if (_piAlarmTimers[kind]) {
    clearTimeout(_piAlarmTimers[kind] as NodeJS.Timeout);
    _piAlarmTimers[kind] = null;
    delete _piAlarmPhase[kind];
    console.error(`[IHM-AUDIO] _piAlarmStopImmediate(${kind}) — audio detenido AHORA (sin debounce)`);
  }
}

// Rev43: assign to the outer-scoped forward-declared var so plugin.stop()
// (which lives outside the start() closure) can call it for cleanup.
// Rev164: usa stop INMEDIATO. Todos los call-sites de _piAlarmStopAll son
// terminales (anchor lift, plugin disable) — el usuario quiere silencio YA.
_piAlarmStopAll = function () {
  const kinds = new Set<string>([
    ...Object.keys(_piAlarmTimers),
    ...Object.keys(_piActivePlay),
    ...Object.keys(_piBurstTimers),
    ...Object.keys(_piAudioGeneration),
  ]);
  /* Rev844 (K-03 Fase 1.3, feedback Fable5): kill-all debe bumpear la
     generación de TODOS los kinds ANTES de matar los procesos individuales.
     Si sirena y voz tienen tokens independientes y solo se bumpease uno,
     el bug C podría reaparecer por la puerta trasera en el otro kind. */
  for (const kind of kinds) _piBumpGen(kind);
  kinds.forEach(_piAlarmStopImmediate);
};

// Confirmation voice on anchor drop — nice UX cue, language-aware.
// Rev101: routes via _piPlayVoiceForKind so OGG ("anchor_down_<lang>.ogg")
// is played when present, espeak fallback otherwise.
// Rev188: deduplicate dentro de 5s (era 30s) para evitar "ANCLA FONDEADA"
// repetido cuando KIP/SK re-envían el comando drop o el estado se redibuja en
// rápida sucesión. Rev598 (feedback Carlos QA Rev596): bajado 30→5s. 30s era
// demasiado agresivo y suprimía voces legítimas cuando se hacían drop/lift/
// drop rápidos en testing.
const _ANCHOR_DROP_VOICE_DEDUPE_MS = 5_000;
let _piAnchorDropLastMs = 0;
function _piAnchorDropConfirm() {
  const now = Date.now();
  if (now - _piAnchorDropLastMs < _ANCHOR_DROP_VOICE_DEDUPE_MS) {
    app.debug(`[IHM-PI-AUDIO] suppressed duplicate anchor_down voice (last ${now - _piAnchorDropLastMs}ms ago)`);
    return;
  }
  // Solo confirmar si el ancla está realmente echada en este momento.
  if (!anchorWatch.anchored) {
    app.debug(`[IHM-PI-AUDIO] suppressed anchor_down voice: anchor is NOT down`);
    return;
  }
  _piAnchorDropLastMs = now;
  _piPlayVoiceForKind("anchor_down", _currentLang);
}

// Rev49 → Rev57: pre-generate the synth siren+beep WAVs at startup so the
// first alarm has zero latency. We also clear any "sirenSoundsMissing"
// notification leftover from earlier revisions — synth WAVs are always
// available now so the warning is permanently obsolete.
(function _probeSirenSounds() {
  const sirenFile = _ensureSynthSiren();
  const beepFile = _ensureSynthBeep();
  app.debug(`[IHM-PI-AUDIO] synth files: siren=${sirenFile} beep=${beepFile}`);
  try {
    const delta: Delta = {
      context: ("vessels." + app.selfId) as Context,
      updates: [{
        timestamp: new Date().toISOString() as Timestamp,
        values: [{
          path: "notifications.signalk-mareas-ihm.sirenSoundsMissing" as any,
          value: { state: "normal", method: [] as string[], message: "siren sounds OK (synth)" },
        }],
      }],
    };
    app.handleMessage(plugin.id, delta);
  } catch { /* defensive */ }
})();

// Rev44: kill any orphan espeak/paplay processes from a previous plugin run
// that may have outlived their parent SK process. Defensive: prevents the
// "PUFF PUFF fantasma" reported by user after Rev42/43 deploys, where queued
// audio child processes kept running in the background.
// We narrow the pkill pattern to our voices/files so we don't disturb other
// system audio uses.
(function _killOrphanPiAudio() {
  try {
    execFile("pkill", ["-f", "espeak.*Peligro"], () => {});
    execFile("pkill", ["-f", "espeak.*Atención"], () => {});
    execFile("pkill", ["-f", "espeak.*ATENCION"], () => {});
    execFile("pkill", ["-f", "espeak.*Alarma"], () => {});
    execFile("pkill", ["-f", "espeak.*Anchor"], () => {});
    execFile("pkill", ["-f", "espeak.*Riesgo"], () => {});
    execFile("pkill", ["-f", "paplay.*ihm-mareas-synth"], () => {});
    app.debug("[IHM-PI-AUDIO] killed any orphan espeak/paplay from previous run");
  } catch { /* defensive */ }
})();

// Rev101: probe backend audio sink at startup. Picks USB → analog → HDMI, or
// the user override if previously cached. Sets `_backendSinkName` which
// `_PA_ENV()` then injects as PULSE_SINK on every espeak/paplay call.
(function _probeBackendSinkIIFE() {
  _probeBackendSink().catch((e) => app.debug(`[IHM-PI-AUDIO] backend sink probe error: ${e?.message || e}`));
  _loadAlarmVolume().catch((e) => app.debug(`[IHM-PI-AUDIO] alarm volume load error: ${e?.message || e}`));
  /* Rev857 (K-03 Fase 3.13): precomputar todos los artefactos de audio en
     background 3s después del arranque, para que:
     - _loadAlarmVolume tenga tiempo de leer la preferencia real del cache.
     - No compitamos con el arranque intenso de SK (evaluators, deltas, etc.).
     - La primera alarma no tenga que esperar ~200-500ms de ffmpeg. */
  setTimeout(() => { _precomputeAudioAssets(); }, 3000);
})();

// Rev43: probe espeak presence at startup. If missing, emit an informational
// SK notification so the user (in KIP/OP/visor) sees instructions to install.
// Avoids "no audio" mystery silence if espeak isn't on the Pi yet.
// Rev144: usamos `espeak --version` directo en lugar de `which espeak`. `which`
// depende del $PATH del proceso SignalK; en algunas instalaciones systemd lo
// tiene restringido y `which` falla aunque espeak esté en /usr/bin. Invocar
// el binario directamente con --version solo falla con ENOENT cuando no
// existe — robusto frente a $PATH limitado.
(function _probeEspeak() {
  execFile("espeak", ["--version"], { timeout: 2000 }, (err) => {
    if (err) {
      try {
        const delta: Delta = {
          context: ("vessels." + app.selfId) as Context,
          updates: [{
            timestamp: new Date().toISOString() as Timestamp,
            values: [{
              path: "notifications.signalk-mareas-ihm.espeakMissing" as any,
              value: {
                state: "warn", method: ["visual"],
                message: "Audio Pi: 'espeak' no instalado. En la Pi: sudo apt install -y espeak",
              },
            }],
          }],
        };
        app.handleMessage(plugin.id, delta);
        app.debug("[IHM-PI-AUDIO] espeak missing — notification emitted");
      } catch { /* defensive */ }
    } else {
      // Espeak now available — clear any prior "missing" warn from SK data.
      try {
        const okDelta: Delta = {
          context: ("vessels." + app.selfId) as Context,
          updates: [{
            timestamp: new Date().toISOString() as Timestamp,
            values: [{
              path: "notifications.signalk-mareas-ihm.espeakMissing" as any,
              value: { state: "normal", method: [] as string[], message: "espeak ready" },
            }],
          }],
        };
        app.handleMessage(plugin.id, okDelta);
      } catch { /* defensive */ }
      app.debug("[IHM-PI-AUDIO] espeak available, voice alarms enabled");
    }
  });
})();

/* Rev897 (feedback Diego): si PulseAudio no detecta ninguna tarjeta solo
   ofrece `auto_null` (salida nula). paplay contesta OK y no suena nada, así
   que lo avisamos como notification en vez de dar el audio por bueno. */
let _audioNullOnly: boolean | null = null;
function _checkAudioNullSink(): void {
  _probeSinksList().then((sinks) => {
    if (!sinks.length) return; // pactl no responde: lo cubren los otros avisos
    const nullOnly = sinks.every((s) => s === "auto_null");
    if (nullOnly === _audioNullOnly) return;
    _audioNullOnly = nullOnly;
    if (nullOnly) console.error("[IHM-PI-AUDIO] PulseAudio only has auto_null (no sound card detected): Pi alarms will be silent");
    try {
      app.handleMessage(plugin.id, {
        context: ("vessels." + app.selfId) as Context,
        updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
          path: "notifications.security.audioNoOutput" as any,
          value: nullOnly
            ? { state: "warn", method: ["visual"], message: "Pi audio: no sound card detected (PulseAudio auto_null). Alarms will not sound on the Pi; check HDMI / jack / USB output." }
            : { state: "normal", method: [] as string[], message: "Pi audio output detected" },
        }]}],
      });
    } catch { /* non-critical */ }
  }).catch(() => { /* non-critical */ });
}
_audioNullSinkTimers = [setTimeout(_checkAudioNullSink, 60_000), setInterval(_checkAudioNullSink, 10 * 60_000)];

// Rev106: el init del bridge pypilot vive ahora en start() para tener acceso
// a `props`. El forward-decl `_pypilotInitOuter` se asignó arriba a la función
// real. No hacemos nada aquí adicional.

// List available audio sinks.
// Rev101: ahora devolvemos también `backendSinkName` (sink scoped al plugin
// via PULSE_SINK). `defaultSink` se mantiene como info para que el front sepa
// cuál es el del sistema (browser audio), pero el plugin NO lo modifica.
expressApp.get("/signalk-mareas-ihm/api/audio/outputs", (_req: any, res: any) => {
  _runPactl(["list", "short", "sinks"], (err, out) => {
    if (err) {
      res.json({ outputs: [], available: false, error: err.message });
      return;
    }
    // Format: <id>\t<name>\t<driver>\t<spec>\t<state>
    const outputs = out.trim().split("\n").filter(Boolean).map(line => {
      const cols = line.split("\t");
      return {
        id: cols[1] || cols[0],
        name: cols[1] || cols[0],
        driver: cols[2] || "",
        state: cols[4] || "",
      };
    });
    _runPactl(["get-default-sink"], (e2, out2) => {
      const defaultSink = e2 ? null : out2.trim();
      res.json({
        outputs,
        defaultSink,
        backendSinkName: _backendSinkName,
        // Rev162: el frontend pinta el slider con este valor (50..150).
        alarmVolumePct: _alarmVolumePct,
        alarmVolumeMin: ALARM_VOL_MIN_PCT,
        alarmVolumeMax: ALARM_VOL_MAX_PCT,
        available: true,
      });
    });
  });
});

// Set BACKEND audio sink (espeak + paplay del plugin).
// Rev101: ya no llamamos `pactl set-default-sink` — eso afectaba al browser y
// al resto del sistema. Ahora guardamos el sink en `_backendSinkName` y lo
// inyectamos como `PULSE_SINK` en cada execFile via `_PA_ENV()`. Persistido
// en ihmCache para sobrevivir al reinicio del plugin.
expressApp.post("/signalk-mareas-ihm/api/audio/output", requireControlAccess, async (req: any, res: any) => {
  const id = String(req?.body?.id ?? "");
  if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) {
    return res.status(400).json({ error: "invalid id" });
  }
  _backendSinkName = id;
  try { await ihmCache.set("backendSinkName", id); } catch { /* ignore */ }
  app.debug(`[IHM-PI-AUDIO] backend sink set to ${id} (system default unchanged)`);
  res.json({ ok: true, id, backendSinkName: id });
});

// Rev162: volumen alarmas. Independiente del sink global (paplay --volume
// solo afecta al stream del plugin). Persistido en ihmCache para sobrevivir
// reinicios. Rango 50..150; el clamp también está en `_alarmVolumePaplay`
// para que cualquier valor corrupto en disco no provoque clipping/mute.
expressApp.post("/signalk-mareas-ihm/api/audio/alarm-volume", requireControlAccess, async (req: any, res: any) => {
  const raw = Number(req?.body?.percent);
  if (!Number.isFinite(raw)) return res.status(400).json({ error: "invalid percent" });
  const pct = Math.min(ALARM_VOL_MAX_PCT, Math.max(ALARM_VOL_MIN_PCT, Math.round(raw)));
  _alarmVolumePct = pct;
  try { await ihmCache.set("alarmVolumePct", pct); } catch { /* ignore */ }
  // Rev162-bis: invalidamos cache de audios pre-amplificados — la próxima
  // alarma re-encodificará al nuevo factor antes del primer paplay.
  _invalidateGainCache();
  /* Rev857 (K-03 Fase 3.12/3.13): invalidar también la cache de sirenas
     pre-renderizadas (depende del volumen) + re-precomputar TODO en
     background para que la próxima alarma no espere ~200-500ms de ffmpeg. */
  _invalidateSirenSequenceCache();
  _precomputeAudioAssets();
  app.debug(`[IHM-PI-AUDIO] alarm volume set to ${pct}% (ffmpeg gain factor ${(pct/100).toFixed(2)}), re-precomputing audio assets in background`);
  res.json({ ok: true, alarmVolumePct: pct });
});

// Rev162-bis: el test ahora reproduce uno de NUESTROS OGGs (garreo_<lang>)
// pasado por el pipeline de pre-amplificación. Así el botón "Probar" del
// panel de alarmas demuestra de verdad el efecto del slider de volumen.
// Si por alguna razón no hay OGG, caemos al bell del sistema (sin gain).
const TEST_FALLBACK_SOUNDS = [
  "/usr/share/sounds/freedesktop/stereo/bell.oga",
  "/usr/share/sounds/freedesktop/stereo/complete.oga",
  "/usr/share/sounds/alsa/Front_Center.wav",
];
/* Rev850 (K-03 Fase 2.10): endpoint POST para probar audio en un sink
   específico (o el preferido si body vacío). Reproduce la voz garreo_es.ogg
   completa (~10s) usando la MISMA pipe real que las alarmas (para que el
   test valide todo el pipeline, no una versión paralela). Retorna
   inmediatamente — el audio se reproduce en background.
   Fase 2.8 (guardar preferencia) NO añade endpoint nuevo: la UI ya usa
   POST /api/audio/output que persiste en ihmCache "backendSinkName", y
   _resolveSinkForPlayback lo lee correctamente. */
expressApp.post("/signalk-mareas-ihm/api/audio/test-sink", requireControlAccess, async (req: any, res: any) => {
  const sinkOverride = (req?.body?.sinkName != null && String(req.body.sinkName).trim())
    ? String(req.body.sinkName).trim() : null;
  const lang = _currentLang === "en" ? "en" : "es";
  const ogg = _piVoiceOggFile("garreo", lang);
  if (!ogg) return res.status(500).json({ ok: false, error: "no_test_ogg" });
  const playFile = await _ensureGainedAudio(ogg);
  /* Si el usuario pide un sink específico, temporalmente lo usamos como
     _backendSinkName. Si no, usamos el actual. */
  const originalSink = _backendSinkName;
  if (sinkOverride) _backendSinkName = sinkOverride;
  const startMs = performance.now();
  const genAtSpawn = _piCurrentGen("test");
  const proc = execFile("paplay", _paplayArgs(playFile), { env: _PA_ENV(), timeout: 15000 }, (err, _stdout, stderr) => {
    const outcome = _classifyAudioOutcome(err as any, genAtSpawn, _piCurrentGen("test"), String(stderr || ""), startMs);
    _recordAudioAttempt({
      kind: "test-sink", sink: sinkOverride ?? originalSink, outcome: outcome.kind,
      elapsedMs: outcome.elapsedMs, generation: genAtSpawn, retryCount: 0,
      errorMsg: (outcome.kind === "exit_error" || outcome.kind === "spawn_error") ? (outcome as any).err?.message : undefined,
    });
    console.error(`[IHM-AUDIO] test-sink → paplay ${playFile} on sink ${sinkOverride ?? originalSink}: ${outcome.kind} (${outcome.elapsedMs}ms)`);
    /* Restaurar sink original después del test si lo cambiamos. */
    if (sinkOverride) _backendSinkName = originalSink;
  });
  _piTrackProc("test", proc);
  res.json({ ok: true, sink: sinkOverride ?? originalSink, playFile });
});
/* Rev849 (K-03 Fase 2.9): endpoint pasivo de salud del audio Pi.
   Devuelve snapshot + ring buffer de últimos 20 intentos + event loop lag.
   Cache 5s para que llamadas frecuentes desde el visor no saturen ni la
   CPU ni el bus de pactl. NO reproduce audio (health check pasivo). Ver
   plan v3.1 Fase 2.9. */
let _audioHealthCache: { ts: number; body: any } | null = null;
const _AUDIO_HEALTH_CACHE_MS = 5000;
// Rev907: plugins complementarios (asistente, paso AIS).
expressApp.get("/signalk-mareas-ihm/api/companions", (_req: any, res: any) => {
  res.set("Cache-Control", "no-store");
  res.json({ anchorMapper: _detectAnchorMapper(), alertCenter: _detectAlertCenter() });
});
expressApp.get("/signalk-mareas-ihm/api/audio-health", async (_req: any, res: any) => {
  const now = Date.now();
  if (_audioHealthCache && (now - _audioHealthCache.ts) < _AUDIO_HEALTH_CACHE_MS) {
    return res.json({ ..._audioHealthCache.body, cachedAgeMs: now - _audioHealthCache.ts });
  }
  const [sinks, preferredSinkName, defaultSink, servicesActive, socketExists, lingerActive] = await Promise.all([
    _probeSinksList(),
    (async () => {
      /* Rev850: unificado — la UI escribe en "backendSinkName" via
         POST /api/audio/output. Mostramos ese valor como preferencia
         efectiva. */
      try {
        const bk = await ihmCache.get("backendSinkName");
        if (typeof bk === "string" && bk.trim()) return bk.trim();
        const pref = await ihmCache.get("preferredSinkName");
        return (typeof pref === "string" && pref.trim()) ? pref.trim() : null;
      } catch { return null; }
    })(),
    new Promise<string | null>((resolve) => {
      _runPactl(["get-default-sink"], (err, out) => {
        if (err) return resolve(null);
        resolve(out.trim() || null);
      });
    }),
    new Promise<{ pipewire: boolean; pipewirePulse: boolean; wireplumber: boolean }>((resolve) => {
      /* systemctl --user is-active <unit> devuelve 0 y "active" si activo,
         3 y "inactive"/"failed" si no. Combinamos 3 checks en un solo spawn. */
      _spawnAudio("systemctl", ["--user", "is-active", "pipewire", "pipewire-pulse", "wireplumber"],
        { env: _PA_ENV(), timeout: 3000, forceCLocale: true },
        (_err, stdout) => {
          const lines = String(stdout || "").trim().split("\n");
          resolve({
            pipewire: (lines[0] || "").trim() === "active",
            pipewirePulse: (lines[1] || "").trim() === "active",
            wireplumber: (lines[2] || "").trim() === "active",
          });
        },
      );
    }),
    new Promise<boolean>((resolve) => {
      try { resolve(fs.existsSync("/run/user/1000/pulse/native")); }
      catch { resolve(false); }
    }),
    new Promise<boolean>((resolve) => {
      _spawnAudio("loginctl", ["show-user", "pi", "-p", "Linger"],
        { env: process.env, timeout: 2000, forceCLocale: true },
        (_err, stdout) => resolve(String(stdout || "").includes("Linger=yes")),
      );
    }),
  ]);
  /* Event loop histogram — nanosegundos en el objeto, convertimos a ms.
     Reset después de leer para tener ventana móvil. */
  let eventLoopP99Ms: number | null = null;
  let eventLoopMeanMs: number | null = null;
  try {
    const hist = _eventLoopHistogram;
    if (hist) {
      const p99Ns = hist.percentile(99);
      const meanNs = hist.mean;
      eventLoopP99Ms = Number.isFinite(p99Ns) ? +(p99Ns / 1e6).toFixed(2) : null;
      eventLoopMeanMs = Number.isFinite(meanNs) ? +(meanNs / 1e6).toFixed(2) : null;
      hist.reset();
    }
  } catch { /* ignore */ }
  const body = {
    revision: PLUGIN_REVISION,
    ts: now,
    currentBackendSink: _backendSinkName,
    preferredSinkName,
    defaultSink,
    availableSinks: sinks,
    userServices: servicesActive,
    pulseSocketExists: socketExists,
    lingerActive,
    alarmVolumePct: _alarmVolumePct,
    audioEnabled: anchorWatch.audioEnabled !== false,
    history: _audioAttemptHistory.slice(),
    consecutiveFailures: _audioConsecutiveFailures,
    lastSuccessMs: _audioLastSuccessMs,
    lastFailureMs: _audioLastFailureMs,
    eventLoopP99Ms,
    eventLoopMeanMs,
  };
  _audioHealthCache = { ts: now, body };
  res.json({ ...body, cachedAgeMs: 0 });
});
expressApp.post("/signalk-mareas-ihm/api/audio/test", requireControlAccess, async (_req: any, res: any) => {
  const lang = _currentLang === "en" ? "en" : "es";
  let file: string | null = _piVoiceOggFile("garreo", lang);
  if (!file) {
    file = TEST_FALLBACK_SOUNDS.find(f => { try { return fs.existsSync(f); } catch { return false; } }) || null;
  }
  if (!file) return res.status(500).json({ error: "no test sound file found" });
  // Rev163: log explícito para que el usuario pueda verificar en journalctl
  // que el test usa el archivo pre-amplificado (y no se cae a fallback bell).
  console.error(`[IHM-AUDIO] test endpoint: source=${file} vol=${_alarmVolumePct}%`);
  const playFile = await _ensureGainedAudio(file);
  console.error(`[IHM-AUDIO] test endpoint: playFile=${playFile} (gained=${playFile !== file})`);
  // Rev165: medimos volumen del archivo pre-amplificado VS original. Si
  // mean_volume difiere (~6dB por cada doble de factor), la amplificación
  // SÍ está llegando al fichero — y si el usuario lo oye igual, el problema
  // está en el DAC (AGC hardware) y no se puede arreglar en software.
  const [volPlay, volOrig] = await Promise.all([
    _measureVolume(playFile),
    playFile !== file ? _measureVolume(file) : Promise.resolve(null as VolumeReport | null),
  ]);
  console.error(`[IHM-AUDIO] test endpoint: volume report play=mean${volPlay.meanDb}dB/max${volPlay.maxDb}dB orig=${volOrig ? `mean${volOrig.meanDb}dB/max${volOrig.maxDb}dB` : 'n/a'}`);
  execFile("paplay", _paplayArgs(playFile), { env: _PA_ENV(), timeout: 12000 }, (err: Error | null) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({
      ok: true,
      file: playFile,
      alarmVolumePct: _alarmVolumePct,
      gained: playFile !== file,
      meanDb: volPlay.meanDb,
      maxDb: volPlay.maxDb,
      origMeanDb: volOrig?.meanDb ?? null,
      origMaxDb: volOrig?.maxDb ?? null,
    });
  });
});

// AIS targets within range
// Rev926: the wind + tide anchor estimates (diagnostic, for validation).
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/ais/wind-tide", (_req: any, res: any) => {
  res.json({ enabled: _windTideEnabled, estimates: Object.fromEntries(_windTide) });
});

// Rev920: own true wind (m/s, radians from) and true heading (radians),
// one sample every 30 s, up to 24 h.
expressApp.get("/signalk-mareas-ihm/api/own-history", (req: any, res: any) => {
  const hours = Math.min(24, Math.max(1, Number(req?.query?.hours) || 24));
  res.json({ hours, samples: _ownHistory.get(Date.now() - hours * 3600_000) });
});

// Rev917: one boat's track for the viewer's "Show track" (time bar, up to
// 24 h): from the Signal K Track API (@signalk/tracks-plugin keeps 7 days),
// else from the plugin's own 3 h history.
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/ais/track", async (req: any, res: any) => {
  try {
    const raw = String(req?.query?.mmsi ?? "").trim();
    const key = _aisHistKey(raw);
    if (!key) { res.status(400).json({ error: "mmsi required" }); return; }
    const hours = Math.min(24, Math.max(1, Number(req?.query?.hours) || 24));
    const toMs = Date.now(), fromMs = toMs - hours * 3600_000;
    const context = raw.startsWith("urn:") ? `vessels.${raw}` : /^\d{9}$/.test(key) ? `vessels.urn:mrn:imo:mmsi:${key}` : `vessels.urn:mrn:signalk:uuid:${key}`;
    let fixes = await fetchVesselTrack(app, context, fromMs, toMs, 30);
    let source = "tracks";
    if (!fixes || fixes.length < 2) {
      fixes = _aisAnchorHistory.get(key).filter((f) => f.t >= fromMs);
      source = "plugin";
    }
    // Rev922: only the current anchorage, not the passage that led to it
    // (ADMIRAL NEPTUNE's 24 h shaded miles of the ria). anchor-mapper's
    // "since", when it has one, and a cut where the boat was under way.
    let sinceMs: number | null = null;
    try {
      const v = (app as any).getPath?.(context) ?? null;
      const since = v?.navigation?.anchor?.estimate?.value?.since;
      const ms = typeof since === "string" ? Date.parse(since) : NaN;
      if (Number.isFinite(ms)) sinceMs = ms;
    } catch { /* none */ }
    const full = fixes.length;
    fixes = currentAnchorage(fixes, sinceMs);
    // Rev920: heading where our own history has it (class A boats).
    const own = _aisAnchorHistory.get(key).filter((f) => f.hdg != null);
    if (own.length) {
      fixes = fixes.map((f: any) => {
        let best: any = null, bd = Infinity;
        for (const o of own) { const d = Math.abs(o.t - f.t); if (d < bd) { bd = d; best = o; } }
        return best && bd <= 60_000 ? { ...f, hdg: best.hdg } : f;
      });
    }
    res.json({ mmsi: key, hours, source, anchoredSince: fixes.length ? fixes[0].t : null, cutFrom: full, fixes });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

expressApp.get("/signalk-mareas-ihm/api/anchor-watch/ais", (_req: any, res: any) => {
  // Rev387: targets ahora pueden traer `fromCache: string[]` listando
  // que propiedades estaticas fueron rellenadas desde aisKnownDB (TTL 72h).
  const targets: Array<{ mmsi: string; name: string; lat: number; lng: number; sog: number | null; heading: number | null; cog: number | null; isStatic: boolean; length: number | null; beam: number | null; fromBow?: number | null; aisClass: "A" | "B" | null; shipType: number | null; callsign?: string | null; imo?: string | null; firstSeenMs?: number | null; lastSeenMs?: number | null; fromCache?: string[]; source?: "vhf" | "aisstream" | "aishub" | "aisfriends" | null; sources?: string[] }> = [];
  /* Rev811/812/813: helper para lista de badges por target. Regla Carlos:
     Siempre listar TODOS los canales que han visto el MMSI en <120s. Si
     VHF y AISHUB lo ven simultáneamente → sale "VHF AH". Si solo online
     lo ven → sale "AS AF" (sin VHF). El orden es siempre estable.
     Rev813 (feedback Carlos "veo targets con vhf a 99 km, imposible con
     antena 3 m y montaña por medio"): filtro por distancia. Antena 3 m
     → horizonte ~7 km; con altura de vessel objetivo el alcance conjunto
     realista es 15-30 km, máximo 40 km en condiciones excepcionales.
     Umbral 60 km como corte defensivo — por encima NO puede ser VHF
     real, sino delta SK inyectado por otro plugin online (ais-forwarder,
     aisstream de otro plugin, etc.). En esos casos quitamos VHF y solo
     dejamos los canales online que realmente lo han visto. */
  const VHF_MAX_DIST_KM = 60;
  /* Posición del barco para el cálculo de distancia. Se reutiliza dentro
     de _sourcesFor para descartar VHF a distancias imposibles.
     Rev814: idéntica lógica que garreo-diag (que sí funciona). */
  let _myLat: number | null = null, _myLng: number | null = null;
  try {
    const pos: any = app.getSelfPath("navigation.position");
    if (pos && typeof pos === "object") {
      _myLat = (pos as any).value?.latitude ?? (pos as any).latitude ?? null;
      _myLng = (pos as any).value?.longitude ?? (pos as any).longitude ?? null;
    }
  } catch {}
  try { console.log(`[IHM-AIS] endpoint self pos: lat=${_myLat} lng=${_myLng}`); } catch {}
  const _distKm = (tLat: number, tLng: number): number | undefined => {
    if (_myLat == null || _myLng == null) return undefined;
    return haversineM(_myLat, _myLng, tLat, tLng) / 1000;
  };
  const _sourcesFor = (mmsi: string, primary: string | null | undefined, distKm?: number): string[] => {
    const cleanMmsi = mmsi.replace(/^urn:mrn:imo:mmsi:/, "").replace(/^urn:mrn:signalk:uuid:/, "");
    const online = _aisOnlineSourcesFor(cleanMmsi);
    const set: string[] = [];
    const vhfPlausible = primary === "vhf" && (typeof distKm !== "number" || distKm <= VHF_MAX_DIST_KM);
    if (vhfPlausible) set.push("vhf");
    for (const s of online) if (!set.includes(s)) set.push(s);
    /* Rev815 (fix bug Carlos "VHF a 99 km todavía"): NO fallback a primary
       si primary=vhf ha sido descartado por distancia. Antes esta línea:
         if (set.length === 0 && primary) set.push(primary);
       traía VHF de vuelta cuando ningún online lo veía tampoco → target
       lejano quedaba con badge VHF fantasma. Ahora si primary=vhf y no
       es plausible, dejamos array vacío (target sin badge fiable). */
    if (set.length === 0 && primary && primary !== "vhf") set.push(primary);
    return set;
  };
  try {
    const vessels = (app as any).getPath?.("vessels") ?? {};
    const selfId = app.selfId;
    const selfMmsi = _getSelfMmsi(); // Rev834
    for (const [id, vessel] of Object.entries(vessels)) {
      if (id === selfId || id === "self") continue;
      /* Rev834: filtrar por MMSI extraído del id (idem loop del evaluator). */
      if (selfMmsi && _extractMmsi(id) === selfMmsi) continue;
      const v = vessel as any;
      const pos = v?.navigation?.position?.value;
      if (!Number.isFinite(pos?.latitude) || !Number.isFinite(pos?.longitude)) continue; // Rev901 (D14): 0 es válido
      /* Rev758 (feedback Carlos "los nombres van saliendo poco a poco,
         nuestro AIS no parece el primero"): saltarse vessels que hemos
         republishado nosotros mismos desde aisstream/aishub/aisfriends.
         El republish (Rev738+, para que Freeboard/KIP los vean) escribe
         con $source = "signalk-mareas-ihm.aisstream". Sin este filtro,
         el endpoint volvía a procesar esos vessels marcándolos como
         source="vhf" en _aisKnownDB → dedupe posterior bloqueaba
         updates reales del online + nombres se perdían.
         Estos targets se recuperan más abajo desde _aisKnownDB con su
         source original (aisstream/aishub/aisfriends) por la vía de
         "fantasmas Rev387". */
      const posSource = String(v?.navigation?.position?.$source || "");
      if (posSource.startsWith(plugin.id + ".")) continue;
      const sog = v?.navigation?.speedOverGround?.value ?? null;
      // Rev458 (BUG AIS-1): SK puede devolver vessel.name/mmsi como string crudo
      // O como { value, timestamp, $source } segun la version y el productor.
      // Antes asignabamos el objeto entero a `name` → la cache guardaba
      // "[object Object]" o un JSON literal y el visor mostraba "Target AIS".
      // Ahora extraemos .value cuando sea objeto y normalizamos a string.
      const _skVal = (x: any) => (x != null && typeof x === "object" && "value" in x) ? (x as any).value : x;
      const nameRaw = _skVal(v?.name);
      const mmsiAltRaw = _skVal(v?.mmsi);
      const nameFromBus = (nameRaw != null && nameRaw !== "") ? String(nameRaw).trim() : null;
      const mmsiAlt    = (mmsiAltRaw != null && mmsiAltRaw !== "") ? String(mmsiAltRaw).trim() : null;
      const name = nameFromBus ?? mmsiAlt ?? id.replace(/^urn:mrn:signalk:uuid:/, "").substring(0, 8);
      const navState = _skVal(v?.navigation?.state) ?? "";
      const isStatic = navState === "anchored" || navState === "moored" || (sog != null && sog < 0.15);
      const hdgTrue = v?.navigation?.headingTrue?.value ?? null;
      const hdgMag = v?.navigation?.headingMagnetic?.value ?? null;
      const cogTrue = v?.navigation?.courseOverGroundTrue?.value ?? null;
      // Vessel dimensions from AIS static data
      let aisLen: number | null = null;
      let aisBeam: number | null = null;
      try {
        const dl = v?.design?.length;
        if (dl) aisLen = dl?.value?.overall ?? dl?.overall ?? (typeof dl === "number" ? dl : null);
      } catch {}
      try {
        const db = v?.design?.beam;
        if (db) aisBeam = typeof db === "object" ? (db?.value ?? null) : (typeof db === "number" ? db : null);
      } catch {}
      // Rev915: dónde va la antena GPS del barco, medido desde la proa (AIS
      // estático). El visor lo usa para que el aro de borneo lo marque la
      // popa y no la antena.
      let aisFromBow: number | null = null;
      try {
        const fb = v?.sensors?.ais?.fromBow;
        const n = typeof fb === "object" ? (fb?.value ?? null) : (typeof fb === "number" ? fb : null);
        if (typeof n === "number" && isFinite(n) && n >= 0) aisFromBow = n;
      } catch {}
      // Rev349: design.aisShipType del bus SK. Es un número AIS 0-99 según
      // ITU-R M.1371. Lo exponemos al frontend para que renderice icono y
      // etiqueta apropiados (cargo / tanker / passenger / fishing / tug / ...).
      let aisShipType: number | null = null;
      try {
        const ast = v?.design?.aisShipType;
        if (ast) {
          // SignalK lo serializa como { value: { id: 70, name: "Cargo" } } o
          // directamente { value: 70 } según el feed. Aceptamos ambos.
          const raw = ast?.value;
          if (typeof raw === "number") aisShipType = raw;
          else if (raw && typeof raw === "object") {
            const idVal = raw?.id ?? raw?.value;
            if (typeof idVal === "number") aisShipType = idVal;
          }
        }
      } catch {}
      // Rev332 (item nuevo): detectar AIS Class A vs B.
      //   1) Path explícito SignalK: sensors.ais.class.value === "A" | "B"
      //   2) Heurística por mensajes/datos típicos de Class A:
      //      - navigation.state explícito (Class B no lo reporta)
      //      - design.length > 50m (SOLAS exige Class A en buques grandes)
      //      - registrations.imo presente (Class B no tiene IMO)
      //   Si nada coincide, dejamos null y el frontend usa icono genérico.
      let aisClass: "A" | "B" | null = null;
      try {
        const classRaw = v?.sensors?.ais?.class?.value ?? v?.sensors?.ais?.class;
        if (classRaw === "A" || classRaw === "B") {
          aisClass = classRaw;
        } else {
          const hasImo = !!(v?.registrations?.imo);
          const longBoat = typeof aisLen === "number" && aisLen >= 50;
          const hasNavState = !!navState;
          if (longBoat || (hasImo && hasNavState)) aisClass = "A";
        }
      } catch {}
      // Rev906 (Carlos 2026-11-20): ancla de este barco publicada por otra app
      // en su contexto (signalk-anchor-mapper: navigation.anchor.position,
      // maxRadius y estimate). El visor la prefiere a su propia estimación.
      let anchorEst: { lat: number; lng: number; radiusM: number; source: string | null; quality: string | null; method: string | null; tags: string[] } | null = null;
      try {
        const ap = v?.navigation?.anchor?.position?.value;
        const ar = v?.navigation?.anchor?.maxRadius?.value;
        if (ap && Number.isFinite(ap.latitude) && Number.isFinite(ap.longitude) && Number.isFinite(ar) && ar > 0) {
          const est = v?.navigation?.anchor?.estimate?.value;
          anchorEst = {
            lat: ap.latitude, lng: ap.longitude, radiusM: ar,
            source: typeof est?.source === "string" ? est.source : null,
            quality: typeof est?.quality === "string" ? est.quality : null,
            method: typeof est?.method === "string" ? est.method : null,
            tags: Array.isArray(est?.tags) ? est.tags.filter((x: unknown) => typeof x === "string") : [],
          };
        }
      } catch {}
      // Rev387: callsign del bus SK
      let callsign: string | null = null;
      try {
        const cs = v?.communication?.callsignVhf;
        if (cs) callsign = (typeof cs === "object" ? cs.value : cs) ?? null;
      } catch {}
      // Rev387/Rev393: actualizar aisKnownDB. SOLO guardamos `name` cuando
      // es un nombre REAL (no fallback al MMSI/hash). Antes el fallback
      // numerico machacaba el name real cacheado cuando el target
      // reaparecia sin mensaje estatico fresco.
      const mmsiClean = id.replace(/^urn:mrn:imo:mmsi:/, "").replace(/^urn:mrn:signalk:uuid:/, "");
      // Rev393: IMO del bus SK (importante para vesselfinder lookup).
      let imo: string | null = null;
      try {
        const imoRaw = v?.registrations?.imo;
        if (imoRaw) imo = String((typeof imoRaw === "object" ? imoRaw.value : imoRaw) ?? "").replace(/^IMO\s*/i, "").trim() || null;
      } catch {}
      if (mmsiClean) {
        const isRealName = !!(name && !name.startsWith("urn:") && name !== mmsiClean && !/^\d{6,}$/.test(name));
        _aisDBUpdate(mmsiClean, {
          name: isRealName ? name : null,
          length: aisLen,
          beam: aisBeam,
          shipType: aisShipType,
          aisClass,
          callsign,
          imo,
          lastLat: pos.latitude,
          lastLng: pos.longitude,
          lastSog: sog != null ? sog * 1.94384 : null,  // kt
          lastHeading: hdgTrue ?? hdgMag ?? null,
          lastCog: cogTrue ?? null,
          lastPosMs: Date.now(),
        });
      }
      // Rev387: enriquecer con fallback del DB para campos faltantes.
      // Cada campo que vino del cache va en `fromCache` para que el visor
      // dibuje la X de "datos estimados".
      const cached = mmsiClean ? _aisDBLookup(mmsiClean) : null;
      const fromCache: string[] = [];
      let finalName = name;
      let finalLen = aisLen;
      let finalBeam = aisBeam;
      let finalShipType = aisShipType;
      let finalAisClass = aisClass;
      let finalCallsign = callsign;
      let finalImo = imo;
      if (cached) {
        // Rev393: name del cache si el actual NO es real (vacio, urn:..., igual al mmsi, o solo digitos).
        const liveNameIsReal = !!(finalName && !finalName.startsWith("urn:") && finalName !== mmsiClean && !/^\d{6,}$/.test(finalName));
        if (!liveNameIsReal && cached.name) { finalName = cached.name; fromCache.push("name"); }
        if (finalLen == null && cached.length != null) { finalLen = cached.length; fromCache.push("length"); }
        if (finalBeam == null && cached.beam != null) { finalBeam = cached.beam; fromCache.push("beam"); }
        if (finalShipType == null && cached.shipType != null) { finalShipType = cached.shipType; fromCache.push("shipType"); }
        if (finalAisClass == null && cached.aisClass != null) { finalAisClass = cached.aisClass; fromCache.push("aisClass"); }
        if (finalCallsign == null && cached.callsign != null) { finalCallsign = cached.callsign; fromCache.push("callsign"); }
        if (finalImo == null && cached.imo != null) { finalImo = cached.imo; /* imo no se marca como cache: el frontend lo usa para lookup */ }
      }
      /* Rev758b: source authoritative desde _aisKnownDB. Sin esto, el
         filter posSource anterior a veces falla porque SK sobrescribe
         el $source de position al llegar el VHF real DESPUÉS de un
         republish nuestro. El cache es el ground truth — su source lo
         setea _aisstream/aishub/aisfriendsMergeUpdate cuando el update
         pasa la dedupe, y _aisDBUpdate cuando llega VHF fresco. Si el
         cache dice source != vhf y su lastPosMs es fresco (<30 s),
         confiamos en él. */
      let liveSource: "vhf" | "aisstream" | "aishub" | "aisfriends" = "vhf";
      if (cached && cached.source && cached.source !== "vhf" && cached.lastPosMs) {
        if ((Date.now() - cached.lastPosMs) < 30_000) liveSource = cached.source;
      }
      targets.push({
        mmsi: id, name: finalName, lat: pos.latitude, lng: pos.longitude,
        sog: sog != null ? sog * 1.94384 : null,
        heading: hdgTrue ?? hdgMag ?? null,
        cog: cogTrue ?? null,
        isStatic,
        length: finalLen,
        beam: finalBeam,
        fromBow: aisFromBow,   // Rev915
        aisClass: finalAisClass,
        shipType: finalShipType,
        callsign: finalCallsign,
        imo: finalImo,
        firstSeenMs: cached?.firstSeenMs ?? null,
        lastSeenMs: cached?.lastSeenMs ?? null,
        source: liveSource,
        sources: _sourcesFor(id, liveSource, _distKm(pos.latitude, pos.longitude)),
        ...(anchorEst ? { anchorEst } : {}),
        ...(fromCache.length > 0 ? { fromCache } : {}),
      });
    }
  } catch { /* AIS not available */ }
  // Rev387: target fantasma — recorrer aisKnownDB y anyadir cualquier MMSI
  // que NO esta en el feed actual pero su lastPos sea reciente (< 5min).
  // Asi mantenemos visible un target unos minutos cuando el receptor AIS
  // pierde su transmision (VHF intermitente, oclusion); tambien aparecen
  // los targets recientes al arrancar el plugin con cache cargada.
  const liveMmsis = new Set<string>();
  for (const t of targets) {
    const c = t.mmsi.replace(/^urn:mrn:imo:mmsi:/, "").replace(/^urn:mrn:signalk:uuid:/, "");
    liveMmsis.add(c);
  }
  const now = Date.now();
  for (const e of Object.values(_aisKnownDB)) {
    if (liveMmsis.has(e.mmsi)) continue;
    if (e.lastLat == null || e.lastLng == null || e.lastPosMs == null) continue;
    if (now - e.lastPosMs > _AIS_LAST_POS_TTL_MS) continue;
    targets.push({
      mmsi: e.mmsi,
      name: e.name ?? e.mmsi,
      lat: e.lastLat,
      lng: e.lastLng,
      sog: e.lastSog ?? null,
      heading: e.lastHeading ?? null,
      cog: e.lastCog ?? null,
      isStatic: (e.lastSog ?? 0) < 0.15,
      length: e.length ?? null,
      beam: e.beam ?? null,
      aisClass: e.aisClass ?? null,
      shipType: e.shipType ?? null,
      callsign: e.callsign ?? null,
      imo: e.imo ?? null,
      firstSeenMs: e.firstSeenMs ?? null,
      lastSeenMs: e.lastSeenMs ?? null,
      /* Rev758: exponer el source al frontend para que el listado AIS
         pueda mostrar la fuente (propia/aisstream/aishub/aisfriends)
         detrás del nombre. Los targets que llegan por esta rama son
         siempre "fantasmas" — o VHF perdió el feed, o son de motor
         online (aisstream/aishub/aisfriends). */
      source: e.source ?? "vhf",
      sources: _sourcesFor(e.mmsi, e.source ?? "vhf", (e.lastLat != null && e.lastLng != null) ? _distKm(e.lastLat, e.lastLng) : undefined),
      /* Rev758: si el target viene de motor online (source != vhf),
         NO marcar position como fromCache — es dato fresco del motor,
         no cache VHF. Si es VHF fantasma sí es cache. */
      fromCache: e.source && e.source !== "vhf" ? [
        ...(e.name ? [] : ["name"]),
      ] : ["position", "sog", "heading", "cog",
        ...(e.name ? ["name"] : []),
        ...(e.length != null ? ["length"] : []),
        ...(e.beam != null ? ["beam"] : []),
        ...(e.shipType != null ? ["shipType"] : []),
        ...(e.aisClass != null ? ["aisClass"] : []),
        ...(e.callsign != null ? ["callsign"] : []),
      ],
    });
  }
  // Rev916: boats without an anchor from another app (anchor-mapper) get
  // our own estimate from the backend history, as source "track".
  try {
    const now = Date.now();
    for (const t of targets as any[]) {
      // Rev918: an anchor from another app that the boat's own 3 h track
      // clearly goes beyond (OHANA: anchor-mapper radius 8 m, the boat up
      // to 29 m away) is not used; our estimate takes over and the viewer
      // says why.
      if (t.anchorEst && t.anchorEst.source !== "track") {
        const chk = anchorFitsTrack(_aisAnchorHistory.get(_aisHistKey(t.mmsi)), t.anchorEst, t.anchorEst.radiusM, now);
        if (!chk.fits) {
          t.anchorEstRejected = { source: t.anchorEst.source, radiusM: t.anchorEst.radiusM, p90M: chk.p90M };
          delete t.anchorEst;
        }
      }
      if (t.anchorEst) continue;
      // Rev926: with the option on, the wind + tide estimate replaces the
      // 3 h centroid; "zone" draws no ring (only the track's shaded area).
      if (_windTideEnabled) {
        const wt = _windTide.get(_aisHistKey(t.mmsi));
        if (wt?.state === "estimated" && wt.lat != null && wt.lng != null && wt.radiusM != null) {
          t.anchorEst = { lat: wt.lat, lng: wt.lng, radiusM: wt.radiusM, source: "track", quality: null, method: "wind-tide", tags: [] };
        }
        continue;
      }
      const e = _aisAnchorHistory.estimate(_aisHistKey(t.mmsi), typeof t.sog === "number" ? t.sog : null, now);
      if (e) t.anchorEst = { lat: e.lat, lng: e.lng, radiusM: e.radiusM, source: "track", quality: null, method: "centroid", tags: [], points: e.points };
    }
  } catch { /* the viewer shows "not estimated yet" */ }
  // Persistir DB (debounced 30s) para sobrevivir reinicio.
  _aisDBPersistMaybe();
  res.json({ targets });
});

// Rev478 (C-26): mutex para drop/lift/toggle. Sin esto, un doble-click en el
// visor o un PUT SK simultáneo puede dejar el estado en mitad de transición
// (anchorPosition seteado + aisAlarmEnabled=false, p.ej.). Single-flight: el
// segundo comando responde 409 hasta que el primero termine.
let _anchorCmdInFlight: { name: string; startedAtMs: number } | null = null;
async function _withAnchorLock(name: string, res: any, fn: () => Promise<void>): Promise<void> {
  if (_anchorCmdInFlight) {
    const ageMs = Date.now() - _anchorCmdInFlight.startedAtMs;
    // Recovery: si el comando anterior lleva > 10s, asumimos crash y soltamos.
    if (ageMs > 10_000) {
      app.debug(`[IHM-LOCK] forcing release of stale ${_anchorCmdInFlight.name} (${ageMs}ms)`);
      _anchorCmdInFlight = null;
    } else {
      res.status(409).json({ error: `anchor command "${_anchorCmdInFlight.name}" in progress`, retryAfterMs: 10_000 - ageMs });
      return;
    }
  }
  _anchorCmdInFlight = { name, startedAtMs: Date.now() };
  try {
    await fn();
  } finally {
    _anchorCmdInFlight = null;
  }
}

// Rev596 (feedback Carlos "menos es más"): eliminados _checkLiftPermission y
// _resolveAnchorOwnerFromReq. Sin nivel "self" no hay ownership: cualquier
// PIN válido (maestro o invitado full) puede levar el ancla. El middleware
// requireControlAccess basta para bloquear a no autenticados.

// Drop anchor — accepts {lat,lng} or empty body (uses current GPS bow position)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/drop", requireControlAccess, async (req: any, res: any) => {
  await _withAnchorLock("drop", res, async () => {
  // Rev602 (feedback Carlos: "dispositivo B con estado desincronizado pulsa
  // levar → primer tap = doDrop → backend re-fondea → voz "ancla fondeada"
  // espuria; segundo tap leva bien"): si ya está fondeado, devuelve el
  // state actual sin re-disparar voz ni SSE drop. Hace el endpoint
  // idempotente y elimina el bug raíz.
  if (anchorWatch.anchored && anchorWatch.anchorPosition) {
    app.debug(`[IHM] /drop ignored — already anchored at ${anchorWatch.anchorPosition.lat}, ${anchorWatch.anchorPosition.lng}`);
    res.json({ ok: true, alreadyAnchored: true, ...anchorWatch });
    return;
  }
  let lat = Number(req?.body?.lat);
  let lng = Number(req?.body?.lng);
  // v1.3.1 Sprint E: If no coordinates provided, use current GPS + bow offset
  if (!isFinite(lat) || !isFinite(lng)) {
    try {
      const pos = app.getSelfPath("navigation.position");
      const gpsLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude;
      const gpsLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude;
      if (typeof gpsLat === "number" && typeof gpsLng === "number") {
        const _hdgR = _readHeadingRad(app); // Rev901 (D16)
        const hdg = _hdgR ?? 0;
        let bowOff = 0;
        try { const v = app.getSelfPath("sensors.gps.fromBow"); bowOff = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0); } catch {}
        let dLen = 12;
        try { const v = app.getSelfPath("design.length"); if (typeof v === "object") dLen = (v as any).value?.overall ?? (v as any).overall ?? 12; else if (typeof v === "number") dLen = v; } catch {}
        if (!bowOff || bowOff <= 0) bowOff = dLen * 0.35;
        if (_hdgR == null) bowOff = 0; // sin rumbo no se proyecta la proa
        lat = gpsLat + (bowOff * Math.cos(hdg)) / 111320;
        lng = gpsLng + (bowOff * Math.sin(hdg)) / (111320 * Math.cos(gpsLat * Math.PI / 180));
      }
    } catch { /* no GPS */ }
  }
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: "no position available — provide {lat,lng} or ensure GPS is active" });
  const _reqCtx = req; // Rev735: capturado para el helper de userAlias en el unshift más abajo.
  _setAnchored(true); // Rev331 item 13: registra anchoredSinceMs
  anchorWatch.anchorPosition = { lat, lng };
  // Rev733: snapshot para la estimación de cadena tensada. Guardamos
  // profundidad del sitio (belowSurface preferido, o belowKeel+draft) y
  // altura de marea al momento del drop, para poder corregir h con la
  // diferencia de marea desde entonces.
  try {
    let depthAtDrop: number | null = null;
    try {
      const dS = app.getSelfPath("environment.depth.belowSurface");
      const v = typeof dS === "object" ? (dS as any).value : dS;
      if (typeof v === "number" && Number.isFinite(v) && v > 0) depthAtDrop = v;
    } catch { /* no belowSurface */ }
    if (depthAtDrop == null) {
      try {
        const dK = app.getSelfPath("environment.depth.belowKeel");
        const v = typeof dK === "object" ? (dK as any).value : dK;
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
          // belowKeel + draft ≈ belowSurface (profundidad del sitio)
          const d = _skVal("design.draft");
          const draftM = (typeof d === "number") ? d : (typeof d === "object" && d ? ((d as any).current ?? (d as any).maximum ?? 0) : 0);
          depthAtDrop = v + (Number.isFinite(draftM) ? Number(draftM) : 0);
        }
      } catch { /* no belowKeel */ }
    }
    let tideAtDrop: number | null = null;
    try {
      const t = app.getSelfPath("environment.tide.heightNow");
      const v = typeof t === "object" ? (t as any).value : t;
      if (typeof v === "number" && Number.isFinite(v)) tideAtDrop = v;
    } catch { /* no tide yet */ }
    anchorWatch.depthAtDropM = depthAtDrop;
    anchorWatch.tideAtDropM = tideAtDrop;
    anchorWatch.chainStaticSinceMs = null;
    anchorWatch.chainDeployedEstimatedM = null;
    anchorWatch.chainDeployedSource = anchorWatch.chainDeployed != null ? "manual" : null;
    app.debug(`[IHM-CHAIN] drop snapshot: depth=${depthAtDrop?.toFixed(2) ?? "?"} m, tide=${tideAtDrop?.toFixed(2) ?? "?"} m`);
  } catch (e: any) { app.debug(`[IHM-CHAIN] drop snapshot failed: ${e?.message ?? e}`); }
  // Rev596: ownership eliminado.
  anchorWatch.anchorOwnerAlias = null;
  anchorWatch.anchorOwnerSetAtMs = null;
  _restartAnchorWatchTimer(); // Rev331 perf: reactivar 2s tick mientras está fondeado
  _restartGustTimer();        // Rev331 perf: subir gust sample a 1Hz
  // Rev161: garreo SIEMPRE on (alarma de seguridad fundamental). AIS es
  // opt-in: si el caller pasa `deferAisAlarm:true` (mapafondeo Rev159+),
  // queda OFF hasta confirmación explícita del usuario via popup.
  // KIP / PUT handlers / otros callers que no envían el flag conservan
  // el comportamiento histórico (AIS auto-on).
  anchorWatch.garreoAlarmEnabled = true;
  if (req?.body?.deferAisAlarm === true) {
    anchorWatch.aisAlarmEnabled = false;
    app.debug(`[IHM] /drop deferAisAlarm=true -> AIS off until user confirms`);
  } else {
    anchorWatch.aisAlarmEnabled = true;
  }
  // Rev57: stamp the drop time so AIS_DROP_GRACE_MS suppresses immediate alarms
  _anchorDroppedAt = Date.now();
  _waveHistoryReset(_anchorDroppedAt);
  _aisFirstInZoneAt.clear();
  _shelterManualEdited = false;
  /* Rev68: auto-detect shelter from coastline at the drop point. Fire-and-forget
     so the drop endpoint stays fast; the visor will see the updated mask via
     SSE/poll a few seconds later. Falls back gracefully if Overpass is down. */
  try { _autoDetectShelterIfPossible(lat, lng); } catch { /* defensive */ }
  // Restore ACKs from grace-period buffer if quick re-drop near previous spot.
  _restoreAisAckIfClose(lat, lng);
  // Add to history (max 5)
  if (!anchorWatch.anchorHistory) anchorWatch.anchorHistory = [];
  // Rev735: atribuir al PIN activo. userAlias se calcula fuera para
  // permitir sitios sin req (KIP handler): allí se sobreescribe a null.
  anchorWatch.anchorHistory.unshift({ lat, lng, ts: new Date().toISOString(), userAlias: __ihmActiveAliasFromReq(_reqCtx) });
  if (anchorWatch.anchorHistory.length > 20) anchorWatch.anchorHistory = anchorWatch.anchorHistory.slice(0, 20);
  await ihmCache.set("anchorWatch", anchorWatch);
  anchorDragAlarmActive = false;
  // Publish fresh "watching" notification to replace any stale "lifted" message
  try {
    const dropDelta: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [
        { path: "notifications.signalk-mareas-ihm.anchorDrag" as any,
          value: { state: "normal", method: [] as string[], message: _nt("Vigilancia de fondeo activa", "Anchor watch active") } },
      ]}] };
    app.handleMessage(plugin.id, dropDelta);
  } catch { /* non-critical */ }
  app.debug(`[IHM] Anchor dropped at ${lat.toFixed(6)}, ${lng.toFixed(6)}`);
  _pushActivity({ action: "drop", req, position: { lat, lng } });
  res.json({ ok: true, ...anchorWatch });
  broadcastSSE("drop");
  try { _piAnchorDropConfirm(); } catch { /* non-critical */ }
  });
});

// Lift anchor
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/lift", requireControlAccess, async (req: any, res: any) => {
  await _withAnchorLock("lift", res, async () => {
  // Snapshot ACKs into the grace-period buffer BEFORE clearing anchorPosition.
  _saveAisAckPending();
  const _prevAnchorPos = anchorWatch.anchorPosition ? { lat: anchorWatch.anchorPosition.lat, lng: anchorWatch.anchorPosition.lng } : null;
  _pushActivity({ action: "lift", req, position: _prevAnchorPos });
  _setAnchored(false); // Rev331 item 13: limpia anchoredSinceMs
  anchorWatch.anchorPosition = null;
  anchorWatch.anchorOwnerAlias = null;
  anchorWatch.anchorOwnerSetAtMs = null;
  anchorWatch.swingRadiusOverride = null;
  anchorWatch.chainDeployed = null;
  anchorWatch.aisAlarmEnabled = false;
  anchorWatch.garreoAlarmEnabled = false;
  _lastAisNotifSig = null; // reset so next evaluateAnchorWatch re-emits cleanly after re-drop
  _restartAnchorWatchTimer(); // Rev331 perf: bajar interval a 10s tras levantar
  _restartGustTimer();        // Rev331 perf: bajar gust sample a 5s
  await ihmCache.set("anchorWatch", anchorWatch);
  clearDragAlarm();
  // Clear all anchor paths from Data Browser — booleans to false, others to null
  try {
    const clearValues: any[] = [
      { path: "environment.anchor.mareasIhm.watchEnabled", value: false },
      { path: "environment.anchor.mareasIhm.anchorCommand", value: false },
      { path: "environment.anchor.mareasIhm.garreoAlarmCommand", value: false },
      { path: "environment.anchor.mareasIhm.aisAlarmCommand", value: false },
      { path: "environment.anchor.mareasIhm.aisAlarmEnabled", value: false },
      { path: "environment.anchor.mareasIhm.dragging", value: false },
      { path: "environment.anchor.mareasIhm.swingRadiusMax", value: null },
      { path: "environment.anchor.mareasIhm.swingRadiusNow", value: null },
      { path: "environment.anchor.mareasIhm.chain", value: null },
      { path: "environment.anchor.mareasIhm.alarmRadius", value: null },
      { path: "environment.anchor.mareasIhm.distanceToAnchor", value: null },
      { path: "environment.anchor.mareasIhm.aisAlarmStatus", value: "Ancla levada" },
      // Rev721: canónicos SK off al levar manualmente (interop con
      // Hoekens/Y2K/WilhelmSK — al levar aquí también se apaga allí).
      ...canonicalAnchorClearValues(),
    ];
    const d: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: clearValues as any }] };
    app.handleMessage(plugin.id, d);
    _canonicalAnchorStateEmitted = "off"; // Rev775: no re-emitir null cíclico
    // Clear notifications
    const notifDelta: Delta = { context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [
        { path: "notifications.signalk-mareas-ihm.anchorDrag" as any, value: { state: "normal", method: [] as string[], message: _nt("Fondeo levado", "Anchor lifted") } },
        { path: "notifications.signalk-mareas-ihm.aisAnchorAlarm" as any, value: { state: "normal", method: [] as string[], message: _nt("Fondeo levado", "Anchor lifted") } },
      ]}] };
    app.handleMessage(plugin.id, notifDelta);
  } catch { /* non-critical */ }
  app.debug("[IHM] Anchor lifted — SK paths cleared");
  res.json({ ok: true });
  broadcastSSE("lift");
  try { _piAlarmStopAll(); } catch { /* defensive */ }
  });
});

// Sprint E: Toggle anchor (drop if not anchored, lift if anchored) — for home automation
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/toggle", requireControlAccess, async (req: any, res: any) => {
  const _reqCtx = req; // Rev735: para atribuir userAlias en el unshift del history.
  await _withAnchorLock("toggle", res, async () => {
  if (anchorWatch.anchored) {
    // Lift
    _saveAisAckPending();
    // Rev736: registrar en activity log ANTES de limpiar posición.
    const _prevPos = anchorWatch.anchorPosition ? { lat: anchorWatch.anchorPosition.lat, lng: anchorWatch.anchorPosition.lng } : null;
    _pushActivity({ action: "toggle", req, position: _prevPos, note: "lift via toggle" });
    _setAnchored(false); // Rev331 item 13
    anchorWatch.anchorPosition = null;
    anchorWatch.anchorOwnerAlias = null;
    anchorWatch.anchorOwnerSetAtMs = null;
    anchorWatch.swingRadiusOverride = null;
    anchorWatch.chainDeployed = null;
    anchorWatch.aisAlarmEnabled = false;
    anchorWatch.garreoAlarmEnabled = false;
    _lastAisNotifSig = null; // reset so next evaluateAnchorWatch re-emits cleanly after re-drop
    await ihmCache.set("anchorWatch", anchorWatch);
    clearDragAlarm();
    app.debug("[IHM] Anchor toggled → lifted");
    broadcastSSE("lift");
  try { _piAlarmStopAll(); } catch { /* defensive */ }
    res.json({ action: "lifted", anchored: false });
  } else {
    // Drop at current GPS bow position (reuse drop logic)
    let lat: number | null = null, lng: number | null = null;
    try {
      const pos = app.getSelfPath("navigation.position");
      const gLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude;
      const gLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude;
      if (typeof gLat === "number" && typeof gLng === "number") {
        const _hdgR = _readHeadingRad(app); // Rev901 (D16)
        const hdg = _hdgR ?? 0;
        let bowOff = 0;
        try { const v = app.getSelfPath("sensors.gps.fromBow"); bowOff = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0); } catch {}
        let dLen = 12;
        try { const v = app.getSelfPath("design.length"); if (typeof v === "object") dLen = (v as any).value?.overall ?? (v as any).overall ?? 12; else if (typeof v === "number") dLen = v; } catch {}
        if (!bowOff || bowOff <= 0) bowOff = dLen * 0.35;
        if (_hdgR == null) bowOff = 0; // sin rumbo no se proyecta la proa
        lat = gLat + (bowOff * Math.cos(hdg)) / 111320;
        lng = gLng + (bowOff * Math.sin(hdg)) / (111320 * Math.cos(gLat * Math.PI / 180));
      }
    } catch { /* no GPS */ }
    if (lat == null || lng == null) return res.status(400).json({ error: "no GPS position available" });
    _setAnchored(true); // Rev331 item 13
    anchorWatch.anchorPosition = { lat, lng };
    anchorWatch.anchorOwnerAlias = null;
    anchorWatch.anchorOwnerSetAtMs = null;
    anchorWatch.aisAlarmEnabled = true;
    anchorWatch.garreoAlarmEnabled = true;
    _anchorDroppedAt = Date.now();
    _waveHistoryReset(_anchorDroppedAt);
    _aisFirstInZoneAt.clear();
    _shelterManualEdited = false;
    try { _autoDetectShelterIfPossible(lat, lng); } catch { /* defensive */ }
    _restoreAisAckIfClose(lat, lng);
    if (!anchorWatch.anchorHistory) anchorWatch.anchorHistory = [];
    // Rev735: atribuir al PIN activo. userAlias se calcula fuera para
  // permitir sitios sin req (KIP handler): allí se sobreescribe a null.
  anchorWatch.anchorHistory.unshift({ lat, lng, ts: new Date().toISOString(), userAlias: __ihmActiveAliasFromReq(_reqCtx) });
    if (anchorWatch.anchorHistory.length > 20) anchorWatch.anchorHistory = anchorWatch.anchorHistory.slice(0, 20);
    await ihmCache.set("anchorWatch", anchorWatch);
    anchorDragAlarmActive = false;
    app.debug(`[IHM] Anchor toggled → dropped at ${lat.toFixed(6)}, ${lng.toFixed(6)}`);
    _pushActivity({ action: "toggle", req, position: { lat, lng }, note: "drop via toggle" });
    broadcastSSE("drop");
  try { _piAnchorDropConfirm(); } catch { /* non-critical */ }
    res.json({ action: "dropped", anchored: true, lat, lng });
  }
  });
});

// Rev145: endpoint de diagnóstico del garreo. Devuelve TODAS las piezas que
// usa el evaluator para decidir si dragging o no. Útil cuando "la alarma no
// salta": un curl te dice si el problema es enable flag, radius, gps o silence.
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/garreo-diag", (_req: any, res: any) => {
  let lat: number | null = null, lng: number | null = null;
  try {
    const pos = app.getSelfPath("navigation.position");
    if (pos && typeof pos === "object") {
      lat = (pos as any).value?.latitude ?? (pos as any).latitude ?? null;
      lng = (pos as any).value?.longitude ?? (pos as any).longitude ?? null;
    }
  } catch {}
  const anchorPos = anchorWatch.anchorPosition;
  let dist: number | null = null;
  if (anchorPos && lat != null && lng != null) {
    dist = haversineM(lat, lng, anchorPos.lat, anchorPos.lng);
  }
  // Rev151: mismo fix anti-NaN que en evaluateAnchorWatch — sin esto el diag
  // mentía mostrando null aunque el evaluator también estuviera muerto.
  const _pickFiniteDiag = (...candidates: Array<number | null | undefined>): number => {
    for (const c of candidates) {
      if (typeof c === "number" && Number.isFinite(c) && c > 0) return c;
    }
    return 30;
  };
  const radiusTotalForRing: number = _pickFiniteDiag(
    _lastPredictiveSwing?.radiusTotalMaxInWindow,
    anchorWatch.swingRadiusOverride,
    lastAnchorCalc?.swingRadiusMax,
  );
  const alarmRadius = radiusTotalForRing + anchorWatch.alarmRadiusExtra;
  const draggingComputed = dist != null && dist > alarmRadius;
  res.json({
    anchored: anchorWatch.anchored,
    enabled: anchorWatch.enabled,
    garreoAlarmEnabled: anchorWatch.garreoAlarmEnabled,
    silenced: _isGarreoSilenced(),
    silencedUntilMs: _garreoSilencedUntil,
    anchorPosition: anchorPos,
    boatPositionRaw: lat != null && lng != null ? { lat, lng } : null,
    distMeters: dist == null ? null : Math.round(dist * 10) / 10,
    radiusTotalForRing: Math.round(radiusTotalForRing * 10) / 10,
    alarmRadiusExtra: anchorWatch.alarmRadiusExtra,
    alarmRadius: Math.round(alarmRadius * 10) / 10,
    hysteresisM: DRAG_HYSTERESIS_M,
    draggingComputed,
    anchorDragAlarmActive,
    chainDeployed: anchorWatch.chainDeployed,
    swingRadiusOverride: anchorWatch.swingRadiusOverride,
    predictiveSwing: _lastPredictiveSwing,
    lastAnchorCalc_swingRadiusMax: lastAnchorCalc?.swingRadiusMax ?? null,
    nowMs: Date.now(),
  });
});

// Sprint E: Simple status for home automation (minimal JSON)
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/simple", (_req: any, res: any) => {
  const state = {
    anchored: anchorWatch.anchored,
    anchorLat: anchorWatch.anchorPosition?.lat ?? null,
    anchorLon: anchorWatch.anchorPosition?.lng ?? null,
    dragging: anchorDragAlarmActive,
    garreoAlarmEnabled: anchorWatch.garreoAlarmEnabled,
    aisAlarmEnabled: anchorWatch.aisAlarmEnabled,
    chainDeployed: anchorWatch.chainDeployed,
  };
  res.json(state);
});

// Sprint E: PUT handlers for KIP / instrument panels (Boolean Control widget)
// KIP sends PUT requests to SignalK paths — these handlers receive them
// Path: environment.anchor.mareasIhm.anchorCommand → true=drop, false=lift
try {
  (app as any).registerPutHandler('vessels.self', 'environment.anchor.mareasIhm.anchorCommand',
    (context: string, path: string, value: any, callback: any) => {
      const _reqCtx = null; // Rev735: KIP no lleva contexto de request PIN.
      const wantDrop = value === true || value === 1 || value === "true";
      if (wantDrop && !anchorWatch.anchored) {
        // Drop at current GPS bow position
        let lat: number | null = null, lng: number | null = null;
        try {
          const pos = app.getSelfPath("navigation.position");
          const gLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude;
          const gLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude;
          if (typeof gLat === "number" && typeof gLng === "number") {
            const _hdgR = _readHeadingRad(app); // Rev901 (D16)
            const hdg = _hdgR ?? 0;
            let bowOff = 0;
            try { const v = app.getSelfPath("sensors.gps.fromBow"); bowOff = typeof v === "object" ? ((v as any).value ?? 0) : (typeof v === "number" ? v : 0); } catch {}
            let dLen = 12;
            try { const v = app.getSelfPath("design.length"); if (typeof v === "object") dLen = (v as any).value?.overall ?? (v as any).overall ?? 12; else if (typeof v === "number") dLen = v; } catch {}
            if (!bowOff || bowOff <= 0) bowOff = dLen * 0.35;
            if (_hdgR == null) bowOff = 0; // sin rumbo no se proyecta la proa
            lat = gLat + (bowOff * Math.cos(hdg)) / 111320;
            lng = gLng + (bowOff * Math.sin(hdg)) / (111320 * Math.cos(gLat * Math.PI / 180));
          }
        } catch { /* no GPS */ }
        if (lat != null && lng != null) {
          _setAnchored(true); // Rev331 item 13
          anchorWatch.anchorPosition = { lat, lng };
          // Rev592: el PUT KIP no lleva cookie PIN → owner queda null
          // (asunción: KIP/home-automation actúa como "sistema", no owner).
          anchorWatch.anchorOwnerAlias = null;
          anchorWatch.anchorOwnerSetAtMs = null;
          anchorWatch.aisAlarmEnabled = true;
          anchorWatch.garreoAlarmEnabled = true;
          _anchorDroppedAt = Date.now();
          _waveHistoryReset(_anchorDroppedAt);
          _aisFirstInZoneAt.clear();
          _shelterManualEdited = false;
          try { _autoDetectShelterIfPossible(lat, lng); } catch { /* defensive */ }
          _restoreAisAckIfClose(lat, lng);
          if (!anchorWatch.anchorHistory) anchorWatch.anchorHistory = [];
          // Rev735: atribuir al PIN activo. userAlias se calcula fuera para
  // permitir sitios sin req (KIP handler): allí se sobreescribe a null.
  anchorWatch.anchorHistory.unshift({ lat, lng, ts: new Date().toISOString(), userAlias: __ihmActiveAliasFromReq(_reqCtx) });
          if (anchorWatch.anchorHistory.length > 20) anchorWatch.anchorHistory = anchorWatch.anchorHistory.slice(0, 20);
          ihmCache.set("anchorWatch", anchorWatch);
          anchorDragAlarmActive = false;
          // Publish drop notification + command state
          try {
            const ts = new Date().toISOString() as Timestamp;
            const dropDelta: Delta = { context: ("vessels." + app.selfId) as Context,
              updates: [{ timestamp: ts, values: [
                { path: "environment.anchor.mareasIhm.anchorCommand" as Path, value: true },
                { path: "environment.anchor.mareasIhm.garreoAlarmCommand" as Path, value: true },
                { path: "environment.anchor.mareasIhm.aisAlarmCommand" as Path, value: true },
                { path: "notifications.signalk-mareas-ihm.anchorDrag" as any, value: { state: "normal", method: [] as string[], message: _nt("Vigilancia de fondeo activa", "Anchor watch active") } },
              ] as any}] };
            app.handleMessage(plugin.id, dropDelta);
          } catch { /* non-critical */ }
          app.debug(`[IHM] KIP PUT → anchor dropped at ${lat.toFixed(6)}, ${lng.toFixed(6)}`);
          broadcastSSE("drop");
  try { _piAnchorDropConfirm(); } catch { /* non-critical */ }
          return { state: "COMPLETED", statusCode: 200 };
        }
        return { state: "COMPLETED", statusCode: 400, message: "no GPS" };
      } else if (!wantDrop && anchorWatch.anchored) {
        // Lift
        _saveAisAckPending();
        _setAnchored(false); // Rev331 item 13
        anchorWatch.anchorPosition = null;
        anchorWatch.anchorOwnerAlias = null;       // Rev592
        anchorWatch.anchorOwnerSetAtMs = null;     // Rev592
        anchorWatch.swingRadiusOverride = null;
        anchorWatch.chainDeployed = null;
        anchorWatch.aisAlarmEnabled = false;
        anchorWatch.garreoAlarmEnabled = false;
        _lastAisNotifSig = null; // reset so next evaluateAnchorWatch re-emits cleanly after re-drop
        ihmCache.set("anchorWatch", anchorWatch);
        clearDragAlarm();
        // Publish clearing deltas so KIP/Data Browser/Visor all sync
        try {
          const ts = new Date().toISOString() as Timestamp;
          const clearDelta: Delta = { context: ("vessels." + app.selfId) as Context,
            updates: [{ timestamp: ts, values: [
              { path: "environment.anchor.mareasIhm.watchEnabled" as Path, value: false },
              { path: "environment.anchor.mareasIhm.anchorCommand" as Path, value: false },
              { path: "environment.anchor.mareasIhm.garreoAlarmCommand" as Path, value: false },
              { path: "environment.anchor.mareasIhm.aisAlarmCommand" as Path, value: false },
              { path: "environment.anchor.mareasIhm.aisAlarmEnabled" as Path, value: false },
              { path: "environment.anchor.mareasIhm.dragging" as Path, value: false },
              { path: "environment.anchor.mareasIhm.swingRadiusMax" as Path, value: null },
              { path: "environment.anchor.mareasIhm.swingRadiusNow" as Path, value: null },
              { path: "environment.anchor.mareasIhm.chain" as Path, value: null },
              { path: "environment.anchor.mareasIhm.distanceToAnchor" as Path, value: null },
              // Rev721: canónicos SK off al levar vía KIP toggle (interop).
              ...canonicalAnchorClearValues(),
            ] as any}] };
          app.handleMessage(plugin.id, clearDelta);
          _canonicalAnchorStateEmitted = "off"; // Rev775
          const notifDelta: Delta = { context: ("vessels." + app.selfId) as Context,
            updates: [{ timestamp: ts, values: [
              { path: "notifications.signalk-mareas-ihm.anchorDrag" as any, value: { state: "normal", method: [] as string[], message: _nt("Fondeo levado", "Anchor lifted") } },
              { path: "notifications.signalk-mareas-ihm.aisAnchorAlarm" as any, value: { state: "normal", method: [] as string[], message: _nt("Fondeo levado", "Anchor lifted") } },
              // Rev721: canónicos añadidos automáticamente por el wrapper.
            ]}] };
          app.handleMessage(plugin.id, notifDelta);
        } catch { /* non-critical */ }
        app.debug("[IHM] KIP PUT → anchor lifted — SK paths cleared");
        broadcastSSE("lift");
  try { _piAlarmStopAll(); } catch { /* defensive */ }
        return { state: "COMPLETED", statusCode: 200 };
      }
      return { state: "COMPLETED", statusCode: 200 }; // already in desired state
    }
  );

  // Garreo alarm toggle via KIP
  (app as any).registerPutHandler('vessels.self', 'environment.anchor.mareasIhm.garreoAlarmCommand',
    (context: string, path: string, value: any, callback: any) => {
      anchorWatch.garreoAlarmEnabled = value === true || value === 1 || value === "true";
      ihmCache.set("anchorWatch", anchorWatch);
      if (!anchorWatch.garreoAlarmEnabled && anchorDragAlarmActive) clearDragAlarm();
      broadcastSSE("garreo-alarm");
      app.debug(`[IHM] KIP PUT → garreo alarm ${anchorWatch.garreoAlarmEnabled ? "ON" : "OFF"}`);
      return { state: "COMPLETED", statusCode: 200 };
    }
  );

  // AIS alarm toggle via KIP
  (app as any).registerPutHandler('vessels.self', 'environment.anchor.mareasIhm.aisAlarmCommand',
    (context: string, path: string, value: any, callback: any) => {
      anchorWatch.aisAlarmEnabled = value === true || value === 1 || value === "true";
      ihmCache.set("anchorWatch", anchorWatch);
      broadcastSSE("ais-alarm");
      app.debug(`[IHM] KIP PUT → AIS alarm ${anchorWatch.aisAlarmEnabled ? "ON" : "OFF"}`);
      return { state: "COMPLETED", statusCode: 200 };
    }
  );
  app.debug("[IHM] PUT handlers registered for KIP/instrument integration");
} catch (e: any) {
  app.debug("[IHM] registerPutHandler not available (older SK server?) — KIP buttons will not work: " + (e?.message ?? ""));
}
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/move", requireControlAccess, async (req: any, res: any) => {
  const lat = Number(req?.body?.lat);
  const lng = Number(req?.body?.lng);
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: "invalid position" });
  if (!anchorWatch.anchored) return res.status(400).json({ error: "not anchored" });
  // Rev356: bloquear move si GPS perdido — sin posición fresca del barco no
  // podemos saber si la nueva posición del ancla es coherente y el usuario
  // perdería la referencia real. Se puede forzar con body.force=true para
  // casos donde el usuario sí sabe lo que hace (e.g. corrección manual con
  // referencias visuales fuera del barco).
  if (_gpsLostAlarmActive && !req?.body?.force) {
    return res.status(409).json({ error: "gps_lost", message: "GPS perdido — no se puede mover el ancla con seguridad. Recupera el GPS o pasa force:true." });
  }
  anchorWatch.anchorPosition = { lat, lng };
  // Rev331 (fix): actualiza la última entrada del histórico de fondeos.
  // Antes el histórico mostraba SIEMPRE la posición original del drop, no
  // la real tras mover el ancla manualmente. El usuario reportó "no se
  // actualiza la posición en listado fondeos ni en SK". El listado ya
  // se arregla con esto. SK lo arreglaba evaluateAnchorWatch (más abajo).
  // Mantenemos el timestamp original del drop (la sesión de fondeo no cambia,
  // solo refinamos la posición).
  if (anchorWatch.anchorHistory && anchorWatch.anchorHistory.length > 0) {
    anchorWatch.anchorHistory[0].lat = lat;
    anchorWatch.anchorHistory[0].lng = lng;
  }
  // Rev75: dragging the anchor to a new spot is conceptually the same as a
  // fresh drop — kick off auto-detect and reset manual-edit so AUTO applies
  // at the new position. Fire-and-forget; visor SSE will pick up the result.
  _shelterManualEdited = false;
  try { _autoDetectShelterIfPossible(lat, lng); } catch { /* defensive */ }
  await ihmCache.set("anchorWatch", anchorWatch);
  // Bug 12 (Deploy 1): sync re-eval so distance/dragging/SK paths reflect the
  // new anchor position immediately (instead of waiting up to 5s for next tick).
  try { evaluateAnchorWatch(); } catch { /* sync refresh */ }
  res.json({ ok: true });
  broadcastSSE("move");
});
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/alarm-extra", requireControlAccess, async (req: any, res: any) => {
  const extra = Number(req?.body?.alarmRadiusExtra);
  if (!isFinite(extra) || extra < 0) return res.status(400).json({ error: "invalid value" });
  anchorWatch.alarmRadiusExtra = Math.max(1, Math.min(100, extra));
  await ihmCache.set("anchorWatch", anchorWatch);
  // Rev336: el usuario está ajustando la config explícitamente. Pre-clear de la
  // alarma para que evaluateAnchorWatch reconsidere desde cero con threshold
  // de ENTRADA (+2m hist). Sin esto, la histéresis de SALIDA (-2m) exige que
  // el slider cubra dist+2m antes de apagar — confuso. Si la situación es
  // garreo real, el contador _dragCandidateTicks vuelve a confirmar en ~4s.
  if (anchorDragAlarmActive) { clearDragAlarm(); _dragCandidateTicks = 0; }
  try { evaluateAnchorWatch(); } catch { /* never crash from sync evaluate */ }
  res.json({ ok: true, alarmRadiusExtra: anchorWatch.alarmRadiusExtra });
  broadcastSSE("alarm-extra");
});

// Update swing radius override (from visor slider)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/swing-radius", requireControlAccess, async (req: any, res: any) => {
  const radius = Number(req?.body?.swingRadius);
  if (!isFinite(radius) || radius < 1) return res.status(400).json({ error: "invalid value" });
  anchorWatch.swingRadiusOverride = Math.max(1, Math.min(200, radius));
  await ihmCache.set("anchorWatch", anchorWatch);
  // Rev336: pre-clear alarma garreo si está activa (acción explícita del usuario
  // ajustando la config). Sin esto, la histéresis de SALIDA (-2m) obligaba al
  // usuario a subir el slider 2m POR ENCIMA de la dist actual para apagar la
  // alarma. Con pre-clear, evaluateAnchorWatch reconsidera con threshold de
  // ENTRADA (+2m); si la situación es garreo real, vuelve a sonar en ~4s.
  if (anchorDragAlarmActive) { clearDragAlarm(); _dragCandidateTicks = 0; }
  try { evaluateAnchorWatch(); } catch { /* never crash from sync evaluate */ }
  res.json({ ok: true, swingRadiusOverride: anchorWatch.swingRadiusOverride });
  broadcastSSE("swing");
});

// Update chain deployed → recalculate swing radius from chain + current depth
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/chain-deployed", requireControlAccess, async (req: any, res: any) => {
  const meters = Number(req?.body?.meters);
  anchorWatch.chainDeployed = isFinite(meters) && meters > 0 ? meters : null;
  // Recalculate swing radius using contract model: vertical = depthBelowSurface + bowHeight
  let radiusBowResult: number | null = null;
  if (anchorWatch.chainDeployed && anchorWatch.chainDeployed > 0) {
    const chain = anchorWatch.chainDeployed;
    const readSk = (p: string): number | null => {
      try {
        /* Rev895 (B-A2): design.length / design.draft son objetos
           {overall} / {maximum}; sin desenvolver, la eslora caía al 12 por
           defecto y el calado al de la caché. */
        let raw: any = app.getSelfPath(p + ".value");
        if (raw && typeof raw === "object") raw = raw.overall ?? raw.maximum;
        const n = Number(raw);
        if (isFinite(n) && n > 0) return n;
        const rawObj = app.getSelfPath(p);
        if (typeof rawObj === "number" && isFinite(rawObj) && rawObj > 0) return rawObj;
        if (rawObj && typeof rawObj === "object") { const vv = Number((rawObj as any).value); if (isFinite(vv) && vv > 0) return vv; }
      } catch {}
      return null;
    };
    // Draft
    let draft = 0;
    try { const v = readSk("design.draft"); if (v) draft = v; } catch {}
    if (!draft) draft = _cachedDraft;
    // Rev141: depth via _readDepthValidated — si stale/unreliable, usa fallback
    // (5+draft) en vez de un valor frozen del último tick. POST sync, llamada
    // puntual desde el slider de cadena.
    const validatedCh = _readDepthValidated(draft);
    let depthBS: number | null = (validatedCh.reason === "ok" ? validatedCh.vBS : null);
    if (!depthBS) depthBS = 5 + draft; // fallback
    // bowHeight from last calc config
    const bowHeight = lastAnchorCalc?.hBow ?? 0;
    // LOA
    let loa = 12;
    try { const v = readSk("design.length"); if (v) loa = v; } catch {}
    // Contract model: vertical = depthBelowSurface + bowHeight
    const vertical = depthBS + bowHeight;
    const rBow = chain > vertical ? Math.sqrt(chain * chain - vertical * vertical) : 0;
    const rTotal = rBow + loa;
    anchorWatch.swingRadiusOverride = Math.round(rTotal * 10) / 10;
    radiusBowResult = Math.round(rBow * 10) / 10;
  }
  await ihmCache.set("anchorWatch", anchorWatch);
  // Rev336: chain-deployed también recalcula swingRadiusOverride. Mismo pre-clear
  // + evaluate sync que /swing-radius para que la alarma se apague YA si la
  // nueva cadena cubre la dist. Antes faltaba el evaluate sync y la histéresis
  // de SALIDA (-2m) bloqueaba el apagado hasta el siguiente tick periódico.
  if (anchorDragAlarmActive) { clearDragAlarm(); _dragCandidateTicks = 0; }
  try { evaluateAnchorWatch(); } catch { /* never crash from sync evaluate */ }
  res.json({ ok: true, chainDeployed: anchorWatch.chainDeployed, swingRadiusOverride: anchorWatch.swingRadiusOverride, radiusBowNow: radiusBowResult });
  broadcastSSE("chain");
});

// Toggle AIS alarm (from visor alarm panel)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/ais-alarm-status", requireControlAccess, async (req: any, res: any) => {
  const enabled = req?.body?.enabled;
  if (typeof enabled === "boolean") {
    anchorWatch.aisAlarmEnabled = enabled;
    await ihmCache.set("anchorWatch", anchorWatch);
    _lastAisNotifSig = null; // force next evaluateAnchorWatch to re-emit cleanly
    // If disabling, clear any active AIS notification immediately
    if (!enabled) {
      try {
        const d: Delta = { context: ("vessels." + app.selfId) as Context,
          updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [
            { path: "notifications.signalk-mareas-ihm.aisAnchorAlarm" as any, value: { state: "normal", method: [] as string[], message: _nt("Alarma AIS desactivada", "AIS alarm disabled") } },
            { path: "environment.anchor.mareasIhm.aisAlarmEnabled" as Path, value: false },
          ]}] };
        app.handleMessage(plugin.id, d);
      } catch { /* ok */ }
    }
    broadcastSSE("ais-alarm");
  }
  res.json({ ok: true, aisAlarmEnabled: anchorWatch.aisAlarmEnabled });
});

// Toggle garreo alarm (from visor alarm panel)
// Rev354: toggle alarma GPS perdido. Análogo a garreo-alarm-status. Si el
// usuario apaga la alarma mientras está sonando, la cerramos en el acto.
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/gps-lost-alarm-status", requireControlAccess, async (req: any, res: any) => {
  const enabled = req?.body?.enabled;
  if (typeof enabled !== "boolean") return res.status(400).json({ error: "enabled must be boolean" });
  anchorWatch.gpsLostAlarmEnabled = enabled;
  if (!enabled && _gpsLostAlarmActive) {
    _gpsLostAlarmActive = false;
    try { _piAlarmStopImmediate('gps_lost'); } catch {}
    try {
      const delta: Delta = { context: ("vessels." + app.selfId) as Context,
        updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
          path: "notifications.signalk-mareas-ihm.gpsLost" as any,
          value: { state: "normal", method: [] as string[], message: _nt("Alarma GPS desactivada por el usuario", "GPS alarm disabled by user") }
        }]}] };
      app.handleMessage(plugin.id, delta);
    } catch {}
  }
  await ihmCache.set("anchorWatch", anchorWatch);
  broadcastSSE("gps-lost-alarm");
  res.json({ ok: true, gpsLostAlarmEnabled: anchorWatch.gpsLostAlarmEnabled });
});

expressApp.post("/signalk-mareas-ihm/api/anchor-watch/garreo-alarm-status", requireControlAccess, async (req: any, res: any) => {
  const enabled = req?.body?.enabled;
  if (typeof enabled === "boolean") {
    anchorWatch.garreoAlarmEnabled = enabled;
    await ihmCache.set("anchorWatch", anchorWatch);
    // If disabling, clear any active drag notification
    if (!enabled && anchorDragAlarmActive) {
      clearDragAlarm();
    }
    broadcastSSE("garreo-alarm");
  }
  res.json({ ok: true, garreoAlarmEnabled: anchorWatch.garreoAlarmEnabled });
});

// ACK individual AIS target (silence alarm for that MMSI only)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/ais-ack", requireControlAccess, async (req: any, res: any) => {
  const mmsi = String(req?.body?.mmsi ?? "");
  if (!mmsi) return res.status(400).json({ error: "mmsi required" });
  if (!anchorWatch.aisAckedMMSIs) anchorWatch.aisAckedMMSIs = [];
  if (!anchorWatch.aisAckedMMSIs.includes(mmsi)) anchorWatch.aisAckedMMSIs.push(mmsi);
  await ihmCache.set("anchorWatch", anchorWatch);
  // Immediate notification refresh: don't wait up to 5s for the next
  // evaluateAnchorWatch tick — KIP/OP Notifications must reflect the ACK now.
  try { evaluateAnchorWatch(); } catch { /* never crash from sync evaluate */ }
  broadcastSSE("ais-ack");
  res.json({ ok: true, aisAckedMMSIs: anchorWatch.aisAckedMMSIs });
});

// Un-ACK individual AIS target (re-enable alarm for that MMSI only, not all)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/ais-unack", requireControlAccess, async (req: any, res: any) => {
  const mmsi = String(req?.body?.mmsi ?? "");
  if (!mmsi) return res.status(400).json({ error: "mmsi required" });
  if (!anchorWatch.aisAckedMMSIs) anchorWatch.aisAckedMMSIs = [];
  anchorWatch.aisAckedMMSIs = anchorWatch.aisAckedMMSIs.filter(m => m !== mmsi);
  _lastAisNotifSig = null; // force next evaluateAnchorWatch to re-emit cleanly
  _aisSilencedUntil = 0;   // Rev49: un-ACK = user wants to be alerted, cancel any silence
  await ihmCache.set("anchorWatch", anchorWatch);
  try { evaluateAnchorWatch(); } catch { /* sync refresh */ }
  broadcastSSE("ais-unack");
  res.json({ ok: true, aisAckedMMSIs: anchorWatch.aisAckedMMSIs });
});

// Clear all ACKs (used when lifting anchor or resetting)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/ais-ack-clear", requireControlAccess, async (_req: any, res: any) => {
  anchorWatch.aisAckedMMSIs = [];
  _lastAisNotifSig = null; // force next evaluateAnchorWatch to re-emit cleanly
  _aisSilencedUntil = 0;   // Rev49: clearing all ACKs implies fresh-start, drop silence too
  await ihmCache.set("anchorWatch", anchorWatch);
  try { evaluateAnchorWatch(); } catch { /* sync refresh */ }
  broadcastSSE("ais-ack-clear");
  res.json({ ok: true });
});

// === Rev397: Favoritos AIS persistidos en backend ===========================
// Similar a favoritos de fondeo: viven en ihmCache.anchorWatch, accesibles
// a todos los devices, sync via SSE. El visor pinta una ★ junto al MMSI fav.
// Endpoints simples: GET para leer, POST toggle para añadir/quitar.
// Rev403: endpoint debug para inspeccionar la DB AIS persistente. Devuelve
// resumen (count, mas viejos N) + opcionalmente el dump completo (?full=1).
// Diagnostico para "los nombres no cargan al abrir el visor".
expressApp.get("/signalk-mareas-ihm/api/ais/db-debug", (req: any, res: any) => {
  const entries = Object.values(_aisKnownDB);
  const now = Date.now();
  const withName = entries.filter(e => !!e.name).length;
  const withImo = entries.filter(e => !!e.imo).length;
  const withPos = entries.filter(e => e.lastLat != null && e.lastLng != null).length;
  const ageMins = entries.map(e => Math.round((now - e.lastSeenMs) / 60000));
  /* Rev760: breakdown por source y por distancia al barco propio. Para
     diagnosticar "targets a 220 km todos como VHF". */
  const bySource: Record<string, number> = { vhf: 0, aisstream: 0, aishub: 0, aisfriends: 0, unknown: 0 };
  for (const e of entries) {
    const k = e.source ?? "unknown";
    bySource[k] = (bySource[k] ?? 0) + 1;
  }
  let ownLat: number | null = null, ownLng: number | null = null;
  try {
    const pos = app.getSelfPath("navigation.position");
    ownLat = (pos as any)?.value?.latitude ?? (pos as any)?.latitude ?? null;
    ownLng = (pos as any)?.value?.longitude ?? (pos as any)?.longitude ?? null;
  } catch { /* ignore */ }
  const hav = (a: {lat: number, lng: number}, b: {lat: number, lng: number}) => {
    const R = 6371_000;
    const toRad = (x: number) => x * Math.PI / 180;
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const s = Math.sin(dLat/2)**2 + Math.cos(toRad(a.lat))*Math.cos(toRad(b.lat))*Math.sin(dLng/2)**2;
    return 2 * R * Math.asin(Math.sqrt(s));
  };
  const distBuckets: Record<string, number> = { "0-50km": 0, "50-100km": 0, "100-200km": 0, "200-500km": 0, ">500km": 0, "noPos": 0 };
  const farTargets: Array<{ mmsi: string; name: string | null; distKm: number; source: string | null; lastSeenMin: number }> = [];
  if (ownLat != null && ownLng != null) {
    for (const e of entries) {
      if (e.lastLat == null || e.lastLng == null) { distBuckets.noPos++; continue; }
      const dKm = hav({ lat: ownLat, lng: ownLng }, { lat: e.lastLat, lng: e.lastLng }) / 1000;
      if (dKm < 50) distBuckets["0-50km"]++;
      else if (dKm < 100) distBuckets["50-100km"]++;
      else if (dKm < 200) distBuckets["100-200km"]++;
      else if (dKm < 500) distBuckets["200-500km"]++;
      else distBuckets[">500km"]++;
      if (dKm > 100) {
        farTargets.push({
          mmsi: e.mmsi, name: e.name ?? null, distKm: Math.round(dKm),
          source: e.source ?? null,
          lastSeenMin: Math.round((now - e.lastSeenMs) / 60000),
        });
      }
    }
    farTargets.sort((a, b) => b.distKm - a.distKm);
  }
  const sample = entries
    .sort((a, b) => (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0))
    .slice(0, 10)
    .map(e => ({
      mmsi: e.mmsi, name: e.name, length: e.length, beam: e.beam,
      shipType: e.shipType, aisClass: e.aisClass, imo: e.imo,
      source: e.source ?? null,  // Rev760
      lastSeenMin: Math.round((now - e.lastSeenMs) / 60000),
      firstSeenMin: e.firstSeenMs ? Math.round((now - e.firstSeenMs) / 60000) : null,
      hasLastPos: e.lastLat != null && e.lastLng != null,
    }));
  const full = String(req?.query?.full ?? "") === "1";
  res.json({
    ok: true,
    total: entries.length,
    withName, withImo, withPos,
    bySource,       // Rev760
    distBuckets,    // Rev760
    farTargets: farTargets.slice(0, 20),  // Rev760
    ownPos: (ownLat != null && ownLng != null) ? { lat: Math.round(ownLat*10)/10, lng: Math.round(ownLng*10)/10 } : null,
    ageMinsP50: ageMins.length ? ageMins.sort((a, b) => a - b)[Math.floor(ageMins.length / 2)] : null,
    ageMinsMax: ageMins.length ? Math.max(...ageMins) : null,
    sample,
    ...(full ? { all: entries } : {}),
  });
});

expressApp.get("/signalk-mareas-ihm/api/anchor-watch/ais-favorites", (_req: any, res: any) => {
  res.json({ favorites: Array.isArray(anchorWatch.aisFavoriteMMSIs) ? anchorWatch.aisFavoriteMMSIs : [] });
});
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/ais-favorite-toggle", requireControlAccess, async (req: any, res: any) => {
  const mmsi = String(req?.body?.mmsi ?? "").replace(/^urn:mrn:imo:mmsi:/, "").replace(/^urn:mrn:signalk:uuid:/, "").trim();
  if (!mmsi) return res.status(400).json({ error: "missing mmsi" });
  const arr = Array.isArray(anchorWatch.aisFavoriteMMSIs) ? anchorWatch.aisFavoriteMMSIs : [];
  const idx = arr.indexOf(mmsi);
  if (idx >= 0) arr.splice(idx, 1); else arr.push(mmsi);
  anchorWatch.aisFavoriteMMSIs = arr;
  await ihmCache.set("anchorWatch", anchorWatch).catch(() => {});
  broadcastSSE("ais-favorites-changed");
  res.json({ ok: true, favorites: arr, isFavorite: idx < 0 });
});

// === Rev350: Favoritos de fondeo persistidos en backend ====================
// Hasta Rev349 los favoritos vivían en localStorage del browser → cada device
// tenía su propia lista, sin sync cross-device. Ahora viven en ihmCache,
// sirven a todos los visores conectados y se sincronizan vía SSE.
//
// Estructura: { lat: number, lng: number, name: string, ts: number }
// Persistencia: ihmCache key "favorites" — array.
// Match radius: 10 m (un fondeo "es el mismo" si está a menos de 10 m).
// Rev735 (feedback Carlos "log de fondeos por usuarios"): añadido userAlias
// para atribuir cada favorito al PIN que lo creó. `null` = capa de
// seguridad OFF cuando se creó, o legacy pre-Rev735. La migración al
// startup asigna todos los null al alias del master.
interface FavoriteAnchor { lat: number; lng: number; name: string; ts: number; userAlias?: string | null; }
let _favoritesCache: FavoriteAnchor[] = [];
(async () => {
  try {
    const cached = await ihmCache.get("favorites");
    if (Array.isArray(cached)) {
      _favoritesCache = (cached as any[]).filter(f =>
        typeof f?.lat === "number" && typeof f?.lng === "number" &&
        typeof f?.name === "string" && typeof f?.ts === "number"
      ).map((f: any) => ({
        lat: f.lat, lng: f.lng, name: f.name, ts: f.ts,
        // Rev735: userAlias del cache si existe; si no, null (se migrará
        // al master en _migrateLegacyOwnership tras cargar los PINs).
        userAlias: typeof f.userAlias === "string" && f.userAlias.length > 0 ? f.userAlias : null,
      })) as FavoriteAnchor[];
      app.debug(`[IHM-FAV] loaded ${_favoritesCache.length} favorites from cache`);
    }
  } catch (e: any) {
    app.debug(`[IHM-FAV] cache load failed: ${e?.message}`);
  }
  // Rev735 (feedback Carlos "legacy al master"): asignamos todas las
  // entradas sin userAlias al alias del master si ya existe uno. Se
  // ejecuta una vez tras cargar PINs. Si no hay master, las dejamos como
  // null y quedará atribuido al primer master que se cree.
  try {
    const getPinsFn = (global as any)._ihmGetPins;
    if (typeof getPinsFn === "function") {
      const pins = await getPinsFn();
      const master = Array.isArray(pins) ? pins.find((p: any) => p.isMaster) : null;
      if (master && master.alias) {
        let mutated = 0;
        for (const f of _favoritesCache) {
          if (!f.userAlias) { f.userAlias = master.alias; mutated++; }
        }
        if (anchorWatch.anchorHistory && Array.isArray(anchorWatch.anchorHistory)) {
          for (const h of anchorWatch.anchorHistory as any[]) {
            if (!h.userAlias) { h.userAlias = master.alias; mutated++; }
          }
        }
        if (mutated > 0) {
          try { await ihmCache.set("favorites", _favoritesCache); } catch { /* non-critical */ }
          try { await ihmCache.set("anchorWatch", anchorWatch); } catch { /* non-critical */ }
          app.debug(`[IHM-MIG] Rev735: ${mutated} entradas legacy asignadas a master "${master.alias}"`);
        }
      }
    }
  } catch (e: any) {
    app.debug(`[IHM-MIG] migración legacy fallida: ${e?.message ?? e}`);
  }
})();
function _favDistM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180;
  const dp = (b.lat - a.lat) * Math.PI / 180;
  const dl = (b.lng - a.lng) * Math.PI / 180;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}
async function _favPersist() {
  try { await ihmCache.set("favorites", _favoritesCache); } catch { /* non-critical */ }
}

/* ========================================================================
   Rev736 (feedback Carlos "log de fondeos por usuarios"): activityLog
   ring buffer de 500 entradas. Cada acción de fondeo/alarma queda
   registrada con timestamp, alias del PIN activo, acción, posición y
   nota opcional. El master lo ve entero (con filtro ?user=), los guests
   solo los suyos.
   ======================================================================== */
interface ActivityLogEntry {
  ts: number;                                    // ms epoch
  action: "drop" | "lift" | "auto-lift" | "toggle" | "alarm-ack" | "favorite-add" | "favorite-delete";
  userAlias: string | null;                      // null si no hay capa de seguridad
  position?: { lat: number; lng: number } | null;
  note?: string | null;                          // e.g. "auto-lift 3.2 kn SOG"
}
const ACTIVITY_LOG_MAX = 500;
let _activityLog: ActivityLogEntry[] = [];
(async () => {
  try {
    const cached = await ihmCache.get("activityLog");
    if (Array.isArray(cached)) {
      _activityLog = (cached as any[]).filter(e =>
        e && typeof e.ts === "number" && typeof e.action === "string"
      ).slice(0, ACTIVITY_LOG_MAX) as ActivityLogEntry[];
      app.debug(`[IHM-ACTIVITY] loaded ${_activityLog.length} entries`);
    }
  } catch (e: any) { app.debug(`[IHM-ACTIVITY] load failed: ${e?.message ?? e}`); }
})();
async function _activityPersist(): Promise<void> {
  try { await ihmCache.set("activityLog", _activityLog); } catch { /* non-critical */ }
}
/* Helper — llamado desde cualquier sitio para registrar una acción.
   Acepta req opcional (para capturar alias); si no hay req pasa null
   (KIP handler / auto-lift). Fire-and-forget con persistencia async. */
function _pushActivity(entry: Omit<ActivityLogEntry, "ts" | "userAlias"> & { req?: any; userAlias?: string | null }): void {
  try {
    const alias = entry.userAlias !== undefined
      ? entry.userAlias
      : __ihmActiveAliasFromReq(entry.req ?? null);
    const rec: ActivityLogEntry = {
      ts: Date.now(),
      action: entry.action,
      userAlias: alias,
      position: entry.position ?? null,
      note: entry.note ?? null,
    };
    _activityLog.unshift(rec);
    if (_activityLog.length > ACTIVITY_LOG_MAX) _activityLog.length = ACTIVITY_LOG_MAX;
    _activityPersist(); // async, no await — no bloqueamos la request
  } catch (e: any) { app.debug(`[IHM-ACTIVITY] push failed: ${e?.message ?? e}`); }
}

expressApp.get("/signalk-mareas-ihm/api/activity-log", (req: any, res: any) => {
  const activeAlias  = (global as any)._ihmActiveUserAlias?.(req)  ?? null;
  const activeMaster = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  const requested = typeof req.query?.user === "string" && req.query.user.length > 0 ? String(req.query.user) : null;
  const limit = Math.max(1, Math.min(500, Number(req.query?.limit) || 100));
  let out: ActivityLogEntry[];
  if (!activeAlias) {
    // Capa OFF → todo (compat).
    out = _activityLog.slice(0, limit);
  } else if (activeMaster) {
    // Master: filtrar por ?user si lo pide, si no todo (para su propio panel).
    if (requested) {
      out = _activityLog.filter(e => (e.userAlias ?? "") === requested).slice(0, limit);
    } else {
      out = _activityLog.slice(0, limit);
    }
  } else {
    // Guest: solo los suyos.
    out = _activityLog.filter(e => (e.userAlias ?? "") === activeAlias).slice(0, limit);
  }
  res.json({ entries: out, total: _activityLog.length, scopeUser: activeAlias, isMaster: activeMaster });
});

expressApp.delete("/signalk-mareas-ihm/api/activity-log", requireControlAccess, async (req: any, res: any) => {
  const isMaster = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  if (!isMaster) return res.status(403).json({ error: "only_master" });
  _activityLog = [];
  await _activityPersist();
  res.json({ ok: true });
});

/* Rev735 (feedback Carlos "log de fondeos por usuarios"): GET filtra por
   user activo. El master puede consultar los de cualquier alias vía
   ?user=<alias> (útil para la ficha de usuario). Si la capa de seguridad
   está OFF (nadie tiene sesión) devolvemos TODO — mismo comportamiento
   histórico. */
expressApp.get("/signalk-mareas-ihm/api/anchor-watch/favorites", (req: any, res: any) => {
  const activeAlias  = (global as any)._ihmActiveUserAlias?.(req)  ?? null;
  const activeMaster = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  // Rev784: favoritos compartidos entre todos los usuarios del barco.
  // El bote es del bote — cualquiera con o sin sesion ve el pool
  // completo. La atribucion userAlias se conserva en cada entrada para
  // el log de actividad y para saber quien creo cada fondeo, pero no
  // filtra visibilidad ni edicion (bug Carlos 2026-07-28: al entrar con
  // PIN Lucia/master no veia los favoritos con userAlias:null creados
  // sin sesion).
  res.json({ favorites: _favoritesCache, scopeUser: activeAlias, isMaster: activeMaster });
});

/* Rev735/Rev788: helper — chequea que el user tenga permiso para
   crear/borrar favoritos. Master siempre puede. Guest level "full" tiene
   editAnchorages implícito salvo revocación explícita (permissions.editAnchorages:false).
   Guest level "read" solo puede si el master lo ha activado explícitamente.
   Rev788 fix (feedback Carlos 2026-07-28): antes se exigía flag explícito
   siempre, y los PINs de tripulación creados por el wizard no lo tenían
   → guests recibían 403 en TODOS los editar/borrar. */
async function _canEditAnchorages(req: any): Promise<{ ok: boolean; alias: string | null; reason?: string }> {
  const activeAlias  = (global as any)._ihmActiveUserAlias?.(req)  ?? null;
  const activeMaster = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  if (!activeAlias) {
    // Sin capa de seguridad activa → cualquier user autenticado por
    // requireControlAccess puede editar (comportamiento histórico).
    return { ok: true, alias: null };
  }
  if (activeMaster) return { ok: true, alias: activeAlias };
  const pins = await ((global as any)._ihmGetPins?.() ?? []);
  const me = Array.isArray(pins) ? pins.find((p: any) => p.alias === activeAlias) : null;
  if (!me) return { ok: false, alias: activeAlias, reason: "unknown_user" };
  const explicit = me.permissions && typeof me.permissions.editAnchorages === "boolean"
    ? me.permissions.editAnchorages as boolean
    : null;
  if (explicit === true)  return { ok: true,  alias: activeAlias };
  if (explicit === false) return { ok: false, alias: activeAlias, reason: "no_edit_permission" };
  // Sin flag explícito → default por level. "full" edita, "read" no.
  if (me.level === "full") return { ok: true, alias: activeAlias };
  return { ok: false, alias: activeAlias, reason: "no_edit_permission" };
}

expressApp.post("/signalk-mareas-ihm/api/anchor-watch/favorite", requireControlAccess, async (req: any, res: any) => {
  const lat = Number(req?.body?.lat);
  const lng = Number(req?.body?.lng);
  const rawName = String(req?.body?.name ?? "").trim();
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: "invalid coords" });
  // Rev735: permiso edit.
  const perm = await _canEditAnchorages(req);
  if (!perm.ok) return res.status(403).json({ error: "permission_denied", message: "This user has no permission to edit anchorages. Ask the master to grant it in the user card." });
  const name = (rawName || "Favorito").slice(0, 60);
  // Rev789: fusion por 10 m con reglas de propiedad. Master y sesion-off
  // fusionan con cualquiera (mantienen userAlias original). Guest solo
  // fusiona con propios o compartidos (userAlias:null). Si a esa coord hay
  // un favorito de otro guest, el POST se rechaza — no podemos silenciar
  // que Lucia "renombre" un fav de Carlos preservando @Carlos como dueno
  // (bug reportado Carlos 2026-07-28).
  const activeMasterUp = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  const noSecurityLayerUp = perm.alias === null;
  let updated: FavoriteAnchor | null = null;
  let blockedByOwner = false;
  for (const f of _favoritesCache) {
    if (_favDistM({ lat, lng }, { lat: f.lat, lng: f.lng }) > 10) continue;
    const owner = f.userAlias ?? null;
    const canEditThis = activeMasterUp || noSecurityLayerUp
      || owner === null
      || owner === perm.alias;
    if (!canEditThis) { blockedByOwner = true; continue; }
    f.name = name;
    f.ts = Date.now();
    updated = f;
    break;
  }
  if (!updated) {
    if (blockedByOwner) {
      return res.status(403).json({
        error: "not_owner",
        message: "Este fondeadero ya está guardado por otro usuario. Pide al master que lo borre o cámbialo de sitio."
      });
    }
    updated = { lat, lng, name, ts: Date.now(), userAlias: perm.alias };
    _favoritesCache.unshift(updated);
  }
  await _favPersist();
  broadcastSSE("favorites");
  _pushActivity({ action: "favorite-add", req, position: { lat, lng }, note: name });
  res.json({ ok: true, favorite: updated, total: _favoritesCache.length });
});

expressApp.post("/signalk-mareas-ihm/api/anchor-watch/favorite-delete", requireControlAccess, async (req: any, res: any) => {
  const lat = Number(req?.body?.lat);
  const lng = Number(req?.body?.lng);
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: "invalid coords" });
  const perm = await _canEditAnchorages(req);
  if (!perm.ok) return res.status(403).json({ error: "permission_denied" });
  const activeMaster = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  const noSecurityLayer = perm.alias === null;
  // Rev785: master (o sin capa) borra cualquiera; guest solo borra los
  // suyos y los compartidos (userAlias:null). Los favoritos ajenos con
  // dueño identificado son intocables para un guest, aunque los ve.
  const before = _favoritesCache.length;
  _favoritesCache = _favoritesCache.filter(f => {
    const closeEnough = _favDistM({ lat, lng }, { lat: f.lat, lng: f.lng }) <= 10;
    if (!closeEnough) return true;
    if (activeMaster || noSecurityLayer) return false; // borra
    const owner = f.userAlias ?? null;
    if (owner === null) return false; // compartido → borra
    if (owner === perm.alias) return false; // propio → borra
    return true; // ajeno → keep
  });
  const removed = before - _favoritesCache.length;
  if (removed > 0) {
    await _favPersist();
    broadcastSSE("favorites");
    _pushActivity({ action: "favorite-delete", req, position: { lat, lng }, note: `removed ${removed} favorite(s)` });
  }
  res.json({ ok: true, removed, total: _favoritesCache.length });
});

// Rev441 Sprint B: borra una entrada del historial de fondeos (anchorHistory).
// Si la entrada esta tambien en favoritos, NO la elimina alli (eso lo hace
// favorite-delete por separado). Body: { lat, lng }. Match dentro de 10 m.
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/history-delete", requireControlAccess, async (req: any, res: any) => {
  const lat = Number(req?.body?.lat);
  const lng = Number(req?.body?.lng);
  if (!isFinite(lat) || !isFinite(lng)) return res.status(400).json({ error: "invalid coords" });
  if (!anchorWatch.anchorHistory) anchorWatch.anchorHistory = [];
  const before = anchorWatch.anchorHistory.length;
  anchorWatch.anchorHistory = anchorWatch.anchorHistory.filter((h: any) =>
    _favDistM({ lat, lng }, { lat: h.lat, lng: h.lng }) > 10
  );
  const removed = before - anchorWatch.anchorHistory.length;
  if (removed > 0) {
    try { await ihmCache.set("anchorWatch", anchorWatch); } catch { /* non-fatal */ }
  }
  res.json({ ok: true, removed, total: anchorWatch.anchorHistory.length });
});

/* =========================================================================
   Rev793: Chart proxy — user-configurable custom chart layers (WMS + XYZ).
   Motivation: we cannot legally distribute URLs/API keys for restricted
   services (IH Portugal ENC, SHOM RASTER MARINE, IGN SCAN Littoral, etc.),
   but we CAN provide a generic proxy so the user (or someone with legit
   access) plugs in their own URL and API key. Bypasses browser CORS/CORB
   the same way Navegal's proxyTiles.php does.

   Config JSON lives at ihmCache "chartLayers" (edit by hand for now; UI
   coming in a later Rev). Structure:
   [
     { "id":"my-noaa", "name":"NOAA Charts", "type":"xyz",
       "urlTemplate":"https://tileservice.charts.noaa.gov/tiles/50000_1/{z}/{x}/{y}.png",
       "attribution":"NOAA", "minZoom":3, "maxZoom":16, "cacheTtlMs":604800000 },
     { "id":"my-wms", "name":"Custom WMS", "type":"wms",
       "urlBase":"https://example.com/wms",
       "wmsParams":{"layers":"foo","format":"image/png","version":"1.3.0","crs":"EPSG:3857","width":"256","height":"256","transparent":"true"},
       "attribution":"...", "minZoom":5, "maxZoom":18, "cacheTtlMs":604800000,
       "auth":{"type":"queryKey","paramName":"apikey","value":"XXX"} }
   ]

   Endpoint /api/chart-proxy/:id/:z/:x/:y  →  serves PNG tile with CORS
   headers. Endpoint /api/chart-layers → returns the list for the frontend
   (or curl). No POST yet — edit the file on disk. UI comes in Rev795.
   ========================================================================= */
interface ChartLayerAuth {
  type: "queryKey" | "header" | "basic";
  paramName?: string;   // queryKey
  headerName?: string;  // header
  value?: string;       // queryKey/header
  user?: string;        // basic
  pass?: string;        // basic
}
interface ChartLayerConfig {
  id: string;
  name: string;
  type: "wms" | "xyz";
  urlTemplate?: string;                    // xyz
  urlBase?: string;                        // wms
  wmsParams?: Record<string, string>;      // wms
  attribution?: string;
  minZoom?: number;
  maxZoom?: number;
  cacheTtlMs?: number;
  auth?: ChartLayerAuth;
  // Rev829: pistas mostradas en el modal cx-cfg-pop cuando el placeholder
  // no está configurado (dónde conseguir la URL, si hace falta key, contacto).
  // Bilingüe { es, en }; UI escoge según _lang.
  helpText?: { es: string; en: string };
  helpUrl?: string;                        // enlace externo (registro / docs)
}
let _chartLayers: ChartLayerConfig[] = [];
(async () => {
  try {
    const cached = await ihmCache.get("chartLayers");
    if (Array.isArray(cached)) {
      _chartLayers = cached.filter((c: any) =>
        c && typeof c.id === "string" && typeof c.type === "string"
      ) as ChartLayerConfig[];
      app.debug(`[IHM-CHART] loaded ${_chartLayers.length} custom chart layer(s)`);
    }
  } catch (e: any) {
    app.debug(`[IHM-CHART] load failed: ${e?.message ?? e}`);
  }
})();

// Web Mercator half-extent (EPSG:3857, meters).
const _WM_HALF = 20037508.342789244;
function _tileToBbox3857(z: number, x: number, y: number): [number, number, number, number] {
  const res = (2 * _WM_HALF) / Math.pow(2, z);
  const minX = -_WM_HALF + x * res;
  const maxX = -_WM_HALF + (x + 1) * res;
  const maxY = _WM_HALF - y * res;
  const minY = _WM_HALF - (y + 1) * res;
  return [minX, minY, maxX, maxY];
}

function _composeTileUrl(layer: ChartLayerConfig, z: number, x: number, y: number): string {
  if (layer.type === "xyz") {
    const tpl = layer.urlTemplate ?? "";
    let url = tpl.replace(/\{z\}/g, String(z)).replace(/\{x\}/g, String(x)).replace(/\{y\}/g, String(y));
    if (layer.auth && layer.auth.type === "queryKey" && layer.auth.paramName && layer.auth.value) {
      const sep = url.includes("?") ? "&" : "?";
      url += `${sep}${encodeURIComponent(layer.auth.paramName)}=${encodeURIComponent(layer.auth.value)}`;
    }
    return url;
  }
  // WMS
  const [minX, minY, maxX, maxY] = _tileToBbox3857(z, x, y);
  const base = layer.urlBase ?? "";
  const params = new URLSearchParams();
  params.set("service", "WMS");
  params.set("request", "GetMap");
  const wp = layer.wmsParams ?? {};
  // Merge user params (respects their overrides for layers/styles/CSBOOL/etc.)
  for (const [k, v] of Object.entries(wp)) params.set(k, v);
  if (!params.has("version")) params.set("version", "1.3.0");
  if (!params.has("format")) params.set("format", "image/png");
  if (!params.has("width")) params.set("width", "256");
  if (!params.has("height")) params.set("height", "256");
  // Rev796: WMS 1.1.x usa srs=, WMS 1.3.x usa crs=. Autodetectar por
  // version del layer para no romper GeoServers 1.1.1 legacy (OpenSeaMap
  // GEBCO, Navegal WMS_BATI, etc.).
  const version = params.get("version") || "1.3.0";
  const isV11 = version.startsWith("1.1");
  const projKey = isV11 ? "srs" : "crs";
  if (!params.has(projKey)) params.set(projKey, "EPSG:3857");
  params.set("bbox", `${minX},${minY},${maxX},${maxY}`);
  if (layer.auth && layer.auth.type === "queryKey" && layer.auth.paramName && layer.auth.value) {
    params.set(layer.auth.paramName, layer.auth.value);
  }
  return base + (base.includes("?") ? "&" : "?") + params.toString();
}

function _chartCachePath(layerId: string, z: number, x: number, y: number): string {
  return path.join(app.getDataDirPath(), "ihm", "chart-cache", layerId, String(z), String(x), `${y}.png`);
}

async function _fetchTile(layer: ChartLayerConfig, z: number, x: number, y: number): Promise<Buffer> {
  const url = _composeTileUrl(layer, z, x, y);
  const headers: Record<string, string> = {
    "User-Agent": `signalk-mareas-ihm/${PLUGIN_VERSION} (${PLUGIN_REVISION})`,
    "Accept": "image/png,image/*;q=0.8",
  };
  if (layer.auth?.type === "header" && layer.auth.headerName && layer.auth.value) {
    headers[layer.auth.headerName] = layer.auth.value;
  } else if (layer.auth?.type === "basic" && layer.auth.user != null) {
    const b64 = Buffer.from(`${layer.auth.user}:${layer.auth.pass ?? ""}`).toString("base64");
    headers["Authorization"] = `Basic ${b64}`;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const resp = await fetch(url, { headers, signal: ctrl.signal });
    if (!resp.ok) throw new Error(`upstream ${resp.status}`);
    const ab = await resp.arrayBuffer();
    return Buffer.from(ab);
  } finally { clearTimeout(timer); }
}

/* Rev795/796: placeholders pre-cargados para servicios "grises" o libres.
   NO distribuimos URLs de servicios con acceso restringido — solo nombre y
   params. Los libres SÍ llevan urlTemplate/urlBase precargados. */
const _CHART_PLACEHOLDERS: ChartLayerConfig[] = [
  /* Rev798: restaurado IH Portugal ENC como placeholder (esqueleto sin
     URL, se configura via modal — la confusión anterior fue "IHM España"
     no "IH Portugal"). SHOM raster requiere clave INSPIRE. NOAA ENC no
     se precarga: ya existe la capa hardcoded 'noaa'. */
  {
    id: "ih-pt-enc",
    name: "Portugal — IH ENC",
    type: "wms",
    wmsParams: {
      layers: "ENC,IENC", styles: "",
      format: "image/png", transparent: "true",
      version: "1.3.0", crs: "EPSG:3857",
      width: "256", height: "256",
      CSBOOL: "2183",
    },
    attribution: "Instituto Hidrográfico Portugal",
    minZoom: 5, maxZoom: 17, cacheTtlMs: 7 * 24 * 3600 * 1000,
    helpText: {
      es: "El Instituto Hidrográfico portugués distribuye ENC bajo registro previo (gratuito). Pide credenciales de acceso al servicio WMS/S-52 escribiendo al equipo de geoservicios. Al recibir la URL raíz del servicio (algo como https://…/wms), pégala en el campo URL de abajo. El resto de parámetros (LAYERS, CRS, etc.) ya están rellenos.",
      en: "The Portuguese Hydrographic Institute distributes ENC after free registration. Request access to the WMS/S-52 service from their geoservices team. When you receive the base URL of the service (something like https://…/wms), paste it in the URL field below. All other WMS parameters (LAYERS, CRS, etc.) are already filled in.",
    },
    helpUrl: "https://www.hidrografico.pt/op/33",
  },
  {
    id: "shom-raster-marine",
    name: "Francia — SHOM RASTER MARINE",
    type: "wms",
    wmsParams: {
      layers: "RASTER_MARINE", styles: "",
      format: "image/png", transparent: "true",
      version: "1.3.0", crs: "EPSG:3857",
      width: "256", height: "256",
    },
    attribution: "SHOM — Requires subscription/INSPIRE key",
    minZoom: 5, maxZoom: 18, cacheTtlMs: 7 * 24 * 3600 * 1000,
    helpText: {
      es: "SHOM RASTER MARINE es un servicio de pago del hidrográfico francés. Necesitas: (1) contrato/subscripción en services.data.shom.fr y (2) una clave INSPIRE. La URL base típica es https://services.data.shom.fr/INSPIRE/wms/r (sustituye INSPIRE por tu clave). La alternativa LIBRE para Francia es 'Francia — IGN Cartas costeras' que ya está preconfigurada y no requiere clave.",
      en: "SHOM RASTER MARINE is a paid service from the French hydrographic office. You need: (1) a subscription at services.data.shom.fr and (2) an INSPIRE key. Typical base URL is https://services.data.shom.fr/INSPIRE/wms/r (replace INSPIRE with your key). The FREE alternative for France is 'France — IGN Coastal charts' which is already preconfigured and needs no key.",
    },
    helpUrl: "https://services.data.shom.fr/",
  },
  /* Rev796: IGN Francia cartas costeras — WMTS público sin key. Como el
     WMTS con tilematrixset=PM usa el mismo tiling que XYZ (Web Mercator),
     lo servimos como XYZ template con {z}/{x}/{y} sustituidos por
     TileMatrix/TileCol/TileRow. Es la vía LIBRE para cartas costeras FR;
     Navegal la reproxya como WMTS_FR. Rev803: eliminado el placeholder
     duplicado "ign-scan-littoral" (era el que exigía clave y no funciona
     libre). Este 'ign-fr-coastal' es el único endpoint FR libre real. */
  {
    id: "ign-fr-coastal",
    name: "Francia — IGN Cartas costeras",
    type: "xyz",
    urlTemplate: "https://data.geopf.fr/wmts?layer=GEOGRAPHICALGRIDSYSTEMS.COASTALMAPS&style=normal&tilematrixset=PM&Service=WMTS&Request=GetTile&Version=1.0.0&Format=image/png&TileMatrix={z}&TileCol={x}&TileRow={y}",
    attribution: "IGN Géoportail (Etalab 2.0)",
    minZoom: 5, maxZoom: 18, cacheTtlMs: 7 * 24 * 3600 * 1000,
  },
  /* Rev812 (feedback Carlos): mover IHM España al grupo de cartas por
     países. Antes hardcoded en HTML como layer 'ihm'. */
  {
    id: "ihm-es-enc",
    name: "España — IHM ENC",
    type: "wms",
    urlBase: "https://ideihm.covam.es/encwms",
    wmsParams: {
      layers: "ENC", styles: "",
      format: "image/png", transparent: "true",
      version: "1.3.0", crs: "EPSG:3857",
      width: "256", height: "256",
    },
    attribution: "© IHM",
    minZoom: 5, maxZoom: 16, cacheTtlMs: 7 * 24 * 3600 * 1000,
  },
  /* Rev812 (feedback Carlos): NOAA ENC US movido al grupo. Antes hardcoded
     como layer 'noaa' en HTML apuntando a gis.charttools.noaa.gov. */
  {
    id: "noaa-us-enc",
    name: "EEUU — NOAA ENC",
    type: "wms",
    urlBase: "https://gis.charttools.noaa.gov/arcgis/rest/services/MCS/ENCOnline/MapServer/exts/MaritimeChartService/WMSServer",
    wmsParams: {
      layers: "1,2,3,4,5,6", styles: "",
      format: "image/png", transparent: "true",
      version: "1.3.0", crs: "EPSG:3857",
      width: "256", height: "256",
    },
    attribution: "© NOAA — Office of Coast Survey (public domain)",
    minZoom: 4, maxZoom: 18, cacheTtlMs: 7 * 24 * 3600 * 1000,
  },
  /* Rev803-807: Traficom Finlandia — WMTS público sin key, CC-BY 4.0.
     Rev807 fix: serie "A public" (vista general Finlandia entera). "C" solo
     cubre suroeste y devolvía 400 en Helsinki. Merikarttasarja A public
     tiene cobertura de todo el país aunque con menos detalle que las
     series B/C/D/E regionales. */
  {
    id: "traficom-fi",
    name: "Finlandia — Traficom cartas nauticas",
    type: "xyz",
    urlTemplate: "https://julkinen.traficom.fi/rasteripalvelu/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=Traficom:Merikarttasarja A public&STYLE=default&FORMAT=image/png&TILEMATRIXSET=WGS84_Pseudo-Mercator&TILEMATRIX=WGS84_Pseudo-Mercator:{z}&TILEROW={y}&TILECOL={x}",
    attribution: "© Traficom (CC-BY 4.0)",
    minZoom: 4, maxZoom: 15, cacheTtlMs: 7 * 24 * 3600 * 1000,
  },
  /* Rev809: OpenSeaMap GEBCO batimetría eliminado (Carlos: "muy básica"). */
  /* Rev800/803: Kartverket Noruega — WMS público sin key, NLOD.
     Rev803 fix: layer real es 'hoved' (main charts), no 'sjokartraster'.
     Otras opciones válidas: 'kyst' (coastal), 'overview', 'all'. */
  {
    id: "kartverket-no",
    name: "Noruega — Kartverket cartas nauticas",
    type: "wms",
    urlBase: "https://wms.geonorge.no/skwms1/wms.sjokartraster2",
    wmsParams: {
      layers: "hoved", styles: "",
      format: "image/png", transparent: "true",
      version: "1.3.0", crs: "EPSG:3857",
      width: "256", height: "256",
    },
    attribution: "© Kartverket (NLOD)",
    minZoom: 5, maxZoom: 18, cacheTtlMs: 7 * 24 * 3600 * 1000,
  },
  /* Rev800/803/804: CHS Canadá NONNA — batimetría. WMS público sin key.
     Rev803 quitó namespace; Rev804 lo restaura (Carlos: "antes sí funcionaba"). */
  {
    id: "chs-ca-nonna",
    name: "Canadá — CHS batimetría NONNA",
    type: "wms",
    urlBase: "https://nonna-geoserver.data.chs-shc.ca/geoserver/wms",
    wmsParams: {
      /* Rev806 fix: layer real es "nonna:NONNA 10" con ESPACIO (no
         subrayado). Confirmado via GetCapabilities directo del server. */
      layers: "nonna:NONNA 10", styles: "",
      format: "image/png", transparent: "true",
      version: "1.3.0", crs: "EPSG:3857",
      width: "256", height: "256",
    },
    attribution: "© Canadian Hydrographic Service (Open Government)",
    minZoom: 5, maxZoom: 16, cacheTtlMs: 7 * 24 * 3600 * 1000,
  },
  /* Rev809: EMODnet Batimetría eliminado (Carlos: "no sirve para nada"). */
];

function _isLayerConfigured(l: ChartLayerConfig): boolean {
  if (l.type === "xyz") return typeof l.urlTemplate === "string" && l.urlTemplate.length > 0;
  return typeof l.urlBase === "string" && l.urlBase.length > 0;
}

function _mergedLayers(): ChartLayerConfig[] {
  // Placeholder base + user override (por id). User-only ids también incluidos.
  const byId = new Map<string, ChartLayerConfig>();
  for (const p of _CHART_PLACEHOLDERS) byId.set(p.id, { ...p });
  for (const u of _chartLayers) {
    const base = byId.get(u.id);
    byId.set(u.id, base ? { ...base, ...u, wmsParams: { ...(base.wmsParams ?? {}), ...(u.wmsParams ?? {}) } } : { ...u });
  }
  return Array.from(byId.values());
}

expressApp.get("/signalk-mareas-ihm/api/chart-layers", (_req: any, res: any) => {
  // Rev795/797: devuelve merged (placeholders + user). urlBase/urlTemplate
  // sí se exponen para que la UI muestre qué está usando (transparencia
  // pedida por Carlos 2026-07-31). auth.value/pass NUNCA — se sustituye
  // por hasAuth flag.
  const merged = _mergedLayers();
  const safe = merged.map(l => ({
    id: l.id,
    name: l.name,
    type: l.type,
    urlBase: l.urlBase,
    urlTemplate: l.urlTemplate,
    minZoom: l.minZoom,
    maxZoom: l.maxZoom,
    attribution: l.attribution,
    configured: _isLayerConfigured(l),
    isPlaceholder: _CHART_PLACEHOLDERS.some(p => p.id === l.id),
    helpText: l.helpText,
    helpUrl: l.helpUrl,
    hasAuth: !!l.auth,
    wmsParams: l.type === "wms" ? l.wmsParams : undefined,
  }));
  res.set("Cache-Control", "no-store");
  res.json({ layers: safe, rev: PLUGIN_REVISION });
});

/* Rev795: POST layer (crear o actualizar). Solo master. Body:
   { name?, type, urlBase?, urlTemplate?, wmsParams?, auth?, minZoom?, maxZoom?, cacheTtlMs?, attribution? }
   Si :id coincide con un placeholder, se guarda como override (los campos
   que no vengan en el body se heredan del placeholder al merge). Si es
   nuevo id, se crea entrada custom. */
async function _requireMaster(req: any, res: any): Promise<boolean> {
  const isMaster = (global as any)._ihmActiveUserIsMaster?.(req) ?? false;
  const activeAlias = (global as any)._ihmActiveUserAlias?.(req) ?? null;
  // Sin capa de PIN → permitir (compat pre-Rev735). Con capa → solo master.
  if (activeAlias === null) return true;
  if (isMaster) return true;
  res.status(403).json({ error: "master_required", message: "Solo el master puede editar cartas." });
  return false;
}

expressApp.post("/signalk-mareas-ihm/api/chart-layers/:id", requireControlAccess, async (req: any, res: any) => {
  if (!(await _requireMaster(req, res))) return;
  const id = String(req.params.id || "").trim();
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    return res.status(400).json({ error: "bad_id", message: "id debe ser [a-zA-Z0-9_-]+" });
  }
  const body = req.body || {};
  const placeholder = _CHART_PLACEHOLDERS.find(p => p.id === id) || null;
  const existing = _chartLayers.find(l => l.id === id) || null;
  const base: Partial<ChartLayerConfig> = existing ? { ...existing } : (placeholder ? { ...placeholder } : {});
  const type = body.type ?? base.type;
  if (type !== "wms" && type !== "xyz") return res.status(400).json({ error: "bad_type" });
  const merged: ChartLayerConfig = {
    id,
    name: String(body.name ?? base.name ?? id),
    type,
    urlBase: body.urlBase != null ? String(body.urlBase).trim() : base.urlBase,
    urlTemplate: body.urlTemplate != null ? String(body.urlTemplate).trim() : base.urlTemplate,
    wmsParams: { ...(base.wmsParams ?? {}), ...(body.wmsParams ?? {}) },
    attribution: body.attribution != null ? String(body.attribution) : base.attribution,
    minZoom: typeof body.minZoom === "number" ? body.minZoom : base.minZoom,
    maxZoom: typeof body.maxZoom === "number" ? body.maxZoom : base.maxZoom,
    cacheTtlMs: typeof body.cacheTtlMs === "number" ? body.cacheTtlMs : base.cacheTtlMs,
    auth: body.auth ?? base.auth,
  };
  // Validación mínima según tipo.
  if (merged.type === "xyz" && !merged.urlTemplate) {
    return res.status(400).json({ error: "missing_url_template", message: "urlTemplate requerido para XYZ" });
  }
  if (merged.type === "wms" && !merged.urlBase) {
    return res.status(400).json({ error: "missing_url_base", message: "urlBase requerido para WMS" });
  }
  const idx = _chartLayers.findIndex(l => l.id === id);
  if (idx >= 0) _chartLayers[idx] = merged; else _chartLayers.push(merged);
  try { await ihmCache.set("chartLayers", _chartLayers); } catch { /* non-fatal */ }
  broadcastSSE("chart-layers");
  res.json({ ok: true, id, configured: _isLayerConfigured(merged) });
});

expressApp.delete("/signalk-mareas-ihm/api/chart-layers/:id", requireControlAccess, async (req: any, res: any) => {
  if (!(await _requireMaster(req, res))) return;
  const id = String(req.params.id || "").trim();
  const before = _chartLayers.length;
  _chartLayers = _chartLayers.filter(l => l.id !== id);
  const removed = before - _chartLayers.length;
  if (removed > 0) {
    try { await ihmCache.set("chartLayers", _chartLayers); } catch { /* non-fatal */ }
    broadcastSSE("chart-layers");
  }
  const stillHasPlaceholder = _CHART_PLACEHOLDERS.some(p => p.id === id);
  res.json({ ok: true, removed, revertedToPlaceholder: stillHasPlaceholder });
});

expressApp.get("/signalk-mareas-ihm/api/chart-proxy/:id/:z/:x/:y", async (req: any, res: any) => {
  const id = String(req.params.id);
  const z = parseInt(req.params.z, 10);
  const x = parseInt(req.params.x, 10);
  const yRaw = String(req.params.y).replace(/\.png$/i, "");
  const y = parseInt(yRaw, 10);
  if (!isFinite(z) || !isFinite(x) || !isFinite(y)) {
    res.status(400).send("bad tile coords"); return;
  }
  const layer = _mergedLayers().find(l => l.id === id);
  if (!layer) { res.status(404).send("layer not found"); return; }
  if (!_isLayerConfigured(layer)) { res.status(409).send("layer not configured"); return; }
  const cachePath = _chartCachePath(id, z, x, y);
  const ttl = typeof layer.cacheTtlMs === "number" ? layer.cacheTtlMs : 7 * 24 * 3600 * 1000;
  try {
    const st = await fs.promises.stat(cachePath);
    if (Date.now() - st.mtimeMs < ttl) {
      res.set("Content-Type", "image/png");
      res.set("Access-Control-Allow-Origin", "*");
      res.set("Cache-Control", "public, max-age=86400");
      res.set("X-Chart-Cache", "hit");
      fs.createReadStream(cachePath).pipe(res);
      return;
    }
  } catch { /* cache miss */ }
  try {
    const buf = await _fetchTile(layer, z, x, y);
    try {
      await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
      await fs.promises.writeFile(cachePath, buf);
    } catch (e: any) { app.debug(`[IHM-CHART] write cache failed: ${e?.message ?? e}`); }
    res.set("Content-Type", "image/png");
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "public, max-age=86400");
    res.set("X-Chart-Cache", "miss");
    res.send(buf);
  } catch (e: any) {
    app.debug(`[IHM-CHART] fetch failed layer=${id} z=${z} x=${x} y=${y}: ${e?.message ?? e}`);
    // Fallback: si tenemos versión antigua en cache, servirla aunque haya expirado.
    try {
      const st = await fs.promises.stat(cachePath);
      if (st.isFile()) {
        res.set("Content-Type", "image/png");
        res.set("Access-Control-Allow-Origin", "*");
        res.set("X-Chart-Cache", "stale");
        fs.createReadStream(cachePath).pipe(res);
        return;
      }
    } catch { /* nothing cached */ }
    res.status(502).send(`upstream error: ${e?.message ?? e}`);
  }
});

// Rev44: silence alarms for N minutes. Lets visor (or any REST client) ACK
// from a single button. Default 5 min. POST body: { kind: "garreo"|"ais", minutes?: number }
// Rev206 (B-02): broadcastSSE("silence") tras setear, así otros visores
// reciben el countdown sin esperar al periodic state tick (3s) y muestran
// 💤 + tiempo restante en tiempo real.
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/silence-alarm", requireControlAccess, (req: any, res: any) => {
  const kind = String(req?.body?.kind ?? "");
  const minutes = Math.max(1, Math.min(ALARM_SILENCE_MAX_MIN, Number(req?.body?.minutes ?? ALARM_SILENCE_DEFAULT_MIN)));
  if (kind === "garreo") {
    _silenceGarreo(minutes);
    broadcastSSE("silence");
    return res.json({ ok: true, kind, minutes, silencedUntil: _garreoSilencedUntil });
  }
  if (kind === "ais") {
    _silenceAis(minutes);
    broadcastSSE("silence");
    return res.json({ ok: true, kind, minutes, silencedUntil: _aisSilencedUntil });
  }
  if (kind === "grounding") {
    _silenceGrounding(minutes);
    broadcastSSE("silence");
    return res.json({ ok: true, kind, minutes, silencedUntil: _groundingSilencedUntil });
  }
  res.status(400).json({ error: "kind must be 'garreo', 'ais' or 'grounding'" });
});

/* Rev737 (Hoekens catch-up "Test alarm outside vessel position"):
   endpoint que dispara una notification de garreo simulada durante 10 s
   con method:["visual","sound","push"] para verificar TODO el pipeline
   de alarmas — audio Pi, WilhelmSK push, Telegram, OpenPlotter
   notifications y clientes web. Al cabo de 10 s se auto-limpia. */
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/test-alarm", requireControlAccess, (req: any, res: any) => {
  const kind = String(req?.body?.kind ?? "garreo");
  const validKinds = ["garreo", "grounding", "ais"];
  if (validKinds.indexOf(kind) < 0) return res.status(400).json({ error: `kind must be one of: ${validKinds.join(", ")}` });
  const notifPath = kind === "garreo" ? "notifications.signalk-mareas-ihm.anchorDrag"
                  : kind === "grounding" ? "notifications.signalk-mareas-ihm.grounding"
                  : "notifications.signalk-mareas-ihm.aisAnchorAlarm";
  const state = kind === "ais" ? "warn" : "alarm";
  const kindName = kind === "garreo" ? _nt("GARREO", "ANCHOR DRAG") : kind === "grounding" ? _nt("VARADA", "GROUNDING") : "AIS";
  const message = _nt(`[PRUEBA] Alarma de ${kindName}, simulada durante 10 s para comprobar audio, push y notificaciones`,
                      `[TEST] ${kindName} alarm — simulated for 10 s to verify audio + push + notifications`);
  try {
    // Rev742 (feedback Carlos "alarmas test no funcionan"): además del
    // delta SK, arrancar TAMBIÉN el audio Pi (paplay/espeak) durante el
    // test — antes solo emitíamos el delta y sonaba KIP/OP externos pero
    // NO el altavoz del propio Pi.
    const piKind = kind === "garreo" ? "garreo" : kind === "grounding" ? "grounding" : "ais";
    try { _piAlarmStart(piKind); } catch (e: any) { console.log(`[IHM-TEST-ALARM] pi-audio start failed: ${e?.message ?? e}`); }
    // Fire delta SK (con method completo para que WilhelmSK dispare push nativo).
    app.handleMessage(plugin.id, {
      context: ("vessels." + app.selfId) as Context,
      updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
        path: notifPath as any,
        value: { state, method: ["visual", "sound", "push"], message },
      }]}],
    });
    // Rev897 (feedback Diego): el texto promete push y Telegram pero la
    // prueba no mandaba nada a Telegram. Lo mandamos y dejamos el resultado
    // en el log.
    let tgNote = "Telegram off";
    // Rev910: con Alert Center mandando Telegram, la prueba también se la
    // deja a él (recibe el delta de arriba); si no, la mandamos nosotros.
    if (_alertCenterSendsTelegram(kind)) {
      tgNote = "Telegram via Alert Center";
    } else if (_telegramBotToken && _telegramEffectiveChatId()) {
      delete _telegramLastSent["test_alarm"];
      tgNote = "Telegram sent";
      _sendTelegram("test_alarm", formatTelegramMessage("test_alarm", { revision: PLUGIN_REVISION, alarm: kind }, _currentLang),
        (r) => console.log(`[IHM-TEST-ALARM] Telegram: ${r.ok ? "OK" : `FAILED ${r.status ?? ""} ${r.description ?? ""}`}`));
    }
    console.log(`[IHM-TEST-ALARM] fired ${kind} for 10 s (audio Pi + delta SK + espejo canónico + ${tgNote})`);
    // Auto-clear tras 10 s.
    setTimeout(() => {
      try {
        app.handleMessage(plugin.id, {
          context: ("vessels." + app.selfId) as Context,
          updates: [{ timestamp: new Date().toISOString() as Timestamp, values: [{
            path: notifPath as any,
            value: { state: "normal", method: [], message: _nt("[PRUEBA] terminada", "[TEST] cleared") },
          }]}],
        });
        // Rev742: parar audio Pi también.
        try { _piAlarmStop(piKind); } catch { /* defensive */ }
        console.log(`[IHM-TEST-ALARM] auto-cleared ${kind}`);
      } catch { /* non-critical */ }
    }, 10_000);
    _pushActivity({ action: "alarm-ack", req, note: `test-alarm ${kind}` });
    res.json({ ok: true, kind, state, durationMs: 10_000 });
  } catch (e: any) {
    console.log(`[IHM-TEST-ALARM] handler failed: ${e?.message ?? e}`);
    res.status(500).json({ error: String(e?.message ?? e) });
  }
});

// Rev48: cancel silence window (so backend audio re-arms when user re-enables
// audio in visor). Without this, visor mute leaves backend silenced for the
// full 5min even if user un-mutes immediately.
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/cancel-silence", requireControlAccess, (req: any, res: any) => {
  const kind = String(req?.body?.kind ?? "");
  if (kind === "garreo" || kind === "all") {
    _garreoSilencedUntil = 0;
    app.debug("[IHM-GARREO] silence cancelled");
  }
  if (kind === "ais" || kind === "all") {
    _aisSilencedUntil = 0;
    _lastAisNotifSig = null; // force re-emit on next tick
    app.debug("[IHM-AIS] silence cancelled");
  }
  if (kind === "grounding" || kind === "all") {
    _groundingSilencedUntil = 0;
    app.debug("[IHM-GROUNDING] silence cancelled");
  }
  // Rev206 (B-02): broadcast para que otros visores vean el resume en tiempo
  // real (limpian el countdown 💤 y vuelven al icono 😴 inicial).
  try { broadcastSSE("silence"); } catch { /* defensive */ }
  res.json({ ok: true, kind });
});

// Rev44: PUT handlers on our notification paths so KIP/OP can ACK using their
// standard "dismiss notification" UI (which writes state:normal back to SK).
// When that arrives here we register a 5-min silence + stop Pi audio.
// Rev911: las alarmas salen ya por la ruta estándar; se atienden las dos
// (la propia, para clientes que la tuvieran guardada).
try {
  const isDismiss = (value: any) => !!value && (value.state === "normal" || (Array.isArray(value.method) && value.method.length === 0));
  const onDismissGarreo = (_ctx: string, _path: string, value: any) => {
    if (isDismiss(value)) _silenceGarreo(ALARM_SILENCE_DEFAULT_MIN);
    return { state: "COMPLETED", statusCode: 200 };
  };
  const onDismissAis = (_ctx: string, _path: string, value: any) => {
    if (isDismiss(value)) _silenceAis(ALARM_SILENCE_DEFAULT_MIN);
    return { state: "COMPLETED", statusCode: 200 };
  };
  for (const p of ["notifications.signalk-mareas-ihm.anchorDrag", "notifications.navigation.anchor"])
    (app as any).registerPutHandler?.("vessels.self", p, onDismissGarreo);
  for (const p of ["notifications.signalk-mareas-ihm.aisAnchorAlarm", "notifications.navigation.collisionRisk"])
    (app as any).registerPutHandler?.("vessels.self", p, onDismissAis);
} catch { /* registerPutHandler may not exist on older SK */ }

// Toggle predictive ring (3rd ring)
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/predictive-ring", requireControlAccess, async (req: any, res: any) => {
  if (typeof req?.body?.enabled === "boolean") anchorWatch.predictiveRingEnabled = req.body.enabled;
  if (typeof req?.body?.lookaheadHours === "number" && req.body.lookaheadHours > 0 && req.body.lookaheadHours <= 72) anchorWatch.lookaheadHours = req.body.lookaheadHours;
  await ihmCache.set("anchorWatch", anchorWatch);
  broadcastSSE("predictive-ring");
  res.json({ ok: true, predictiveRingEnabled: anchorWatch.predictiveRingEnabled, lookaheadHours: anchorWatch.lookaheadHours });
});

// Rev191 (B-01): backend-authoritative audio mute. Any visor can toggle global
// audio on/off; broadcast SSE wakes every other tab so they all mute together,
// and the Pi audio engine is killed in-flight when disabling.
// Rev197: when re-enabling, also cancel any pending garreo-override timer
// (the user is taking control again, the safety net no longer needs to fire).
// Rev193: dedupe identical POSTs (tap-spam + _autoEnableAudio re-POST drove
// dozens of redundant broadcasts per minute).
// Rev203 (B-01 root cause fix): when muting, two things must happen FAST so
// every audio source goes quiet within a tick:
//   1. _piAlarmStopAll() kills paplay/espeak in flight (Pi sink USB silence).
//   2. evaluateAnchorWatch() runs synchronously to emit a fresh SK delta with
//      `method` lacking "sound" — that's what tells KIP / OpenPlotter
//      Notifications / any other external SK client to stop their own audio.
//      Without the immediate re-evaluate the next delta is up to 5s away.
expressApp.post("/signalk-mareas-ihm/api/anchor-watch/audio-enable", requireControlAccess, async (req: any, res: any) => {
  if (typeof req?.body?.enabled !== "boolean") {
    return res.status(400).json({ error: "enabled (boolean) required" });
  }
  const enabled = req.body.enabled;
  if (anchorWatch.audioEnabled === enabled) {
    return res.json({ ok: true, audioEnabled: anchorWatch.audioEnabled, changed: false });
  }
  anchorWatch.audioEnabled = enabled;
  _currentAudioEnabled = enabled; // Rev203: keep module-scope mirror in sync
  await ihmCache.set("anchorWatch", anchorWatch);
  broadcastSSE("audio");
  if (!enabled) {
    try { _piAlarmStopAll(); } catch { /* defensive */ }
    try { evaluateAnchorWatch(); } catch { /* defensive */ }
  } else {
    // Rev205: usuario re-activó audio manualmente — el override safety ya no
    // hace falta (el siguiente evaluate lo re-armará si vuelve a mutearse).
    _cancelGarreoMuteOverride();
  }
  res.json({ ok: true, audioEnabled: anchorWatch.audioEnabled, changed: true });
});

expressApp.get("/signalk-mareas-ihm/icon.svg", (_req: any, res: any) => {
  const candidates = [
    path.join(__dirname, "..", "public", "icon.svg"),
    path.join(__dirname, "public", "icon.svg"),
    path.join(__dirname, "icon.svg"),
    path.join(__dirname, "..", "icon.svg"),
  ];
  for (const f of candidates) {
    try { if (fs.existsSync(f)) return res.sendFile(path.resolve(f)); } catch {}
  }
  res.status(404).send("icon not found");
});

// Rev332: Leaflet servido LOCAL desde el plugin (no desde unpkg.com CDN).
// El usuario reportó cargas de 25s en Firefox primera vez por culpa del
// fetch a unpkg. Sirviéndolo desde el propio plugin, la primera carga
// añade ~50ms al tener que descargarse del mismo origin via Tailscale/LAN.
// Cubre todos los assets bajo /signalk-mareas-ihm/vendor/leaflet/*
//   - leaflet.js
//   - leaflet.css
//   - images/marker-icon.png, marker-icon-2x.png, marker-shadow.png, etc.
expressApp.get("/signalk-mareas-ihm/vendor/leaflet/*", (req: any, res: any) => {
  // Extract the relative path after vendor/leaflet/
  const m = req.path.match(/\/signalk-mareas-ihm\/vendor\/leaflet\/(.+)$/);
  if (!m || m[1].includes("..")) return res.status(400).send("bad path");
  const rel = m[1];
  const candidates = [
    path.join(__dirname, "vendor", "leaflet", rel),
    path.join(__dirname, "..", "vendor", "leaflet", rel),
    path.join(__dirname, "..", "node_modules", "leaflet", "dist", rel),
    path.join(__dirname, "..", "..", "node_modules", "leaflet", "dist", rel),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        // Long cache (1 day) — versioned by upgrade only
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.sendFile(path.resolve(f));
      }
    } catch {}
  }
  res.status(404).send("not found");
});

// Rev332: SVG icono mercante para AIS Class A
expressApp.get("/signalk-mareas-ihm/ais-classA-icon.svg", (_req: any, res: any) => {
  const candidates = [
    path.join(__dirname, "..", "public", "ais-classA-icon.svg"),
    path.join(__dirname, "public", "ais-classA-icon.svg"),
    path.join(__dirname, "ais-classA-icon.svg"),
    path.join(__dirname, "..", "ais-classA-icon.svg"),
  ];
  for (const f of candidates) {
    try {
      if (fs.existsSync(f)) {
        res.setHeader("Cache-Control", "public, max-age=86400");
        return res.sendFile(path.resolve(f));
      }
    } catch {}
  }
  res.status(404).send("ais classA icon not found");
});

// Serve boat-cenital.svg for map boat icon
expressApp.get("/signalk-mareas-ihm/boat-cenital.svg", (_req: any, res: any) => {
  const candidates = [
    path.join(__dirname, "..", "public", "boat-cenital.svg"),
    path.join(__dirname, "public", "boat-cenital.svg"),
    path.join(__dirname, "boat-cenital.svg"),
    path.join(__dirname, "..", "boat-cenital.svg"),
  ];
  for (const f of candidates) {
    try { if (fs.existsSync(f)) return res.sendFile(path.resolve(f)); } catch {}
  }
  res.status(404).send("boat svg not found");
});

// =====================================================================
// END v1.3.0 ADDITIONS
// =====================================================================


// PRO-B station reference (HAT/LAT over CH), curated JSON in backend
// NOTE: In Signal K, webapps/plugins may be served with different base paths depending
// on runtime/container. For safety, we expose the same endpoint in two paths.
const stationRefHandler = async (req: any, res: any) => {
  try {
    const id = String(req?.query?.id ?? "").trim();
    if (!id) {
      res.status(400).json({ error: "missing id" });
      return;
    }

    const refs = loadStationRef();
    let ref: any = (refs as any)[id];
    let refId = id;

    // Fallback: los IDs de /getlist (IHM) no coinciden ...
    if (!ref) {
      const norm = (s: string) => (s || "")
        .trim()
        .toLowerCase()
        .replace(/\([^)]*\)/g, "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[.,;:]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      let stationName = "";
      try {
        const cached = (await ihmCache.get("stationsList")) as any;
        const stations = Array.isArray(cached?.stations)
          ? cached.stations
          : Array.isArray(cached)
            ? cached
            : [];
        const st = stations.find((s: any) => String(s?.id ?? "").trim() === id);
        stationName = String(st?.name ?? st?.puerto ?? "").trim();
      } catch {
        // ignore
      }

      if (stationName) {
        const target = norm(stationName);
        for (const k of Object.keys(refs ?? {})) {
          const r: any = (refs as any)[k];
          const rn = norm(String(r?.name ?? ""));
          if (rn === target || target.startsWith(rn) || rn.startsWith(target)) {
            ref = r;
            refId = String(r?.id ?? k);
            break;
          }
        }
      }
    }

    if (!ref) {
      res.status(404).json({ error: "no ref for station", id });
      return;
    }

    const hat = Number(ref.hat);
    const lat = Number(ref.lat);
    if (!Number.isFinite(hat) || !Number.isFinite(lat) || hat <= lat) {
      res.status(500).json({ error: "invalid ref data", id, ref });
      return;
    }

    res.json({
      id: refId,
      requestedId: id,
      hat,
      lat,
      datum: "CH",
      source: ref.source || "IHM/Desconocido",
      updated: ref.updated || "2026-01-01",
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
};

// Rev146 (audit fix): eliminado el alias sin prefix "/api/stationRef" porque
// chocaba con el namespace global de SignalK (/api/* lo usan otros plugins).
// El frontend siempre llama con prefix.
expressApp.get("/signalk-mareas-ihm/api/stationRef", stationRefHandler);


    // Manual station override (webapp)
    expressApp.get("/signalk-mareas-ihm/api/manual", async (_req: any, res: any) => {
      try {
        const manualOverride = Boolean(await ihmCache.get("manualOverride"));
        const manualStationId = (await ihmCache.get("manualStationId")) as any;
        const favoriteStationId = (await ihmCache.get("favoriteStationId")) as any;
        // Rev683 (feedback Carlos "sigue sin sincronía"): considerar
        // tideEnginePreference al calcular activeStationId. Cuando el user
        // fuerza NEAPS/sktides/openmeteo desde el wizard, el "id activo"
        // debe ser la pseudo-estación correspondiente (neaps-global, etc.)
        // — antes caía al fallback Vigo IHM y TidesView pintaba IHM.
        const enginePref = String((await ihmCache.get("tideEnginePreference")) ?? "auto");
        const prefToVirtualId: Record<string, string> = {
          sktides:   "sktides-plugin",
          neaps:     "neaps-global",
          openmeteo: "openmeteo-global",
        };
        const prefVirtualId = prefToVirtualId[enginePref] || "";

        // Active station (manual / lastStation / GPS proximity / empty)
        let activeStationId = "";

        if (manualOverride && manualStationId != null && String(manualStationId).trim() !== "") {
          activeStationId = String(manualStationId).trim();
        } else if (prefVirtualId) {
          // Rev683: motor forzado desde el wizard toma prioridad sobre el
          // favorite/nearest.
          activeStationId = prefVirtualId;
        } else {
          // AUTO: 1) favoriteStationId (user-selected in AUTO) 2) GPS nearest 3) lastStation fallback

          const fav = favoriteStationId != null ? String(favoriteStationId).trim() : "";
          if (fav) {
            activeStationId = fav;
          } else {
            const posValue =
              app.getSelfPath("navigation.position.value") || (await ihmCache.get("position")) || null;

            const lat = isPositionValue(posValue) ? posValue.latitude : undefined;
            const lon = isPositionValue(posValue) ? posValue.longitude : undefined;

            const cached = (await ihmCache.get("stationsList")) as any;
            const stations: StationLite[] = Array.isArray(cached?.stations)
              ? cached.stations
              : Array.isArray(cached)
                ? cached
                : [];

            if (Number.isFinite(lat) && Number.isFinite(lon) && stations.length) {
              const nearest = pickNearestStationWithDistance(
                { latitude: lat!, longitude: lon! },
                stations
              );
              if (nearest?.station?.id) {
                const km = nearest.distanceMeters / 1000;
                if (Number.isFinite(km) && km <= MAX_AUTO_DISTANCE_KM) {
                  activeStationId = String(nearest.station.id);
                  await ihmCache.set("lastStation", nearest.station);
                }
              }
            }

            // Offshore behavior: if we have a valid GPS fix but no nearby station,
            // do not fall back to lastStation (it would be misleading). If we do not
            // have GPS, keep the historical lastStation fallback.
            if (!activeStationId && !(Number.isFinite(lat) && Number.isFinite(lon))) {
              const last = (await ihmCache.get("lastStation")) as any;
              if (last?.id) activeStationId = String(last.id);
            }

            // v1.1.0 BUG 1 FIX: First boot without GPS and no lastStation → use Vigo as safe default.
            if (!activeStationId) {
              activeStationId = DEFAULT_STATION_ID;
              await ihmCache.set("lastStation", { id: DEFAULT_STATION_ID, name: DEFAULT_STATION_NAME });
            }
          }
        }

        // Rev688 (feedback Carlos "debe decir el nombre no el número"):
        // resolver el nombre humano de la estación activa (el ID técnico es
        // irrelevante para el usuario).
        let activeStationName = "";
        try {
          const sid = String(activeStationId ?? "");
          if (sid === "openmeteo-global") activeStationName = "Open-Meteo global";
          else if (sid === "sin-marea") activeStationName = "Sin marea";
          else if (sid === "mediterraneo") activeStationName = "Mediterráneo (sintético)";
          else if (sid === "neaps-global") activeStationName = "NEAPS (más cercana al GPS)";
          else if (sid === "sktides-plugin") activeStationName = "signalk-tides";
          else if (sid.startsWith("neaps/") || sid.startsWith("sktides/")) {
            activeStationName = sid.replace(/^(neaps|sktides)\//, "").replace(/[/_-]/g, " ");
          } else {
            // Estación IHM numérica — mirar en la lista cacheada + HARDCODED.
            const stationsCached2 = (await ihmCache.get("stationsList")) as any;
            const arr2: any[] = Array.isArray(stationsCached2?.stations)
              ? stationsCached2.stations
              : Array.isArray(stationsCached2) ? stationsCached2 : [];
            const found = arr2.find((s: any) => String(s.id) === sid);
            if (found) activeStationName = String(found.name ?? found.puerto ?? sid);
            else {
              const hc = (HARDCODED_STATIONS as any[]).find((s: any) => String(s.id) === sid);
              activeStationName = hc ? String(hc.name) : sid;
            }
          }
        } catch { activeStationName = String(activeStationId); }

        res.json({
          manualOverride,
          manualStationId: manualStationId != null ? String(manualStationId) : "",
          favoriteStationId: favoriteStationId != null ? String(favoriteStationId) : "",
          activeStationId,
          activeStationName,
          enginePref, // Rev683: expuesto para debug + sincronía wizard/TidesView.
        });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });

    expressApp.post("/signalk-mareas-ihm/api/manual", requireControlAccess, async (req: any, res: any) => {
      try {
        const body = req?.body ?? {};
        const manualStationId = body.manualStationId != null ? String(body.manualStationId).trim() : "";
        // Rule: if no stationId, manualOverride must be false (avoid limbo)
        const manualOverride = manualStationId ? Boolean(body.manualOverride) : false;
        const favoriteStationId = body.favoriteStationId != null ? String(body.favoriteStationId) : undefined;

        await ihmCache.set("manualOverride", manualOverride);
        await ihmCache.set("manualStationId", manualStationId); // clear if empty
        // Rev694 (auditoría GPT+Gemini "no puede quedar una favorita
        // automática debajo de una selección manual"): al entrar en MANUAL
        // se limpia siempre favoriteStationId aunque el body no lo mande.
        // Antes quedaba residual (ej. favoriteStationId=30 de una sesión
        // anterior) y el provider lo usaba como fallback cuando la manual
        // NEAPS fallaba.
        if (manualOverride) {
          await ihmCache.set("favoriteStationId", "");
        } else if (favoriteStationId != null) {
          await ihmCache.set("favoriteStationId", String(favoriteStationId));
        }

        // Rev684 (feedback Carlos "TidesView e IHM y NEAPS dan lo mismo"):
        // el user cambió el station picker desde TidesView. Sincronizamos el
        // tideEnginePreference para que el wizard refleje la misma decisión
        // y no haya dos fuentes-de-verdad contradictorias.
        //   - Manual+virtual → pref = ese motor.
        //   - Auto+virtual como favorite → pref = ese motor + favorite limpio.
        //   - Manual+IHM → pref = 'ihm'.
        //   - Auto+IHM favorite → pref = 'auto' (no forzamos motor, el user
        //     eligió una estación IHM concreta y ya está en favorite).
        //   - Auto sin favorite → pref = 'auto'.
        const virtualToPref: Record<string, string> = {
          "sktides-plugin":   "sktides",
          "neaps-global":     "neaps",
          "openmeteo-global": "openmeteo",
        };
        // Rev690 (feedback Carlos "elijo NEAPS Portland y vuelve a Auto Vigo
        // con ID 29"): las estaciones NEAPS/sktides específicas vienen con
        // prefijo (neaps/xxx, sktides/xxx). Antes caían a `newPref='ihm'` y
        // el provider las servía como IHM → volvía a Vigo IHM.
        let newPref = "auto";
        if (manualOverride && manualStationId) {
          if (manualStationId.startsWith("neaps/"))        newPref = "neaps";
          else if (manualStationId.startsWith("sktides/")) newPref = "sktides";
          else                                             newPref = virtualToPref[manualStationId] || "ihm";
        } else if (favoriteStationId && virtualToPref[String(favoriteStationId)]) {
          // Auto + virtual → convertimos a pref y limpiamos favorite.
          newPref = virtualToPref[String(favoriteStationId)];
          await ihmCache.set("favoriteStationId", "");
        }
        // Rev691: log del flujo para diagnosticar "elijo NEAPS Portland y
        // vuelve a Auto IHM". Aparecerá en el log de SK server.
        app.debug(`[POST /manual] manualOverride=${manualOverride} manualStationId="${manualStationId}" favoriteStationId="${favoriteStationId}" → newPref="${newPref}"`);
        await ihmCache.set("tideEnginePreference", newPref);

        // Al cambiar a AUTO (manualOverride=false):
        // - Si el usuario está eligiendo una FAVORITA desde AUTO, la respetamos y la aplicamos ya.
        // - Si el usuario simplemente vuelve de MANUAL a AUTO (sin favorita explícita),
        //   elegimos la estación MÁS CERCANA por GPS (si hay GPS) y la persistimos como lastStation.
        if (!manualOverride) {
          const stationsCached = (await ihmCache.get("stationsList")) as any;
          const stations: StationLite[] = Array.isArray(stationsCached?.stations)
            ? stationsCached.stations
            : Array.isArray(stationsCached)
              ? stationsCached
              : [];

          const favId = favoriteStationId != null ? String(favoriteStationId).trim() : "";

          if (favId) {
            // Usuario seleccionó favorita estando en AUTO: persistir y usar ya.
            await ihmCache.set("favoriteStationId", favId);
            const fav = stations.find((s) => String(s.id) === favId);
            if (fav) await ihmCache.set("lastStation", fav);
          } else {
            // Volver a AUTO sin favorita explícita: limpiar favorita y elegir más cercana.
            await ihmCache.set("favoriteStationId", "");

            if (lastPosition && stations.length > 0) {
              const nearest = pickNearestStationWithDistance(lastPosition, stations);
              if (nearest) {
                const km = nearest.distanceMeters / 1000;
                if (Number.isFinite(km) && km <= MAX_AUTO_DISTANCE_KM) {
                  await ihmCache.set("lastStation", nearest.station);
                }
              }
            }
          }
        }

        // Persist as "plugin configuration" too (best-effort). This ensures that after reboot/restart
        // the plugin comes up in the same mode (AUTO stays AUTO, MANUAL stays MANUAL with the same stationId).
        await persistToPluginConfig({
          manualOverride,
          manualStationId,
          favoriteStationId: favoriteStationId != null ? String(favoriteStationId) : "",
        });

        // Apply immediately (otherwise UI only changes the title until next scheduled refresh)
        try {
          await updateForecast();
        } catch {
          // ignore refresh error; settings are still saved
        }

        // activeStationId: fuente única de verdad para el frontend
        // Rev152: respetar favoriteStationId cuando es sintético. Antes el
        // POST /api/manual devolvía lastStation (Vigo) aunque el usuario
        // hubiera elegido Open-Meteo en AUTO → el selector mostraba "Vigo"
        // pero los datos eran de Open-Meteo. UI inconsistente.
        let activeStationId = "";
        if (manualOverride && manualStationId) {
          activeStationId = manualStationId;
        } else if (isVirtualStationId(favoriteStationId)) {
          activeStationId = String(favoriteStationId);
        } else {
          const last = (await ihmCache.get("lastStation")) as any;
          if (last?.id) activeStationId = String(last.id);
        }
        // v1.1.0: fallback to Vigo on first boot
        if (!activeStationId) activeStationId = DEFAULT_STATION_ID;

        res.json({ ok: true, manualOverride, manualStationId, favoriteStationId, activeStationId });
      } catch (e: any) {
        res.status(500).json({ error: e?.message ?? String(e) });
      }
    });
  }
} catch {
  // ignore if app is not an express instance
}

    app.subscriptionmanager.subscribe(
      {
        context: ("vessels." + app.selfId) as Context,
        subscribe: [
          {
            path: "navigation.position" as Path,
            period: (props.period ?? defaultPeriod) * 60 * 1000,
            policy: "fixed",
          },
        ],
      },
      unsubscribes,
      (subscriptionError) => {
        app.error("Error:" + subscriptionError);
      },
      updatePosition
    );

    async function updatePosition() {
  const value =
    app.getSelfPath("navigation.position.value") || (await cache.get("position")) || null;

  const ts = app.getSelfPath("navigation.position.timestamp") as string | undefined;

  if (value) {
    // Pasamos a un objeto "position-like" con timestamp opcional
    lastPosition = { ...value, ...(ts ? { timestamp: ts } : {}) } as any;
    await cache.set("position", lastPosition);
  } else {
    lastPosition = null;
  }

  // Siempre intentamos actualizar: el provider puede usar lastStation si no hay GNSS
  await updateForecast();
}

    async function updateForecast() {
      try {
        // v1.2.0: Ensure provider is alive (retries if first start failed)
        const p = await ensureProvider();
        if (!p) {
          app.setPluginError("IHM: provider no disponible; reintentando...");
          return;
        }

        // Provider can be either:
        //  - a callable function: (params) => TideForecastResult
        //  - an object with updateForecast/update/refresh methods (compat)
        if (typeof p === "function") {
          lastForecast = await p({ position: lastPosition ?? undefined } as any);
        } else {
          const fn =
            (p as any).updateForecast ??
            (p as any).update ??
            (p as any).refresh;

          if (typeof fn !== "function") {
            throw new Error("IHM: provider sin método callable/updateForecast/update/refresh");
          }

          try {
            lastForecast = await fn.call(p, { position: lastPosition ?? undefined });
          } catch {
            lastForecast = await fn.call(p, lastPosition ?? undefined);
          }
        }

        // Rev685: mantener _tideFetchState.source en sincronía con
        // lastForecast también cuando el fetch viene por updateForecast
        // (POST /api/manual) — antes solo _doTideFetch lo actualizaba y el
        // debug del wizard mostraba source stale (IHM) cuando el forecast ya
        // era NEAPS. Además marcamos lastAttemptMs para el widget de "última
        // descarga hace X".
        if (lastForecast) {
          _tideFetchState.source = _deriveTideSourceLabel(lastForecast);
          _tideFetchState.status = "ok";
          _tideFetchState.lastAttemptMs = Date.now();
          _tideFetchState.lastError = null;
        }
        app.setPluginStatus("Mareas actualizadas: " + source.title);
        updateTides();
      } catch (e: unknown) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        app.setPluginError((e as any).message);
        // @ts-expect-error: TODO[TS] this accepts more than just a string
        app.error(e);
      }
    }

    
// --- Draft / grounding alarm helpers ---
// Rev638 (feedback Carlos, decisión validada en sesión anterior no plasmada:
// "el +15% traía a falsa seguridad y no era nada preciso añadir un 15% porque
// sí, podía generar muchas falsas alarmas"). El factor extra queda a 0: el
// calado efectivo pasa a ser simplemente `draft + safetyMargin`. El navegante
// controla TODO el margen desde safetyMargin, sin factores ocultos que
// multipliquen sin justificación física.
const ALARM_EXTRA_FACTOR = 0;

// v1.2.0: Track last notification state to avoid spam.
// Alarm sounds ONCE; stays latched until user does snooze/off.
let lastGroundingNotifState: "alarm" | "normal" | "cleared" = "cleared";
let _cachedDraft: number = 0; // Updated by grounding evaluation for use by predictive swing

function effectiveDraft(draft: number, safetyMargin: number): number {
  return draft + safetyMargin;
}

// v1.3.1: Depth quality tracker — detects frozen/phantom sonar readings.
// Marine sounders near the keel often lose signal and either:
// - freeze on the last value (phantom)
// - jump to an absurd value (spike)
// In both cases, grounding alarm should NOT fire.
// Rev476 (C-01 + C-14): VENTANA TEMPORAL en lugar de cap por tamaño.
// Antes: SIZE=20 con eval cada 2s = ventana ~38s. Detector de frozen exige
// >60s. Inalcanzable. Sensor congelado → silencio → varada.
// Ahora: ventana 75s. Detector pide ≥60s reales entre primera y última muestra.
//
// C-14: tracking por sourcePath. Si cambia la fuente (belowKeel → belowSurface),
// el historial se resetea — no mezclar frames produciría falsos spikes.
const DEPTH_HISTORY_WINDOW_MS = 75_000;
const DEPTH_FROZEN_TOLERANCE = 0.02;
// Rev905 (auditoría zona 1, D2, decisión Carlos): 60 s → 10 min. Las sondas
// dan pasos de 0,1 m; fondeado, en repunte y con calma, una sonda sana puede
// repetir la misma cifra más de un minuto, y eso apagaba la varada justo en
// la bajamar. Una sonda colgada repite durante horas. Se mide desde el último
// cambio de 2 cm o más (no hace falta guardar 10 min de muestras).
const DEPTH_FROZEN_MIN_SPAN_MS = 10 * 60_000;
let _depthLastChange: { depth: number; ts: number } | null = null;
// Rev706 (feedback Carlos "alarma loca de varada, sonda bajo quilla se puso
// negativa un momento"): antes 3.0 dejaba pasar spikes leves (5m → 1.7m,
// ratio 0.34 > 1/3=0.33 → no filtrado → alarma). Bajado a 2.0 — una
// muestra que baja a la mitad respecto a la anterior es SIEMPRE sospechosa
// en una sonda estable de fondeo.
const DEPTH_SPIKE_RATIO = 2.0;
type DepthHistorySample = { depth: number; ts: number; sourcePath: string };
const depthHistory: DepthHistorySample[] = [];
let _depthHistorySource: string | null = null;

function isDepthReliable(depthNow: number | null, sourcePath: string = "unknown"): { reliable: boolean; reason: string } {
  const now = Date.now();
  if (depthNow == null || !isFinite(depthNow)) return { reliable: false, reason: "null" };
  if (depthNow <= 0) return { reliable: false, reason: "zero" };
  if (depthNow > 300) return { reliable: false, reason: "absurd" };

  // C-14: si cambia la fuente, reset (no mezclar frames).
  if (_depthHistorySource && _depthHistorySource !== sourcePath) {
    depthHistory.length = 0;
    _depthLastChange = null;
  }
  _depthHistorySource = sourcePath;

  depthHistory.push({ depth: depthNow, ts: now, sourcePath });
  // C-01: ventana temporal, no cap por tamaño.
  const cutoff = now - DEPTH_HISTORY_WINDOW_MS;
  while (depthHistory.length > 0 && depthHistory[0].ts < cutoff) depthHistory.shift();
  _capArr(depthHistory, 3000);   // Rev890

  if (depthHistory.length < 4) return { reliable: true, reason: "ok" };

  // Rev905: congelada = sin cambiar 2 cm o más durante DEPTH_FROZEN_MIN_SPAN_MS.
  if (!_depthLastChange || Math.abs(depthNow - _depthLastChange.depth) >= DEPTH_FROZEN_TOLERANCE) {
    _depthLastChange = { depth: depthNow, ts: now };
  }
  if (now - _depthLastChange.ts >= DEPTH_FROZEN_MIN_SPAN_MS) {
    return { reliable: false, reason: "frozen" };
  }

  // Spike check sin cambios.
  if (depthHistory.length >= 2) {
    const prev = depthHistory[depthHistory.length - 2].depth;
    const ratio = depthNow / prev;
    if (ratio > DEPTH_SPIKE_RATIO || ratio < (1 / DEPTH_SPIKE_RATIO)) {
      return { reliable: false, reason: "spike" };
    }
  }

  return { reliable: true, reason: "ok" };
}


// Rev475 paso 3 (C-13): single-flight evaluator. Antes la funcion se
// invocaba fire-and-forget desde varios sitios sin mutex → evaluaciones
// concurrentes podian pisar resultados. Ahora todo entra por
// requestGroundingEvaluation() que garantiza serializacion + coalesce:
// si llega una nueva peticion mientras corre la anterior, se marca pending
// y se re-ejecuta tras commit. Excepciones tambien fuerzan re-ejecucion.
let _groundingEvalRunning = false;
let _groundingEvalPending = false;
// Rev639 (bug report Carlos: alarma varada al arrancar Rev638 aunque haya
// agua sobrada; tras snooze no vuelve): warmup guard. Constante a nivel
// de módulo. El timestamp real (`_pluginStartedAtMs`) vive dentro del
// closure del plugin — declarado más arriba con las variables que start()
// nested necesita ver por scoping léxico (evita TDZ TS2448).
const _GROUNDING_WARMUP_MS = 20_000;
// Rev706: timestamp de la primera evaluación con riesgo — usado para exigir
// persistencia (RISK_STABILITY_MS) antes de disparar la alarma. Reset al
// nulo cuando el riesgo desaparece.
let _groundingRiskFirstSeenMs: number | null = null;
async function requestGroundingEvaluation(): Promise<void> {
  if (_groundingEvalRunning) { _groundingEvalPending = true; return; }
  _groundingEvalRunning = true;
  try {
    do {
      _groundingEvalPending = false;
      // Cada iteracion lee inputs frescos (no usa args viejos).
      if (!lastForecast || !Array.isArray(lastForecast.extremes)) return;
      const tz = stationTimezone({
        id: lastForecast.station?.id ?? "",
        name: lastForecast.station?.name ?? "",
        lat: lastForecast.station?.position?.latitude ?? 0,
        lon: lastForecast.station?.position?.longitude ?? 0,
      } as any) || "Europe/Madrid";
      try {
        await evaluateAndPublishGroundingRisk(new Date(), tz, lastForecast.extremes);
      } catch (e: any) {
        app.debug(`[IHM-GROUNDING] eval error: ${e?.message ?? e}. Marking pending for retry.`);
        _groundingEvalPending = true;
        // Pequeno backoff para evitar tight loop si la excepcion es persistente.
        await new Promise((r) => setTimeout(r, 250));
      }
    } while (_groundingEvalPending);
  } finally {
    _groundingEvalRunning = false;
  }
}

async function evaluateAndPublishGroundingRisk(now: Date, tz: string, extremes: any[]) {
  // BACKEND IS THE SINGLE SOURCE OF TRUTH.
  // v1.3.1: Only evaluate grounding when boat is STOPPED (SOG < 0.5kn = ~0.26m/s).
  // When moving, depth sensor readings are unreliable (especially near keel) and
  // grounding risk is not meaningful — the boat is transiting, not sitting.
  // Rev639 (bug report Carlos): warmup guard. En los primeros 20 s tras el
  // start del plugin no evaluamos — evita ticks con skDraft aún no publicado,
  // cachedDraft legacy inflado que se auto-repara tarde, o depth sensor sin
  // muestras. La alarma sonaba al arrancar con physicalRisk=false pero por
  // un tick transitorio con datos incompletos.
  if (_pluginStartedAtMs > 0 && (Date.now() - _pluginStartedAtMs) < _GROUNDING_WARMUP_MS) {
    app.debug(`[IHM-GROUNDING] skip eval — warmup (${Date.now() - _pluginStartedAtMs}ms < ${_GROUNDING_WARMUP_MS}ms)`);
    return;
  }
  try {
    let sogMs: number | null = null;
    try { const v = app.getSelfPath("navigation.speedOverGround"); sogMs = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {}
    const sogKn = sogMs != null ? sogMs * 1.94384 : null;
    // Rev475 paso 5 (C-21): SOG ausente NO significa "parado". Si no hay SOG
    // (sin GPS, sin sensor, fallo del bus), no podemos asumir nada.
    // - sogKn === null  → operationalMode "unknown" (sin información). NO asumir stopped.
    // - sogKn < 0.5     → "anchored" (stopped razonablemente).
    // - sogKn ≥ 0.5     → "moving".
    // Para grounding eval: si unknown → tratar igual que stopped pero log warning.
    // Cuando llegue la FSM (Rev477), pasará a estados propios.
    const operationalMode: "anchored" | "moving" | "unknown" =
      sogKn == null ? "unknown" : (sogKn < 0.5 ? "anchored" : "moving");
    const isStopped = operationalMode !== "moving"; // unknown se trata como stopped pero queda marcado

    const alarmaCfg = (await ihmCache.get("alarmaConfig")) as any;
    const caladoCfg = (await ihmCache.get("caladoConfig")) as any;
    const enabled = alarmaCfg?.enabled === true;

    const storedLang = (await ihmCache.get("lang")) as any;
    const lang: UiLang = (storedLang === "es" || storedLang === "en") ? storedLang : DEFAULT_LANG;

    const tr = (es: string, en: string) => (lang === "en" ? en : es);

    const toNum = (v: any): number | null => {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return (typeof n === "number" && isFinite(n)) ? n : null;
    };

    const readSkDraft = (): number | null => {
      const raw = app.getSelfPath("design.draft.value") || app.getSelfPath("design.draft");
      // Some installations expose:
      // - number
      // - { maximum: number|string }
      // - { value: number|string }
      if (typeof raw === "number" && isFinite(raw)) return raw;
      if (raw && typeof raw === "object") {
        const max = toNum((raw as any).maximum);
        if (max && max > 0) return max;
        const val = toNum((raw as any).value);
        if (val && val > 0) return val;
      }
      const n = toNum(raw);
      return (n && n > 0) ? n : null;
    };

    // Rev141: lectura con staleness check inline — esta función vive en
    // scope distinto al helper global _skVal/_readDepthValidated, así que
    // se inlinea para no depender de imports cross-scope. Cuando todos los
    // paths están stale (>10 s) devuelve null e isDepthReliable de abajo
    // publica "SIN SONDA" / branch correcto.
    // Rev473 BUG GRAVE FIX: antes la funcion devolvia el valor SK "como vino"
    // (belowKeel / belowSurface / belowTransducer), pero el cálculo de riesgo
    // posterior comparaba este valor con `effectiveDraft` (que está medido
    // desde la SUPERFICIE). Si la sonda publica belowKeel (lo más común),
    // 3.6 m de agua bajo la quilla se confundía con 3.6 m bajo la superficie
    // y disparaba alarma falso-positiva. Ahora convertimos siempre a
    // belowSurface sumando el draft (belowKeel) o el offset transductor→quilla
    // (belowTransducer). El refactor a belowKeel canónico queda pendiente:
    // requiere ajustar también todas las comparaciones de eff/safetyMargin.
    const readTransducerToKeelOffset = (): number => {
      for (const p of ["design.transducerToKeel", "environment.depth.transducerToKeel"]) {
        try {
          const raw: any = app.getSelfPath(p);
          const v = (raw && typeof raw === "object") ? raw.value : raw;
          if (typeof v === "number" && isFinite(v) && v >= 0) return v;
        } catch { /* ignore */ }
      }
      return 0;
    };
    const readDepthBelowTransducer = (): number | null => {
      const nowMs = Date.now();
      const TTL_MS = 5_000;
      const draftForConv = (typeof draft === "number" && draft > 0) ? draft : 0;
      const offsetT2K = readTransducerToKeelOffset();
      // Todas las fuentes se convierten a BELOW SURFACE (frame del eff).
      const sources: Array<{ path: string; conv: (v: number) => number }> = [
        { path: "environment.depth.belowSurface", conv: (v) => v },                              // ya belowSurface
        { path: "environment.depth.belowKeel", conv: (v) => v + draftForConv },                  // + calado
        { path: "environment.depth.belowTransducer", conv: (v) => v + draftForConv - offsetT2K }, // + calado − offset T→K (transductor está bajo la quilla offset positivo)
      ];
      for (const src of sources) {
        try {
          const raw: any = app.getSelfPath(src.path);
          let v: number | null = null;
          let ts = 0;
          if (raw && typeof raw === "object") {
            v = typeof raw.value === "number" ? raw.value : null;
            const t = raw.timestamp;
            if (typeof t === "string") { const x = Date.parse(t); if (!isNaN(x)) ts = x; }
            else if (t instanceof Date) ts = t.getTime();
            else if (typeof t === "number" && isFinite(t)) ts = t;
          } else if (typeof raw === "number") {
            v = raw;
          }
          if (v === null || v <= 0) continue;
          if (ts > 0 && nowMs - ts > TTL_MS) continue; // stale
          return src.conv(v);
        } catch { /* try next */ }
      }
      return null;
    };

    // --- Draft resolution (manual vs Signal K) ---
    const cachedDraft = toNum(caladoCfg?.draft);
    const skDraft = readSkDraft();

    // Rev638: hardcode 1.15 aquí (no usa ALARM_EXTRA_FACTOR) porque este check
    // detecta caches HEREDADOS de la versión previa donde el draft se guardaba
    // ya multiplicado por 1.15 (bug forensic). Con el nuevo factor 0 seguimos
    // necesitando detectar ese caso concreto para migrar el cache de usuarios
    // que actualizan desde <=2.5.1.
    const legacyInflated =
      (typeof cachedDraft === "number" && typeof skDraft === "number" && skDraft > 0)
        ? (Math.abs(cachedDraft - (skDraft * 1.15)) <= 0.03)
        : false;

    let draft: number | null = null;

    // NOTE: prefer Signal K draft whenever available (as requested).
    if (typeof skDraft === "number" && skDraft > 0) {
      draft = skDraft;
      if (legacyInflated) {
        // Forensic auto-repair (one-time) of cached legacy "+15%" draft.
        try {
          await ihmCache.set("caladoConfig", { ...(caladoCfg ?? {}), draft: skDraft, draftSource: "signalk" });
        } catch { /* ignore */ }
      }
    } else if (typeof cachedDraft === "number" && cachedDraft > 0) {
      draft = cachedDraft;
    }
    if (typeof draft === "number" && draft > 0) _cachedDraft = draft; // cache for predictive swing

    const safetyMargin =
      (typeof caladoCfg?.safetyMargin === "number" && isFinite(caladoCfg.safetyMargin))
        ? caladoCfg.safetyMargin
        : 0.5;

    const baseDraft = (typeof draft === "number") ? (draft + safetyMargin) : null;
    const eff = (typeof draft === "number") ? effectiveDraft(draft, safetyMargin) : null;

    // --- Expected minimum depth until next low tide ("bajamar esperada") ---
    let expectedMinDepth: number | null = null;
    let remainingDrop: number | null = null;
    let minutesToRisk: number | null = null;
    let nextLowHeight: number | null = null;
    let nextLowTimeIso: string | null = null;
    let tideNow: number | null = null;

    // Rev476 (C-05 + C-06 + C-14 + C-19 + C-20): usar el helper único
    // `_readDepthValidated` (via ref top-level por scope distinto) con offsets
    // correctos, conflict detection y source priority.
    const depthValidated = _readDepthValidatedRef ? _readDepthValidatedRef(draft ?? 0) : { vBS: null, vRaw: null, pathUsed: "none", reason: "none" as const };
    const depthNow = depthValidated.vBS;
    const depthQuality: { reliable: boolean; reason: string } =
      depthValidated.reason === "ok"
        ? { reliable: true, reason: "ok" }
        : { reliable: false, reason: depthValidated.reason };
    if (!isStopped || !depthQuality.reliable) {
      const reasonText = !isStopped ? tr("EN MOVIMIENTO", "UNDERWAY") :
        depthQuality.reason === "frozen" ? tr("SONDA CONGELADA", "SOUNDER FROZEN") :
        depthQuality.reason === "spike" ? tr("SONDA INESTABLE", "SOUNDER UNSTABLE") :
        depthQuality.reason === "null" ? tr("SIN SONDA", "NO SOUNDER") :
        depthQuality.reason === "zero" ? tr("SONDA ERROR", "SOUNDER ERROR") :
        depthQuality.reason === "absurd" ? tr("SONDA FUERA RANGO", "SOUNDER OUT OF RANGE") :
        depthQuality.reason === "stale" ? tr("SONDA SIN ACTUALIZACION", "DEPTH STALE") :
        depthQuality.reason === "missing-calibration" ? tr("SONDA SIN CALIBRACION", "DEPTH MISSING CALIBRATION") :
        depthQuality.reason === "conflict" ? tr("FUENTES SONDA INCOHERENTES", "DEPTH SOURCES CONFLICT") :
        tr("SIN SONDA", "NO SOUNDER");
      // Rev141: cuando la sonda no es fiable, hay que LIMPIAR las paths de
      // "Sonda mínima esperada" — antes solo se publicaba groundingStatus y
      // los valores numéricos / Resume quedaban con el último cálculo válido.
      // Publicamos un texto EXPLÍCITO (no empty/null, que SK puede ignorar)
      // así el visor refleja claramente la causa.
      const bkeelUnreliableText = tr(`Sonda no fiable (${reasonText})`, `Sounder unreliable (${reasonText})`);
      const vesselSafe: any[] = [
        { path: "environment.tide.vessel.groundingRisk", value: false },
        { path: "environment.tide.vessel.groundingStatus", value: reasonText },
        { path: "environment.tide.vessel.finalExpctDepthBKeel", value: 0 },
        { path: "environment.tide.finalExpctDepthBKeelResume", value: bkeelUnreliableText },
      ];
      if (!enabled) vesselSafe.push({ path: "environment.tide.vessel.groundingAlarm", value: tr("ALARMA OFF", "ALARM OFF") });
      else vesselSafe.push({ path: "environment.tide.vessel.groundingAlarm", value: isStopped ? tr("ALARMA ON", "ALARM ON") : tr("EN MOVIMIENTO", "UNDERWAY") });
      for (const v of vesselSafe) registerPublishedPath(v?.path);
      const d: Delta = { context: ("vessels." + app.selfId) as Context,
        updates: [{ timestamp: now.toISOString() as Timestamp, values: vesselSafe as any }] };
      app.handleMessage(plugin.id, d);
      // Rev475 paso 8 (C-02): SAFETY LATCH.
      // Antes (bug grave): si había alarma activa Y datos se vuelven no fiables,
      // se publicaba state:"normal" SILENCIANDO la alarma. Fallo del sensor =
      // silencio. Failure mode más peligroso del plugin.
      // Ahora: si había alarma O latch activo → RETENER. NO publicar normal.
      const wasInDanger = (lastGroundingNotifState === "alarm") || _safetyLatch.active;
      if (wasInDanger) {
        // Activar latch con reasonCode descriptivo
        const reasonCode = !isStopped ? "MOVEMENT_DETECTED" :
          (depthQuality.reason === "frozen" ? "DEPTH_FROZEN" :
          depthQuality.reason === "spike" ? "DEPTH_SPIKE" :
          depthQuality.reason === "null" ? "DEPTH_MISSING" :
          depthQuality.reason === "zero" ? "DEPTH_ZERO" :
          depthQuality.reason === "absurd" ? "DEPTH_ABSURD" :
          depthQuality.reason === "stale" ? "DEPTH_STALE" :
          depthQuality.reason === "missing-calibration" ? "MISSING_CALIBRATION" :
          depthQuality.reason === "conflict" ? "SOURCE_CONFLICT" :
          "DEPTH_UNRELIABLE");
        await _activateSafetyLatch(reasonCode);
        // Publicar alerta DEGRADADA (no normal). Mantiene el zumbador con
        // mensaje claro de por qué la alarma sigue.
        // Rev732: EN por defecto en el mensaje de notification para push
        // WilhelmSK y clientes internacionales.
        const latchMsg = tr(`⚠ RIESGO RETENIDO: ${reasonText}. La sonda falló con la alarma activa. Si era real, vuelve al fondeo.`,
                            `⚠ RISK LATCHED — ${reasonText}. Sensor degraded during active alarm. Return to anchor if it was real.`);
        const latchNotifDelta: Delta = { context: ("vessels." + app.selfId) as Context,
          updates: [{ timestamp: now.toISOString() as Timestamp, values: [{
            path: "notifications.signalk-mareas-ihm.grounding" as any,
            // Rev722: "push" añadido para que WilhelmSK dispare push nativo
            // iOS cuando el safety latch retiene la alarma de varada.
            value: { state: "alert", method: ["visual", "sound", "push"] as string[], message: latchMsg }
          }]}] };
        app.handleMessage(plugin.id, latchNotifDelta);
        lastGroundingNotifState = "alarm"; // mantener
        // Estado físico: NO sobrescribir con `false`. physicalRisk:null = "unknown".
        const _grLatched: any = {
          risk: false, // alarma config-based; el zumbador lo lleva el latch
          physicalRisk: null, // UNKNOWN, NO false
          depthNow, depthQuality: depthQuality.reason, enabled,
          operationalMode,
          safetyLatchActive: true,
          safetyLatchReason: _safetyLatch.reasonCode,
          safetyLatchActivatedAtIso: _safetyLatch.activatedAtIso,
          updated: now.toISOString(),
        };
        _currentGroundingRisk = _grLatched;
        await _persistSafely("groundingRisk", _grLatched, "latched");
        return;
      }
      // NO había peligro previo: comportamiento normal (publicar normal y reset).
      if (lastGroundingNotifState === "alarm") {
        const clearDelta: Delta = { context: ("vessels." + app.selfId) as Context,
          updates: [{ timestamp: now.toISOString() as Timestamp, values: [{
            path: "notifications.signalk-mareas-ihm.grounding" as any,
            value: { state: "normal", method: [] as string[], message: reasonText }
          }]}] };
        app.handleMessage(plugin.id, clearDelta);
        lastGroundingNotifState = "cleared";
      }
      const _gr1 = { risk: false, physicalRisk: false, depthNow, depthQuality: depthQuality.reason, enabled, operationalMode };
      _currentGroundingRisk = _gr1;
      await _persistSafely("groundingRisk", _gr1, "no-prior-danger");
      return;
    }
    if (depthNow != null && Array.isArray(extremes) && extremes.length >= 2) {
      const hNow = approximateTideHeightAt(extremes, now);
      if (typeof hNow === "number" && isFinite(hNow)) {
        tideNow = hNow;

        // Find next low
        const nextLow = extremes
          .map((e: any) => ({ ...e, _t: new Date(e.time).getTime() }))
          .filter((e: any) => (String(e.type ?? "").toLowerCase() === "low") && e._t > now.getTime())
          .sort((a: any, b: any) => a._t - b._t)[0];

        // NOTE: Tide extremes in this plugin use the field name `value` (not `height`).
        // Using `height` prevents next-low detection, which disables expectedMinDepth and all grounding logic.
        if (nextLow && typeof (nextLow as any).value !== "undefined") {
          nextLowHeight = toNum((nextLow as any).value);
          nextLowTimeIso = typeof (nextLow as any).time === "string" ? (nextLow as any).time : null;
        }

        if (nextLowHeight != null) {
          remainingDrop = Math.max(0, hNow - nextLowHeight);
          expectedMinDepth = depthNow - remainingDrop;

          // Estimate minutes until the depth crosses effective draft before the next low.
          if (eff != null) {
            const requiredDrop = depthNow - eff;
            if (requiredDrop <= 0) {
              minutesToRisk = 0;
            } else if (remainingDrop > 0 && nextLow && typeof nextLow._t === "number" && nextLow._t > now.getTime()) {
              const minutesUntilLow = Math.max(0, Math.round((nextLow._t - now.getTime()) / 60_000));
              const frac = Math.min(1, Math.max(0, requiredDrop / remainingDrop));
              minutesToRisk = Math.max(0, Math.round(frac * minutesUntilLow));
              // Rev904 (auditoría zona 1): la marea baja en coseno, no en
              // recta. Con la recta, si hace falta más de la mitad de la
              // bajada, la hora estimada sale TARDE (con 6 h hasta la bajamar
              // y el 75 % de la bajada, 4 h 30 en vez de 4 h): el aviso «X min
              // antes» llegaba con menos margen. Si hay riesgo antes de la
              // bajamar, se busca minuto a minuto en la misma curva.
              if (frac < 1) {
                const threshold = hNow - requiredDrop; // altura de marea a la que sonda == calado efectivo
                for (let m = 1; m <= minutesUntilLow; m++) {
                  const h = approximateTideHeightAt(extremes, new Date(now.getTime() + m * 60_000));
                  if (typeof h === "number" && Number.isFinite(h) && h <= threshold) { minutesToRisk = m; break; }
                }
              }
            }
          }
        }
      }
    }

    // Physical risk at expected minimum (next low).
    // Rev901 (auditoría D03): sin bajamar calculable (extremos vacíos o
    // caducados) antes se daba "sin riesgo" y se limpiaba una alarma activa
    // aunque la sonda ya marcase poco fondo. Ahora se juzga con la sonda
    // actual (riesgo ya presente = 0 min) y una alarma activa se mantiene.
    const tideUnknown = expectedMinDepth == null && depthNow != null;
    let physicalRisk = false;
    if (eff != null) {
      if (expectedMinDepth != null) physicalRisk = expectedMinDepth < eff;
      else if (depthNow != null && depthNow < eff) { physicalRisk = true; minutesToRisk = 0; }
    }

    // Alarm timing logic: the checkboxes control WHEN to alert, not IF physics exist.
    const alertOnArrival = alarmaCfg?.alertOnArrival !== false;
    const alertBeforeGrounding = alarmaCfg?.alertBeforeGrounding !== false;
    const cfgMinutesBefore = Number(alarmaCfg?.minutesBefore) || 60;

    // Snooze logic (notification only)
    const snoozeUntilMs = Number((await ihmCache.get("alarmSnoozeUntil")) as any) || 0;
    // Rev901: también el silencio del botón de alarmas (D11), y acotado a 2 h
    // contra saltos de reloj.
    const isSnoozed = _silenceActive(snoozeUntilMs, GROUNDING_SNOOZE_MAX_MIN) || (_groundingAlarmRef?.silenced() ?? false);

    // Sub-mode logic:
    //  - alertOnArrival: warn whenever physicalRisk is true (24h horizon = next low tide)
    //  - alertBeforeGrounding: warn only when minutesToRisk <= configured minutes
    //  - Both unchecked (edge case): fallback to alertOnArrival behavior so alarm isn't silent
    let alertCriteriaMet = false;
    if (physicalRisk) {
      if (alertOnArrival) alertCriteriaMet = true;
      if (alertBeforeGrounding && minutesToRisk != null && minutesToRisk <= cfgMinutesBefore) alertCriteriaMet = true;
      if (!alertOnArrival && !alertBeforeGrounding) alertCriteriaMet = true; // fallback
    }

    const alertRisk = Boolean(enabled && alertCriteriaMet);
    // Rev706 (feedback Carlos "alarma fantasma de varada por fallo de sonda"):
    // persistencia mínima antes de disparar. Un dato de sonda aislado que
    // pase todos los filtros (spike, frozen, absurd) puede aún ser malo —
    // exigimos que el riesgo se confirme durante RISK_STABILITY_MS antes de
    // notificar. Un spike de <15 s se ignora. Al desaparecer el riesgo, la
    // alarma se calma inmediatamente (no simetrizamos — la seguridad manda).
    const RISK_STABILITY_MS = 15_000;
    const nowMs = now.getTime();
    if (alertCriteriaMet && enabled) {
      if (_groundingRiskFirstSeenMs == null) _groundingRiskFirstSeenMs = nowMs;
    } else {
      _groundingRiskFirstSeenMs = null;
    }
    const riskStableEnough = _groundingRiskFirstSeenMs != null
      && (nowMs - _groundingRiskFirstSeenMs) >= RISK_STABILITY_MS;
    const notifyRisk = Boolean(enabled && alertCriteriaMet && !isSnoozed && riskStableEnough);

    // Build single, canonical message (backend only).
    // Rev639 (bug reportado Carlos: `message: "RIESGO DE VARADA"` con
    // physicalRisk=false, risk=false, notifyRisk=false → consumers externos
    // podían dispararse por leer el texto en vez del flag). El mensaje ahora
    // refleja el estado REAL: sólo dice "RIESGO DE VARADA" cuando existe
    // riesgo físico; si no, dice "SIN RIESGO" con la sonda esperada.
    // Rev732 (feedback @jeyrb "text was all in Spanish" en push
     // WilhelmSK): forzamos EN en el message de las notifications SK.
     // Estos mensajes viajan a WilhelmSK y otros clientes internacionales
     // como delta SK; el visor construye sus propios strings i18n desde
     // el state estructurado, no lee `message`.
    let message: string;
    if (physicalRisk) {
      const minsLine = (minutesToRisk != null)
        ? tr(`RIESGO DE VARADA en ${minutesToRisk} MINUTOS`, `GROUNDING RISK in ${minutesToRisk} MINUTES`)
        : tr(`RIESGO DE VARADA`, `GROUNDING RISK`);
      const depthLine = tr(`Sonda mínima prevista: ${expectedMinDepth != null ? expectedMinDepth.toFixed(2) : "?"} m`, `Expected minimum depth: ${expectedMinDepth != null ? expectedMinDepth.toFixed(2) : "?"} m`);
      message = `${minsLine}\n${depthLine}`;
    } else if (tideUnknown) {
      message = tr(`SIN DATOS DE MAREA\nSonda actual: ${depthNow!.toFixed(2)} m`, `NO TIDE DATA\nCurrent depth: ${depthNow!.toFixed(2)} m`);
    } else {
      const okLine = tr("SIN RIESGO", "NO RISK");
      const depthLine = tr(`Sonda mínima prevista: ${expectedMinDepth != null ? expectedMinDepth.toFixed(2) : "?"} m`, `Expected minimum depth: ${expectedMinDepth != null ? expectedMinDepth.toFixed(2) : "?"} m`);
      message = `${okLine}\n${depthLine}`;
    }

    // Persist grounding snapshot for the WebApp
    // Rev475 paso 8 (C-02): chequear si liberar latch.
    // freshAndSafe = datos completos + physicalRisk explicit false (no null).
    const freshAndSafe = (depthNow != null && expectedMinDepth != null && physicalRisk === false);
    await _maybeReleaseSafetyLatch(freshAndSafe);

    const groundingRisk: any = {
      risk: alertRisk,
      physicalRisk,
      enabled,
      timeUntil: minutesToRisk,
      expectedMinDepth,
      remainingDrop,
      depthNow,
      tideNow,
      nextLowHeight,
      nextLowTime: nextLowTimeIso,
      baseDraft,
      effectiveDraft: eff,
      safetyMargin,
      notifyRisk,
      snoozedUntil: snoozeUntilMs || null,
      tz,
      updated: now.toISOString(),
      message,
      operationalMode,  // Rev475 paso 5 (C-21): "anchored" | "moving" | "unknown"
      // Rev475 paso 8 (C-02): expose latch state al frontend (info).
      safetyLatchActive: _safetyLatch.active,
      safetyLatchReason: _safetyLatch.reasonCode,
      safetyLatchActivatedAtIso: _safetyLatch.activatedAtIso,
    };
    // Rev475 paso 7 (C-27): mirror en memoria PRIMERO, persistir DESPUÉS
    // best-effort. Si SD readonly, la sesión sigue evaluando correctamente.
    _currentGroundingRisk = groundingRisk;
    await _persistSafely("groundingRisk", groundingRisk, "grounding-eval");


    // Always publish vessel grounding/draft paths (even if alarm disabled) so the user can verify reactivity.
    // NOTE: Legacy grouped names were removed by design. We publish a single, consistent set of paths.
    const vesselValues: any[] = [];

    // v1.127: All vessel values rounded to 2 decimals for clean Data Browser display
    const r2 = (v: number) => Math.round(v * 100) / 100;
    if (draft != null) vesselValues.push({ path: "environment.tide.vessel.draftUsed", value: r2(draft) });
    vesselValues.push({ path: "environment.tide.vessel.draftSafetyMarginUsed", value: r2(safetyMargin) });
    if (baseDraft != null) vesselValues.push({ path: "environment.tide.vessel.draftBase", value: r2(baseDraft) });
    if (eff != null) vesselValues.push({ path: "environment.tide.vessel.draftEffective", value: r2(eff) });

    // Physical risk (boolean) for Data Browser / KIP / integrations.
    // v1.127: ALWAYS reflects physical reality, regardless of whether alarm is enabled.
    // This is what KIP/external instruments need. Alarm state is in groundingAlarm.
    vesselValues.push({ path: "environment.tide.vessel.groundingRisk", value: physicalRisk });

    // Rev489-491 (feedback Vicente): publicar SOLO valores BELOW KEEL en SK.
    // Vicente: "Elimina todos los datos que sean SURFACE, lo que nos interesa
    // es el dato Below keel o below transducer (que debera ser elegido en la
    // configuracion). Por ahora belowKeel."
    //
    // Paths publicados:
    //   environment.tide.expectedDropToLW       = bajada hasta proxima bajamar (m)
    //   environment.depth.belowKeelExpectedAtLW = sonda final esperada bajo
    //     quilla (m). Coherente con environment.depth.belowKeel actual.
    //   environment.tide.vessel.finalExpctDepthBKeel = MISMO valor que
    //     belowKeelExpectedAtLW. Compatibilidad con KIP/integraciones que ya
    //     usaban este path historico. CORREGIDO Rev491: antes publicaba el
    //     valor belowSurface por bug historico (el nombre era BKeel pero el
    //     valor era surface). Ahora corregido a belowKeel real.
    //
    // SK paths ELIMINADOS Rev491 (eran SURFACE, confusion garantizada):
    //   environment.depth.belowSurfaceExpectedAtLW
    if (remainingDrop != null) {
      vesselValues.push({ path: "environment.tide.expectedDropToLW", value: Math.round(remainingDrop * 100) / 100 });
    }
    if (expectedMinDepth != null && typeof draft === "number" && draft > 0) {
      /* CUIDADO: baseDraft incluye el safetyMargin. Para belowKeel real
         restamos SOLO el calado, no el baseDraft. */
      const belowKeelAtLW = Math.round((expectedMinDepth - draft) * 100) / 100;
      vesselValues.push({ path: "environment.depth.belowKeelExpectedAtLW", value: belowKeelAtLW });
      /* Path historico — ahora publica el MISMO valor (belowKeel real) para
         que finalmente haga honor a su nombre "BKeel". */
      vesselValues.push({ path: "environment.tide.vessel.finalExpctDepthBKeel", value: belowKeelAtLW });
    }

    // v1.127: NEW — Free water between effective draft and seabed at next low tide.
    // Positive = safe clearance. Negative = GROUNDING (keel below seabed).
    if (expectedMinDepth != null && eff != null) {
      const freeWater = Math.round((expectedMinDepth - eff) * 100) / 100;
      vesselValues.push({ path: "environment.tide.vessel.BKeelFreeWater", value: freeWater });
    }

    // Status: PHYSICAL TRUTH — always visible in Data Browser, reflects reality regardless of alarm.
    // v1.126: Reverted to physicalRisk. KIP/external instruments need the real situation.
    const status = physicalRisk
    ? tr("RIESGO DE VARADA", "GROUNDING RISK")
    : tideUnknown ? tr("SIN DATOS DE MAREA", "NO TIDE DATA")
    : tr("SIN RIESGO", "NO RISK");

    vesselValues.push({ path: "environment.tide.vessel.groundingStatus", value: status });

    // v1.126: NEW — Alarm state (independent of physics). For KIP/Data Browser.
    // ALARMA ON / ALARMA OFF / SNOOZE XX MIN
    let alarmStateText: string;
    if (!enabled) {
      alarmStateText = tr("ALARMA OFF", "ALARM OFF");
    } else if (isSnoozed) {
      const remainMins = Math.max(0, Math.round((snoozeUntilMs - now.getTime()) / 60_000));
      alarmStateText = tr(`SNOOZE ${remainMins} MIN`, `SNOOZE ${remainMins} MIN`);
    } else {
      alarmStateText = tr("ALARMA ON", "ALARM ON");
    }
    vesselValues.push({ path: "environment.tide.vessel.groundingAlarm", value: alarmStateText });

    // Track what we publish so the WebApp can build a dynamic list of paths.
    for (const v of vesselValues) registerPublishedPath(v?.path);

    if (vesselValues.length) {
      const draftDelta: Delta = {
        context: ("vessels." + app.selfId) as Context,
        updates: [{
          timestamp: now.toISOString() as Timestamp,
          values: vesselValues as any
        }]
      };
      app.handleMessage(plugin.id, draftDelta);
    }

    // v1.2.1: Notification state machine — emit on transitions, clear stale notifications
    // BUG FIX: After plugin restart, lastGroundingNotifState="cleared" but old alarm notification
    // may still be active in SK data model. By checking !== "normal" instead of === "alarm",
    // we emit ONE clear on startup to kill stale zombie notifications.
    const shouldNotify = notifyRisk;
    // Rev203 (B-01 root cause fix): respect global audio mute in addition to
    // the per-alarm soundMuted setting. Same rationale as the garreo/AIS
    // deltas — without this, KIP/OpenPlotter keep emitting sound on every
    // grounding re-emit even when the user muted globally.
    const soundMuted = alarmaCfg?.soundMuted === true || _currentAudioEnabled === false;
    const notifMethod = soundMuted ? ["visual", "push"] : ["visual", "sound", "push"];

    if (shouldNotify && lastGroundingNotifState !== "alarm") {
      // TRANSITION → alarm: emit ONCE
      const notifDelta: Delta = {
        context: ("vessels." + app.selfId) as Context,
        updates: [{
          timestamp: now.toISOString() as Timestamp,
          values: [{
            path: "notifications.signalk-mareas-ihm.grounding" as any,
            value: { state: "alarm", method: notifMethod, message }
          }]
        }]
      };
      app.handleMessage(plugin.id, notifDelta);
      lastGroundingNotifState = "alarm";
      // Rev901 (auditoría D10): la varada real no arrancaba el audio de la Pi,
      // solo la prueba. _piAlarmStart ya respeta el mute global.
      if (alarmaCfg?.soundMuted !== true) { try { _groundingAlarmRef?.start(); } catch { /* defensive */ } }
      // Rev897: el mensaje de arranque de Telegram promete garreo/AIS/varada,
      // pero la varada nunca se mandaba.
      try { _telegramAlarm("grounding", true, () => formatTelegramMessage("grounding", { detail: String(message ?? "") }, _currentLang)); } catch { /* non-critical */ }
    } else if (!shouldNotify && lastGroundingNotifState !== "normal"
               && !(tideUnknown && lastGroundingNotifState === "alarm" && enabled && !isSnoozed)) {
      // TRANSITION → clear: covers both "alarm"→"normal" AND "cleared"→"normal" (startup)
      // Rev901 (D03): sin datos de marea una alarma activa no se limpia.
      try { _groundingAlarmRef?.stop(); } catch { /* defensive */ }
      const clearDelta: Delta = {
        context: ("vessels." + app.selfId) as Context,
        updates: [{
          timestamp: now.toISOString() as Timestamp,
          values: [{
            path: "notifications.signalk-mareas-ihm.grounding" as any,
            value: { state: "normal", method: [] as string[], message: tr("Sin riesgo de varada", "No grounding risk") }
          }]
        }]
      };
      app.handleMessage(plugin.id, clearDelta);
      lastGroundingNotifState = "normal";
    }
    // If already "cleared" or "normal" and no risk → do nothing (no spam).
    if (shouldNotify && lastGroundingNotifState === "alarm") { // Rev901 (D08)
      try { _telegramAlarm("grounding", false, () => formatTelegramMessage("grounding", { detail: String(message ?? "") }, _currentLang)); } catch { /* non-critical */ }
    }
  } catch (e: any) {
    // Never break tide updates because of alarm errors — pero al menos lo logueamos.
    // Rev146 (audit fix): antes este catch era silente y un fallo de IO/SK
    // dejaba la alarma de varada sin evaluar invisiblemente.
    try { app.debug(`[IHM-GROUNDING] eval failed: ${e?.message ?? e}`); } catch {}
  }
}

async function updateTides(now = new Date()) {
      if (!lastForecast) return;

     const hNow = approximateTideHeightAt(lastForecast.extremes, now); 
     const in10m = new Date(now.getTime() + 10 *60 * 1000); 
     const h10 = approximateTideHeightAt(lastForecast.extremes, in10m);

// "Subiendo" si dentro de 10 min la altura es mayor; "Bajando" si es menor.
     const tendency =
       typeof hNow === "number" && typeof h10 === "number"
         ? h10 > hNow
          ? "Subiendo"
          : "Bajando"
         : null;


  // TZ ...
  const tz = stationTimezone({
    id: lastForecast.station?.id ?? "",
    name: lastForecast.station?.name ?? "",
    lat: lastForecast.station?.position?.latitude ?? 0,
    lon: lastForecast.station?.position?.longitude ?? 0,
  } as any) || "Europe/Madrid";
  const nowMs = now.getTime();

  const sortedExtremes = [...lastForecast.extremes]
    .filter((e) => !Number.isNaN(Date.parse(e.time)))
    .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));

  const pickLast = (typ: "High" | "Low") => {
    let last: any = undefined;
    for (const e of sortedExtremes) {
      if (e.type !== typ) continue;
      const t = Date.parse(e.time);
      if (t <= nowMs) last = e;
    }
    return last as (typeof sortedExtremes)[number] | undefined;
  };

  const pickNext = (typ: "High" | "Low") => {
    for (const e of sortedExtremes) {
      if (e.type !== typ) continue;
      const t = Date.parse(e.time);
      if (t > nowMs) return e as (typeof sortedExtremes)[number];
    }
    return undefined;
  };

  const lastHigh = pickLast("High");
  const lastLow = pickLast("Low");
  const nextHigh = pickNext("High");
  const nextLow = pickNext("Low");

  // Current tide height (meters, chart datum/LAT)
  const heightNow = hNow;

  // IMPORTANT: publish Local as ISO with explicit offset to avoid ambiguous parsing in browsers/JS engines.
  // IHM delivers UTC; extremes are stored as ISO UTC. We convert from UTC -> station TZ.
  const toLocal = (isoUtc?: string) =>
    isoUtc ? moment.utc(isoUtc).tz(tz).format("YYYY-MM-DDTHH:mm:ssZ") : undefined;

      
      // Rev475 paso 3 (C-13): single-flight. Antes await directo desde 2 sitios
      // distintos podia producir resultados pisados. Wrapper garantiza orden.
      try { await requestGroundingEvaluation(); } catch { /* non-critical */ }

// Rev682 (feedback Carlos "dice sin datos en cabecera debajo de Vigo"): si
// la fuente activa es NEAPS, sktides o Open-Meteo prefijamos el nombre para
// que TidesView y el widget del bottom bar dejen claro DE DÓNDE vienen los
// datos. Sin esto el header pintaba p.ej. "Vigo" para NEAPS también (por su
// estación TICON-4 más cercana) y era indistinguible del IHM oficial.
const _stFcId = String(lastForecast.station.id ?? "");
const _stFcName = cleanStationName(lastForecast.station.name);
const stationNameForDelta =
    _stFcId.startsWith("neaps/")   ? `📡 NEAPS · ${_stFcName}`
  : _stFcId.startsWith("sktides/") ? `🔗 sktides · ${_stFcName}`
  : _stFcId === "openmeteo-global" ? `🌐 Open-Meteo global`
  : _stFcId === "mediterraneo"     ? `〰 Mediterráneo (sintético)`
  : _stFcId === "sin-marea"        ? `— Sin marea (sintético)`
  : _stFcName;
const values: any[] = [
        { path: "environment.tide.stationName" as Path, value: stationNameForDelta },
        { path: "environment.tide.stationId" as Path, value: String(lastForecast.station.id) },
        { path: "environment.tide.pluginVersion" as Path, value: PLUGIN_VERSION },
        { path: "environment.tide.pluginIteration" as Path, value: PLUGIN_ITERATION },
      ];

      // UI language (affects ONLY human-readable string values, not paths).
      // Default ES; EN when WebApp selects English (persisted in /api/settings).
      const storedLang = (await ihmCache.get("lang")) as any;
      const uiLang: UiLang = storedLang === "en" ? "en" : "es";
      const trUi = (es: string, en: string) => (uiLang === "en" ? en : es);
      const tendEn = (t?: string) =>
        t === "Subiendo" ? "Rising" : t === "Bajando" ? "Falling" : t === "Parada" ? "Slack" : t;
      const strengthEn = (s?: string) =>
        s === "Intensa" ? "Strong" : s === "Media" ? "Moderate" : s === "Suave" ? "Gentle" : s;
      const dirEn = (d?: string) =>
        d === "Entrante" ? "Flood" : d === "Saliente" ? "Ebb" : d === "Parada" ? "Slack" : d;

      if (typeof heightNow === "number") {
        values.push({ path: "environment.tide.heightNow" as Path, value: Math.round(heightNow * 100) / 100 });
      }
      if (tendency) {
        /* Rev776 (feedback Pablo "has cambiado los nombres de los paths?
           Tendency"): environment.tide.tendency ahora emite el ENUM
           CANÓNICO estable ("rising"/"falling"/"slack") en minúsculas,
           independiente del idioma de UI. Los consumidores externos
           (KIP, autostate, WilhelmSK, dashboards) obtienen un valor
           inmutable. El string humano localizado va en el path nuevo
           environment.tide.tendencyLocalized (que sí sigue la UI).
           Breaking para quien consumía el string localizado en el path
           principal — documentado en CHANGELOG 2.10.3. */
        const tendencyCode = tendency === "Subiendo" ? "rising"
                          : tendency === "Bajando"  ? "falling"
                          : tendency === "Parada"   ? "slack" : "unknown";
        values.push({ path: "environment.tide.tendency" as Path, value: tendencyCode });
        values.push({ path: "environment.tide.tendencyLocalized" as Path, value: trUi(tendency, tendEn(tendency) as any) });
      }

// NUEVAS SENTENCIAS

// Calcular % evolución (0% = acaba de empezar tendencia, 100% = por terminar)
const nextExtreme = tendency === "Subiendo" ? nextHigh : nextLow;
const prevExtreme = tendency === "Subiendo" ? lastLow : lastHigh;
let percentage = 0;
if (prevExtreme && nextExtreme && typeof heightNow === "number") {
  const range = Math.abs(nextExtreme.value - prevExtreme.value);
  if (range > 0) {
    const progress = Math.abs(heightNow - prevExtreme.value);
    percentage = Math.round(Math.min(100, Math.max(0, (progress / range) * 100)));
  }
}
values.push({ path: "environment.tide.percentage" as Path, value: percentage });

// environment.tide.tendencypercentage
const tendencyPct = tendency ? `${trUi(tendency, tendEn(tendency) as any)} ${percentage}%` : null;
if (tendencyPct) values.push({ path: "environment.tide.tendencypercentage" as Path, value: tendencyPct });

// environment.tide.resume
if (tendency && nextExtreme) {
  const h = nextExtreme.value.toFixed(2).replace(".", ",");
  const at = toLocal(nextExtreme.time)?.slice(11, 16) ?? "";
  const resumeText = uiLang === "en"
    ? `${tendEn(tendency)} until ${h} m at ${at}`
    : `${tendency} hasta ${h} m a las ${at}`;
  values.push({ path: "environment.tide.resume" as Path, value: resumeText });
}

// environment.tide.finalExpctDepthBKeelResume
// v1.3.0: Uses nextLow time (never pleamar). Value = expected depth under keel at next low tide.
{
  let bkeelVal: number | null = null;
  try { const v = app.getSelfPath("environment.tide.vessel.finalExpctDepthBKeel"); bkeelVal = typeof v === "object" ? (v as any).value : typeof v === "number" ? v : null; } catch {}
  if (bkeelVal != null && nextLow) {
    const h = bkeelVal.toFixed(2).replace(".", ",");
    const at = toLocal(nextLow.time)?.slice(11, 16) ?? "";
    const bkeelText = uiLang === "en"
      ? `Min. depth ${h} m at ${at}`
      : `Prof. mínima ${h} m a las ${at}`;
    values.push({ path: "environment.tide.finalExpctDepthBKeelResume" as Path, value: bkeelText });
  }
}
// v1.126 FIX: The old delta10min thresholds (>0.15, >0.08) were calibrated for North Sea tides (4-5m).
// Spanish Atlantic tides (1.5-3m range) almost never reached "Media", always stuck in "Suave".
// NEW: Use sine-model from percentage position in tidal cycle.
//   At mid-tide (50%): sin(π/2) = 1.0 → maximum flow → "Intensa"
//   At 76%: sin(0.76π) = 0.67 → substantial → "Intensa" 
//   Near extremes (0%, 100%): sin→0 → slack water → "Suave"
const delta10min = typeof h10 === "number" && typeof hNow === "number" ? Math.abs(h10 - hNow) : 0;
const sineFlowIntensity = (percentage > 0 && percentage < 100)
  ? Math.abs(Math.sin(Math.PI * percentage / 100))
  : 0;
// Use sine model when percentage is valid (prevExtreme + nextExtreme exist), else fallback to delta10min
const flowStrength = (sineFlowIntensity > 0)
  ? (sineFlowIntensity > 0.6 ? "Intensa" : sineFlowIntensity > 0.25 ? "Media" : "Suave")
  : (delta10min > 0.04 ? "Intensa" : delta10min > 0.02 ? "Media" : "Suave");
/* Rev776: enum canónico + localized (mismo patrón que tendency).
   flow.strength: "gentle" | "moderate" | "strong"
   flow.direction: "flood" | "ebb" | "slack" */
const flowStrengthCode = flowStrength === "Intensa" ? "strong"
                       : flowStrength === "Media"   ? "moderate"
                       : flowStrength === "Suave"   ? "gentle" : "unknown";
values.push({ path: "environment.tide.flow.strength" as Path, value: flowStrengthCode });
values.push({ path: "environment.tide.flow.strengthLocalized" as Path, value: trUi(flowStrength, strengthEn(flowStrength) as any) });

// environment.tide.flow.direction
const flowDirection = tendency === "Subiendo" ? "Entrante" : tendency === "Bajando" ? "Saliente" : "Parada";
const flowDirectionCode = flowDirection === "Entrante" ? "flood"
                        : flowDirection === "Saliente" ? "ebb"
                        : flowDirection === "Parada"   ? "slack" : "unknown";
values.push({ path: "environment.tide.flow.direction" as Path, value: flowDirectionCode });
values.push({ path: "environment.tide.flow.directionLocalized" as Path, value: trUi(flowDirection, dirEn(flowDirection) as any) });

// Intensidad aproximada de corriente por marea (derivada |dh/dt| del modelo cosenoidal)
// - intensity: 0..1 normalizada (P95 anual de máximos de tramo)
// - ratio: 25..125 (convención "marea muerta".."marea viva")
// Nota: no requiere HAT/LAT; usa solo extremos (pleamar/bajamar) cacheados.
let flowRatioFallback: number | null = null;
try {
  const sid = String(lastForecast.station?.id ?? "");
  const dir = ihmCache.path;
  const nowMs2 = now.getTime();

  // 1) Encontrar el tramo actual [e0,e1] que contiene "now" (por tiempo, sin suponer tipo)
  let e0: any = undefined;
  let e1: any = undefined;
  for (let i = 0; i < sortedExtremes.length - 1; i++) {
    const t0 = Date.parse(sortedExtremes[i].time);
    const t1 = Date.parse(sortedExtremes[i + 1].time);
    if (!Number.isFinite(t0) || !Number.isFinite(t1)) continue;
    if (t0 <= nowMs2 && nowMs2 < t1) {
      e0 = sortedExtremes[i];
      e1 = sortedExtremes[i + 1];
      break;
    }
  }

  // 2) Cargar extremos de ~1 año desde disco (si existen) para referencia de normalización
  const allExtremes: any[] = [];
  const cutoffMs = nowMs2 - 366 * 24 * 3600 * 1000;
  if (sid && fs.existsSync(dir)) {
    const re = new RegExp(`^(month_v2_${sid}_\\d{4}-\\d{2}\\.json|month_${sid}_\\d{4}-\\d{2}\\.json)$`);
    const files = fs.readdirSync(dir).filter((f) => re.test(f));
    for (const f of files) {
      try {
        const p = path.join(dir, f);
        const raw = fs.readFileSync(p, "utf-8");
        const json: any = JSON.parse(raw);
        const ex = Array.isArray(json?.extremes) ? json.extremes : [];
        for (const x of ex) {
          const tt = Date.parse(String(x.time));
          const vv = Number(x.value);
          const typ = x.type;
          if (!Number.isFinite(tt) || !Number.isFinite(vv)) continue;
          if (tt < cutoffMs) continue;
          allExtremes.push({ time: new Date(tt).toISOString(), value: vv, type: typ });
        }
      } catch {
        // ignore individual file
      }
    }
  }

  // Fallback: si no hay histórico suficiente, usar lo que ya tenemos en memoria
  const refExtremes = allExtremes.length >= 20 ? allExtremes : sortedExtremes;
  const refSorted = [...refExtremes]
    .filter((x: any) => x && Number.isFinite(Date.parse(x.time)) && Number.isFinite(Number(x.value)))
    .sort((a: any, b: any) => Date.parse(a.time) - Date.parse(b.time));

  // 3) Construir distribución de máximos por tramo (el máximo de |dh/dt| ocurre en x=0.5)
  const segMax: number[] = [];
  for (let i = 0; i < refSorted.length - 1; i++) {
    const t0 = Date.parse(refSorted[i].time);
    const t1 = Date.parse(refSorted[i + 1].time);
    const dtSec = (t1 - t0) / 1000;
    if (!Number.isFinite(dtSec) || dtSec <= 0) continue;
    // descartar tramos absurdos (ruido/duplicados)
    if (dtSec < 60 * 60 || dtSec > 24 * 60 * 60) continue;
    const dh = Math.abs(Number(refSorted[i + 1].value) - Number(refSorted[i].value));
    if (!Number.isFinite(dh) || dh <= 0) continue;
    const imax = (dh * Math.PI) / (2 * dtSec);
    if (Number.isFinite(imax) && imax > 0) segMax.push(imax);
  }

  // percentil 95 robusto
  let iRef: number | null = null;
  if (segMax.length >= 10) {
    segMax.sort((a, b) => a - b);
    const idx = Math.max(0, Math.min(segMax.length - 1, Math.floor(0.95 * (segMax.length - 1))));
    iRef = segMax[idx];
  }

  // 4) Intensidad ahora en el tramo actual
  if (e0 && e1 && iRef && iRef > 0) {
    const t0 = Date.parse(e0.time);
    const t1 = Date.parse(e1.time);
    const dtSec = (t1 - t0) / 1000;
    if (Number.isFinite(t0) && Number.isFinite(t1) && dtSec > 0) {
      const dh = Math.abs(Number(e1.value) - Number(e0.value));
      const x = Math.max(0, Math.min(1, (nowMs2 - t0) / (t1 - t0)));
      const iNow = (dh * Math.PI) / (2 * dtSec) * Math.abs(Math.sin(Math.PI * x));
      const u = Math.max(0, Math.min(1, iNow / iRef));
      const intensity = Math.round(u * 100) / 100; // 0..1
      const ratio = Math.round(25 + 100 * u); // 25..125
      const ratioClamped = Math.max(25, Math.min(125, ratio));
      flowRatioFallback = ratioClamped;
      values.push({ path: "environment.tide.flow.intensity" as Path, value: intensity });
      values.push({ path: "environment.tide.flow.ratio" as Path, value: ratioClamped });
    }
  }
} catch (e: any) {
  // Rev146 (audit fix): catch antes silente; al menos logueamos.
  try { app.debug(`[IHM-FLOW] ratio fallback computation failed: ${e?.message ?? e}`); } catch {}
}

// Coeficiente/índice de marea (PRO‑B):
// Usamos el rango del ciclo actual (IHM) normalizado contra el rango histórico
// local (HAT−LAT, 19 años sobre CH).
//
// Definimos UNA sola variable interna:
//   ratio = clamp( R_now / (HAT−LAT), 0..1 )
//
// A partir de ella derivamos:
//   - coefIndex (25..125):  idx = 25 + ratio*100
//   - amplitudeCoefficient (compat): amp = 2*ratio  (equivale a R / ((HAT-LAT)/2))
//
// Y el modifier táctico depende de amplitudeCoefficient (como en versiones previas):
//   + si amp > 1.2   (equivale a idx > 85)
//   - si amp < 0.8   (equivale a idx < 65)
//   = en el resto
//
// Publicamos:
//   - environment.tide.coef (coeficiente de marea "humano", 0..120 aprox)
//   - environment.tide.amplitudeCoefficient (float) -> driver interno / compat
const stationRefs = loadStationRef();
const stId = String(lastForecast.station?.id ?? "");
const stName = String(lastForecast.station?.name ?? "");

function normStationName(s: string): string {
  return (s || "")
    .trim()
    .toLowerCase()
    // remove parenthetical qualifiers e.g. "(Ría de Pontevedra)"
    .replace(/\([^)]*\)/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[.,;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// 1) lookup por id
let stRef: any = (stationRefs as any)[stId];
// 2) fallback por nombre (evita mismatches de IDs entre listas IHM y stationRef)
if (!stRef && stName) {
  const target = normStationName(stName);
  for (const k of Object.keys(stationRefs ?? {})) {
    const r: any = (stationRefs as any)[k];
    const rn = normStationName(String(r?.name ?? ""));
    if (rn === target || target.startsWith(rn) || rn.startsWith(target)) {
      stRef = r;
      break;
    }
  }
}

// ratioNow eliminado: la ratio se usa inline para derivar coefIndex y amplitudeCoefficient
let coefIndex: number | null = null;
let amplitudeCoefficient: number | null = null;
{
  // R del ciclo actual ...
  let R: number | null = null;
  if (tendency === "Subiendo" && nextHigh && lastLow) R = Math.abs(nextHigh.value - lastLow.value);
  else if (tendency === "Bajando" && lastHigh && nextLow) R = Math.abs(lastHigh.value - nextLow.value);
  else {
    const nearHigh = nextHigh ?? lastHigh;
    const nearLow = nextLow ?? lastLow;
    if (nearHigh && nearLow) R = Math.abs(nearHigh.value - nearLow.value);
  }

  const hatVal = Number(stRef?.hat);
  const latVal = Number(stRef?.lat);
  const maxRange = (Number.isFinite(hatVal) && Number.isFinite(latVal) && hatVal > latVal)
    ? (hatVal - latVal)
    : 0;

  if (typeof R === "number" && Number.isFinite(R) && R > 0 && maxRange > 0) {
    // ratio 0..1 (clamp)
    const ratio = Math.max(0, Math.min(1, R / maxRange));
    // índice humano 25..125
    const idx = Math.round(25 + ratio * 100);
    coefIndex = Math.max(25, Math.min(125, idx));

    // compat: amp = 2*ratio  (equivale a R / ((HAT-LAT)/2))
    amplitudeCoefficient = Math.round((2 * ratio) * 100) / 100;

  }
  // fallback: si no hay stationRef (HAT/LAT), usar ratio local 25..125 basado en |dh/dt|
  else if (flowRatioFallback !== null) {
    coefIndex = flowRatioFallback;
    amplitudeCoefficient = Math.round((coefIndex / 75) * 100) / 100;
  }
}
if (amplitudeCoefficient !== null) {
  values.push({ path: "environment.tide.amplitudeCoefficient" as Path, value: amplitudeCoefficient });
}

// environment.tide.flow.strengthModifier: +, =, - según coeficiente local (25..125)
let strengthModifier = "=";
if (coefIndex !== null) {
  if (coefIndex > 75) strengthModifier = "+";
  else if (coefIndex < 75) strengthModifier = "-";
}
// Corrector de intensidad (solo el sufijo: +, =, -)
values.push({ path: "environment.tide.flow.strengthModifier" as Path, value: strengthModifier });

// TÁCTICA RÍAS BAIXAS - basada en dirección de navegación y zona de estación
let tacticRbaixas = "Viento"; // Por defecto
let tacticAdviceRbaixas = "";
const posValue = app.getSelfPath("navigation.position.value");
const inRiasBaixas = isPositionValue(posValue) ? pointInPolygon({ lat: posValue.latitude, lon: posValue.longitude }, RIAS_BAIXAS_POLYGON) : false;

// También comprobar si la estación seleccionada está en zona Rías Baixas
const stPos = lastForecast.station?.position;
const stLat = Number(stPos?.latitude);
const stLon = Number(stPos?.longitude);
const stationInRias = (Number.isFinite(stLat) && Number.isFinite(stLon))
  ? pointInPolygon({ lat: stLat, lon: stLon }, RIAS_BAIXAS_POLYGON)
  : false;
// Regla de negocio: si hay estación manual seleccionada fuera de Rías Baixas,
// se desactiva "Navegación en Rías Baixas" aunque el GPS esté dentro.
let activeInRias = inRiasBaixas || stationInRias;
try {
  const manualOverride = Boolean(await ihmCache.get("manualOverride"));
  const manualStationId = String((await ihmCache.get("manualStationId")) ?? "").trim();
  if (manualOverride && manualStationId) {
    activeInRias = stationInRias;
  }
} catch {
  // ignore
}

if (activeInRias && (posValue || stationInRias)) {
  // v1.127: Detect if boat is moving. SOG < 0.5 kn ≈ 0.26 m/s → at anchor.
  const sog = app.getSelfPath("navigation.speedOverGround.value");
  const sogKn = typeof sog === "number" ? sog * 1.94384 : 0; // m/s → knots
  const isNavigating = sogKn > 0.5;

  // Obtener COG para dirección de navegación
  const cog = app.getSelfPath("navigation.courseOverGroundTrue.value");
  const bearing = typeof cog === "number" ? cog * 180 / Math.PI : null; // Convertir rad a grados
  
  if (isNavigating && bearing !== null) {
    const headingWest = isHeadingWest(bearing);
    // Saliendo de ría (oeste): centro en bajante, lateral en subiendo
    // Entrando en ría (este): centro en subiendo, lateral en bajante
    if (headingWest) {
      tacticRbaixas = tendency === "Bajando" ? "Centro" : "Lateral";
    } else {
      tacticRbaixas = tendency === "Subiendo" ? "Centro" : "Lateral";
    }
    // v1.127: Only override to "Viento" at TRUE slack water (very narrow window)
    if (percentage > 95 || percentage < 5) {
      tacticRbaixas = "Viento";
    }
  } else {
    // At anchor or no COG → show tide-based info, not navigation tactic
    tacticRbaixas = "Fondeado";
  }

  const tacticEn = tacticRbaixas === "Centro" ? "Mid-channel" : tacticRbaixas === "Lateral" ? "Side" : tacticRbaixas === "Viento" ? "Wind" : tacticRbaixas === "Fondeado" ? "Anchored" : tacticRbaixas;
  const tacticOut = trUi(tacticRbaixas, tacticEn);
  tacticAdviceRbaixas = `${tendencyPct ?? ""} | ${trUi("Corriente", "Flow")}: ${trUi(flowDirection, dirEn(flowDirection) as any)} ${trUi(flowStrength, strengthEn(flowStrength) as any)} ${strengthModifier} | ${trUi("Táctica", "Tactics")}: ${tacticOut}`;
  values.push({ path: "environment.tide.tacticRbaixas" as Path, value: tacticOut });
  values.push({ path: "environment.tide.tacticadviceRbaixas" as Path, value: tacticAdviceRbaixas });
} else {
  // Fuera de Rías Baixas: publicar mensaje explícito (evita silencios/valores stale en dashboards)
  const msg = trUi("Función solo disponible en las Rías Baixas", "Feature available only in Rías Baixas");
  values.push({ path: "environment.tide.tacticRbaixas" as Path, value: msg });
  values.push({ path: "environment.tide.tacticadviceRbaixas" as Path, value: msg });
}

// Sentencia Navegacion en Rías Baixas (confirma consejo táctico activo)
values.push({
  path: "environment.tide.navegacionRiasbaixas" as Path,
  value: activeInRias
    ? trUi("Navegación en Rías Baixas", "Rías Baixas navigation")
    : trUi("Navegación fuera de Rías Baixas", "Navigation outside Rías Baixas"),
});

// environment.time.season (horario oficial: Invierno/Verano) derivado de la TZ activa
const season = seasonForTz(tz, now);
const seasonOut = trUi(season, season === "Verano" ? "Summer" : "Winter");
values.push({ path: "environment.time.season" as Path, value: seasonOut });

// environment.time.utcOffsetHours (formato: "0", "+1", "+2") derivado de TZ
const utcOffset = utcOffsetHoursForTz(tz, now);
const utcOffsetStr = utcOffset === 0 ? "0" : (utcOffset > 0 ? `+${utcOffset}` : `${utcOffset}`);
values.push({ path: "environment.time.utcOffsetHours" as Path, value: utcOffsetStr });

// Draft (calado) - leer de SignalK
// Rev895 (B-A2): design.draft es {maximum}; sin desenvolver no se publicaba nunca.
const skDraftRaw: any = app.getSelfPath("design.draft.value") || app.getSelfPath("design.draft");
const skDraft = skDraftRaw && typeof skDraftRaw === "object" ? (skDraftRaw.maximum ?? skDraftRaw.value?.maximum) : skDraftRaw;
if (typeof skDraft === "number" && skDraft > 0) {
  values.push({ path: "environment.tide.vessel.draft" as Path, value: skDraft });
}

// Heights con tiempo LOCAL (sin UTC) - v1.127: all rounded to 2 decimals
const h2 = (v: number) => Math.round(v * 100) / 100;
if (lastHigh) {
  values.push(
    { path: "environment.tide.heightLastHigh" as Path, value: h2(lastHigh.value) },
    { path: "environment.tide.timeLastHigh" as Path, value: toLocal(lastHigh.time) },
  );
}
if (lastLow) {
  values.push(
    { path: "environment.tide.heightLastLow" as Path, value: h2(lastLow.value) },
    { path: "environment.tide.timeLastLow" as Path, value: toLocal(lastLow.time) },
  );
}
if (nextHigh) {
  values.push(
    { path: "environment.tide.heightNextHigh" as Path, value: h2(nextHigh.value) },
    { path: "environment.tide.timeNextHigh" as Path, value: toLocal(nextHigh.time) },
  );
}
if (nextLow) {
  values.push(
    { path: "environment.tide.heightNextLow" as Path, value: h2(nextLow.value) },
    { path: "environment.tide.timeNextLow" as Path, value: toLocal(nextLow.time) },
  );
}

// Coeficiente de marea. Con IHM España usamos la tabla oficial (0..120).
// Fuera de España (NEAPS, Open-Meteo, sktides, sintéticas) la tabla IHM no
// aplica — usamos `coefIndex` (25..125) calculado del rango del ciclo
// actual vs rango histórico local. Así el widget muestra un valor
// coherente para cualquier fuente en vez de "–".
const _stationSid = String(lastForecast.station?.id ?? "");
const _isIhmStation = /^\d+$/.test(_stationSid); // IHM son numéricos, virtuales llevan prefijo o texto
const coefFromIhmTable = _isIhmStation ? ihmCoefNow(now, tz) : null;
if (coefFromIhmTable != null) {
  values.push({ path: "environment.tide.coef" as Path, value: coefFromIhmTable });
} else if (coefIndex != null && Number.isFinite(coefIndex)) {
  // Rev698 (feedback Carlos "NEAPS no calcula el coeficiente de marea"):
  // fallback para fuentes no-IHM. coefIndex viene del ratio local
  // (R_ciclo/R_histórico normalizado) 25..125.
  values.push({ path: "environment.tide.coef" as Path, value: coefIndex });
} else if (_isIhmStation) {
  console.error(`[IHM-COEF] ihmCoefNow returned null for IHM station at ${now.toISOString()}`);
}

// Track what we publish so the WebApp can build a dynamic list of paths.
for (const v of values) registerPublishedPath((v as any)?.path);

const delta: Delta = {
  context: ("vessels." + app.selfId) as Context,
  updates: [
    {
      timestamp: now.toISOString() as Timestamp,
      // Rev703: el filtro ya se aplica globalmente en el wrapper de
      // handleMessage (ver plugin.start). Aquí publicamos values completo.
      values: values as any,
    },
  ],
};
app.handleMessage(plugin.id, delta);

// Publicar metadata para unidades
try {
  // v1.127: Auto-populate metadata from PATH_DESCRIPTIONS for ALL published paths.
  // This ensures Signal K Data Browser shows descriptions for every path the plugin publishes.
  const desc = pickDescriptions("es");
  const metaUpdates: { path: string; value: Record<string, string> }[] = [];
  const unitMap: Record<string, string> = {
    "height": "m", "draft": "m", "depth": "m", "BKeel": "m",
    "percentage": "%", "coef": "", "flow": "", "tactic": "",
  };
  for (const p of PUBLISHED_PATHS) {
    const d = desc[p] ?? "";
    const u = Object.entries(unitMap).find(([k]) => p.toLowerCase().includes(k.toLowerCase()))?.[1] ?? "";
    metaUpdates.push({ path: p, value: { units: u, description: d } });
  }
  const metaDelta: Delta = {
    context: ("vessels." + app.selfId) as Context,
    updates: [{ timestamp: now.toISOString() as Timestamp, meta: metaUpdates as any }],
  };
  app.handleMessage(plugin.id, metaDelta);
} catch { /* ignore meta errors */ }

    // v1.2.0: Anchoring auto-publish (staleness warn removed in v1.3.1 — visor de
    // fondeo / Anchor Watch supersedes the calc-expired notification, which had no
    // clear path and lived as a zombie warn forever in SK).
    if (lastAnchorCalc && anchorAutoPublish && Number.isFinite(lastAnchorCalc.chainL) && !lastAnchorCalc.partial) {
      const nowMs = now.getTime();
      if (nowMs <= lastAnchorCalc.validUntilMs) {
        publishAnchoringDeltas(lastAnchorCalc);
      }
    }
    }

    // Deploy 3a v3 (2026-05-08): one-time clear of ALL our notification paths
    // on plugin start. Defensive against zombies — if a prior plugin run died
    // mid-alarm, the SK data model may still hold state:warn/alarm. Other
    // plugins (hoekens-anchor-alarm, signalk-simple-notifications, KIP, OP
    // Notifications) may keep BEEPING based on those zombies even after the
    // condition has gone. Clearing on start guarantees a clean slate.
    //
    // After a few releases all callers should have proper transition logic
    // and this becomes redundant — but cheap, so leave in.
    try {
      const ts = new Date().toISOString() as Timestamp;
      const clearPaths = [
        "notifications.signalk-mareas-ihm.anchorDrag",       // garreo
        "notifications.signalk-mareas-ihm.aisAnchorAlarm",   // AIS borneo
        "notifications.signalk-mareas-ihm.grounding",        // varada/sonda
        "notifications.signalk-mareas-ihm.anchoringCalc",    // legacy
        "notifications.signalk-mareas-ihm.weatherAdvisory",  // Rev58 meteo
        "notifications.signalk-mareas-ihm.shelterAdvisory",  // Rev60 abrigo
      ];
      const clearValues = clearPaths.map(p => ({
        path: p as any,
        value: { state: "normal", method: [] as string[], message: _nt("Plugin reiniciado", "Plugin restarted") }
      }));
      const clearDelta: Delta = {
        context: ("vessels." + app.selfId) as Context,
        updates: [{ timestamp: ts, values: clearValues as any }],
      };
      app.handleMessage(plugin.id, clearDelta);
      app.debug(`[IHM-STARTUP] Cleared ${clearPaths.length} notification paths to kill zombies`);
      // Rev911: si el plugin se reinicia sin reiniciar Signal K, las rutas
      // propias de antes (ahora solo se usa la estándar) pueden seguir en el
      // árbol con una alarma vieja. Se ponen en normal, en crudo (el wrapper
      // las llevaría a la estándar), y solo si existen.
      const legacy = ["anchorDrag", "aisAnchorAlarm", "grounding", "gpsLost"]
        .map(k => `notifications.signalk-mareas-ihm.${k}`)
        .filter(p => { try { const n = (app as any).getSelfPath?.(p); return !!n && (n.value?.state ?? n.state) !== "normal"; } catch { return false; } });
      const rawHandle = (app as any)._ihmOrigHandleMessage;
      if (legacy.length && typeof rawHandle === "function") {
        rawHandle(plugin.id, { context: ("vessels." + app.selfId), updates: [{ timestamp: ts,
          values: legacy.map(p => ({ path: p, value: { state: "normal", method: [], message: "Moved to the standard Signal K path" } })) }] });
      }
    } catch { /* never break startup */ }

    /* Rev878: declare meta.timeout en paths self que publicamos
       periódicamente. SK server 2.31.0+ marca automáticamente como
       stale los paths cuyo valor no se actualiza en el timeout
       declarado. Servers anteriores ignoran silenciosamente el meta —
       retrocompatible. Valores en segundos, escogidos con margen
       generoso sobre el tick real de cada evaluador. */
    _publishSkMetaTimeouts({
      // Paths grounding (evaluateAndPublishGroundingRisk, tick ~60s):
      "environment.tide.vessel.groundingRisk":       300,
      "environment.tide.vessel.groundingStatus":     300,
      "environment.tide.vessel.groundingAlarm":      300,
      "environment.tide.vessel.finalExpctDepthBKeel":300,
      "environment.tide.vessel.expectedDropToLW":    300,
      "environment.tide.vessel.BKeelFreeWater":      300,
      "environment.depth.belowKeelExpectedAtLW":     300,
      // Paths de calado (rara vez cambian, timeout largo):
      "environment.tide.vessel.draftUsed":            3600,
      "environment.tide.vessel.draftBase":            3600,
      "environment.tide.vessel.draftEffective":       3600,
      "environment.tide.vessel.draftSafetyMarginUsed":3600,
      // Nombre estación (config, cambia raro):
      "environment.tide.stationName":                 86400,
      // Ancla canónica (fondeados = estable):
      "navigation.anchor.position":                   3600,
      "navigation.anchor.maxRadius":                  3600,
    });

    // Perform initial update on startup after short delay to allow gnss position to be populated
    delay(4000).then(updatePosition);
    // Update every minute
    if (intervalId) clearInterval(intervalId);
    // v1.2.0: Periodic tick — update tides normally, but also retry forecast if not yet loaded.
    intervalId = setInterval(async () => {
      if (!lastForecast) {
        try { await updateForecast(); } catch { /* logged inside */ }
      } else {
        updateTides();
      }
    }, 60 * 1000);
  }
  function delay(time: number) {
    return new Promise((resolve) => setTimeout(resolve, time));
  }

function cleanStationName(name: string): string {
  // Limpia sufijos típicos que pueden venir por geocoding u otras capas
  // Ejemplos: "Vigo, Spain" -> "Vigo", "Vigo (Spain)" -> "Vigo"
  return String(name ?? "")
    .replace(/\s*\((spain|españa)\)\s*$/i, "")
    .replace(/,\s*(spain|españa)\s*$/i, "")
    .trim();
}

  return plugin;
}
