// client/js/welcome.js
// Pantalla de bienvenida. Solo presenta la página: no toca el estado del lienzo,
// ni el protocolo, ni la sesión. «ENTRAR AL LIENZO» oculta la bienvenida y muestra
// la tarjeta de inicio existente (crear sala o unirse), que es la entrada real.

import { SESSION_KEY } from './socket.js';

const welcome = document.getElementById('welcome');
const enterButton = document.getElementById('enter');
const video = document.getElementById('bg-video');
const videoSource = video?.querySelector('source') ?? null;
const canvas = document.getElementById('welcome-fx');
const nameInput = document.getElementById('user');

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const ctx = canvas?.getContext('2d');

let dismissed = false;
let particles = [];
let width = 0;
let height = 0;
let frameId = 0;
let resizeTimer = 0;

// Una sesión guardada en esta pestaña se reanuda sola (main.js): la bienvenida no debe taparla.
const hasStoredSession = () => {
  try {
    return Boolean(sessionStorage.getItem(SESSION_KEY));
  } catch {
    return false;
  }
};

// ---------- video de fondo (opcional) ----------
// Sin <source> en el HTML, o con movimiento reducido, el elemento se retira y queda el fondo CSS.
// Si el archivo existe pero no carga, también se retira: nunca se muestra un recurso roto.
const stopVideo = () => video?.pause();

if (video) {
  if (!videoSource || reduceMotion.matches) {
    video.remove();
  } else {
    videoSource.addEventListener('error', () => video.remove());
    video.play?.().catch(() => { /* autoplay bloqueado: queda el fondo CSS */ });
  }
}

// ---------- partículas (red de conexiones) ----------
// Decorativo y ligero: ~30–90 puntos según el área, pausado cuando la pestaña no es visible.
const seedParticles = () => {
  const count = Math.max(30, Math.min(90, Math.round((width * height) / 18000)));
  particles = Array.from({ length: count }, () => ({
    x: Math.random() * width,
    y: Math.random() * height,
    vx: (Math.random() - 0.5) * 0.25,
    vy: (Math.random() - 0.5) * 0.25,
    r: Math.random() * 1.6 + 0.6,
  }));
};

const resizeCanvas = () => {
  if (!canvas || !ctx) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  width = canvas.clientWidth;
  height = canvas.clientHeight;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  seedParticles();
};

const draw = (move) => {
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);

  if (move) {
    for (const p of particles) {
      p.x += p.vx;
      p.y += p.vy;
      if (p.x < 0 || p.x > width) p.vx *= -1;
      if (p.y < 0 || p.y > height) p.vy *= -1;
    }
  }

  const link = 130;
  for (let i = 0; i < particles.length; i++) {
    const a = particles[i];
    for (let j = i + 1; j < particles.length; j++) {
      const b = particles[j];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < link) {
        ctx.strokeStyle = `rgba(55, 230, 255, ${(1 - d / link) * 0.42})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
  }

  ctx.fillStyle = 'rgba(140, 215, 255, 1)';
  for (const p of particles) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    ctx.fill();
  }
};

const frame = () => {
  draw(true);
  frameId = requestAnimationFrame(frame);
};

const startFx = () => {
  if (!ctx || dismissed || welcome.hidden || document.hidden) return;
  if (reduceMotion.matches) {
    // Movimiento reducido: un único fotograma estático, sin animación.
    draw(false);
    return;
  }
  if (!frameId) frameId = requestAnimationFrame(frame);
};

const stopFx = () => {
  cancelAnimationFrame(frameId);
  frameId = 0;
};

// ---------- entrada ----------
const dismiss = () => {
  if (dismissed) return;
  dismissed = true;
  stopFx();
  stopVideo();
  welcome.classList.add('is-leaving');
  const hide = () => {
    welcome.hidden = true;
    nameInput?.focus({ preventScroll: true });
  };
  if (reduceMotion.matches) hide();
  else setTimeout(hide, 400);
};

if (welcome) {
  if (hasStoredSession()) {
    // Reanudación automática: se omite la bienvenida y no se consume recursos.
    dismissed = true;
    welcome.hidden = true;
    video?.remove();
  } else {
    resizeCanvas();
    startFx();
    enterButton?.addEventListener('click', dismiss);
  }

  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      stopFx();
      resizeCanvas();
      startFx();
    }, 150);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopFx();
    else startFx();
  });
}
