'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const read = file => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', file), 'utf8');
let mountChat;
before(async () => { ({ mountChat } = await import('../src/chat/chat-app.js')); });

function mount(t) {
  const calls = [], nodes = new Map(), host = new EventTarget();
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (channel, data) => {
    assert.equal(channel, 'chat:action');
    calls.push({ ...data });
    return { ok: true };
  };
  const contextBridge = { exposeInMainWorld(name, api) { assert.equal(name, 'chatBridge'); host.chatBridge = api; } };
  require('node:vm').runInNewContext(read('preload/chat-preload.js'), { require: () => ({ contextBridge, ipcRenderer }) });
  const element = () => Object.assign(new EventTarget(), {
    value: '', children: [], setAttribute(k, v) { this[k] = v; },
    replaceChildren(...rows) { this.children = rows; },
    focus() { host.document.activeElement = this; },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  host.document = { createElement: element, getElementById: get };
  mountChat(host);
  t.after(() => {
    host.dispatchEvent(new Event('pagehide'));
    assert.equal(ipcRenderer.listenerCount('chat:state'), 0);
  });
  const input = get('chat-input');
  return {
    calls, get, input, host, ipcRenderer,
    push: patch => ipcRenderer.emit('chat:state', {}, { ready: true, busy: false, status: '', expanded: false, history: [], ...patch }),
    key: (key, fields = {}) => {
      const event = Object.assign(new Event('keydown'), { key, ...fields });
      Object.defineProperty(event, 'target', { value: input });
      host.dispatchEvent(event);
    },
    click: id => get(id).dispatchEvent(new Event('click')),
  };
}

test('轻聊沙箱仅暴露专用操作，订阅不外泄 IPC 事件，卸载时释放监听', t => {
  const { host, ipcRenderer, push } = mount(t);
  const html = read('chat/index.html');
  assert.match(html, /default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none';/);
  assert.match(html, /id="chat-input"[^>]*maxlength="400"/);
  assert.doesNotMatch(read('chat/chat-app.js'), /innerHTML|insertAdjacentHTML|setInterval|setTimeout|requestAnimationFrame/);
  assert.deepEqual(Object.keys(host.chatBridge).sort(), ['cancel', 'close', 'draft', 'expand', 'onState', 'send', 'settings']);
  let received;
  const off = host.chatBridge.onState((...args) => { received = args; });
  push({ draft: '草稿' });
  off();
  assert.equal(ipcRenderer.listenerCount('chat:state'), 1);
  assert.equal(received.length, 1);
  assert.equal(received[0].draft, '草稿');
});

test('未配 AI 仍可输入，点齿轮才打开设置，听写只引导 Win + H', t => {
  const { host, input, key, get, click, push, calls } = mount(t);
  push({ ready: false, focus: true, draft: '我的草稿' });
  assert.equal(host.document.activeElement, input);
  assert.equal(get('chat-history').hidden, true);
  assert.match(get('chat-status').textContent, /配置.*⚙️.*保存/);
  assert.equal(get('chat-send').disabled, true);
  key('Enter');
  click('chat-voice');
  assert.match(get('chat-status').textContent, /Win \+ H.*核对.*回车/);
  assert.equal(input.value, '我的草稿');
  assert.deepEqual(calls, []);
  click('chat-settings');
  push({});
  click('chat-send');
  assert.deepEqual(calls, [{ action: 'settings' }, { action: 'send', message: '我的草稿' }]);
});

test('中文选字不误发或收起，按回车限 400 字，取消恢复草稿，关闭与取消各自独立', t => {
  const { input, key, get, click, push, calls } = mount(t);
  push({});
  input.dispatchEvent(new Event('compositionstart'));
  input.value = '词'.repeat(401);
  input.dispatchEvent(new Event('input'));
  key('Enter');
  key('Escape');
  assert.deepEqual(calls, []);
  input.dispatchEvent(new Event('compositionend'));
  input.dispatchEvent(new Event('input'));
  key('Enter', { keyCode: 229 });
  key('Escape', { isComposing: true });
  key('Enter', { repeat: true });
  key('Enter');
  const message = '词'.repeat(400);
  assert.deepEqual(calls, [{ action: 'draft', message }, { action: 'send', message }]);
  push({ busy: true, draft: '' });
  assert.equal(get('chat-send').textContent, '取消');
  key('Enter');
  click('chat-send');
  push({ draft: message, status: '已取消' });
  assert.equal(input.value, message);
  assert.equal(get('chat-send').textContent, '发送');
  key('Escape');
  click('chat-close');
  assert.deepEqual(calls.slice(2), [{ action: 'cancel' }, { action: 'close' }, { action: 'close' }]);
});

test('切换历史不覆盖输入，消息作为纯文本呈现，记录可滚动选择', t => {
  const { input, get, click, push, calls } = mount(t);
  push({ draft: '下一句' });
  click('chat-toggle');
  const history = [{ role: 'user', content: '在吗' }, { role: 'assistant', content: '<b>在</b>' }];
  push({ expanded: true, history });
  assert.equal(get('chat-history').hidden, false);
  assert.deepEqual(get('chat-history').children.map(row => row.textContent), ['在吗', '<b>在</b>']);
  click('chat-toggle');
  push({ history });
  assert.equal(get('chat-history').hidden, true);
  assert.deepEqual(get('chat-history').children, []);
  assert.equal(input.value, '下一句');
  assert.deepEqual(calls, [{ action: 'expand', expanded: true }, { action: 'expand', expanded: false }]);
  assert.match(read('chat/chat.css'), /#chat-history\s*\{[^}]+overflow-y: auto;[^}]+user-select: text;/);
});

test('发送、取消回执晚于新输入时保留下一句，主动清空历史仍会删除旧草稿', t => {
  const { input, key, click, push, calls } = mount(t);
  const original = '  早上好  ';
  push({ draft: original });
  key('Enter');
  assert.equal(input.value, '');
  input.value = '再';
  input.dispatchEvent(new Event('input'));
  key('Enter');
  push({ busy: true, draft: '' });
  assert.equal(input.value, '再');
  click('chat-send');
  input.value = '再聊一句';
  input.dispatchEvent(new Event('input'));
  push({ status: '已取消回复。', draft: '再' });
  assert.equal(input.value, '再聊一句');
  assert.deepEqual(calls, [
    { action: 'send', message: original }, { action: 'draft', message: '再' },
    { action: 'cancel' }, { action: 'draft', message: '再聊一句' },
  ]);
  push({ draft: '' });
  assert.equal(input.value, '');
});

test('轻聊发送 IPC 失败时原样恢复草稿，重试仍可用', async t => {
  const { input, key, push, ipcRenderer, get } = mount(t);
  const draft = '  有空吗？ ';
  push({ draft });
  ipcRenderer.invoke = async () => { throw new Error('disconnected'); };
  key('Enter');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.value, draft);
  assert.match(get('chat-status').textContent, /没能发送/);
  key('Enter');
  assert.equal(input.value, '');
});
