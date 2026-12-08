const files = {
  crickets: 'night_crickets_quiet',
  heart: 'heartbeat_fast_panic',
  gasp: 'panting_heavy_terror',
  fatigue: 'panting_exhausted_loop',
  roar: 'monster_wendigo_roar',
  breach: 'cabin_door_bang_creak',
  knock: 'door_knock_urgent',
  open: 'door_wood_creak_open',
  close: 'door_tavern_slam',
  mud: 'footsteps_snow_crunch',
  wood: 'footsteps_wood_hall',
  fuse: 'fuse_pickup_click',
  generator: 'generator_startup_floodlights',
  gate: 'chainlink_gate_buzz_open',
};

export async function loadSound(manager) {
  const decoder = new OfflineAudioContext(2, 1, 44100);
  const buffers = new Map(await Promise.all(Object.entries(files).map(async ([id, file]) => {
    const url = `./assets/sfx/${file}.mp3`;
    manager.itemStart(url);
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Could not load ${file}: HTTP ${response.status}`);
      return [id, await decoder.decodeAudioData(await response.arrayBuffer())];
    } finally {
      manager.itemEnd(url);
    }
  })));

  let audio;
  let master;
  let muted = false;
  let active = false;
  const loops = new Map();

  function volume(node, value, fade = 0.09) {
    node.gain.setTargetAtTime(value, audio.currentTime, fade);
  }

  function start() {
    if (!audio) {
      audio = new AudioContext();
      master = audio.createGain();
      master.gain.value = 0;
      const limiter = audio.createDynamicsCompressor();
      limiter.threshold.value = -14;
      master.connect(limiter).connect(audio.destination);
    }
    if (audio.state !== 'running') {
      audio.resume().catch((error) => console.warn('Sound could not start:', error.message));
    }
  }

  function create(id, level, rate = 1) {
    const source = audio.createBufferSource();
    source.buffer = buffers.get(id);
    source.playbackRate.value = rate;
    const gain = audio.createGain();
    gain.gain.value = level;
    source.connect(gain).connect(master);
    return { source, gain };
  }

  function loop(id, level) {
    if (!audio) return;
    let channel = loops.get(id);
    if (!channel && level > 0) {
      channel = create(id, 0);
      channel.source.loop = true;
      channel.source.start();
      loops.set(id, channel);
    }
    if (channel && Math.abs((channel.level ?? 0) - level) > 0.012) {
      channel.level = level;
      volume(channel.gain, level, 0.14);
    }
  }

  function play(id, level = 1, { offset = 0, duration, rate = 1 } = {}) {
    if (!audio) return;
    const { source, gain } = create(id, level, rate);
    source.start(0, offset, duration);
    if (duration) {
      gain.gain.setTargetAtTime(0, audio.currentTime + (duration - 0.045) / rate, 0.012);
    }
  }

  function setActive(value) {
    active = value;
    if (master) volume(master, active && !muted ? 0.82 : 0);
  }

  function toggleMute() {
    muted = !muted;
    setActive(active);
    return muted;
  }

  return { start, play, loop, setActive, toggleMute };
}
