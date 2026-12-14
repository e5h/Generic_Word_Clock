/// <reference types="vite/client" />

declare module "openscad-wasm" {
  export interface OpenSCADEmscriptenFS {
    mkdir(path: string): void;
    writeFile(path: string, data: string | Uint8Array): void;
    readFile(path: string): Uint8Array;
    readFile(path: string, opts: { encoding: "utf8" }): string;
    unlink(path: string): void;
  }

  export interface OpenSCADEmscriptenInstance {
    FS: OpenSCADEmscriptenFS;
    ENV?: Record<string, string>;
    callMain(args: string[]): number;
  }

  export interface OpenSCADOptions {
    noInitialRun?: boolean;
    noExitRuntime?: boolean;
    print?: (text: string) => void;
    printErr?: (text: string) => void;
    preRun?: Array<(mod: OpenSCADEmscriptenInstance) => void>;
  }

  export interface OpenSCADWrapper {
    renderToStl(code: string): Promise<string>;
    getInstance(): OpenSCADEmscriptenInstance;
  }

  export function createOpenSCAD(options?: OpenSCADOptions): Promise<OpenSCADWrapper>;
}
