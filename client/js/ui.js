// client/js/ui.js
// Presentación y eventos de la interfaz: pantalla inicial, barra superior, panel de propiedades
// y avisos. No conoce el protocolo ni el estado del lienzo: solo llama a los callbacks que recibe.

// Mensajes para el usuario. Los códigos de core llegan con su texto; aquí se traducen los que
// conviene explicar de forma distinta. Si un código no está, se usa el texto del servidor.
export const MESSAGES = Object.freeze({
  INVALID_USERNAME: 'El nombre debe tener entre 1 y 20 caracteres.',
  INVALID_ROOM_CODE: 'El código de sala debe tener 6 caracteres (A-Z o 0-9).',
  ROOM_NOT_FOUND: 'La sala no existe o ya no está disponible.',
  ROOM_FULL: 'La sala está llena.',
  SERVER_FULL: 'El servidor alcanzó el máximo de salas. Inténtalo más tarde.',
  SESSION_REPLACED: 'La sesión se abrió en otra pestaña o dispositivo.',
  OUT_OF_BOUNDS: 'El elemento debe quedar completamente dentro del lienzo.',
  DUPLICATE_ID: 'Ya existe un elemento con ese identificador.',
  ELEMENT_NOT_FOUND: 'El elemento ya no existe.',
  INVALID_SIZE: 'Las dimensiones deben estar entre 20 y 2000.',
  INVALID_TEXT: 'El texto admite como máximo 500 caracteres.',
  INVALID_COLOR: 'El color no es válido.',
  INVALID_TARGET: 'Este elemento no se puede mover.',
  TOO_MANY_PENDING: 'Hay demasiadas operaciones sin confirmar.',
  INVALID_STROKE: 'El grosor del trazo debe ser un número entero entre 1 y 24.',
  INVALID_POINTS: 'El trazo no es válido: tiene demasiados puntos o están fuera de su caja.',
});

export const messageFor = (error) => MESSAGES[error?.code] ?? error?.message ?? 'Error desconocido.';

const ROOM_PATTERN = /^[A-Z0-9]{6}$/;

export const validUser = (name) => {
  const trimmed = name.trim();
  return trimmed.length >= 1 && trimmed.length <= 20 ? trimmed : null;
};

export const validRoom = (code) => {
  const upper = code.trim().toUpperCase();
  return ROOM_PATTERN.test(upper) ? upper : null;
};

export const createUi = (doc = document) => {
  const $ = (id) => doc.getElementById(id);
  const refs = {
    start: $('start'),
    app: $('app'),
    startForm: $('start-form'),
    user: $('user'),
    roomInput: $('room-input'),
    create: $('create'),
    join: $('join'),
    retry: $('retry'),
    startMsg: $('start-msg'),
    roomBox: $('room-box'),
    roomCode: $('room-code'),
    copy: $('copy-room'),
    leave: $('leave'),
    conn: $('conn-state'),
    sync: $('sync-state'),
    color: $('color'),
    strokeWidth: $('stroke-width'),
    selEmpty: $('sel-empty'),
    selFields: $('sel-fields'),
    selType: $('sel-type'),
    w: $('w'),
    h: $('h'),
    text: $('text'),
    saveText: $('save-text'),
    del: $('delete'),
    toasts: $('toasts'),
    tools: [...doc.querySelectorAll('[data-tool]')],
  };

  const setPill = (node, text, kind) => {
    node.textContent = text;
    node.dataset.kind = kind;
  };

  const toast = (text, kind = 'info') => {
    const node = doc.createElement('div');
    node.className = `toast ${kind}`;
    node.textContent = text;
    refs.toasts.append(node);
    setTimeout(() => node.remove(), 4500);
  };

  return {
    showStart() {
      refs.start.hidden = false;
      refs.app.hidden = true;
      refs.roomBox.hidden = true;
      refs.leave.hidden = true;
      refs.retry.hidden = true;
    },
    // Solo se muestra cuando la sala estaba llena y se agotaron los reintentos automáticos
    showRetry() { refs.retry.hidden = false; },
    showApp() {
      refs.start.hidden = true;
      refs.app.hidden = false;
      refs.roomBox.hidden = false;
      refs.leave.hidden = false;
    },
    setStartMessage(text) { refs.startMsg.textContent = text; },
    setStartValues({ user, room }) {
      if (user !== undefined) refs.user.value = user;
      if (room !== undefined) refs.roomInput.value = room;
    },
    setStartBusy(busy) {
      refs.create.disabled = busy;
      refs.join.disabled = busy;
    },
    setRoom(code) { refs.roomCode.textContent = code; },
    setConnection(text, kind) { setPill(refs.conn, text, kind); },
    setSync(text, kind) { setPill(refs.sync, text, kind); },
    toast,
    setTool(tool) {
      for (const b of refs.tools) b.classList.toggle('active', b.dataset.tool === tool);
    },
    colorValue: () => refs.color.value,
    // Grosor elegido para los trazos nuevos (entero de 1 a 24; el núcleo valida el valor final)
    strokeWidthValue: () => Number(refs.strokeWidth.value),

    // Panel de propiedades: refleja el elemento seleccionado sin pisar lo que el usuario escribe
    renderSelection(element, canEdit) {
      if (!element) {
        refs.selEmpty.hidden = false;
        refs.selFields.hidden = true;
        return;
      }
      refs.selEmpty.hidden = true;
      refs.selFields.hidden = false;
      const names = { note: 'Nota', rect: 'Rectángulo', ellipse: 'Elipse', connector: 'Conector', stroke: 'Trazo' };
      refs.selType.textContent = names[element.type] ?? element.type;
      if (doc.activeElement !== refs.w) refs.w.value = element.width;
      if (doc.activeElement !== refs.h) refs.h.value = element.height;
      if (doc.activeElement !== refs.text) refs.text.value = element.text ?? '';
      if (element.color) refs.color.value = element.color;
      // Un trazo solo admite cambio de color: no tiene texto ni tamaño editable
      const shape = element.type !== 'connector' && element.type !== 'stroke';
      for (const control of [refs.w, refs.h, refs.text, refs.del, refs.color]) control.disabled = !canEdit;
      refs.text.hidden = !shape || element.type === 'connector';
      refs.saveText.hidden = refs.text.hidden;
      refs.w.disabled = refs.h.disabled = !canEdit || !shape;
      refs.text.disabled = refs.saveText.disabled = !canEdit || !shape;
    },

    bindStart({ onCreate, onJoin, onRetry }) {
      refs.startForm.addEventListener('submit', (e) => e.preventDefault());
      refs.create.addEventListener('click', onCreate);
      refs.join.addEventListener('click', onJoin);
      refs.retry.addEventListener('click', onRetry);
    },
    readStart() {
      return { user: validUser(refs.user.value), room: validRoom(refs.roomInput.value) };
    },
    rawStart: () => ({ user: refs.user.value, room: refs.roomInput.value }),

    bindTools(onTool) {
      for (const b of refs.tools) b.addEventListener('click', () => onTool(b.dataset.tool));
    },
    bindColor(onColor) {
      refs.color.addEventListener('change', () => onColor(refs.color.value));
    },
    bindProperties({ onSize, onText, onDelete }) {
      const sizeChanged = () => onSize(Number(refs.w.value), Number(refs.h.value));
      refs.w.addEventListener('change', sizeChanged);
      refs.h.addEventListener('change', sizeChanged);
      // Guardado explícito: no se confirma el texto al perder el foco (al deseleccionar se perdería)
      refs.saveText.addEventListener('click', () => onText(refs.text.value));
      refs.del.addEventListener('click', onDelete);
    },
    // Escritura en tiempo real: cada cambio del borrador (temporal) y el fin al salir del campo.
    // El texto solo se guarda con «Guardar»; esto no toca el estado.
    bindTyping({ onInput, onBlur }) {
      refs.text.addEventListener('input', () => onInput(refs.text.value));
      refs.text.addEventListener('blur', onBlur);
    },
    bindRoomActions({ onCopy, onLeave }) {
      refs.copy.addEventListener('click', onCopy);
      refs.leave.addEventListener('click', onLeave);
    },
    bindKeys({ onDelete, onEscape }) {
      doc.addEventListener('keydown', (e) => {
        const typing = e.target.matches?.('input, textarea, select');
        if (e.key === 'Escape') return onEscape();
        if (typing) return;
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          onDelete();
        }
      });
    },
  };
};
