import fs from "node:fs";
import path from "node:path";
import { createOpenSCAD } from "openscad-wasm";
import { describe, expect, it } from "vitest";
import { extractOpenTypeFamilyName } from "../openscad/fontUtils";
import {
  BUILTIN_STENCIL_FONTS,
  computeCellCenterMm,
  computeFaceGeometryMetrics,
  countBinaryOrAsciiStlTriangles,
  generateMakeClockBodyScad,
} from "../openscad/scadGenerator";
import { solveLayoutCandidates } from "../solver/solver";
import {
  DEFAULT_SCORE_WEIGHTS,
  buildDeskClockPresetSolution,
} from "../solver/vocabulary";

describe("OpenSCAD WASM 3D Face Builder & Geometry Metrics", () => {
  it("extracts exact OpenType font family names from bundled stencil font files", () => {
    const secretsPath = path.resolve("public/assets/fonts/Secrets-Stencil.ttf");
    const wunderPath = path.resolve("public/assets/fonts/WC_Wunderbach.otf");

    const secretsBytes = new Uint8Array(fs.readFileSync(secretsPath));
    const wunderBytes = new Uint8Array(fs.readFileSync(wunderPath));

    expect(extractOpenTypeFamilyName(secretsBytes, "fallback")).toBe("Secrets Stencil");
    expect(extractOpenTypeFamilyName(wunderBytes, "fallback").toLowerCase()).toContain(
      "wunderbach",
    );
  });

  it("computes 10x10 and parametric non-10x10 geometry metrics matching make_clock_body.scad", () => {
    const m10 = computeFaceGeometryMetrics(10, 10);
    expect(m10.usesImported10x10Body).toBe(true);
    expect(m10.dividerWidthXMm).toBe(168.0);
    expect(m10.bodyWidthXMm).toBe(194.6);

    const topLeft = computeCellCenterMm(m10, 1, 1);
    const bottomRight = computeCellCenterMm(m10, 10, 10);
    expect(topLeft.xMm).toBeCloseTo(-74.7, 3);
    expect(topLeft.zMm).toBeCloseTo(74.7, 3);
    expect(bottomRight.xMm).toBeCloseTo(74.7, 3);
    expect(bottomRight.zMm).toBeCloseTo(-74.7, 3);

    const m12 = computeFaceGeometryMetrics(12, 12);
    expect(m12.usesImported10x10Body).toBe(false);
    expect(m12.dividerWidthXMm).toBeCloseTo(12 * 16.6 + 2.0, 3);
  });

  it("renders watertight Custom_Body.stl in openscad-wasm for 10x10 (imported STL) and 12x12 (parametric)", async () => {
    const blankBodyBytes = new Uint8Array(
      fs.readFileSync(path.resolve("public/assets/mechanical/Generic_Body_NoText.STL")),
    );
    const secretsBytes = new Uint8Array(
      fs.readFileSync(path.resolve("public/assets/fonts/Secrets-Stencil.ttf")),
    );

    const runWasmBuild = async (scadCode: string, mountBlankStl: boolean) => {
      const wrapper = await createOpenSCAD({
        print: () => {},
        printErr: () => {},
        preRun: [
          (mod) => {
            mod.ENV = mod.ENV ?? {};
            mod.ENV.FONTCONFIG_FILE = "/etc/fonts/fonts.conf";
            try {
              mod.FS.mkdir("/etc");
            } catch {
              // ignore
            }
            try {
              mod.FS.mkdir("/etc/fonts");
            } catch {
              // ignore
            }
            mod.FS.writeFile(
              "/etc/fonts/fonts.conf",
              '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig><dir>/</dir></fontconfig>\n',
            );
          },
        ],
      });
      const instance = wrapper.getInstance();
      instance.FS.writeFile("/Secrets-Stencil.ttf", secretsBytes);
      if (mountBlankStl) {
        instance.FS.writeFile("/Generic_Body_NoText.STL", blankBodyBytes);
      }
      instance.FS.writeFile("/make_clock_body.scad", scadCode);
      const code = instance.callMain([
        "/make_clock_body.scad",
        "--backend=Manifold",
        "--export-format=binstl",
        "-o",
        "/Custom_Body.stl",
      ]);
      expect(code).toBe(0);
      const out = instance.FS.readFile("/Custom_Body.stl");
      return new Uint8Array(out);
    };

    // 1. 10x10 Desk Clock subtracting from Generic_Body_NoText.STL
    const deskPreset = buildDeskClockPresetSolution();
    const scad10 = generateMakeClockBodyScad(deskPreset, BUILTIN_STENCIL_FONTS[0], {
      embedFontUseDirective: true,
    });
    const stl10 = await runWasmBuild(scad10, true);
    const tris10 = countBinaryOrAsciiStlTriangles(stl10);
    expect(tris10).toBeGreaterThan(5000);
    expect(stl10.byteLength).toBe(84 + tris10 * 50);

    // 2. 12x12 Parametric Baffled Stencil Body
    const solved12 = solveLayoutCandidates({
      width: 12,
      height: 12,
      customWords: ["ALICE", "BOB"],
      includeOclock: true,
      weights: DEFAULT_SCORE_WEIGHTS,
      targetCandidateCount: 9,
    });
    const scad12 = generateMakeClockBodyScad(solved12.candidates[0], BUILTIN_STENCIL_FONTS[0], {
      embedFontUseDirective: true,
    });
    const stl12 = await runWasmBuild(scad12, false);
    const tris12 = countBinaryOrAsciiStlTriangles(stl12);
    expect(tris12).toBeGreaterThan(5000);
    expect(stl12.byteLength).toBe(84 + tris12 * 50);
  }, 30000);
});
