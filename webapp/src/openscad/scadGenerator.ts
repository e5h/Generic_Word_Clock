import type {
  CellCenterMm,
  FaceGeometryMetrics,
  LayoutSolution,
  StencilFontChoice,
} from "../types/studio";

export const CHAR_SPACING_MM = 16.6;
export const CHAR_BOUND_BOX_MM = 14.6;
export const DIVIDER_WALL_THICKNESS_MM = 2.0;
export const CLOCK_THICKNESS_MM = 15.0;
export const BEZEL_MARGIN_TOTAL_MM = 26.6; // 194.6 - 168.0 on 10x10 (13.3 mm per side)
export const FRONT_FACE_PLATE_MM = 2.0;

export const BUILTIN_STENCIL_FONTS: readonly StencilFontChoice[] = [
  {
    id: "secrets_stencil",
    familyName: "Secrets Stencil",
    fileName: "Secrets-Stencil.ttf",
    assetUrl: "./assets/fonts/Secrets-Stencil.ttf",
    fontSizeMm: 11,
  },
  {
    id: "wc_wunderbach",
    familyName: "WC Wunderbach BTA",
    fileName: "WC_Wunderbach.otf",
    assetUrl: "./assets/fonts/WC_Wunderbach.otf",
    fontSizeMm: 12,
  },
];

export function computeFaceGeometryMetrics(
  widthCells: number,
  heightCells: number,
): FaceGeometryMetrics {
  const dividerWidthXMm =
    widthCells * CHAR_SPACING_MM + DIVIDER_WALL_THICKNESS_MM;
  const dividerHeightZMm =
    heightCells * CHAR_SPACING_MM + DIVIDER_WALL_THICKNESS_MM;
  const bodyWidthXMm = Number((dividerWidthXMm + BEZEL_MARGIN_TOTAL_MM).toFixed(2));
  const bodyHeightZMm = Number((dividerHeightZMm + BEZEL_MARGIN_TOTAL_MM).toFixed(2));

  return {
    widthCells,
    heightCells,
    charSpacingMm: CHAR_SPACING_MM,
    charBoundBoxMm: CHAR_BOUND_BOX_MM,
    dividerWallThicknessMm: DIVIDER_WALL_THICKNESS_MM,
    dividerWidthXMm: Number(dividerWidthXMm.toFixed(2)),
    dividerHeightZMm: Number(dividerHeightZMm.toFixed(2)),
    bodyWidthXMm,
    bodyHeightZMm,
    bodyThicknessYMm: CLOCK_THICKNESS_MM,
    frontFaceYMinMm: 0.0,
    frontFaceYMaxMm: FRONT_FACE_PLATE_MM,
    usesImported10x10Body: widthCells === 10 && heightCells === 10,
  };
}

/**
 * Returns the exact millimeter center `(xMm, yMm, zMm)` in `Custom_Body.stl` coordinates
 * for 1-based `(row1, col1)`. The front stencil face looks toward `-Y` (`Y = 0 .. 2 mm`),
 * `+X` goes left-to-right across columns, and `+Z` goes bottom-to-top across rows.
 */
export function computeCellCenterMm(
  metrics: FaceGeometryMetrics,
  row1: number,
  col1: number,
  depthYMm = 7.5,
): CellCenterMm {
  const moveOffset = metrics.dividerWallThicknessMm + metrics.charBoundBoxMm / 2;
  const x0 = moveOffset - metrics.dividerWidthXMm / 2;
  const z0 = metrics.dividerHeightZMm / 2 - moveOffset;
  return {
    xMm: x0 + (col1 - 1) * metrics.charSpacingMm,
    yMm: depthYMm,
    zMm: z0 - (row1 - 1) * metrics.charSpacingMm,
  };
}

function escapeScadString(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatScadLayoutMatrix(rows: readonly string[]): string {
  const rowLines = rows.map((row) => {
    const chars = Array.from(row)
      .map((ch) => `"${escapeScadString(ch)}"`)
      .join(", ");
    return `  [${chars}]`;
  });
  return `[\n${rowLines.join(",\n")}\n]`;
}

export interface ScadGenerationOptions {
  /** When true, prepends `use <fontFile>;` for virtual filesystem registration in `openscad-wasm`. */
  embedFontUseDirective?: boolean;
}

/**
 * Generates `make_clock_body.scad`.
 * - For `10x10`: exact `mechanical/make_clock_body.scad` CSG subtracting `clock_chars()` from `Generic_Body_NoText.STL`.
 * - For non-`10x10`: parametric baffled stencil clock body scaled to `width x height` at `16.6 mm` cell pitch.
 */
export function generateMakeClockBodyScad(
  layout: Pick<LayoutSolution, "width" | "height" | "rows">,
  font: Pick<StencilFontChoice, "familyName" | "fileName" | "fontSizeMm">,
  options?: ScadGenerationOptions,
): string {
  const matrixLiteral = formatScadLayoutMatrix(layout.rows);
  const safeFontFamily = escapeScadString(font.familyName);
  const safeFontSize = Number.isFinite(font.fontSizeMm) ? font.fontSizeMm : 12;
  const useHeader = options?.embedFontUseDirective
    ? `use <${font.fileName.replace(/[<>"]/g, "")}>;\n\n`
    : "";

  if (layout.width === 10 && layout.height === 10) {
    return `${useHeader}/* Variables */

ARG_clock_layout = ${matrixLiteral};

ARG_font = "${safeFontFamily}";
ARG_font_size = ${safeFontSize};

// Total width of the body (square)
clock_width = 194.6;//mm

// Thickness of the body
clock_thickness = 15.0;//mm

// Total width of the divider (square)
divider_width = 168.0;//mm

// Thickness of the divider walls
divider_wall_thickness = 2.0;//mm

// Spacing between characters
char_spacing = 16.6;//mm

// Character bound box
char_bound_box = 14.6;//mm

// Movement constants
text_cut_slop = 5;//mm

move_clock_x = -clock_width/2;
move_clock_y = clock_thickness;
move_clock_z = -clock_width/2;

move_all_text_offset = divider_wall_thickness + char_bound_box/2;
move_all_text_x = move_all_text_offset - (divider_width/2);
move_all_text_y = clock_thickness - text_cut_slop;
move_all_text_z = (divider_width/2) - move_all_text_offset;

/* Parts */

// Blank clock body
module blank_clock_body()
{
  translate([move_clock_x, move_clock_y, move_clock_z])
  {
    mirror([0, 1, 0])
    {
      import("Generic_Body_NoText.STL");
    }
  }
}

// Individual extruded character
module extruded_char(char)
{
  linear_extrude(height = clock_thickness + text_cut_slop)
  {
    text(
      char,
      font = ARG_font,
      size = min(ARG_font_size, char_bound_box - 2),
      halign = "center",
      valign = "center"
    );
  }
}

// Grid of all characters
module extruded_clock_chars()
{
  for (row = [0 : len(ARG_clock_layout) - 1])
  {
    for (col = [0 : len(ARG_clock_layout[row]) - 1])
    {
      translate([col*char_spacing, -row*char_spacing, 0])
      {
        extruded_char(ARG_clock_layout[row][col]);
      }
    }
  }
}

// The clock characters object
module clock_chars()
{
  translate([move_all_text_x, move_all_text_y, move_all_text_z])
  {
    rotate([90, 0, 0])
    {
      extruded_clock_chars();
    }
  }
}

/* Operations */

// Subtracting a text grid from the blank clock body
difference()
{
  blank_clock_body();
  clock_chars();
}
`;
  }

  // Parametric baffled stencil body for custom non-10x10 dimensions (10..16 x 10..16)
  return `${useHeader}/* Parametric ${layout.width}x${layout.height} Word Clock Stencil Body (16.6 mm cell pitch) */

ARG_clock_layout = ${matrixLiteral};

ARG_font = "${safeFontFamily}";
ARG_font_size = ${safeFontSize};

grid_cols = ${layout.width};
grid_rows = ${layout.height};

char_spacing = 16.6;//mm
char_bound_box = 14.6;//mm
divider_wall_thickness = 2.0;//mm
front_plate_thickness = 2.0;//mm
clock_thickness = 15.0;//mm
bezel_margin_each = 13.3;//mm
text_cut_slop = 5.0;//mm

divider_width_x = grid_cols * char_spacing + divider_wall_thickness;
divider_height_z = grid_rows * char_spacing + divider_wall_thickness;

clock_width_x = divider_width_x + (2 * bezel_margin_each);
clock_height_z = divider_height_z + (2 * bezel_margin_each);

move_all_text_offset = divider_wall_thickness + char_bound_box / 2;
move_all_text_x = move_all_text_offset - (divider_width_x / 2);
move_all_text_y = clock_thickness - text_cut_slop;
move_all_text_z = (divider_height_z / 2) - move_all_text_offset;

module parametric_baffled_clock_body()
{
  difference()
  {
    // Solid outer enclosure block matching 10x10 orientation (front face at Y = 0..2, depth Y = 0..15)
    translate([-clock_width_x / 2, 0, -clock_height_z / 2])
      cube([clock_width_x, clock_thickness, clock_height_z]);

    // Rear pocket outside divider perimeter (leaving 3.0 mm outer enclosure rim)
    outer_rim = 3.0;
    translate([
      -clock_width_x / 2 + outer_rim,
      front_plate_thickness,
      -clock_height_z / 2 + outer_rim
    ])
      cube([
        clock_width_x - 2 * outer_rim,
        clock_thickness,
        clock_height_z - 2 * outer_rim
      ]);
  }

  // Internal 2.0 mm light-isolation baffle grid walls behind the 2.0 mm front stencil plate
  baffle_depth = clock_thickness - front_plate_thickness;
  for (c = [0 : grid_cols])
  {
    wall_x = -(divider_width_x / 2) + (c * char_spacing);
    translate([wall_x, front_plate_thickness, -divider_height_z / 2])
      cube([divider_wall_thickness, baffle_depth, divider_height_z]);
  }
  for (r = [0 : grid_rows])
  {
    wall_z = -(divider_height_z / 2) + (r * char_spacing);
    translate([-divider_width_x / 2, front_plate_thickness, wall_z])
      cube([divider_width_x, baffle_depth, divider_wall_thickness]);
  }
}

module extruded_char(char)
{
  linear_extrude(height = clock_thickness + text_cut_slop)
  {
    text(
      char,
      font = ARG_font,
      size = min(ARG_font_size, char_bound_box - 2),
      halign = "center",
      valign = "center"
    );
  }
}

module extruded_clock_chars()
{
  for (row = [0 : len(ARG_clock_layout) - 1])
  {
    for (col = [0 : len(ARG_clock_layout[row]) - 1])
    {
      translate([col * char_spacing, -row * char_spacing, 0])
      {
        extruded_char(ARG_clock_layout[row][col]);
      }
    }
  }
}

module clock_chars()
{
  translate([move_all_text_x, move_all_text_y, move_all_text_z])
  {
    rotate([90, 0, 0])
    {
      extruded_clock_chars();
    }
  }
}

difference()
{
  parametric_baffled_clock_body();
  clock_chars();
}
`;
}

export function countBinaryOrAsciiStlTriangles(stlBytes: Uint8Array): number {
  if (stlBytes.byteLength >= 84) {
    const view = new DataView(stlBytes.buffer, stlBytes.byteOffset, stlBytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (84 + triCount * 50 === stlBytes.byteLength) {
      return triCount;
    }
  }
  const text = new TextDecoder().decode(stlBytes);
  const matches = text.match(/facet\s+normal/gi);
  return matches ? matches.length : 0;
}
