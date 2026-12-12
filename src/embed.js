// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// The emulator alone, for a page that embeds it in a same-origin iframe.
//
// Messages from the page:
//   { type: "boot", file, miiPlaza?, systemSettings?, gameProfiles?, pageHomeMenu?, controls? }
//   { type: "reset" }, { type: "pause" }, { type: "resume" }
//   { type: "controls", controls }       new controls for the running game
//   { type: "settings", query }          new URL query for the running game
//   { type: "readFiles", file, paths }   reads files of a disc without booting it
//
// Messages to the page:
//   { type: "ready" }, { type: "started", game }, { type: "files", files }
//   { type: "request", request: "menu" | "reset" | "home" }
//   { type: "activity", activity }       see embed-activity.js
//   { type: "error", message }
//
//   controls         the player's mapping (embed-controls.js); fixed bindings without it
//   pageHomeMenu     the page draws the HOME Menu; each press sends a "home" request
//   miiPlaza         RFLCharData entries (0x4A bytes), written to the NAND before boot
//   systemSettings   { widescreen, language as SCGetLanguage, clockSeconds? in local s since 1970 }
//   gameProfiles     per-game settings (game-profiles.js)
//
// Only ?ir=, ?aniso=, ?widescreen=, ?speed= and ?oc= change during a game; others wait for a boot.
import { AudioController } from "./audio.js";
import { EmulatorHost, requestedCpuOverclock, requestedEmulationSpeed } from "./core-host.js";
import { wireActivityReport } from "./embed-activity.js";
import { wireControls } from "./embed-controls.js";
import { wireStatsReport } from "./embed-report.js";
import { wireStatsPanel } from "./embed-stats.js";
import { lookupGameProfile, readGameId } from "./game-profiles.js";
import {
  gamepadInputsEqual,
  inputStateFromPressed,
  mergePressedSets,
  readGamepadInput,
  resolveKeyboardButton,
  selectPreferredGamepad,
  updatePressedSet
} from "./input.js";
import { DEFAULT_WII_KEY_BINDINGS } from "./wii-input.js";
import { wireWiiRemote } from "./wii-remote-input.js";

const GAMEPAD_POLL_MS = 8;
const GAMEPAD_HOME_BUTTON = 16;

const screen = document.querySelector("#screen");
const audio = new AudioController();
let lastFrame = null;
const host = new EmulatorHost({
  canvas: screen,
  onFrame: (frame) => { lastFrame = frame; },
  onStatus: (message) => console.info(`[wasm-dolphin] ${message}`),
  onHostRequest: (request) => post({ type: "request", request })
});
audio.setSource((frames) => host.mixAudio(frames));
audio.setTransportBridge((config) => host.configureAudioWorklet(config));

function post(message) {
  window.parent.postMessage(message, window.location.origin);
}

const isWiiGame = () => host.game?.platform?.startsWith("Wii") ?? false;

// Without a profile, WebGPU means the hardware renderer: it is several times faster.
async function applyGameProfile(file, clockSeconds, gameProfiles) {
  let profile = null;
  try {
    profile = lookupGameProfile(gameProfiles, await readGameId(file));
  } catch {
    // An unreadable header falls back to the defaults below.
  }
  if (!new URLSearchParams(window.location.search).has("video")) {
    const hardware = profile?.renderer ? profile.renderer === "hardware" : Boolean(navigator.gpu);
    host.applyVideoBackend(hardware ? "WebGPU-Real" : "Software Renderer");
  }
  host.applyBootOptions({ clockSeconds, aot: true });
  return profile;
}

// Unless ?ir= is given, the smallest multiple of the console's 480 lines that covers the canvas.
const NATIVE_HEIGHT = 480;
const MAX_INTERNAL_RESOLUTION = 4;

function internalResolution() {
  const height = screen.clientHeight * window.devicePixelRatio;
  return Math.min(MAX_INTERNAL_RESOLUTION, Math.max(1, Math.ceil(height / NATIVE_HEIGHT)));
}

let pageHomeMenu = false;
let profileSideways = false;
let nunchukAttached = false;
// The query whose settings are in effect.
let settingsQuery = window.location.search;

// A Remote held sideways has no Nunchuk unless the player asks for one.
const wantsNunchuk = (playerControls) => playerControls?.wiiRemote.nunchuk ?? !host.wiiRemoteSideways;

async function boot({ file, miiPlaza = null, systemSettings = null, gameProfiles = null, pageHomeMenu: pageDrawsHomeMenu = false, controls: playerControls = null }) {
  pageHomeMenu = pageDrawsHomeMenu;
  try {
    const profile = await applyGameProfile(file, systemSettings?.clockSeconds, gameProfiles);
    if (playerControls) controls.configure(playerControls);
    // The player's choice wins over the game's profile.
    profileSideways = profile?.remote === "sideways";
    host.wiiRemoteSideways = playerControls?.wiiRemote.sideways ?? profileSideways;
    nunchukAttached = wantsNunchuk(playerControls);
    if (!new URLSearchParams(settingsQuery).has("ir")) {
      await host.setEnhancements({ internalResolution: internalResolution() });
    }
    const game = await host.mountFile(file, { miiPlaza, systemSettings, sidewaysRemote: !nunchukAttached });
    // Wii games draw their own hand at the pointer.
    screen.style.cursor = isWiiGame() ? "none" : "";
    await audio.setMuted(false);
    host.setAudioMuted(false);
    host.start();
    post({ type: "started", game: { gameId: game.gameId, title: game.name, platform: game.platform } });
  } catch (error) {
    post({ type: "error", message: error.message });
  }
}

function applyRunningSettings(params) {
  void host.setEnhancements({
    internalResolution: params.has("ir") ? Number(params.get("ir")) : internalResolution(),
    anisotropy: params.get("aniso"),
    widescreen: params.get("widescreen") === "1",
  });
  void host.setSpeed({ emulationSpeed: requestedEmulationSpeed(params), cpuOverclock: requestedCpuOverclock(params) });
}

// An AudioContext needs a gesture in this frame; the click that booted the disc was in the page.
function resumeAudioOnGesture() {
  const resume = () => {
    if (!audio.muted) void audio.setMuted(false);
  };
  window.addEventListener("pointerdown", resume, { capture: true });
  window.addEventListener("keydown", resume, { capture: true });
}

function wireGameCubePad() {
  let keyboardPressed = new Set();
  let gamepadPressed = new Set();
  let gamepadState = null;
  const sync = () => host.setInputState(inputStateFromPressed(mergePressedSets(keyboardPressed, gamepadPressed), gamepadState));

  const onKey = (pressed) => (event) => {
    if (isWiiGame() || controls.active || (pressed && event.repeat)) return;
    const button = resolveKeyboardButton(event.code);
    if (!button) return;
    event.preventDefault();
    keyboardPressed = updatePressedSet(keyboardPressed, button, pressed);
    sync();
  };
  document.addEventListener("keydown", onKey(true));
  document.addEventListener("keyup", onKey(false));

  let lastInput = null;
  return function pollGameCubePad(gamepad) {
    const input = gamepad ? readGamepadInput(gamepad) : null;
    if (gamepadInputsEqual(lastInput, input)) return;
    lastInput = input;
    gamepadPressed = input?.pressed ?? new Set();
    gamepadState = input?.state ?? null;
    sync();
  };
}

const pageOwnsHome = () => pageHomeMenu && isWiiGame();
const requestHome = () => post({ type: "request", request: "home" });
const controls = wireControls({ host, screen, isWiiGame, pageOwnsHome, onHome: requestHome });

// Captured on the window, before the Wii Remote's document listeners pass HOME to the game.
function wirePageHomeKey() {
  const onKey = (event) => {
    if (controls.active || !pageOwnsHome() || DEFAULT_WII_KEY_BINDINGS[event.code] !== "Home") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === "keydown" && !event.repeat) requestHome();
  };
  window.addEventListener("keydown", onKey, { capture: true });
  window.addEventListener("keyup", onKey, { capture: true });
}

// Hides the HOME button from the game and requests the page's menu once per press.
let gamepadHomeHeld = false;
function withoutPageHome(gamepad) {
  const held = pageOwnsHome() && (gamepad?.buttons[GAMEPAD_HOME_BUTTON]?.pressed ?? false);
  if (held && !gamepadHomeHeld) requestHome();
  gamepadHomeHeld = held;
  if (!held) return gamepad;
  const buttons = gamepad.buttons.map((button, index) => (index === GAMEPAD_HOME_BUTTON ? { pressed: false } : button));
  return { buttons, axes: gamepad.axes };
}

wirePageHomeKey();
const pollWiiGamepad = wireWiiRemote({ host, screen, isActive: () => isWiiGame() && !controls.active });
const pollGameCubePad = wireGameCubePad();
setInterval(() => {
  const gamepads = navigator.getGamepads?.() ?? [];
  // Also polled without a game, to stop the motor of a real Wii Remote.
  if (controls.active) {
    controls.poll(gamepads);
    return;
  }
  if (!host.game) return;
  const gamepad = selectPreferredGamepad(gamepads);
  if (isWiiGame()) pollWiiGamepad(withoutPageHome(gamepad));
  else pollGameCubePad(gamepad);
}, GAMEPAD_POLL_MS);

window.addEventListener("message", (event) => {
  if (event.origin !== window.location.origin || event.source !== window.parent) return;
  const message = event.data;
  if (message?.type === "boot") void boot(message);
  else if (message?.type === "reset") host.reset();
  else if (message?.type === "pause") host.pause();
  else if (message?.type === "resume") host.start();
  else if (message?.type === "controls") {
    controls.configure(message.controls);
    host.wiiRemoteSideways = message.controls.wiiRemote.sideways ?? profileSideways;
    const nunchuk = wantsNunchuk(message.controls);
    if (isWiiGame() && nunchuk !== nunchukAttached) {
      nunchukAttached = nunchuk;
      host.setWiiNunchuk(nunchuk);
    }
  }
  else if (message?.type === "settings" && message.query !== settingsQuery) {
    settingsQuery = message.query;
    applyRunningSettings(new URLSearchParams(settingsQuery));
  }
  else if (message?.type === "readFiles") {
    host.readDiscFiles(message.file, message.paths)
      .then((files) => post({ type: "files", files }))
      .catch((error) => post({ type: "error", message: error.message }));
  }
});

resumeAudioOnGesture();
wireActivityReport({ host, post });
wireStatsPanel({ panel: document.querySelector("#stats"), host, lastFrame: () => lastFrame });
const reportUrl = document.querySelector('meta[name="stats-report"]')?.content;
if (reportUrl) wireStatsReport({ url: reportUrl, host, audio, lastFrame: () => lastFrame });
screen.focus();
post({ type: "ready" });
