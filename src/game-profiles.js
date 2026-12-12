// Per-game settings from the embedding page, so this project holds no data on commercial games.
// { [game id or its first 3 characters]: { renderer?: "hardware" | "software", remote?: "sideways" } }

// Where the disc header sits in .iso, .rvz and .ciso; GCZ and WIA discs are not probed.
const ID_PROBES = [
  { offset: 0x0, magic: null },
  { offset: 0x58, magic: { at: 0, bytes: "RVZ" } },
  { offset: 0x8000, magic: { at: 0, bytes: "CISO" } }
];

const ID_PATTERN = /^[A-Z0-9]{6}$/;

function readAscii(buffer, offset, length) {
  const view = new Uint8Array(buffer, offset, length);
  let out = "";
  for (const byte of view) out += String.fromCharCode(byte);
  return out;
}

/** Reads the game id without mounting the disc, since the renderer is chosen before the core loads. */
export async function readGameId(file) {
  if (!file || typeof file.slice !== "function") return null;
  try {
    const head = await file.slice(0, 0x8010).arrayBuffer();
    for (const probe of ID_PROBES) {
      if (probe.offset + 6 > head.byteLength) continue;
      if (probe.magic) {
        const seen = readAscii(head, probe.magic.at, probe.magic.bytes.length);
        if (seen !== probe.magic.bytes) continue;
      }
      const id = readAscii(head, probe.offset, 6);
      if (ID_PATTERN.test(id)) return id;
    }
  } catch {
    // An unreadable file gets no profile; mounting it will report the error.
  }
  return null;
}

/** Merges the region-free profile with the one for the full id. Returns null if neither exists. */
export function lookupGameProfile(profiles, gameId) {
  if (!profiles || !gameId) return null;
  const id = gameId.toUpperCase();
  const byTitle = Object.hasOwn(profiles, id.slice(0, 3)) ? profiles[id.slice(0, 3)] : null;
  const byId = Object.hasOwn(profiles, id) ? profiles[id] : null;
  return byTitle || byId ? { ...byTitle, ...byId } : null;
}
