// client/js/drawing.js
// Geometría del trazo libre (lápiz). Funciones puras: sin DOM, sin red, sin reloj.
// Convierte los puntos del puntero (coordenadas lógicas del lienzo) en un elemento `stroke`
// que cumple el contrato del núcleo: caja dentro del lienzo, puntos relativos con un decimal
// y como máximo STROKE_LIMITS.maxPoints puntos.

import { LIMITS, STROKE_LIMITS } from '../../core/validation.js';

// Tolerancia de simplificación en unidades lógicas: quita puntos casi alineados
const SIMPLIFY_EPSILON = 0.6;
// Distancia mínima entre puntos capturados (unidades lógicas)
export const MIN_POINT_DISTANCE = 1.5;

const { width: W, height: H } = LIMITS.canvas;
const { min: MIN_SIZE, max: MAX_SIZE } = LIMITS.size;

// Distancia de p a la recta ab (o a a si a y b coinciden)
const perpendicularDistance = (p, a, b) => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
};

// Ramer–Douglas–Peucker, iterativo. Conserva siempre el primer y el último punto.
export const simplify = (points, epsilon = SIMPLIFY_EPSILON) => {
  if (points.length < 3) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop();
    let maxDistance = 0;
    let index = -1;
    for (let i = start + 1; i < end; i++) {
      const d = perpendicularDistance(points[i], points[start], points[end]);
      if (d > maxDistance) {
        maxDistance = d;
        index = i;
      }
    }
    if (maxDistance > epsilon) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
};

// Reduce a `max` puntos tomando índices uniformes; conserva el primero y el último
export const limitPoints = (points, max = STROKE_LIMITS.maxPoints) => {
  if (points.length <= max) return points;
  const out = [];
  for (let i = 0; i < max; i++) {
    out.push(points[Math.round((i * (points.length - 1)) / (max - 1))]);
  }
  return out;
};

const roundTenth = (n) => Math.round(n * 10) / 10;

// Construye el elemento `stroke` a partir de puntos en coordenadas lógicas del lienzo.
// Devuelve { ok: true, element } o { ok: false, message } si el trazo no cabe en las reglas.
export const buildStroke = ({ points, color, strokeWidth }) => {
  if (!Array.isArray(points) || points.length === 0) {
    return { ok: false, message: 'No hay trazo que guardar.' };
  }
  // Un clic sin movimiento se guarda como un punto diminuto para que siga siendo un trazo válido
  const source = points.length === 1
    ? [points[0], { x: points[0].x + 1, y: points[0].y }]
    : points;

  const simplified = limitPoints(simplify(source));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of simplified) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }

  // Margen para que el grosor y las uniones no se corten en el borde de la caja
  const pad = strokeWidth / 2 + 1;
  let left = minX - pad;
  let top = minY - pad;
  let right = maxX + pad;
  let bottom = maxY + pad;

  // Caja mínima de 20 px, centrada en el trazo
  if (right - left < MIN_SIZE) {
    const cx = (left + right) / 2;
    left = cx - MIN_SIZE / 2;
    right = cx + MIN_SIZE / 2;
  }
  if (bottom - top < MIN_SIZE) {
    const cy = (top + bottom) / 2;
    top = cy - MIN_SIZE / 2;
    bottom = cy + MIN_SIZE / 2;
  }

  // Coordenadas enteras para la caja
  const x = Math.floor(left);
  const y = Math.floor(top);
  const width = Math.ceil(right) - x;
  const height = Math.ceil(bottom) - y;

  if (width > MAX_SIZE || height > MAX_SIZE) {
    return { ok: false, message: `El trazo es demasiado grande (máximo ${MAX_SIZE} px por lado).` };
  }

  // La caja debe quedar dentro del lienzo: se desplaza si toca un borde
  const bx = Math.min(Math.max(0, x), W - width);
  const by = Math.min(Math.max(0, y), H - height);

  const relative = simplified.map((p) => [
    roundTenth(Math.min(Math.max(0, p.x - bx), width)),
    roundTenth(Math.min(Math.max(0, p.y - by), height)),
  ]);

  return {
    ok: true,
    element: {
      type: 'stroke',
      x: bx,
      y: by,
      width,
      height,
      color,
      strokeWidth,
      points: relative,
    },
  };
};

// Clamp de un punto al lienzo lógico (para capturar el puntero fuera del borde)
export const clampToCanvas = (p) => ({
  x: Math.min(Math.max(0, p.x), W),
  y: Math.min(Math.max(0, p.y), H),
});
