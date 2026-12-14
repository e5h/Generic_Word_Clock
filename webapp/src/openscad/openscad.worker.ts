import { createOpenSCAD } from "openscad-wasm";
import { countBinaryOrAsciiStlTriangles } from "./scadGenerator";

export interface OpenScadWorkerRequest {
  requestId: number;
  scadCodeForWasm: string;
  needsGenericBodyStl: boolean;
  genericBodyStlUrl: string;
  fontFileName: string;
  fontAssetUrl?: string;
  customFontBytes?: Uint8Array;
}

export type OpenScadWorkerMessage =
  | { type: "log"; requestId: number; line: string }
  | {
      type: "done";
      requestId: number;
      stlBytes: Uint8Array;
      triangleCount: number;
      elapsedMs: number;
    }
  | { type: "error"; requestId: number; message: string };

const assetByteCache = new Map<string, Uint8Array>();

async function fetchBinaryCached(url: string): Promise<Uint8Array> {
  const cached = assetByteCache.get(url);
  if (cached) return cached;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch asset ${url} (HTTP ${response.status})`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  assetByteCache.set(url, bytes);
  return bytes;
}

self.addEventListener("message", async (event: MessageEvent<OpenScadWorkerRequest>) => {
  const req = event.data;
  const t0 = performance.now();

  const postLog = (line: string) => {
    const msg: OpenScadWorkerMessage = { type: "log", requestId: req.requestId, line };
    self.postMessage(msg);
  };

  try {
    postLog("Loading stencil font and base CAD assets...");

    let fontBytes: Uint8Array;
    if (req.customFontBytes && req.customFontBytes.byteLength > 0) {
      fontBytes = req.customFontBytes;
    } else if (req.fontAssetUrl) {
      fontBytes = await fetchBinaryCached(req.fontAssetUrl);
    } else {
      throw new Error("No stencil font source URL or uploaded bytes provided.");
    }

    let blankBodyBytes: Uint8Array | null = null;
    if (req.needsGenericBodyStl) {
      blankBodyBytes = await fetchBinaryCached(req.genericBodyStlUrl);
    }

    postLog("Initializing single-threaded OpenSCAD Manifold WASM runtime...");

    // Fresh instance per render: OpenSCAD Emscripten main() is single-invocation (~65 ms init).
    const scadWrapper = await createOpenSCAD({
      print: (txt: string) => {
        if (txt.trim().length > 0) postLog(txt);
      },
      printErr: (txt: string) => {
        if (
          txt.trim().length > 0 &&
          !txt.includes("Could not initialize localization")
        ) {
          postLog(txt);
        }
      },
      preRun: [
        (mod) => {
          mod.ENV = mod.ENV ?? {};
          mod.ENV.FONTCONFIG_FILE = "/etc/fonts/fonts.conf";
          try {
            mod.FS.mkdir("/etc");
          } catch {
            // directory may already exist
          }
          try {
            mod.FS.mkdir("/etc/fonts");
          } catch {
            // directory may already exist
          }
          mod.FS.writeFile(
            "/etc/fonts/fonts.conf",
            '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig><dir>/</dir></fontconfig>\n',
          );
        },
      ],
    });

    const instance = scadWrapper.getInstance();
    const safeFontFile = req.fontFileName.replace(/[<>/"\\]/g, "_");

    instance.FS.writeFile(`/${safeFontFile}`, fontBytes);
    if (blankBodyBytes) {
      instance.FS.writeFile("/Generic_Body_NoText.STL", blankBodyBytes);
    }
    instance.FS.writeFile("/make_clock_body.scad", req.scadCodeForWasm);

    postLog(`Running CSG boolean difference (font: ${safeFontFile})...`);

    const exitCode = instance.callMain([
      "/make_clock_body.scad",
      "--backend=Manifold",
      "--export-format=binstl",
      "-o",
      "/Custom_Body.stl",
    ]);

    if (exitCode !== 0) {
      throw new Error(`OpenSCAD exited with non-zero code ${exitCode}`);
    }

    const rawOut = instance.FS.readFile("/Custom_Body.stl");
    const stlBytes = new Uint8Array(rawOut.byteLength);
    stlBytes.set(rawOut);

    if (stlBytes.byteLength <= 84) {
      throw new Error("OpenSCAD produced an empty STL mesh.");
    }

    const triangleCount = countBinaryOrAsciiStlTriangles(stlBytes);
    const elapsedMs = performance.now() - t0;
    postLog(
      `Finished Custom_Body.stl: ${triangleCount.toLocaleString()} triangles (${(
        stlBytes.byteLength / 1024
      ).toFixed(1)} KB) in ${(elapsedMs / 1000).toFixed(2)}s.`,
    );

    const doneMsg: OpenScadWorkerMessage = {
      type: "done",
      requestId: req.requestId,
      stlBytes,
      triangleCount,
      elapsedMs,
    };
    (self as unknown as DedicatedWorkerGlobalScope).postMessage(doneMsg, [stlBytes.buffer]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errMsg: OpenScadWorkerMessage = {
      type: "error",
      requestId: req.requestId,
      message,
    };
    self.postMessage(errMsg);
  }
});
