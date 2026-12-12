// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// Keyboard, mouse and gamepad with the player's own mapping, which the page sends:
//
//   { wiiRemote: { sources, gamepadId, sideways, nunchuk, rumble, deadZone, pointer,
//                  bindings: { upright, sideways } },
//     gameCube: { sources, gamepadId, rumble, deadZone, bindings } }
//
//   sources            "all" | "keyboard" | "gamepad"
//   gamepadId          a Gamepad.id, or null for the preferred gamepad
//   sideways, nunchuk  true, false, or null to follow the game's profile
//   bindings           input name -> "key:<KeyboardEvent.code>", "mouse:<button>" or "pad:<index>"
//   deadZone           part of a stick's travel that counts as rest, from 0 to 1
//   pointer            "stick" | "gyro" | "touchpad": what aims besides the right stick
//
// The sticks cannot be remapped. A real Wii Remote joins player 1; three more play 2 to 4.
import {
  gamepadInputsEqual,
  inputStateFromPressed,
  mergePressedSets,
  readGamepadInput,
  selectPreferredGamepad
} from "./input.js";
import { wirePadSensors } from "./pad-motion.js";
import { createRumble } from "./pad-rumble.js";
import {
  WII_INPUTS,
  changedWiiInputs,
  heldMouseButtons,
  movePointer,
  pointerFromClient,
  readWiiGamepad,
  wiiInputLevels
} from "./wii-input.js";
import { remoteInputs, wireWiiRemotes } from "./wii-remote-hid.js";

// Standard gamepad index where readGamepadInput expects each GameCube button.
const GAMECUBE_PAD_SLOTS = Object.freeze({
  A: 0, B: 1, X: 2, Y: 3, L: 6, R: 7, Z: 8, START: 9,
  D_UP: 12, D_DOWN: 13, D_LEFT: 14, D_RIGHT: 15
});
const RELEASED = Object.freeze({ pressed: false, value: 0 });
// GameCube controller 1 or Wii Remote 1.
const PLAYER_PORT = 0;
const OTHER_PLAYERS = Object.freeze([1, 2, 3]);
// Degrees of turn that cross the whole screen, about as with a Wii Remote from a sofa.
const GYRO_SCREEN_DEG = Object.freeze({ wide: 30, tall: 22 });
// Screens the pointer crosses when a finger crosses the touchpad.
const TOUCHPAD_SCREENS = 1.5;
const WIDE_SCREEN_UNITS = 2;

export function heldInputs(bindings, held) {
  return Object.keys(bindings).filter((input) => bindings[input].some((source) => held.has(source)));
}

export function padSources(gamepad) {
  const sources = [];
  for (const [index, button] of (gamepad?.buttons ?? []).entries()) {
    if (button.pressed) sources.push(`pad:${index}`);
  }
  return sources;
}

/** Falls back to the preferred gamepad while the chosen one is not connected. */
export function chosenGamepad(gamepads, id) {
  const connected = [...gamepads].filter(Boolean);
  return connected.find((gamepad) => gamepad.id === id) ?? selectPreferredGamepad(connected);
}

/** Moves the bound buttons to where readGamepadInput expects them. The axes do not change. */
export function gameCubeLayoutGamepad(gamepad, bindings) {
  const buttons = Array.from({ length: 16 }, () => RELEASED);
  for (const [input, slot] of Object.entries(GAMECUBE_PAD_SLOTS)) {
    for (const source of bindings[input] ?? []) {
      const button = source.startsWith("pad:") ? gamepad.buttons[Number(source.slice(4))] : null;
      if (button && button.value > buttons[slot].value) buttons[slot] = button;
    }
  }
  return { buttons, axes: gamepad.axes };
}

const listensTo = (controller, device) => controller.sources === "all" || controller.sources === device;

function strongestLevels(...tables) {
  const levels = {};
  for (const table of tables) {
    for (const [input, level] of Object.entries(table ?? {})) levels[input] = Math.max(levels[input] ?? 0, level);
  }
  return levels;
}

/**
 * Does nothing until configure() receives the page's controls. While `pageOwnsHome()`
 * is true the game never sees HOME, and `onHome` is called once per press.
 */
export function wireControls({ host, screen, isWiiGame, pageOwnsHome, onHome }) {
  let controls = null;
  const heldKeys = new Set();
  let heldMouse = [];
  let gamepad = null;
  let pointer = null;
  // Indexed by player.
  const homeHeld = [false, false, false, false];
  const sentWiiLevels = homeHeld.map(() => new Float32Array(WII_INPUTS.length));
  let sentGameCubePad = null;
  let lastPollAt = 0;
  const rumble = createRumble();
  const padSensors = wirePadSensors();
  const realRemotes = wireWiiRemotes();

  const isActive = () => controls !== null && Boolean(host.game);
  const isSideways = () => host.wiiRemoteSideways === true;
  const controller = () => (isWiiGame() ? controls.wiiRemote : controls.gameCube);
  const bindings = () => {
    if (!isWiiGame()) return controls.gameCube.bindings;
    return isSideways() ? controls.wiiRemote.bindings.sideways : controls.wiiRemote.bindings.upright;
  };
  const isBound = (source) => Object.values(bindings()).some((sources) => sources.includes(source));
  const isMotorOn = (port) => {
    const feedback = host.padFeedback(port);
    return (isWiiGame() ? feedback?.wiiRumble : feedback?.rumble) === 1;
  };
  // The first remote is player 1 only while the page's controls listen to gamepads.
  const playerOf = (index) => {
    if (!isWiiGame()) return null;
    if (index === PLAYER_PORT) return listensTo(controls.wiiRemote, "gamepad") ? PLAYER_PORT : null;
    return OTHER_PLAYERS.includes(index) ? index : null;
  };
  const realRemote = () => (playerOf(PLAYER_PORT) === null ? undefined : realRemotes.remotes()[PLAYER_PORT]);

  const readWiiSticks = () =>
    readWiiGamepad({ buttons: [], axes: gamepad.axes }, { sideways: isSideways(), deadZone: controls.wiiRemote.deadZone });

  // In screen units; the screen is 2 wide.
  function pointerMove(seconds) {
    const { pointerVelocity } = readWiiSticks();
    const move = { x: pointerVelocity.x * seconds, y: pointerVelocity.y * seconds };
    // Read both every time, so that movement from the sensor not in use does not pile up.
    const turned = padSensors.turned();
    const slid = padSensors.slid();
    if (controls.wiiRemote.pointer === "gyro") {
      move.x += (turned.right / GYRO_SCREEN_DEG.wide) * WIDE_SCREEN_UNITS;
      move.y -= (turned.up / GYRO_SCREEN_DEG.tall) * WIDE_SCREEN_UNITS;
    }
    if (controls.wiiRemote.pointer === "touchpad") {
      const { width, height } = screen.getBoundingClientRect();
      const reach = TOUCHPAD_SCREENS * WIDE_SCREEN_UNITS;
      move.x += slid.x * reach;
      // Same distance on screen in both directions, whatever the picture's shape.
      move.y += slid.y * reach * (height > 0 ? width / height : 1);
    }
    return move;
  }

  function syncWiiRemote(held) {
    const sticks = gamepad ? readWiiSticks() : null;
    const remote = realRemote();
    const fromRemote = remote ? remoteInputs(remote.state()) : null;
    let pressed = [...heldInputs(bindings(), held), ...(sticks?.pressed ?? []), ...(fromRemote?.pressed ?? [])];
    if (listensTo(controls.wiiRemote, "gamepad") && padSensors.shaking()) pressed.push("Shake");
    pressed = withoutPagesHome(PLAYER_PORT, pressed);
    sendWiiLevels(PLAYER_PORT, wiiInputLevels({
      pressed,
      analog: strongestLevels(sticks?.analog, fromRemote?.analog),
      // A real remote aims with its own camera.
      pointer: fromRemote ? null : pointer,
      real: fromRemote?.real
    }));
  }

  // A player without a remote is sent as released.
  function syncOtherPlayers() {
    const remotes = realRemotes.remotes();
    for (const port of OTHER_PLAYERS) {
      const fromRemote = remotes[port] ? remoteInputs(remotes[port].state()) : null;
      const pressed = withoutPagesHome(port, fromRemote?.pressed ?? []);
      sendWiiLevels(port, wiiInputLevels({ pressed, analog: fromRemote?.analog, real: fromRemote?.real }));
    }
  }

  function withoutPagesHome(port, pressed) {
    const home = pressed.includes("Home");
    const wasHeld = homeHeld[port];
    homeHeld[port] = home;
    if (!pageOwnsHome()) return pressed;
    if (home && !wasHeld) onHome();
    return pressed.filter((input) => input !== "Home");
  }

  function sendWiiLevels(port, levels) {
    host.setWiiInput(changedWiiInputs(sentWiiLevels[port], levels, port));
    sentWiiLevels[port] = levels;
  }

  function syncGameCube(held) {
    const table = bindings();
    const pad = gamepad ? readGamepadInput(gameCubeLayoutGamepad(gamepad, table), undefined, controls.gameCube.deadZone) : null;
    const pressed = mergePressedSets(new Set(heldInputs(table, held)), pad?.pressed ?? new Set());
    const next = { pressed, state: pad?.state ?? null };
    if (sentGameCubePad && gamepadInputsEqual(sentGameCubePad, next)) return;
    sentGameCubePad = next;
    host.setInputState(inputStateFromPressed(pressed, next.state));
  }

  function sync() {
    const held = new Set([...heldKeys, ...heldMouse, ...padSources(gamepad)]);
    if (isWiiGame()) syncWiiRemote(held);
    else syncGameCube(held);
  }

  function release() {
    heldKeys.clear();
    heldMouse = [];
  }

  document.addEventListener("keydown", (event) => {
    const source = `key:${event.code}`;
    if (!isActive() || !listensTo(controller(), "keyboard") || !isBound(source)) return;
    event.preventDefault();
    if (event.repeat) return;
    heldKeys.add(source);
    sync();
  });
  document.addEventListener("keyup", (event) => {
    if (!heldKeys.delete(`key:${event.code}`)) return;
    event.preventDefault();
    sync();
  });

  // Pointer capture delivers releases outside the screen; `buttons` is read from every event.
  const onPointer = (event) => {
    if (!isActive() || !isWiiGame() || !listensTo(controls.wiiRemote, "keyboard")) return;
    if (event.type === "pointerdown") {
      event.preventDefault();
      try {
        screen.setPointerCapture(event.pointerId);
      } catch {
        // A scripted event has no active pointer to capture.
      }
    }
    pointer = pointerFromClient(event.clientX, event.clientY, screen.getBoundingClientRect());
    heldMouse = heldMouseButtons(event.buttons).map((button) => `mouse:${button}`);
    sync();
  };
  for (const type of ["pointermove", "pointerdown", "pointerup"]) screen.addEventListener(type, onPointer);
  screen.addEventListener("pointercancel", () => {
    if (!isActive()) return;
    heldMouse = [];
    sync();
  });
  window.addEventListener("blur", () => {
    if (!isActive()) return;
    release();
    sync();
  });
  // Otherwise the remote keeps vibrating after the page closes.
  window.addEventListener("pagehide", () => {
    for (const remote of realRemotes.remotes()) remote.setRumble(false);
  });

  return {
    get active() {
      return controls !== null;
    },

    configure(next) {
      controls = next;
      release();
      sentGameCubePad = null;
      // The player may have granted new devices since the last time.
      void padSensors.refresh();
      void realRemotes.refresh();
      if (isActive()) sync();
    },

    poll(gamepads) {
      const active = isActive();
      // A paused game leaves its motor on.
      const mayRumble = active && controller().rumble && host.running;
      const motorOn = mayRumble && isMotorOn(PLAYER_PORT);
      // A remote keeps vibrating until it is told to stop, so update it without a game too.
      realRemotes.remotes().forEach((remote, index) => {
        const player = mayRumble ? playerOf(index) : null;
        remote.setRumble(player !== null && isMotorOn(player));
      });
      if (!active) return;

      const now = performance.now();
      // Capped so the pointer does not jump after the loop was idle.
      const seconds = Math.min(0.05, (now - lastPollAt) / 1000);
      lastPollAt = now;

      gamepad = listensTo(controller(), "gamepad") ? chosenGamepad(gamepads, controller().gamepadId) : null;
      if (gamepad && isWiiGame()) {
        const move = pointerMove(seconds);
        if (move.x !== 0 || move.y !== 0) pointer = movePointer(pointer ?? { x: 0, y: 0 }, move, 1);
      }
      rumble(gamepad, motorOn, now);
      sync();
      if (isWiiGame()) syncOtherPlayers();
    }
  };
}
