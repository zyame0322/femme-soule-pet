const MAX_EFFECTS = 6;

// 每个音符依次为起点和时长（毫秒）、起止频率（Hz）、波形。双音共用一次节流。
const SOUNDS = {
  click: [[0, 82, 340, 550]],
  drink: [[0, 84, 390, 275], [96, 100, 335, 225]],
  stageChange: [[0, 138, 290, 660, 'triangle']],
  focusEnd: [[0, 92, 392, 392], [100, 116, 523, 523]],
  special: [[0, 60, 260, 470, 'triangle'], [60, 95, 470, 290, 'triangle']],
  bounce: [[0, 96, 220, 480, 'sine']],
  land: [[0, 74, 210, 105, 'triangle']],
  slingshot: [[0, 56, 240, 380, 'triangle'], [52, 92, 380, 640, 'sine']],
};

// Keep the additions in playback order, including rounding at a nonzero currentTime.
for (const notes of Object.values(SOUNDS)) {
  for (let i = 0; i < notes.length; i++) {
    const [offset, duration, from, to, type = 'sine'] = notes[i];
    notes[i] = { offset: offset / 1000, duration: duration / 1000, from, to, type };
  }
}

function volume(value, fallback) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

export function createAudioSfx({ resolvedAssetUrls = {}, config = {} } = {}) {
  let muted = false;
  let paused = false;
  let disposed = false;
  let lastEffectAt = -Infinity;
  let context;
  const effects = [];
  const idleVoices = [];
  const isMuted = () => muted || config.features?.sfxAudio === false;
  const sfxVolume = () => volume(config.audio?.sfxVolume, 0.20);
  const applyVolume = effect => effect.setVolume(Math.min(1, sfxVolume() * effect.factor));

  function hasAsset(file) {
    return !disposed && typeof file === 'string' && file.length > 0 && Object.hasOwn(resolvedAssetUrls, file)
      && typeof resolvedAssetUrls[file] === 'string' && resolvedAssetUrls[file].length > 0;
  }

  function stop(effect) {
    const at = effects.indexOf(effect);
    if (at === -1) return false;
    const last = effects.pop();
    if (at < effects.length) effects[at] = last;
    effect.stop();
    return true;
  }

  function stopAll() {
    while (effects.length) effects.pop().stop();
  }

  function createVoice() {
    // Only the stateless output gain survives. Do not recycle oscillators,
    // scheduled envelopes or a filter carrying the preceding sound's history.
    const output = context.createGain();
    const tones = [null, null];
    const envelopes = [null, null];
    return {
      output, tones, envelopes, count: 0, filter: null, factor: 1, generation: 0,
      setVolume(value) { output.gain.value = value; },
      stop() {
        this.generation++;
        for (let i = 0; i < this.count; i++) {
          const node = tones[i];
          node.onended = null;
          try { node.stop(); } catch {} // start may have failed halfway through setup.
          node.disconnect();
          envelopes[i]?.disconnect();
          tones[i] = envelopes[i] = null;
        }
        this.count = 0;
        this.filter?.disconnect();
        this.filter = null;
        output.disconnect();
        if (!disposed && idleVoices.length < MAX_EFFECTS) idleVoices.push(this);
      },
    };
  }

  function synthesize(key, factor) {
    if (!Object.hasOwn(SOUNDS, key) || !globalThis.AudioContext) return false;
    let voice;
    try {
      context ??= new AudioContext();
      voice = idleVoices.pop() ?? createVoice();
      voice.factor = factor;
      const generation = voice.generation;
      const done = () => {
        // An old resume rejection or queued ended event must not stop a new cue.
        if (generation === voice.generation) stop(voice);
      };
      if (context.state === 'suspended') context.resume()?.catch(done);
      applyVolume(voice);
      voice.output.connect(context.destination);
      const filter = voice.filter = context.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 1400;
      filter.Q.value = 0.55;
      filter.connect(voice.output);
      const now = context.currentTime;
      const notes = SOUNDS[key];
      for (let i = 0; i < notes.length; i++) {
        const note = notes[i];
        const start = now + note.offset;
        const end = start + note.duration;
        const osc = context.createOscillator();
        voice.tones[i] = osc;
        voice.count = i + 1;
        osc.type = note.type;
        osc.frequency.setValueAtTime(note.from, start);
        osc.frequency.exponentialRampToValueAtTime(note.to, end);
        const envelope = context.createGain();
        voice.envelopes[i] = envelope;
        envelope.gain.setValueAtTime(0, start);
        envelope.gain.linearRampToValueAtTime(0.34, start + 0.008);
        envelope.gain.exponentialRampToValueAtTime(0.0001, end - 0.004);
        envelope.gain.linearRampToValueAtTime(0, end);
        osc.connect(envelope);
        envelope.connect(filter);
        osc.start(start);
        osc.stop(end);
      }
      voice.tones[notes.length - 1].onended = done;
      effects.push(voice);
      return true;
    } catch {
      voice?.stop();
      return false;
    }
  }

  function playFile(file, key, factor) {
    let audio;
    const effect = {
      factor,
      setVolume(value) { audio.volume = value; },
      stop() {
        audio.onended = audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
      },
    };
    try {
      audio = new Audio(resolvedAssetUrls[file]);
      effects.push(effect);
      applyVolume(effect);
      audio.onended = () => stop(effect);
      // 失败事件和 play() 拒绝可能同时到达，切包、暂停或静音后也不能补播。
      audio.onerror = () => {
        if (stop(effect)) synthesize(key, factor);
      };
      audio.play()?.catch(audio.onerror);
      return true;
    } catch {
      stop(effect);
      return false;
    }
  }

  function play(key, { file = key, volume: level, minGapMs = 180 } = {}) {
    if (disposed || paused || isMuted() || effects.length >= MAX_EFFECTS || typeof key !== 'string') return false;
    const now = Date.now();
    if (now - lastEffectAt < minGapMs) return false;
    const baseVolume = sfxVolume();
    const gain = volume(level, baseVolume);
    if (gain === 0 || baseVolume === 0) return false;
    const factor = gain / baseVolume;
    const override = hasAsset(file) && globalThis.Audio && playFile(file, key, factor);
    if (!override && !synthesize(key, factor)) return false;
    lastEffectAt = now;
    return true;
  }

  return {
    play, hasAsset, isMuted, isMasterMuted: () => muted,
    toggleMute() {
      muted = !muted;
      if (muted) stopAll();
      return muted;
    },
    updateConfig(next) {
      if (disposed) return;
      config = next;
      if (isMuted() || sfxVolume() === 0) stopAll();
      for (const effect of effects) applyVolume(effect);
    },
    setAssets(nextUrls = {}) {
      if (disposed) return;
      stopAll();
      resolvedAssetUrls = nextUrls;
      lastEffectAt = -Infinity;
    },
    setPaused(value) {
      paused = value;
      if (paused) stopAll();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopAll();
      idleVoices.length = 0;
      context?.close()?.catch(() => {});
      context = null;
    },
  };
}
