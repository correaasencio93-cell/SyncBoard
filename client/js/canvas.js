// client/js/canvas.js
// Lienzo lógico de 4000 × 3000 escalado al espacio disponible.
// Las coordenadas se convierten en cada evento con el rectángulo vivo del mundo,
// así que scroll, zoom y cambios de tamaño no alteran las posiciones lógicas.
// No cambia el estado: solo emite intenciones (create, select, move, cursor) a main.js.

import { listElements } from '/core/state.js';
import { LIMITS } from '/core/validation.js';
import { fitInCanvas } from './operations.js';
import { clampToCanvas, MIN_POINT_DISTANCE } from './drawing.js';

const { width: W, height: H } = LIMITS.canvas;
const DRAG_THRESHOLD = 3;  // unidades lógicas: menos que esto es un clic
const CURSOR_INTERVAL_MS = 50;
const SVG_NS = 'http://www.w3.org/2000/svg';
const TYPING_FONT_PX = 13;  // tamaño en pantalla de la etiqueta de escritura de otros participantes

// Texto claro u oscuro según la luminosidad del color de fondo (#RRGGBB)
export const textColorFor = (hex) => {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#111827' : '#F8FAFC';
};

export const createCanvas = ({ viewport, world, onIntent, getTool, getColor, getStrokeWidth }) => {
  const elementLayer = world.querySelector('.elements');
  const linkLayer = world.querySelector('.links');

  // Último render: { state, previews, selectedId, pendingIds, unconfirmedIds, pendingCreates, canEdit, typing }
  let view = null;
  let drag = null;    // { id, startX, startY, origX, origY, x, y, moved }
  let stroke = null;  // trazo en curso del lápiz: { pointerId, points, color, strokeWidth, node }
  let lastCursorAt = 0;
  let zoom = 1;      // escala actual del mundo: compensa el tamaño de las etiquetas de escritura

  // Pantalla → lógico. getBoundingClientRect ya incluye el escalado y el desplazamiento.
  const toLogical = (clientX, clientY) => {
    const r = world.getBoundingClientRect();
    return { x: (clientX - r.left) * (W / r.width), y: (clientY - r.top) * (H / r.height) };
  };

  // Ajusta el mundo (4000 × 3000 lógicos) al viewport manteniendo la proporción y centrándolo
  const fit = () => {
    const vw = viewport.clientWidth;
    const vh = viewport.clientHeight;
    if (!vw || !vh) return;
    const scale = Math.min(vw / W, vh / H);
    const left = (vw - W * scale) / 2;
    const top = (vh - H * scale) / 2;
    world.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
    zoom = scale;
    paint(); // las etiquetas dependen del zoom
  };

  const positionOf = (el) => {
    if (drag && drag.id === el.id) return { x: drag.x, y: drag.y };
    const preview = view.previews.get(el.id);
    return preview ? { x: preview.x, y: preview.y } : { x: el.x, y: el.y };
  };

  const shapeNode = (el, pos) => {
    const node = document.createElement('div');
    const classes = ['el', `el-${el.type}`];
    if (el.id === view.selectedId) classes.push('selected');
    if (view.pendingIds.has(el.id)) classes.push('pending');
    if (view.unconfirmedIds.has(el.id)) classes.push('unconfirmed');
    node.className = classes.join(' ');
    node.dataset.id = el.id;
    Object.assign(node.style, {
      left: `${pos.x}px`,
      top: `${pos.y}px`,
      width: `${el.width}px`,
      height: `${el.height}px`,
      background: el.color,
      color: textColorFor(el.color),
    });
    node.textContent = el.text ?? ''; // texto como contenido, nunca como HTML
    return node;
  };

  // Lista de puntos para el atributo `points` de una polilínea SVG
  const pointsAttribute = (points) => points.map(([x, y]) => `${x},${y}`).join(' ');

  // Trazo libre: un <svg> de la misma caja del elemento. Solo el trazo recibe el puntero,
  // a través de una línea de acierto más ancha que el trazo visible.
  const polyline = (points, className, width, color) => {
    const line = document.createElementNS(SVG_NS, 'polyline');
    line.setAttribute('class', className);
    line.setAttribute('points', points);
    line.setAttribute('stroke-width', String(width));
    if (color) line.setAttribute('stroke', color);
    return line;
  };

  const strokeNode = (el, pos, { pending = false, unconfirmed = false } = {}) => {
    const node = document.createElementNS(SVG_NS, 'svg');
    const classes = ['el', 'el-stroke'];
    if (el.id === view.selectedId) classes.push('selected');
    if (pending) classes.push('pending');
    if (unconfirmed) classes.push('unconfirmed');
    node.setAttribute('class', classes.join(' '));
    node.setAttribute('viewBox', `0 0 ${el.width} ${el.height}`);
    node.setAttribute('width', String(el.width));
    node.setAttribute('height', String(el.height));
    node.dataset.id = el.id;
    Object.assign(node.style, {
      left: `${pos.x}px`,
      top: `${pos.y}px`,
      width: `${el.width}px`,
      height: `${el.height}px`,
    });
    const points = pointsAttribute(el.points);
    node.append(
      polyline(points, 'stroke-hit', Math.max(el.strokeWidth, 12)),
      polyline(points, 'stroke-line', el.strokeWidth, el.color),
    );
    return node;
  };

  // Etiqueta de escritura de otros participantes, sobre la nota. Solo texto como contenido (nunca HTML).
  // Su tamaño en unidades lógicas se divide entre el zoom: se lee igual a cualquier escala.
  const typingTag = (pos, writers) => {
    const tag = document.createElement('div');
    tag.className = 'typing-tag';
    tag.setAttribute('aria-hidden', 'true');
    Object.assign(tag.style, {
      left: `${pos.x}px`,
      top: `${pos.y}px`,
      fontSize: `${TYPING_FONT_PX / zoom}px`,
    });
    for (const w of writers) {
      const row = document.createElement('div');
      row.className = 'typing-row';
      const who = document.createElement('span');
      who.className = 'typing-name';
      who.style.background = w.color;
      who.style.color = textColorFor(w.color);
      who.textContent = w.name;
      const what = document.createElement('span');
      what.className = 'typing-text';
      what.textContent = w.text || '…';
      row.append(who, what);
      tag.append(row);
    }
    return tag;
  };

  const paint = () => {
    if (!view) return;
    const elements = listElements(view.state);
    const shapes = elements.filter((el) => el.type !== 'connector');
    const centers = new Map();
    const nodes = shapes.map((el) => {
      const pos = positionOf(el);
      centers.set(el.id, { x: pos.x + el.width / 2, y: pos.y + el.height / 2 });
      if (el.type === 'stroke') {
        return strokeNode(el, pos, { pending: view.pendingIds.has(el.id), unconfirmed: view.unconfirmedIds.has(el.id) });
      }
      return shapeNode(el, pos);
    });
    // Trazos con operación pendiente: se muestran como pendientes, no como estado confirmado
    const known = new Set(elements.map((el) => el.id));
    for (const { id, element, unconfirmed } of view.pendingCreates ?? []) {
      if (known.has(id)) continue;
      nodes.push(strokeNode({ ...element, id }, { x: element.x, y: element.y }, { pending: true, unconfirmed }));
    }
    // Escritura temporal de otros: solo notas con texto (no conectores ni trazos)
    const writers = view.typing ?? new Map();
    for (const el of shapes) {
      const list = writers.get(el.id);
      if (!list || el.type === 'stroke') continue;
      nodes.push(typingTag(positionOf(el), list));
    }
    elementLayer.replaceChildren(...nodes);

    // Conectores: una línea entre los centros de sus extremos (no son seleccionables)
    const lines = [];
    for (const c of elements.filter((el) => el.type === 'connector')) {
      const a = centers.get(c.fromId);
      const b = centers.get(c.toId);
      if (!a || !b) continue;
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', a.x);
      line.setAttribute('y1', a.y);
      line.setAttribute('x2', b.x);
      line.setAttribute('y2', b.y);
      line.setAttribute('stroke', c.color);
      line.setAttribute('stroke-width', '3');
      line.setAttribute('stroke-linecap', 'round');
      lines.push(line);
    }
    // El trazo en curso del lápiz (si lo hay) vive en la capa de enlaces, en coordenadas del mundo
    linkLayer.replaceChildren(...lines, ...(stroke ? [stroke.node] : []));
  };

  const elementAt = (target) => target.closest?.('.el')?.dataset.id ?? null;

  const onPointerDown = (e) => {
    if (e.button !== 0 || !view) return;
    const p = toLogical(e.clientX, e.clientY);
    const id = elementAt(e.target);
    const tool = getTool();

    if (tool === 'pen') {
      // El lápiz dibuja también sobre elementos existentes; no selecciona ni arrastra.
      // Un segundo puntero mientras hay un trazo en curso se ignora (no pisa ni pierde el trazo actual).
      if (!view.canEdit || stroke) return;
      viewport.setPointerCapture?.(e.pointerId);
      const color = getColor();
      const strokeWidth = getStrokeWidth();
      const node = document.createElementNS(SVG_NS, 'polyline');
      node.setAttribute('class', 'stroke-draft');
      node.setAttribute('fill', 'none');
      node.setAttribute('stroke', color);
      node.setAttribute('stroke-width', String(strokeWidth));
      node.setAttribute('stroke-linecap', 'round');
      node.setAttribute('stroke-linejoin', 'round');
      const start = clampToCanvas(p);
      stroke = { pointerId: e.pointerId, points: [[start.x, start.y]], color, strokeWidth, node };
      node.setAttribute('points', pointsAttribute(stroke.points));
      paint();
      return;
    }

    if (id) {
      if (tool !== 'select') return; // con una herramienta de creación, un clic sobre un elemento no hace nada
      onIntent({ type: 'select', id });
      const el = view.state.elements[id];
      if (!view.canEdit || !el || el.type === 'connector') return;
      viewport.setPointerCapture?.(e.pointerId);
      drag = { id, startX: p.x, startY: p.y, origX: el.x, origY: el.y, x: el.x, y: el.y, moved: false };
      return;
    }

    if (tool === 'select') {
      onIntent({ type: 'select', id: null });
      return;
    }
    if (view.canEdit) onIntent({ type: 'create', tool, x: p.x, y: p.y, color: getColor() });
  };

  const onPointerMove = (e) => {
    if (!view) return;
    const p = toLogical(e.clientX, e.clientY);
    const now = performance.now();
    const inside = p.x >= 0 && p.y >= 0 && p.x <= W && p.y <= H;
    if (inside && now - lastCursorAt >= CURSOR_INTERVAL_MS) {
      lastCursorAt = now;
      onIntent({ type: 'cursor', x: p.x, y: p.y });
    }
    if (stroke) {
      if (e.pointerId !== stroke.pointerId) return;
      const q = clampToCanvas(p);
      const last = stroke.points[stroke.points.length - 1];
      if (Math.hypot(q.x - last[0], q.y - last[1]) >= MIN_POINT_DISTANCE) {
        stroke.points.push([q.x, q.y]);
        stroke.node.setAttribute('points', pointsAttribute(stroke.points));
      }
      return;
    }
    if (!drag) return;

    const dx = p.x - drag.startX;
    const dy = p.y - drag.startY;
    const el = view.state.elements[drag.id];
    if (!el) return;
    if (Math.abs(dx) > DRAG_THRESHOLD || Math.abs(dy) > DRAG_THRESHOLD) drag.moved = true;
    const pos = fitInCanvas(drag.origX + dx, drag.origY + dy, el.width, el.height);
    drag.x = pos.x;
    drag.y = pos.y;
    paint();
  };

  const endDrag = () => {
    if (!drag) return;
    const finished = drag;
    drag = null;
    if (finished.moved && (finished.x !== finished.origX || finished.y !== finished.origY)) {
      // El elemento vuelve a su posición confirmada hasta que llegue op:accepted;
      // main.js fija la posición temporal de la operación pendiente.
      onIntent({ type: 'move', id: finished.id, x: finished.x, y: finished.y });
    }
    paint();
  };

  // Termina el trazo en curso: se envía una sola intención con todos sus puntos.
  // Si el gesto se cancela (pointercancel), el trazo se descarta sin guardarse.
  const finishStroke = (e, cancelled) => {
    // Solo cierra el trazo el puntero que lo empezó
    if (!stroke || e.pointerId !== stroke.pointerId) return;
    const done = stroke;
    stroke = null;
    paint();
    if (!cancelled) {
      // buildStroke recibe puntos { x, y } en coordenadas lógicas
      const points = done.points.map(([x, y]) => ({ x, y }));
      onIntent({ type: 'draw', points, color: done.color, strokeWidth: done.strokeWidth });
    }
  };

  // Mientras hay un trazo en curso, los demás punteros no terminan ni arrastran nada
  const onPointerUp = (e) => {
    if (stroke) { finishStroke(e, false); return; }
    endDrag();
  };

  const onPointerCancel = (e) => {
    if (stroke) { finishStroke(e, true); return; }
    endDrag();
  };

  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', onPointerUp);
  viewport.addEventListener('pointercancel', onPointerCancel);

  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(fit).observe(viewport);
  else window.addEventListener('resize', fit);
  fit();

  return {
    // Dibuja el estado vigente. Las posiciones temporales y pendientes vienen en `view`.
    render(next) {
      view = next;
      paint();
    },
  };
};