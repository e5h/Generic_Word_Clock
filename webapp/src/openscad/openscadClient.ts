import type { LayoutSolution, StencilFontChoice } from "../types/studio";
import type { OpenScadWorkerMessage, OpenScadWorkerRequest } from "./openscad.worker";
import { generateMakeClockBodyScad } from "./scadGenerator";

export interface BuildCustomBodyOptions {
  layout: LayoutSolution;
  font: StencilFontChoice;
  onLog?: (line: string) => void;
}

export interface BuildCustomBodyOutput {
  stlBytes: Uint8Array;
  downloadableScad: string;
  triangleCount: number;
  elapsedMs: number;
  usesParametricBody: boolean;
}

let sharedWorker: Worker | null = null;
let nextRequestId = 1;

function resolveAssetAbsoluteUrl(relativeAssetUrl: string): string {
  return new URL(relativeAssetUrl, window.location.href).href;
}

function getOrCreateWorker(): Worker {
  if (!sharedWorker) {
    sharedWorker = new Worker(new URL("./openscad.worker.ts", import.meta.url), {
      type: "module",
    });
  }
  return sharedWorker;
}

export async function buildCustomBodyStlInWorker(
  options: BuildCustomBodyOptions,
): Promise<BuildCustomBodyOutput> {
  const { layout, font, onLog } = options;
  const usesParametricBody = layout.width !== 10 || layout.height !== 10;
  const safeFontFile = font.fileName.replace(/[<>/"\\]/g, "_");
  const normalizedFont: StencilFontChoice = {
    ...font,
    fileName: safeFontFile,
  };

  const downloadableScad = generateMakeClockBodyScad(layout, normalizedFont, {
    embedFontUseDirective: false,
  });
  const scadCodeForWasm = generateMakeClockBodyScad(layout, normalizedFont, {
    embedFontUseDirective: true,
  });

  const worker = getOrCreateWorker();
  const requestId = nextRequestId++;

  const genericBodyStlUrl = resolveAssetAbsoluteUrl("./assets/mechanical/Generic_Body_NoText.STL");
  const fontAssetUrl = normalizedFont.assetUrl
    ? resolveAssetAbsoluteUrl(normalizedFont.assetUrl)
    : undefined;

  return new Promise<BuildCustomBodyOutput>((resolve, reject) => {
    const handleMessage = (ev: MessageEvent<OpenScadWorkerMessage>) => {
      const msg = ev.data;
      if (!msg || msg.requestId !== requestId) return;

      if (msg.type === "log") {
        onLog?.(msg.line);
      } else if (msg.type === "done") {
        worker.removeEventListener("message", handleMessage);
        worker.removeEventListener("error", handleError);
        resolve({
          stlBytes: msg.stlBytes,
          downloadableScad,
          triangleCount: msg.triangleCount,
          elapsedMs: msg.elapsedMs,
          usesParametricBody,
        });
      } else if (msg.type === "error") {
        worker.removeEventListener("message", handleMessage);
        worker.removeEventListener("error", handleError);
        reject(new Error(msg.message));
      }
    };

    const handleError = (err: ErrorEvent) => {
      worker.removeEventListener("message", handleMessage);
      worker.removeEventListener("error", handleError);
      if (sharedWorker === worker) {
        sharedWorker = null;
      }
      worker.terminate();
      reject(new Error(err.message || "OpenSCAD WebWorker crashed"));
    };

    worker.addEventListener("message", handleMessage);
    worker.addEventListener("error", handleError);

    const payload: OpenScadWorkerRequest = {
      requestId,
      scadCodeForWasm,
      needsGenericBodyStl: !usesParametricBody,
      genericBodyStlUrl,
      fontFileName: safeFontFile,
      fontAssetUrl,
      customFontBytes: normalizedFont.customFontBytes
        ? new Uint8Array(normalizedFont.customFontBytes)
        : undefined,
    };

    worker.postMessage(payload);
  });
}
