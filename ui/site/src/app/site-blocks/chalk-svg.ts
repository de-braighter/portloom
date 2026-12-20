/**
 * Deterministic hand-drawn chalk path generator (Rough/Architect-sketch style)
 * producing multi-pass wobbly strokes, corner overshoots, freehand chalk hatching,
 * dashed chalk frames, corner crosshairs, and hand-sketched chalk arrows.
 */

function createRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 10000) / 10000;
  };
}

function jitter(rng: () => number, amount: number): number {
  return (rng() - 0.5) * 2 * amount;
}

function fmt(n: number): string {
  return n.toFixed(1);
}

/**
 * Generates a slightly bowed, two-pass hand-drawn chalk line between (x1, y1) and (x2, y2)
 * with subtle architect-sketch overshoot at both ends.
 */
export function chalkLinePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  seed: number,
  wobble = 1.6,
  overshoot = 2.4,
): string {
  const rng = createRng(seed);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;

  const passes: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    const o1 = (pass === 0 ? overshoot : overshoot * 0.45) * (0.5 + rng() * 0.7);
    const o2 = (pass === 0 ? overshoot : overshoot * 0.45) * (0.5 + rng() * 0.7);
    const sx = x1 - ux * o1 + jitter(rng, wobble * 0.45);
    const sy = y1 - uy * o1 + jitter(rng, wobble * 0.45);
    const ex = x2 + ux * o2 + jitter(rng, wobble * 0.45);
    const ey = y2 + uy * o2 + jitter(rng, wobble * 0.45);

    const c1x = x1 + dx * 0.33 + nx * jitter(rng, wobble);
    const c1y = y1 + dy * 0.33 + ny * jitter(rng, wobble);
    const c2x = x1 + dx * 0.67 + nx * jitter(rng, wobble);
    const c2y = y1 + dy * 0.67 + ny * jitter(rng, wobble);

    passes.push(
      `M ${fmt(sx)} ${fmt(sy)} C ${fmt(c1x)} ${fmt(c1y)}, ${fmt(c2x)} ${fmt(c2y)}, ${fmt(ex)} ${fmt(ey)}`,
    );
  }
  return passes.join(' ');
}

/**
 * Generates a hand-drawn chalk rectangle path (4 sketched edges with corner overshoots).
 */
export function chalkRectPath(
  x: number,
  y: number,
  w: number,
  h: number,
  seed: number,
  wobble = 1.45,
  overshoot = 2.6,
): string {
  return [
    chalkLinePath(x, y, x + w, y, seed + 11, wobble, overshoot),
    chalkLinePath(x + w, y, x + w, y + h, seed + 23, wobble, overshoot),
    chalkLinePath(x + w, y + h, x, y + h, seed + 37, wobble, overshoot),
    chalkLinePath(x, y + h, x, y, seed + 53, wobble, overshoot),
  ].join(' ');
}

/**
 * Generates freehand 45-degree diagonal chalk hatch strokes inside the ring
 * between an outer rectangle (pad .. w-pad, pad .. h-pad) and an inner rectangle
 * inset by `ring`.
 */
export function chalkRingHatchPath(
  w: number,
  h: number,
  pad: number,
  ring: number,
  step: number,
  seed: number,
): string {
  const rng = createRng(seed);
  const ox1 = pad;
  const oy1 = pad;
  const ox2 = w - pad;
  const oy2 = h - pad;
  const ix1 = pad + ring;
  const iy1 = pad + ring;
  const ix2 = w - pad - ring;
  const iy2 = h - pad - ring;

  const segments: string[] = [];

  const addStroke = (ax: number, ay: number, bx: number, by: number) => {
    const mx = (ax + bx) * 0.5 + jitter(rng, 0.8);
    const my = (ay + by) * 0.5 + jitter(rng, 0.8);
    segments.push(
      `M ${fmt(ax + jitter(rng, 0.55))} ${fmt(ay + jitter(rng, 0.55))} Q ${fmt(mx)} ${fmt(my)} ${fmt(bx + jitter(rng, 0.55))} ${fmt(by + jitter(rng, 0.55))}`,
    );
  };

  // Sweep diagonal lines x + y = c across the bounding box and clip against the inner cutout
  const minC = ox1 + oy1 + 3;
  const maxC = ox2 + oy2 - 3;
  for (let c = minC; c <= maxC; c += step * (0.82 + rng() * 0.36)) {
    // Intersect x + y = c with outer box [ox1, ox2] x [oy1, oy2]
    const tMin = Math.max(ox1, c - oy2);
    const tMax = Math.min(ox2, c - oy1);
    if (tMax - tMin < 1.5) continue;

    // Intersect x + y = c with inner box [ix1, ix2] x [iy1, iy2]
    const iMin = Math.max(ix1, c - iy2);
    const iMax = Math.min(ix2, c - iy1);

    if (iMax <= iMin || iMax <= tMin || iMin >= tMax) {
      addStroke(tMin, c - tMin, tMax, c - tMax);
    } else {
      if (iMin - tMin > 1.2) {
        addStroke(tMin, c - tMin, iMin, c - iMin);
      }
      if (tMax - iMax > 1.2) {
        addStroke(iMax, c - iMax, tMax, c - tMax);
      }
    }
  }

  return segments.join(' ');
}

/**
 * Generates a hand-drawn chalk arrowhead pointing in direction (dx, dy) ending at (tx, ty).
 */
export function chalkArrowheadPath(
  tx: number,
  ty: number,
  dx: number,
  dy: number,
  seed: number,
  size = 8.5,
): string {
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const nx = -uy;
  const ny = ux;
  const spread = size * 0.56;

  const lx = tx - ux * size + nx * spread;
  const ly = ty - uy * size + ny * spread;
  const rx = tx - ux * size - nx * spread;
  const ry = ty - uy * size - ny * spread;

  return [
    chalkLinePath(lx, ly, tx, ty, seed + 7, 0.9, 1.1),
    chalkLinePath(rx, ry, tx, ty, seed + 19, 0.9, 1.1),
  ].join(' ');
}

/**
 * Generates a hand-sketched wobbly chalk circle + crosshair ticks at (cx, cy).
 */
export function chalkCrosshairPath(cx: number, cy: number, r: number, seed: number): string {
  const rng = createRng(seed);
  const pts: Array<[number, number]> = [];
  const steps = 12;
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2 + 0.2;
    const rad = r + jitter(rng, 0.85);
    pts.push([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad]);
  }
  let circle = `M ${fmt(pts[0]![0])} ${fmt(pts[0]![1])}`;
  for (let i = 1; i < pts.length; i++) {
    circle += ` L ${fmt(pts[i]![0])} ${fmt(pts[i]![1])}`;
  }
  const ext = r + 5.5;
  const hTick = chalkLinePath(cx - ext, cy, cx + ext, cy, seed + 31, 0.7, 0.6);
  const vTick = chalkLinePath(cx, cy - ext, cx, cy + ext, seed + 47, 0.7, 0.6);
  return `${circle} ${hTick} ${vTick}`;
}

/**
 * Generates hand-sketched chalk dashes along a rectangle perimeter (inset from corner crosshairs).
 */
export function chalkDashedPerimeterPath(
  x: number,
  y: number,
  w: number,
  h: number,
  cornerGap: number,
  seed: number,
): string {
  const rng = createRng(seed);
  const dashes: string[] = [];

  const sketchEdge = (x1: number, y1: number, x2: number, y2: number, edgeSeed: number) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len <= 4) return;
    const ux = dx / len;
    const uy = dy / len;
    let pos = 0;
    let idx = 0;
    while (pos < len) {
      const dashLen = Math.min(len - pos, 9 + rng() * 5);
      if (dashLen > 2.5) {
        dashes.push(
          chalkLinePath(
            x1 + ux * pos,
            y1 + uy * pos,
            x1 + ux * (pos + dashLen),
            y1 + uy * (pos + dashLen),
            edgeSeed + idx * 13,
            0.75,
            0.3,
          ),
        );
      }
      pos += dashLen + 6.5 + rng() * 3.5;
      idx++;
    }
  };

  sketchEdge(x + cornerGap, y, x + w - cornerGap, y, seed + 101);
  sketchEdge(x + w, y + cornerGap, x + w, y + h - cornerGap, seed + 203);
  sketchEdge(x + w - cornerGap, y + h, x + cornerGap, y + h, seed + 307);
  sketchEdge(x, y + h - cornerGap, x, y + cornerGap, seed + 409);

  return dashes.join(' ');
}
