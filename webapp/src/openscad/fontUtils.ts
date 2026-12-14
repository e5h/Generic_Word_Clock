/**
 * Reads OpenType / TrueType `name` table (Name ID 1 = Font Family) so uploaded `.ttf`/`.otf`
 * stencil fonts populate an accurate `ARG_font` family name.
 */
export function extractOpenTypeFamilyName(bytes: Uint8Array, fallbackName: string): string {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 12) return fallbackName;

    const numTables = view.getUint16(4, false);
    let nameTableOffset = 0;
    let nameTableLength = 0;

    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      if (rec + 16 > bytes.byteLength) break;
      const tag = String.fromCharCode(
        bytes[rec],
        bytes[rec + 1],
        bytes[rec + 2],
        bytes[rec + 3],
      );
      if (tag === "name") {
        nameTableOffset = view.getUint32(rec + 8, false);
        nameTableLength = view.getUint32(rec + 12, false);
        break;
      }
    }

    if (nameTableOffset === 0 || nameTableOffset + 6 > bytes.byteLength) {
      return fallbackName;
    }

    const count = view.getUint16(nameTableOffset + 2, false);
    const stringOffset = nameTableOffset + view.getUint16(nameTableOffset + 4, false);
    const maxEnd = Math.min(bytes.byteLength, nameTableOffset + nameTableLength);

    let asciiCandidate: string | null = null;

    for (let i = 0; i < count; i++) {
      const rec = nameTableOffset + 6 + i * 12;
      if (rec + 12 > maxEnd) break;
      const platformId = view.getUint16(rec, false);
      const nameId = view.getUint16(rec + 6, false);
      const length = view.getUint16(rec + 8, false);
      const offset = stringOffset + view.getUint16(rec + 10, false);

      if (nameId !== 1 || length === 0 || offset + length > maxEnd) continue;

      if (platformId === 3 || platformId === 0) {
        // UTF-16BE
        let decoded = "";
        for (let b = 0; b + 1 < length; b += 2) {
          decoded += String.fromCharCode(view.getUint16(offset + b, false));
        }
        const trimmed = decoded.replace(/\0/g, "").trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
      } else if (platformId === 1 && !asciiCandidate) {
        const decoded = new TextDecoder("latin1")
          .decode(bytes.subarray(offset, offset + length))
          .replace(/\0/g, "")
          .trim();
        if (decoded.length > 0) {
          asciiCandidate = decoded;
        }
      }
    }

    return asciiCandidate ?? fallbackName;
  } catch {
    return fallbackName;
  }
}
