'use strict';

const bridge = window.settingsBridge;
const byId = id => document.getElementById(id);
const editor = document.querySelector('main');
const tabs = [...document.querySelectorAll('[role="tab"]')];
const pack = byId('pack');
const city = byId('city');
const lore = byId('lore');
const dialog = document.querySelector('dialog');
const note = byId('note');
let editingNote = null;
let changingMemory = false;
let confirmedChange;
const apiCredential = {
  input: byId('api-key'), button: byId('clear-api-key'),
  group: 'ai', key: 'apiKey', mask: 'apiKeyMasked', flag: 'clearApiKey',
};
const hookCredential = {
  input: byId('token'), button: byId('clear-token'),
  group: 'agentHook', key: 'token', mask: 'tokenMasked', flag: 'clearToken',
};
const secrets = [apiCredential, hookCredential];
const cities = new Map([
  ['上海', [31.2304, 121.4737]], ['北京', [39.9042, 116.4074]],
  ['广州', [23.1291, 113.2644]], ['深圳', [22.5431, 114.0579]],
  ['杭州', [30.2741, 120.1551]], ['成都', [30.5728, 104.0668]],
  ['洛阳', [34.6197, 112.4540]], ['东京', [35.6762, 139.6503]],
]);
for (const name of cities.keys()) city.add(new Option(name, name));
city.add(new Option('自定义', ''));

function addFeatures(container, labels) {
  for (const [key, text] of Object.entries(labels)) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'features.' + key;
    label.append(input, text);
    byId(container).append(label);
  }
}
addFeatures('interactions', {
  roaming: '漫游与跟随', dragAndToss: '拖动与抛掷', rightClickSlingshot: '右键弹射',
  edgePeek: '边缘探头', bodyHitZones: '分区触摸反馈', shortTermMemory: '短期触摸计数（仅本次）',
  threeStageSleep: '三段式睡眠', intoxicationSystem: '醉意系统', drinkFeedBar: '饮品酒单',
});
addFeatures('services', {
  focusCoasterTimer: '收杯专注计时', weatherBubble: '天气气泡',
  systemMonitor: 'CPU 与内存提醒', innerThoughtBubble: '本地心声气泡',
  aiChatAndWhisper: 'AI 对话', agentHookServer: '本机 Agent Hook',
});

function addLore(items) {
  for (const { id, level, minPhase, label, spoiler } of items) {
    const row = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = id;
    const note = document.createElement('small');
    note.textContent = minPhase + '+ · ' + (spoiler ? '含剧透' : '无剧透');
    note.classList.toggle('spoiler', spoiler);
    row.append(input, level + ' · ' + label, note);
    lore.append(row);
  }
}

const fields = new Map([...editor.querySelectorAll('[name]')].map(input => [input.name, input]));
const provider = fields.get('ai.provider');
const endpoint = fields.get('ai.baseUrl');
const model = fields.get('ai.model');
const chatSwitch = fields.get('features.aiChatAndWhisper');
const aiChatToggle = byId('ai-chat-enabled');
const loreKey = 'persona.unlockedLoreIds';
const weatherKeys = ['weather.cityName', 'weather.latitude', 'weather.longitude'];
const edits = new Map();
let state;
let pendingRefresh;
let chatChoice;
let saving = false;
let editingCoordinates = false;

function selectTab(tab) {
  for (const item of tabs) {
    const selected = tab === item;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    byId(item.getAttribute('aria-controls')).hidden = !selected;
  }
  tab.focus();
  if (tab.id === 'tab-persona') refreshMemory();
}

tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    const choices = { ArrowLeft: index - 1, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 };
    if (!Object.hasOwn(choices, event.key)) return;
    event.preventDefault();
    selectTab(tabs.at(choices[event.key]));
  });
});

const stopTabSelection = bridge.onSelectTab(tab => {
  if (tab !== 'ai') return;
  selectTab(byId('tab-ai'));
  byId('ai').scrollTop = 0;
});
window.addEventListener('beforeunload', stopTabSelection, { once: true });

function feedback(message, kind = '', element = byId('status')) {
  element.textContent = message;
  element.dataset.state = kind;
}

function hasEdits() {
  return edits.size > 0 || secrets.some(secret => secret.clear || secret.input.value);
}

// A pending selection can outlive a change in the override directory's spelling.
function findPack(id) {
  return state.packs.find(p => p.id === id || (state.caseInsensitivePackIds
    && typeof id === 'string' && p.id.toLowerCase() === id.toLowerCase()));
}

function autoEnableChat() {
  if (chatChoice !== undefined || storedValue(chatSwitch.name)) return false;
  if (apiCredential.input.value.trim()) return true;
  if (![provider, endpoint, model].some(input => edits.has(input.name))) return false;
  const address = read(endpoint);
  return URL.canParse(address) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname);
}

function updateControls() {
  chatSwitch.checked = chatChoice ?? (storedValue(chatSwitch.name) === true || autoEnableChat());
  if (aiChatToggle) aiChatToggle.checked = chatSwitch.checked;
  byId('scale-value').value = byId('scale').valueAsNumber.toFixed(2) + '×';
  byId('intimacy-value').value = byId('intimacy').value;
  for (const id of ['sfx-volume', 'bounce-damping']) {
    byId(id + '-value').value = Math.round(byId(id).valueAsNumber * 100) + '%';
  }
  byId('roam-note').hidden = fields.get('features.roaming').checked || fields.get('physics.motionMode').value === 'stay';
  byId('coordinates').hidden = Boolean(city.value);
  byId('pack-controls').hidden = byId('debug-controls').hidden = !state.isDevMode;
  byId('switch-pack').disabled = !state.isDevMode || state.paused || !findPack(pack.value);
  for (const secret of secrets) {
    const group = state.config[secret.group];
    const masked = group[secret.mask];
    const locked = group[secret.key + 'Locked'];
    secret.button.disabled = !masked && !locked;
    secret.button.textContent = secret.clear ? '撤销清除' : secret.originalLabel;
    const moved = secret === apiCredential && (edits.has(provider.name) || edits.has(endpoint.name));
    secret.input.placeholder = secret.clear ? '保存时清除' : locked ? '无法解密，请重填或清除'
      : moved ? '请为新接口填写 Key' : masked || '未设置';
  }
  const dirty = hasEdits();
  byId('save').disabled = byId('reset').disabled = !dirty || saving;
  return dirty;
}

function showMemory(summary) {
  byId('drinks').textContent = summary?.totalDrinks ?? '—';
  byId('favorite').textContent = summary?.favoriteDrinkName || summary?.favoriteDrink || '—';
  byId('sessions').textContent = summary?.sessions ?? '—';
  byId('rounds').textContent = summary?.historyRounds ?? '—';
  const sessionOnly = !summary || summary.writable === false;
  byId('memory-status').hidden = !sessionOnly;
  const disabled = sessionOnly || changingMemory;
  const notes = summary?.notes ?? [];
  byId('clear-memory').disabled = byId('clear-stats').disabled = disabled;
  byId('cancel-note').disabled = note.disabled = disabled;
  byId('clear-notes').disabled = disabled || !notes.length;
  byId('note-count').value = notes.length + ' / 20';
  byId('save-note').disabled = disabled || (editingNote === null && notes.length >= 20);
  byId('save-note').textContent = editingNote === null ? '添加' : '保存修改';
  byId('cancel-note').hidden = editingNote === null;
  byId('note-list').replaceChildren(...notes.map((text, index) => {
    const row = document.createElement('div');
    const content = document.createElement('p');
    const edit = document.createElement('button');
    const remove = document.createElement('button');
    row.className = 'row';
    content.textContent = text;
    edit.textContent = '修改';
    remove.textContent = '删除';
    edit.disabled = remove.disabled = disabled;
    edit.addEventListener('click', () => {
      editingNote = index;
      note.value = text;
      showMemory(state.memorySummary);
      note.focus();
    });
    remove.addEventListener('click', () => confirmMemoryChange('删除这张小纸条', text,
      () => bridge.saveNotes(notes.filter((_, i) => i !== index)), '已删除小纸条', true));
    row.append(content, edit, remove);
    return row;
  }));
}

async function refreshMemory() {
  const previous = state;
  try {
    const summary = await bridge.getMemorySummary();
    if (summary?.ok === false) throw new Error();
    if (!state || state !== previous) return;
    state = { ...state, memorySummary: summary };
    showMemory(summary);
  } catch {
    feedback('暂时无法读取酒馆记忆', 'error');
  }
}

// The session pack can differ from the saved preference. Keep edits across tray and memory updates.
function storedValue(path) {
  const [group, key] = path.split('.');
  if (path === pack.name) {
    const id = state.defaultPack ?? state.config.pet.activePack;
    return findPack(id)?.id ?? id;
  }
  return state.config[group]?.[key];
}

function showModelSuggestions() {
  const preset = state.aiProviders.find(item => item.id === provider.value);
  byId('ai-models').replaceChildren(...(preset?.models ?? []).map(name => new Option(name, name)));
  return preset;
}

function renderState(next, reset = false) {
  if (!state) {
    addLore(next.loreMetadata);
    provider.replaceChildren(...next.aiProviders.map(item => new Option(item.label, item.id)));
  }
  // An external edit must not rebind an unsaved key on focus, pause or a memory update.
  // Keep the form and its revision together until an explicit refresh or a successful save.
  if (!reset && hasEdits() && state.revision !== next.revision) {
    pendingRefresh = next;
    next = { ...next, revision: state.revision, defaultPack: state.defaultPack, config: state.config };
    if (!saving) feedback('本机设置已更改，请撤销更改以刷新', 'error');
  } else {
    if (state && state.revision !== next.revision) {
      chatChoice = undefined;
      resetProbe();
    }
    pendingRefresh = undefined;
  }
  state = next;
  if (reset) {
    edits.clear();
    chatChoice = undefined;
    editingCoordinates = false;
    for (const secret of secrets) {
      secret.input.value = '';
      secret.clear = false;
    }
  }
  const current = findPack(state.config.pet.activePack);
  const selected = edits.get(pack.name) ?? storedValue(pack.name);
  const choice = findPack(selected);
  pack.replaceChildren(...state.packs.map(p => new Option(p.name, p.id)));
  if (!choice) pack.add(new Option('角色包不可用', selected));
  pack.value = choice?.id ?? selected;
  byId('pack-summary').textContent = '当前使用「' + (current?.name || '占位画布') + '」。'
    + (state.paused ? '暂停时无法切换。' : '切换仅限本次运行，保存可设为默认。');
  for (const [path, input] of fields) {
    if (input === pack || edits.has(path)) continue;
    if (input.type === 'checkbox') input.checked = storedValue(path) === true;
    else input.value = storedValue(path) ?? '';
  }
  showModelSuggestions();
  if (!edits.has(loreKey)) {
    const unlocked = storedValue(loreKey);
    for (const input of lore.querySelectorAll('input')) input.checked = unlocked.includes(input.value);
  }
  if (!editingCoordinates && !weatherKeys.some(key => edits.has(key))) {
    const { cityName, latitude, longitude } = state.config.weather;
    const preset = cities.get(cityName);
    city.value = preset && preset[0] === latitude && preset[1] === longitude ? cityName : '';
  }
  showMemory(state.memorySummary);
  byId('hook-status').hidden = !state.agentHookUnavailable;
  editor.inert = saving;
  updateControls();
}

function read(input) {
  if (input.type === 'checkbox') return input.checked;
  if (['number', 'range'].includes(input.type)) return input.valueAsNumber;
  return input.value.trim();
}

function markEdit(path) {
  const value = read(fields.get(path));
  if (storedValue(path) === value) edits.delete(path);
  else edits.set(path, value);
}

function changed() {
  if (pendingRefresh && !hasEdits()) renderState(pendingRefresh, true);
  feedback(updateControls() ? '有未保存的更改' : '已与本机设置同步');
}

editor.addEventListener('input', ({ target }) => {
  if (target === note) return;
  if (target === provider || target === endpoint) {
    // An unsaved credential belongs only to the destination visible when it was typed.
    apiCredential.input.value = '';
    resetProbe();
    if (target === provider) {
      const preset = showModelSuggestions();
      endpoint.value = preset.baseUrl;
      model.value = preset.model;
      markEdit(provider.name);
      markEdit(model.name);
    }
    markEdit(endpoint.name);
  } else if (target === city) {
    editingCoordinates = !city.value;
    const coords = cities.get(city.value);
    if (coords) {
      [city.value, ...coords].forEach((value, i) => {
        fields.get(weatherKeys[i]).value = value;
        markEdit(weatherKeys[i]);
      });
    }
  } else if (lore.contains(target)) {
    const ids = [...lore.querySelectorAll('input:checked')].map(input => input.value);
    const saved = storedValue(loreKey);
    if (ids.length === saved.length && ids.every(id => saved.includes(id))) edits.delete(loreKey);
    else edits.set(loreKey, ids);
  } else if (target === aiChatToggle) {
    chatSwitch.checked = aiChatToggle.checked;
    chatChoice = aiChatToggle.checked;
    markEdit(chatSwitch.name);
  } else if (target.name) {
    // Keep an explicit opt-out even when it matches the previously saved value.
    if (target === chatSwitch) chatChoice = target.checked;
    markEdit(target.name);
  }
  changed();
});

for (const secret of secrets) {
  secret.originalLabel = secret.button.textContent;
  secret.input.addEventListener('input', () => { secret.clear = false; });
  secret.button.addEventListener('click', () => {
    secret.clear = !secret.clear;
    secret.input.value = '';
    changed();
    if (secret.group === 'ai') resetProbe();
  });
}

function validate(input) {
  input.setCustomValidity(input.required && !input.value.trim() ? '请填写此项' : '');
  if (input.checkValidity()) return true;
  selectTab(byId(input.closest('[role="tabpanel"]').getAttribute('aria-labelledby')));
  input.reportValidity();
  return false;
}

function errorText(reason) {
  const errors = {
    paused: '请先恢复桌宠，再切换角色包',
    busy: '正在保存上次更改，请稍后再试',
    memory_unavailable: '暂时无法访问本机对话记忆',
    invalid_arguments: '请检查设置值和 AI 接口地址',
    agent_hook_unavailable: 'Agent Hook 无法启动，请检查端口是否已被占用',
    api_key_required: '更换供应商或接口地址时请重新输入或清除 Key',
    invalid_base_url: '远端须用 HTTPS，地址中不能带用户名、密码、查询参数或片段',
    full_chat_url: '请填写基础地址，去掉末尾的 /chat/completions',
    native_gemini_url: 'Gemini 请用 /v1beta/openai 兼容地址，去掉原生 generateContent 路径',
    provider_url_mismatch: '地址与供应商不匹配，请重新选择预设或使用自定义接口',
    empty_response: '接口未返回对话正文，请检查模型名称或生成限制',
    invalid_response: '接口未返回有效的对话数据，请检查是否兼容 OpenAI 接口',
    provider_error: '供应商返回业务错误，请检查模型权限和额度',
    missing_api_key: '请为此接口填写 API Key',
    request_error: '连接失败，请检查地址和网络',
    timeout: '连接超时，请稍后再试',
    http_error: '接口返回错误',
  };
  return errors[reason] || '操作未完成，请检查设置后重试';
}

byId('reset').addEventListener('click', () => {
  renderState(pendingRefresh ?? state, true);
  resetProbe();
  feedback('已撤销未保存的更改');
});

byId('save').addEventListener('click', async () => {
  const patch = { expectedRevision: state.revision };
  for (const [path, value] of edits) {
    if (path !== loreKey && !validate(fields.get(path))) return;
    const [group, key] = path.split('.');
    (patch[group] ??= {})[key] = value;
  }
  // Only send newly typed secrets or explicit clear commands. Masked placeholders are display-only.
  for (const { input, clear, group, key, flag } of secrets) {
    if (clear) (patch[group] ??= {})[flag] = true;
    else if (input.value) (patch[group] ??= {})[key] = input.value;
  }
  const enabling = autoEnableChat();
  if (patch.ai?.apiKey || patch.ai?.provider || patch.ai?.baseUrl || patch.ai?.model) {
    if (!validate(provider) || !validate(endpoint) || !validate(model)) return;
    patch.ai.provider = read(provider);
    patch.ai.baseUrl = read(endpoint);
    patch.ai.model = read(model);
    if (enabling || chatChoice === false) (patch.features ??= {}).aiChatAndWhisper = enabling;
  }
  resetProbe();
  saving = editor.inert = true;
  updateControls();
  feedback('正在保存…');
  try {
    const result = await bridge.saveConfig(patch);
    if (result.error === 'conflict') {
      renderState(result.state ?? state, true);
      return feedback(result.state
        ? '本机设置已更改，未保存。已刷新，请确认接口地址后重新填写'
        : '本机设置已更改，未保存。请检查配置文件并重新打开设置', 'error');
    }
    if (!result.ok) return feedback(errorText(result.error), 'error');
    renderState(result.state ?? pendingRefresh ?? state, true);
    feedback(enabling && chatSwitch.checked ? '设置已保存，并已自动开启 AI 对话' : '设置已保存', 'success');
  } catch {
    feedback('无法保存，请检查本机配置文件', 'error');
  } finally {
    saving = editor.inert = false;
    updateControls();
  }
});

byId('switch-pack').addEventListener('click', async () => {
  try {
    const result = await bridge.switchPack(pack.value);
    if (!result.ok) return feedback(errorText(result.error), 'error');
    feedback('已发送角色包切换请求');
  } catch {
    feedback('无法切换角色包', 'error');
  }
});

function resetNote() {
  editingNote = null;
  note.value = '';
}

async function changeMemory(action, success, resetDraft = false) {
  if (changingMemory) return;
  changingMemory = true;
  showMemory(state.memorySummary);
  try {
    const result = await action();
    if (!result.ok) return feedback(errorText(result.error), 'error');
    if (resetDraft) resetNote();
    feedback(success, 'success');
    await refreshMemory();
  } catch {
    feedback('无法修改酒馆记忆', 'error');
  } finally {
    changingMemory = false;
    showMemory(state.memorySummary);
  }
}

function confirmMemoryChange(title, description, ...change) {
  byId('confirm-title').textContent = title + '？';
  byId('confirm-description').textContent = description;
  byId('confirm').textContent = title.startsWith('删除') ? '确认删除' : '确认清空';
  confirmedChange = () => changeMemory(...change);
  dialog.showModal();
}

byId('cancel-note').addEventListener('click', () => {
  resetNote();
  showMemory(state.memorySummary);
});
byId('save-note').addEventListener('click', () => {
  const text = note.value.trim();
  if (!text || Array.from(text).length > 80) return feedback('小纸条请填写 1–80 个字', 'error');
  const notes = [...state.memorySummary.notes];
  notes[editingNote ?? notes.length] = text;
  changeMemory(() => bridge.saveNotes(notes), '已保存小纸条', true);
});
byId('clear-memory').addEventListener('click', () => confirmMemoryChange('清空聊天历史',
  '清空本机所有接口的聊天历史，取消正在生成的回复。小纸条、统计和损坏文件备份会保留。', bridge.clearMemory, '已清空聊天历史'));
byId('clear-stats').addEventListener('click', () => confirmMemoryChange('清空饮酒与陪伴统计',
  '清空累计干杯、常点饮品和回访记录。聊天历史和小纸条会保留。', bridge.clearStats, '已清空饮酒与陪伴统计'));
byId('clear-notes').addEventListener('click', () => confirmMemoryChange('清空全部小纸条',
  '聊天历史和统计会保留。已发送给 AI 接口的内容无法撤回。', () => bridge.saveNotes([]), '已清空小纸条', true));
byId('cancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('close', () => {
  confirmedChange = undefined;
  byId('confirm-description').textContent = '';
});
byId('confirm').addEventListener('click', () => {
  const change = confirmedChange;
  dialog.close();
  change?.();
});

const probeStatus = byId('connection-status');
const testButton = byId('test-ai');
let probeVersion = 0;
function resetProbe() {
  probeVersion++;
  testButton.disabled = false;
  feedback('', '', probeStatus);
}
for (const input of [model, apiCredential.input]) {
  input.addEventListener('input', resetProbe);
}
testButton.addEventListener('click', async () => {
  if (!validate(provider) || !validate(endpoint) || !validate(model)) return;
  const overrides = { provider: read(provider), baseUrl: read(endpoint), model: read(model) };
  if (apiCredential.input.value || apiCredential.clear) overrides.apiKey = apiCredential.input.value;
  const version = ++probeVersion;
  testButton.disabled = true;
  feedback('正在测试…', '', probeStatus);
  try {
    const result = await bridge.testAiConnection(overrides);
    if (version !== probeVersion) return;
    if (result.reason === 'cancelled') return feedback('', '', probeStatus);
    const status = result.status ? ' · HTTP ' + result.status : '';
    const latency = Number.isFinite(result.latencyMs) ? ' · ' + result.latencyMs + ' ms' : '';
    if (result.ok) {
      let noteText = '';
      if (chatChoice === undefined && storedValue(chatSwitch.name) !== true && !chatSwitch.checked) {
        chatSwitch.checked = true;
        chatChoice = true;
        markEdit(chatSwitch.name);
        changed();
        noteText = ' · 已勾选启用，点下方保存生效';
      }
      feedback('连接成功' + status + latency + noteText, 'success', probeStatus);
    } else feedback(errorText(result.reason || result.error) + status, 'error', probeStatus);
  } catch {
    if (version === probeVersion) feedback('测试失败，请稍后再试', 'error', probeStatus);
  } finally {
    if (version === probeVersion) testButton.disabled = false;
  }
});

async function start() {
  try {
    const initial = await bridge.getState();
    renderState(initial, true);
    feedback('已读取本机设置');
    const unsubscribe = bridge.onStateUpdated(next => renderState(next));
    window.addEventListener('focus', async () => {
      const previous = state;
      try {
        const next = await bridge.getState();
        if (state === previous && !saving && next.config) renderState(next);
      } catch {
        feedback('无法刷新本机设置', 'error');
      }
    });
    window.addEventListener('beforeunload', unsubscribe, { once: true });
  } catch {
    feedback('无法读取设置，请重新打开窗口', 'error');
  }
}

start();
