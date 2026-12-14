import { BUILTIN_STENCIL_FONTS } from "../openscad/scadGenerator";
import type { StencilFontChoice } from "../types/studio";

const loadedFontKeys = new Set<string>();

/**
 * Loads bundled (`Secrets Stencil`, `WC Wunderbach BTA`) or user-uploaded `.ttf`/`.otf`
 * stencil fonts into `document.fonts` so 2D/3D canvas stencil masks match OpenSCAD typography.
 */
export async function ensureStencilFontLoaded(font: StencilFontChoice): Promise<string> {
  if (typeof document === "undefined" || typeof FontFace === "undefined") {
    return font.familyName;
  }

  // Ensure built-in fonts are warmed once in the background as well.
  for (const builtin of BUILTIN_STENCIL_FONTS) {
    if (builtin.assetUrl && !loadedFontKeys.has(builtin.familyName)) {
      loadedFontKeys.add(builtin.familyName);
      try {
        const face = new FontFace(builtin.familyName, `url("${builtin.assetUrl}")`);
        const loaded = await face.load();
        document.fonts.add(loaded);
      } catch {
        loadedFontKeys.delete(builtin.familyName);
      }
    }
  }

  if (font.customFontBytes && font.customFontBytes.byteLength > 0) {
    const customKey = `custom:${font.familyName}:${font.customFontBytes.byteLength}`;
    if (!loadedFontKeys.has(customKey)) {
      try {
        const copy = new Uint8Array(font.customFontBytes.byteLength);
        copy.set(font.customFontBytes);
        const face = new FontFace(font.familyName, copy.buffer);
        const loaded = await face.load();
        document.fonts.add(loaded);
        loadedFontKeys.add(customKey);
      } catch {
        // Fallback gracefully to monospace stencil if font bytes cannot be decoded by browser.
      }
    }
  }

  return font.familyName;
}
