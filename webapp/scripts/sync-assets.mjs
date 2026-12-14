import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webappRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(webappRoot, "..");

const assetCopies = [
  {
    src: path.join(repoRoot, "mechanical", "Generic_Body_NoText.STL"),
    dest: path.join(webappRoot, "public", "assets", "mechanical", "Generic_Body_NoText.STL"),
  },
  {
    src: path.join(repoRoot, "mechanical", "make_clock_body.scad"),
    dest: path.join(webappRoot, "public", "assets", "mechanical", "make_clock_body.scad"),
  },
  {
    src: path.join(repoRoot, "mechanical", "free_fonts", "Secrets-Stencil.ttf"),
    dest: path.join(webappRoot, "public", "assets", "fonts", "Secrets-Stencil.ttf"),
  },
  {
    src: path.join(repoRoot, "mechanical", "free_fonts", "WC_Wunderbach.otf"),
    dest: path.join(webappRoot, "public", "assets", "fonts", "WC_Wunderbach.otf"),
  },
  {
    src: path.join(repoRoot, "luau", "layout.luau"),
    dest: path.join(webappRoot, "public", "assets", "luau", "layout.luau"),
  },
  {
    src: path.join(repoRoot, "luau", "settings_schema.luau"),
    dest: path.join(webappRoot, "public", "assets", "luau", "settings_schema.luau"),
  },
  {
    src: path.join(repoRoot, "luau", "clock.luau"),
    dest: path.join(webappRoot, "public", "assets", "luau", "clock.luau"),
  },
];

function copyIfChanged(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const shouldCopy =
    !fs.existsSync(dest) ||
    fs.statSync(src).size !== fs.statSync(dest).size ||
    !fs.readFileSync(src).equals(fs.readFileSync(dest));
  if (shouldCopy) {
    fs.copyFileSync(src, dest);
  }
}

for (const item of assetCopies) {
  copyIfChanged(item.src, item.dest);
}

const layoutSrc = fs.readFileSync(path.join(repoRoot, "luau", "layout.luau"), "utf8");
const schemaSrc = fs.readFileSync(path.join(repoRoot, "luau", "settings_schema.luau"), "utf8");
const clockSrc = fs.readFileSync(path.join(repoRoot, "luau", "clock.luau"), "utf8");

const generatedTsPath = path.join(webappRoot, "src", "generated", "luauTemplates.ts");
fs.mkdirSync(path.dirname(generatedTsPath), { recursive: true });

const generatedTs = [
  "// Auto-generated from ../luau/*.luau by scripts/sync-assets.mjs — do not edit directly.",
  `export const CANONICAL_LAYOUT_LUAU = ${JSON.stringify(layoutSrc)};`,
  `export const CANONICAL_SETTINGS_SCHEMA_LUAU = ${JSON.stringify(schemaSrc)};`,
  `export const CANONICAL_CLOCK_LUAU = ${JSON.stringify(clockSrc)};`,
  "",
].join("\n");

if (!fs.existsSync(generatedTsPath) || fs.readFileSync(generatedTsPath, "utf8") !== generatedTs) {
  fs.writeFileSync(generatedTsPath, generatedTs, "utf8");
}

// Conditionally bundle ESP32-C3 shell firmware artifacts when ../esp32-c3-web/build exists.
const espBuildDir = path.join(repoRoot, "esp32-c3-web", "build");
const firmwareOutDir = path.join(webappRoot, "public", "assets", "firmware");
fs.mkdirSync(firmwareOutDir, { recursive: true });

const expectedFirmwareImages = [
  {
    name: "bootloader.bin",
    address: 0x0,
    src: path.join(espBuildDir, "bootloader", "bootloader.bin"),
  },
  {
    name: "partition-table.bin",
    address: 0x8000,
    src: path.join(espBuildDir, "partition_table", "partition-table.bin"),
  },
  {
    name: "ota_data_initial.bin",
    address: 0xe000,
    src: path.join(espBuildDir, "ota_data_initial.bin"),
  },
  {
    name: "esp32-c3-web.bin",
    address: 0x10000,
    src: path.join(espBuildDir, "esp32-c3-web.bin"),
  },
];

const allFirmwarePresent = expectedFirmwareImages.every((img) => fs.existsSync(img.src));
const manifestFiles = [];

if (allFirmwarePresent) {
  for (const img of expectedFirmwareImages) {
    const dest = path.join(firmwareOutDir, img.name);
    copyIfChanged(img.src, dest);
    const stat = fs.statSync(dest);
    manifestFiles.push({
      name: img.name,
      address: img.address,
      addressHex: `0x${img.address.toString(16)}`,
      url: `./assets/firmware/${img.name}?v=${stat.size}-${Math.floor(stat.mtimeMs)}`,
      size: stat.size,
    });
  }
}

const manifestPath = path.join(firmwareOutDir, "firmware-manifest.json");
const manifestObj = {
  available: allFirmwarePresent,
  chip: "ESP32-C3",
  flashMode: "dio",
  flashFreq: "80m",
  flashSize: "4MB",
  files: manifestFiles,
};
const manifestJson = `${JSON.stringify(manifestObj, null, 2)}\n`;
if (!fs.existsSync(manifestPath) || fs.readFileSync(manifestPath, "utf8") !== manifestJson) {
  fs.writeFileSync(manifestPath, manifestJson, "utf8");
}
