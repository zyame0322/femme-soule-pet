import { createBubbleQueue } from './bubble-queue.js';

const bridge = window.bubbleBridge;
const stack = document.getElementById('stack');
const probe = document.getElementById('measure');
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
let state, layout, measuredWidth, measuredHeight, pointer, hovered = false;

function card(text) {
  const node = document.createElement('div');
  node.className = 'card';
  const body = document.createElement('span');
  body.textContent = text;
  node.append(body);
  return node;
}

function measure() {
  measuredWidth = window.innerWidth;
  probe.replaceChildren(...state.segments.map(card));
  const heights = Array.from(probe.children, node => node.offsetHeight).sort((a, b) => b - a);
  const style = getComputedStyle(probe);
  const count = Math.min(3, heights.length);
  const height = heights.slice(0, count).reduce((sum, h) => sum + h, 0)
    + parseFloat(style.rowGap) * (count - 1) + 2 * parseFloat(style.paddingTop);
  probe.replaceChildren();
  measuredHeight = Math.ceil(height);
  bridge.measure(state.id, measuredHeight);
}

// On cramped displays give short cards their natural height first, then
// divide the available whole lines among the remaining scrollable cards.
function fitLines() {
  const cards = Array.from(stack.children);
  for (const node of cards) node.firstChild.style.maxHeight = '';
  if (!cards.length || stack.clientHeight >= measuredHeight) return;
  const style = getComputedStyle(stack);
  const line = parseFloat(style.lineHeight);
  const cap = parseFloat(getComputedStyle(cards[0].firstChild).maxHeight);
  const room = stack.clientHeight - 2 * parseFloat(style.paddingTop) - (cards.length - 1) * parseFloat(style.rowGap);
  const padding = cards.reduce((sum, node) => sum + node.offsetHeight - node.firstChild.offsetHeight, 0);
  let lines = Math.floor((room - padding) / line);
  const bodies = cards.map(node => node.firstChild).sort((a, b) => a.scrollHeight - b.scrollHeight);
  for (const [i, body] of bodies.entries()) {
    const share = Math.max(1, Math.floor(lines / (bodies.length - i)));
    const fit = Math.min(Math.ceil(body.scrollHeight / line), cap / line, share);
    body.style.maxHeight = fit * line + 'px';
    lines -= fit;
  }
}

function align() {
  fitLines();
  const pad = parseFloat(getComputedStyle(stack).paddingLeft);
  const width = stack.clientWidth - pad * 2;
  for (const node of stack.children) {
    const size = node.offsetWidth;
    const left = Math.max(0, Math.min(width - size, layout.tailX - pad - size / 2));
    node.style.left = left + 'px';
    node.style.setProperty('--tail-x', Math.max(14, Math.min(size - 16, layout.tailX - pad - left - 1)) + 'px');
  }
}

const queue = createBubbleQueue({
  enter(text) {
    const positions = Array.from(stack.children, node => [node, node.offsetTop]);
    const node = card(text);
    node.classList.add('arriving');
    stack.append(node);
    align();
    if (!reduced.matches) {
      for (const [older, top] of positions) {
        older.animate([{ transform: 'translateY(' + (top - older.offsetTop) + 'px)' }, { transform: 'none' }],
          { duration: 300, easing: 'cubic-bezier(.2,.8,.3,1)' });
      }
    }
    return node;
  },
  leave(node) {
    node.classList.remove('arriving');
    node.classList.add('leaving');
  },
  restore: node => node.classList.remove('leaving'),
  remove(node) {
    node.remove();
    if (stack.clientHeight < measuredHeight) fitLines();
  },
  done() { bridge.done(state.id); },
});

function hitTest() {
  if (!state) return;
  const hit = Boolean(pointer && document.elementFromPoint(pointer.x, pointer.y)?.closest('.card'));
  if (hovered === hit) return;
  hovered = hit;
  queue.setHovered(hit);
  bridge.hover(state.id, hit);
}

function position(next) {
  const realign = layout.tailX !== next.tailX || layout.edge !== next.edge;
  layout = next;
  pointer = layout.pointer;
  stack.dataset.edge = layout.edge;
  if (realign) align();
  hitTest();
}

bridge.onState(next => {
  queue.clear();
  hovered = false;
  state = next;
  if (!state) return;
  document.body.classList.toggle('thought', state.thought);
  document.body.classList.toggle('thinking', state.durationMs === 0);
  layout = state.layout;
  stack.dataset.edge = layout.edge;
  measure();
  queue.start(state.segments, state.durationMs);
  position(layout);
});
bridge.onLayout(next => { if (next.id === state?.id) position(next); });
window.addEventListener('resize', () => {
  if (!state) return;
  if (measuredWidth !== window.innerWidth) measure();
  align();
  hitTest();
});
window.addEventListener('mousemove', event => {
  pointer = { x: event.clientX, y: event.clientY };
  hitTest();
});
document.addEventListener('mouseleave', () => { pointer = null; hitTest(); });
stack.addEventListener('animationend', hitTest);
