import { closedSources, findClosedItem } from '../shared/closed-history.js';
import { findItem, moveSources, planClosedDrop, planMove } from '../shared/tree-actions.js';

const rowSelector = '[data-item-id]';

function visible(row) {
  return row && !row.closest('[hidden]');
}

function lastVisibleRow(row) {
  const children = row.nextElementSibling;
  if (children?.dataset.childrenOf !== row.dataset.itemId || children.hidden) return row;
  return [...children.querySelectorAll(rowSelector)].findLast(visible) ?? row;
}

function indent(row) {
  const inner = row.firstElementChild;
  return inner.getBoundingClientRect().left + parseFloat(getComputedStyle(inner).paddingLeft);
}

function treeBoundary(hit, x, y) {
  const cards = hit?.closest('.cards');
  if (!cards) return {};
  const card = hit.closest('.tree-card');
  if (card) {
    const box = card.getBoundingClientRect();
    if (y - box.top <= 7) return { row: card.firstElementChild, position: 'before' };
    if (box.bottom - y <= 7) return { row: card.firstElementChild, position: 'after' };
    return {};
  }
  const next = [...cards.querySelectorAll('.tree-card')].find((item) => {
    const box = item.getBoundingClientRect();
    return x >= box.left && x <= box.right && y < box.top;
  });
  return next ? { row: next.firstElementChild, position: 'before' } : {};
}

function itemBoundary(hit, x, y) {
  const row = hit?.closest(rowSelector);
  if (!row?.closest('.cards')) return {};
  const { top, height } = row.getBoundingClientRect();
  const fraction = (y - top) / height;
  if (fraction >= .75) {
    // The bottom of the last visible row can be the end of several nested folders.
    let parent = row.parentElement;
    let after;
    while (parent.dataset.childrenOf) {
      const folder = parent.previousElementSibling;
      if (!folder.matches('.row-folder') || lastVisibleRow(folder) !== row) break;
      const firstChild = parent.firstElementChild;
      if (x >= indent(firstChild)) break;
      after = folder;
      parent = folder.parentElement;
    }
    if (after) return { row: after, position: 'after' };
  }
  if (row.matches('.row-tab')) return { row, position: fraction < .5 ? 'before' : 'after' };
  if (fraction < .25) return { row, position: 'before' };
  if (fraction <= .75) return { row, position: 'inside' };
  return { row, position: row.matches('.row-tree') || row.nextElementSibling.hidden ? 'after' : 'first' };
}

export function connectTreeDrag(target, getState, onGrab, onDrop, onEnd, showMessage) {
  const scroll = target.closest('.panel-scroll');
  const badge = document.createElement('span');
  badge.className = 'drag-count';
  badge.hidden = true;
  badge.setAttribute('aria-hidden', 'true');
  const dragImage = document.createElement('canvas');
  dragImage.width = dragImage.height = 1;

  let drag;
  let point;
  let line;
  let outlined;
  let frame;

  function clearFeedback() {
    line?.removeAttribute('data-drop');
    line?.style.removeProperty('--drop-depth');
    outlined?.removeAttribute('data-drop-into');
    line = outlined = undefined;
  }

  function candidate(x, y) {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !target.contains(hit)) return;
    const { row, position } = drag.kind === 'tree' ? treeBoundary(hit, x, y) : itemBoundary(hit, x, y);
    if (!row) return;
    const state = getState();
    const item = findItem(state, row.dataset.itemId);
    const plan = drag.closed ? planClosedDrop(state, drag.ids, item, position) :
      planMove(moveSources(state, drag.ids), item, position);
    return { row, position, item, plan };
  }

  function update(x, y) {
    clearFeedback();
    badge.style.left = Math.min(x + 14, innerWidth - badge.offsetWidth) + 'px';
    badge.style.top = Math.min(y + 12, innerHeight - badge.offsetHeight) + 'px';
    const drop = candidate(x, y);
    if (!drop?.plan.allowed) return;
    const { row, position, item, plan } = drop;
    let edge = position;
    if (drag.kind === 'tree') {
      line = row.closest('.tree-card');
    } else if (position === 'inside' || position === 'first') {
      if (position === 'inside') {
        outlined = row;
        row.setAttribute('data-drop-into', '');
      }
      const children = row.nextElementSibling;
      const preceding = new Set(plan.remaining.slice(0, plan.index).map(({ id }) => id));
      const previous = [...children.children].findLast((child) => visible(child) && preceding.has(child.dataset.itemId));
      line = previous ? lastVisibleRow(previous) : row;
      edge = 'after';
    } else {
      line = position === 'after' ? lastVisibleRow(row) : row;
    }
    line.style.setProperty('--drop-depth', plan.depth);
    line.dataset.drop = edge;
    return { id: item.node.id, position };
  }

  function autoScroll() {
    frame = undefined;
    if (!point) return;
    const { top, bottom, left, right } = scroll.getBoundingClientRect();
    const { x, y } = point;
    if (x < left || x > right || y < top || y > bottom) return;
    const edge = Math.min(36, (bottom - top) / 3);
    const speed = y < top + edge ? (y - top - edge) / 3 : Math.max(0, y - bottom + edge) / 3;
    if (!speed) return;
    const previous = scroll.scrollTop;
    scroll.scrollTop += Math.sign(speed) * Math.ceil(Math.abs(speed));
    if (scroll.scrollTop === previous) return;
    update(x, y);
    frame = requestAnimationFrame(autoScroll);
  }

  target.addEventListener('dragstart', (event) => {
    const row = event.target.closest(`${rowSelector}, [data-closed-id]`);
    if (!row?.draggable || event.target.closest('input, button')) return;
    const state = getState();
    const closed = Boolean(row.dataset.closedId);
    const item = closed ? findClosedItem(state.closed.groups, row.dataset.closedId) : findItem(state, row.dataset.itemId);
    if (!item) return;
    const { id, kind } = item.node;
    const ids = onGrab(item.node, closed);
    const sources = closed ? closedSources(state.closed.groups, ids) : moveSources(state, ids);
    if (!sources.length) {
      event.preventDefault();
      return;
    }
    drag = { ids, kind, closed };
    const roots = sources.map(({ node }) => {
      const id = CSS.escape(node.id);
      return closed ? `[data-closed-id="${id}"], [data-closed-children-of="${id}"] [data-closed-id]` :
        `[data-item-id="${id}"], [data-children-of="${id}"] ${rowSelector}`;
    });
    target.querySelectorAll(roots.join(',')).forEach((element) => element.classList.add('row-dragging'));
    badge.textContent = `${sources.length} ${kind}${sources.length === 1 ? '' : 's'}`;
    document.body.append(badge);
    badge.hidden = false;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-arbora-tree', id);
    event.dataTransfer.setDragImage(dragImage, 0, 0);
    update(event.clientX, event.clientY);
  });

  document.addEventListener('dragover', (event) => {
    if (!drag) return;
    badge.hidden = false;
    point = { x: event.clientX, y: event.clientY };
    const drop = update(point.x, point.y);
    event.dataTransfer.dropEffect = drop ? 'move' : 'none';
    if (drop) event.preventDefault();
    frame ??= requestAnimationFrame(autoScroll);
  });
  document.addEventListener('dragleave', (event) => {
    if (!drag || event.relatedTarget) return;
    badge.hidden = true;
    point = undefined;
    clearFeedback();
  });
  target.addEventListener('drop', (event) => {
    if (!drag) return;
    const drop = update(event.clientX, event.clientY);
    if (!drop) return;
    event.preventDefault();
    onDrop(drag.ids, drop.id, drop.position, drag.closed);
  });
  document.addEventListener('dragend', (event) => {
    if (!drag) return;
    const message = candidate(event.clientX, event.clientY)?.plan.message;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = point = drag = undefined;
    target.querySelectorAll('.row-dragging').forEach((row) => row.classList.remove('row-dragging'));
    badge.remove();
    clearFeedback();
    if (message) showMessage(message);
    onEnd();
  });
  return () => Boolean(drag);
}
