// Copyright 2026 Dolphin Emulator Project (wasm-dolphin fork)
// SPDX-License-Identifier: GPL-2.0-or-later

// The Wii's Mii database as RVLFaceLib lays it out (RFLiDatabase), under a single CRC.
export const MII_DATABASE_PATH = "/dolphin-user/Wii/shared2/menu/FaceLib/RFL_DB.dat";
export const MII_DATABASE_SIZE = 0xbe6c0;
export const MII_PLAZA_CAPACITY = 100;
export const MII_CHAR_DATA_SIZE = 0x4a;

const OFFICIAL_MAGIC = 0x524e4f44; // "RNOD"
const HIDDEN_MAGIC = 0x524e4844; // "RNHD"
const PLAZA_OFFSET = 0x4;
const ISOLATION_OFFSET = 0x1cec;
const HIDDEN_OFFSET = 0x1d00;
const HIDDEN_TABLE_OFFSET = HIDDEN_OFFSET + 0x8;
const HIDDEN_TABLE_ENTRIES = 10000;
const HIDDEN_TABLE_ENTRY_SIZE = 12;
const HEADER_SIZE = 0x1f1e0;
const HEADER_CRC_OFFSET = HEADER_SIZE - 2;

/** Like RFLiCalculateCRC, shifts before adding each bit, so data that includes its own CRC gives 0. */
export function rflCrc(bytes, length = bytes.length) {
  let crc = 0;
  for (let i = 0; i < length; i++) {
    let data = bytes[i];
    for (let bit = 0; bit < 8; bit++, data <<= 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
      if (data & 0x80) crc ^= 1;
    }
  }
  return crc;
}

// Same contents as RFLiClearDBBuffer.
function blankMiiDatabase() {
  const bytes = new Uint8Array(MII_DATABASE_SIZE);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, OFFICIAL_MAGIC);
  view.setUint32(ISOLATION_OFFSET, 0x80000000);
  view.setUint32(HIDDEN_OFFSET, HIDDEN_MAGIC);
  view.setInt16(HIDDEN_OFFSET + 4, -1);
  view.setInt16(HIDDEN_OFFSET + 6, -1);
  for (let i = 0; i < HIDDEN_TABLE_ENTRIES; i++) {
    const entry = HIDDEN_TABLE_OFFSET + i * HIDDEN_TABLE_ENTRY_SIZE;
    view.setUint16(entry + 8, 0x7fff); // next = -1 in 15 bits
    view.setUint16(entry + 10, 0x7fff); // prev = -1
  }
  return bytes;
}

function isMiiDatabase(bytes) {
  if (!bytes || bytes.length !== MII_DATABASE_SIZE) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0) === OFFICIAL_MAGIC && view.getUint32(HIDDEN_OFFSET) === HIDDEN_MAGIC &&
    rflCrc(bytes, HEADER_SIZE) === 0;
}

/** Replaces the Plaza with `plaza` (RFLCharData) and keeps a valid `existing`'s hidden database. */
export function buildMiiDatabase(existing, plaza) {
  if (plaza.length > MII_PLAZA_CAPACITY) {
    throw new RangeError(`The Mii Plaza holds ${MII_PLAZA_CAPACITY} Miis, got ${plaza.length}`);
  }
  const bytes = isMiiDatabase(existing) ? new Uint8Array(existing) : blankMiiDatabase();
  bytes.fill(0, PLAZA_OFFSET, PLAZA_OFFSET + MII_PLAZA_CAPACITY * MII_CHAR_DATA_SIZE);
  plaza.forEach((mii, slot) => {
    if (mii.length !== MII_CHAR_DATA_SIZE) {
      throw new RangeError(`Mii ${slot} is ${mii.length} bytes, RFLCharData is ${MII_CHAR_DATA_SIZE}`);
    }
    bytes.set(mii, PLAZA_OFFSET + slot * MII_CHAR_DATA_SIZE);
  });
  const view = new DataView(bytes.buffer);
  view.setUint16(HEADER_CRC_OFFSET, 0);
  view.setUint16(HEADER_CRC_OFFSET, rflCrc(bytes, HEADER_SIZE));
  return bytes;
}
