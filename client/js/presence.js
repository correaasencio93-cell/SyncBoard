// client/js/presence.js
// Participantes conectados y cursores remotos. Solo presentación: recibe datos y los dibuja.
// Los cursores viven en el mundo lógico, así que se escalan con el lienzo.

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export const createPresence = ({ list, cursorLayer }) => {
  // users: [{ userId, name, color }] ; myId: userId de esta conexión
  const renderUsers = (users, myId) => {
    const items = users.map((u) => {
      const li = el('li', 'participant');
      const dot = el('span', 'dot');
      dot.style.background = u.color;
      const name = el('span', 'name', u.name);
      li.append(dot, name);
      if (u.userId === myId) li.append(el('span', 'you', '(tú)'));
      return li;
    });
    list.replaceChildren(...items);
  };

  // cursors: Map(userId → { x, y }); no dibuja el propio cursor ni cursores de usuarios que ya no están
  const renderCursors = (cursors, users, myId) => {
    const byId = new Map(users.map((u) => [u.userId, u]));
    const nodes = [];
    for (const [userId, pos] of cursors) {
      const user = byId.get(userId);
      if (!user || userId === myId) continue;
      const node = el('div', 'cursor');
      node.style.left = `${pos.x}px`;
      node.style.top = `${pos.y}px`;
      node.style.color = user.color;
      const pointer = el('span', 'pointer');
      pointer.style.background = user.color;
      node.append(pointer, el('span', 'label', user.name));
      nodes.push(node);
    }
    cursorLayer.replaceChildren(...nodes);
  };

  return { renderUsers, renderCursors };
};
