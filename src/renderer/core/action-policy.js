const own = (group, key) => group && Object.hasOwn(group, key) ? group[key] : undefined;

// A sip starts in the old pose. Only a resulting C stage permits the special reaction.
export function resolveDrinkAction(actions, { explicitAction, delta, previousStage, nextStage }) {
  if (explicitAction && explicitAction !== 'puke') return explicitAction;
  if (nextStage === 'C' && (explicitAction === 'puke' || delta >= 60)) return 'puke';
  if (delta < 0) {
    const cheers = `cheers_${previousStage}`;
    return own(actions, cheers) ? cheers : `cheers_${nextStage}`;
  }
  const base = `drink_${previousStage}`;
  const tiered = `${base}_${delta <= 18 ? 'mild' : 'high'}`;
  return own(actions, tiered) ? tiered : base;
}

// Only the current pack's active slots can supply clips. actionCodes also lists
// archived assets, and neither an event nor a pack's agentStatus selects files.
export function createActionPolicy({ animations = {}, hasAsset = () => true, random = Math.random } = {}) {
  const actions = own(animations, 'actions');
  const idle = own(animations, 'idle');
  const idleExtras = own(animations, 'idleExtras');
  function active(entry, stem, actionKey, behavior) {
    const file = `webm/${stem}.webm`;
    const clip = (Array.isArray(entry) ? entry : [entry]).find(item => own(item, 'file') === file);
    if (!clip || !hasAsset(file) || clip.behavior !== behavior || clip.sequence) return null;
    // Nodding uses its own seamless bridges. Never follow a substituted action.
    for (const [field, suffix] of [['intro', 'in'], ['outro', 'out']]) {
      if (!clip[field]) continue;
      const key = `cheer_nod_${stem.slice(-1).toUpperCase()}_${suffix}`;
      const bridge = `webm/${stem}_${suffix}.webm`;
      if (!['cheer_nod_a', 'cheer_nod_b'].includes(stem) || clip[field] !== key
          || own(own(actions, key), 'file') !== bridge || !hasAsset(bridge)) return null;
    }
    return { ...clip, actionKey };
  }
  const action = (key, stem = key.toLowerCase()) => active(own(actions, key), stem, key);
  const idleClip = (stage, stem, behavior) => active(own(idle, stage), stem, `idle.${stage}`, behavior);
  const extra = (stage, stem) => active(own(idleExtras, stage), stem, `idleExtras.${stage}`);

  const warnA = action('pokeWarn_A', 'poke_warn_a_v4');
  const warnings = {
    A: [action('pokeWarn_A', 'poke_warn_a_v1'), warnA],
    B: [action('pokeWarn_B', 'poke_warn_b_v4')],
    C: [action('pokeWarn_C', 'poke_warn_c_v1')],
  };
  const working = { A: [action('suggest_A')], B: [action('suggest_B')], C: [action('suggest_C')] };
  const wave = action('taunt_C', 'taunt_c_v1');
  const laugh = action('taunt_C', 'taunt_c_v2');
  const kitten = extra('C', 'poke_warn_c_v3');
  const sheep = action('sheep_daze');
  // The two ear bounces share a source. Draw the family first, then its variant.
  const bounces = [idleClip('B', 'poke_b1_bounce'), extra('B', 'idle_b_b1')].filter(Boolean);
  const pools = {
    error: {
      A: [action('fluster_A_tail'), warnA], B: warnings.B,
      C: [active(own(actions, 'puke'), 'puke_black_c', 'puke_black_C')],
    },
    waiting_choice: {
      A: [...working.A, action('taunt_A', 'taunt_a_v2')], B: working.B, C: [...working.C, wave],
    },
    done: {
      A: [action('yes_A'), action('taunt_A', 'taunt_a_v3')],
      B: [action('yes_B'), action('victory_B_claw')],
      C: [action('yes_C'), laugh],
    },
    thinking: working, working, cpu_high: warnings, ram_high: warnings,
    crave_drink: {
      A: [...working.A, action('taunt_A', 'taunt_a_v1'), action('taunt_A', 'taunt_a_v4')],
      B: [...working.B, action('taunt_B', 'taunt_b_v1')],
    },
    listening: {
      A: [idleClip('A', 'cheer_nod_a')],
      B: [bounces.length ? bounces : null, idleClip('B', 'idle_b_b2'), idleClip('B', 'cheer_nod_b')],
      C: [idleClip('C', 'idle_c_b2_fast'), idleClip('C', 'idle_c_c03'), idleClip('C', 'drunk_sway_c')],
    },
    music_egg: {
      C: [laugh, idleClip('C', 'vfx_rockhand_c', 'edge-pin-any'),
        idleClip('C', 'vfx_shotjuggle_c', 'edge-pin-bottom')],
    },
    ambient_idle: {
      A: [action('bow', 'bow_a'), action('palm_anomaly_A')],
      B: [1, 2, 3].map(n => action('shuffle_B', `shuffle_b_v${n}`)),
      C: [kitten, wave, laugh],
    },
    // A crisis always comes through as concerned or neutral. Both are text only.
    ai_neutral: {}, ai_concerned: {},
    ai_happy: {
      A: [action('headpat_A_head', 'headpat_a_v3'), action('cheers_A')],
      B: [action('headpat_B_head', 'headpat_b_v4'), action('cheers_B'), action('victory_B_claw')],
      C: [laugh, action('cheers_C', 'cheers_c_01')],
    },
    ai_shy: {
      A: [action('fluster_A_confess')], B: [action('fluster_B_confess')],
      C: [action('fluster_C_confess'), kitten],
    },
    ai_surprised: {
      A: [action('fluster_A_face'), action('fluster_A_horns')],
      B: [action('fluster_B_face'), action('fluster_B_horns')],
      C: [action('fluster_C_face'), action('fluster_C_horns')],
    },
    ai_playful: {
      A: [action('taunt_A', 'taunt_a_v1'), action('taunt_A', 'taunt_a_v3'), action('yes_A')],
      B: [action('taunt_B', 'taunt_b_v2'), action('yes_B')],
      C: [wave, action('taunt_C', 'taunt_c_v4'), action('yes_C')],
    },
    ai_sleepy: {
      A: [action('headpat_A_head', 'headpat_a_v3')],
      B: [action('headpat_B_head', 'headpat_b_v3')],
      C: [extra('C', 'idle_c_anchor_v2')],
    },
    ai_confident: {
      A: [action('yes_A'), action('taunt_A', 'taunt_a_v4'), action('cheers_A')],
      B: [action('yes_B'), action('taunt_B', 'taunt_b_v3'), action('cheers_B')],
      C: [action('yes_C'), action('taunt_C', 'taunt_c_v4'), action('cheers_C', 'cheers_c_02')],
    },
  };

  // Exhaust an equal-weight bag before reshuffling. Keep the last pick out of
  // the next draw even across the boundary between bags.
  const history = new Map();
  function draw(pool, key) {
    const available = pool.filter(Boolean);
    if (available.length < 2) return available[0];
    const seen = history.get(key) || [];
    let choices = available.filter(item => !seen.includes(item));
    if (!choices.length) {
      choices = available.filter(item => item !== seen.at(-1));
      seen.length = 0;
    }
    const chosen = choices[Math.floor(random() * choices.length)];
    seen.push(chosen);
    history.set(key, seen);
    return chosen;
  }

  function pick(kind, stage, { lateNight = false } = {}) {
    if (typeof kind !== 'string' || !['A', 'B', 'C'].includes(stage)) return null;
    const pool = own(own(pools, kind), stage);
    if (!pool) return null;
    const key = `${kind}.${stage}`;
    const allowSheep = lateNight && (kind === 'ambient_idle' || kind === 'ai_sleepy');
    const family = draw(allowSheep ? [...pool, sheep] : pool, key);
    const clip = Array.isArray(family) ? draw(family, key + '.bounce') : family;
    return clip ? { ...clip, loop: kind === 'listening' } : null;
  }
  return { pick };
}
