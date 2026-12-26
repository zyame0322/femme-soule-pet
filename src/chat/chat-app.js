export function mountChat(host) {
  const bridge = host.chatBridge;
  const byId = id => host.document.getElementById(id);
  const input = byId('chat-input');
  const send = byId('chat-send');
  const voice = byId('chat-voice');
  const history = byId('chat-history');
  const toggle = byId('chat-toggle');
  const status = byId('chat-status');
  const listeners = new AbortController();
  const listen = (node, type, handler) => node.addEventListener(type, handler, { signal: listeners.signal });
  let composing = false, ready = false, busy = false, expanded = false, submitting = false;
  let notice = '', draft = '';
  const message = () => input.value.slice(0, 400).toWellFormed();

  function showStatus(text) {
    status.hidden = !text;
    status.textContent = text;
  }

  function update(state) {
    // An acknowledgement or cancellation can cross a newer draft in IPC.
    // History resets (no busy flag or status) still clear the old draft.
    const editing = (input.value || composing) && (state.busy || (busy && state.status));
    ({ ready, busy, expanded } = state);
    if (busy || !ready) submitting = false;
    if (!editing && typeof state.draft === 'string') {
      draft = state.draft;
      if (input.value !== draft) input.value = draft;
    }
    send.disabled = !ready && !busy;
    send.textContent = busy ? '取消' : '发送';
    voice.disabled = busy;
    notice = state.status || (ready ? '' : 'AI 接口未配置或未启用，点右侧 ⚙️ 配好保存即可开聊');
    showStatus(notice);
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.title = expanded ? '收起最近对话' : '展开最近对话';
    toggle.setAttribute('aria-label', toggle.title);
    if (!expanded && !history.hidden) history.replaceChildren();
    history.hidden = !expanded;
    if (expanded) {
      history.replaceChildren(...state.history.map(entry => {
        const row = host.document.createElement('div');
        row.className = entry.role === 'user' ? 'chat-user' : 'chat-assistant';
        row.textContent = entry.content;
        return row;
      }));
      history.scrollTop = history.scrollHeight;
    }
    if (state.focus) input.focus();
  }

  function saveDraft() {
    showStatus(notice);
    if (composing) return;
    const text = message();
    if (draft === text) return;
    draft = text;
    bridge.draft(text);
  }

  async function submit() {
    if (composing || submitting || busy || !ready) return;
    const text = message();
    if (!text.trim()) return;
    submitting = true;
    input.value = draft = '';
    const result = await bridge.send(text).catch(() => null);
    if (!result?.ok && submitting) {
      submitting = false;
      if (!input.value && !composing) input.value = draft = text;
      showStatus('没能发送，请再试一次。');
    }
  }

  listen(input, 'compositionstart', () => { composing = true; });
  listen(input, 'compositionend', () => { composing = false; saveDraft(); });
  listen(input, 'input', saveDraft);
  listen(input, 'blur', () => showStatus(notice));
  listen(host, 'keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') bridge.close();
    if (event.key === 'Enter' && event.target === input) {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  });
  listen(send, 'click', () => {
    if (busy) bridge.cancel();
    else submit();
    input.focus();
  });
  listen(voice, 'click', () => {
    input.focus();
    showStatus('按 Win + H 听写，核对后按回车发送。');
  });
  listen(toggle, 'click', () => bridge.expand(!expanded));
  listen(byId('chat-settings'), 'click', () => bridge.settings());
  listen(byId('chat-close'), 'click', () => bridge.close());

  const unsubscribe = bridge.onState(update);
  listen(host, 'pagehide', () => {
    listeners.abort();
    unsubscribe();
  });
}

if (typeof window !== 'undefined') mountChat(window);
