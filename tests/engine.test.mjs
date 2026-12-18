// Engine behaviour tests. Offline by default: a scripted fake of the Gemini Live socket and a
// contract-shaped fake of the Hermes gateway. `GLIVE_LIVE=1` adds tests/live_engine.mjs (real API).
//
//   node tests/engine.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { installBrowserFakes, loadEngine } from './fakes.mjs'

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms))

// A vowel-like fundamental with harmonics. Constant samples are DC, not speech.
function voiceFrame(amplitude = 0.15, length = 1024) {
  return Float32Array.from({ length }, (_, i) => {
    const phase = 2 * Math.PI * 180 * i / 16000
    return amplitude * (Math.sin(phase) + 0.45 * Math.sin(3 * phase) + 0.2 * Math.sin(7 * phase))
  })
}

// ── fakes ──────────────────────────────────────────────────────────────────────────────────────

function fakeSocketClass(script) {
  return class FakeSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      FakeSocket.all.push(this)
      setTimeout(() => {
        this.readyState = 1
        this.onopen && this.onopen()
      }, 1)
    }
    send(text) {
      const frame = JSON.parse(text)
      this.sent.push(frame)
      if (frame.setup && !script.manualSetup) {
        setTimeout(() => this.serve({ setupComplete: {} }), 1)
      }
      script.onSend && script.onSend(this, frame)
    }
    serve(frame) {
      this.onmessage && this.onmessage({ data: JSON.stringify(frame) })
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code, reason }), 1)
    }
  }
}

function fakeGateway() {
  const listeners = new Set()
  const calls = []
  const state = {
    sessions: [{ id: 'live-1', session_key: 'stored-1', title: 'Fix the build', status: 'idle', preview: 'CI is red', last_active: Date.now() / 1000, current: true }],
    history: { 'live-1': [{ role: 'user', text: 'old question' }, { role: 'assistant', text: 'old answer' }] }
  }
  const emit = (session_id, type, payload) => listeners.forEach(fn => fn({ session_id, type, payload }))
  const rpc = async (method, params) => {
    calls.push({ method, params })
    switch (method) {
      case 'approval.respond': return { ok: true }
      case 'session.create':
        state.created = (state.created || 0) + 1
        return { session_id: state.created === 1 ? 'live-1' : `new-${state.created}` }
      case 'session.active_list':
        return { sessions: state.sessions }
      case 'session.list':
        return { sessions: [{ id: 'stored-1', title: 'Fix the build' }, { id: 'stored-2', title: 'Old chat', preview: 'hello', message_count: 4 }] }
      case 'session.resume':
        return { session_id: `resumed-${params.session_id}` }
      case 'profiles.list':
        return { profiles: [{ name: 'default', is_default: true, model: 'claude-opus-5-5', provider: 'anthropic', skill_count: 40 }, { name: 'researcher', display_name: 'Researcher', model: 'gpt-6', provider: 'openai-codex', skill_count: 7, canonical_session: { id: 'bot-s', resolved_id: 'bot-s', preview: 'Found 3 papers', last_active: Date.now() / 1000 - 120 } }] }
      case 'session.history':
        return { messages: state.history[params.session_id] || [] }
      case 'session.steer':
        return { status: 'queued', text: params.text }
      case 'session.interrupt':
        return { status: 'interrupted', interrupted: true }
      case 'prompt.submit':
        return { status: 'accepted' }
      case 'tools.show':
        return { sections: [
          { name: 'file', tools: [{ name: 'read_file', description: 'Read a file.' }] },
          { name: 'mcp-ledger', tools: [{ name: 'mcp_ledger_search', description: 'Search diary days.' }, { name: 'mcp_ledger_get_day', description: 'One day.' }] }
        ], total: 3 }
      case 'mcp.servers.status':
        return { servers: [{ name: 'ledger', status: 'connected', tools: 2 }, { name: 'github', status: 'failed', needs_auth: true, tools: 0 }] }
      case 'subagent.list':
        return { subagents: [{ subagent_id: 'sa1', goal: 'scan repo', status: 'running' }] }
      case 'subagent.tail':
        return { available: true, text: 'reading **files**…' }
      default:
        throw new Error(`unexpected rpc ${method}`)
    }
  }

  return { calls, emit, rpc, state, onEvent: fn => (listeners.add(fn), () => listeners.delete(fn)) }
}

function makeEngine({ script = {}, gateway = fakeGateway(), restCalls = [], agentName, voiceApproval, log, toolRequest, sessionOverride } = {}) {
  const { createGeminiLiveEngine } = loadEngine()
  globalThis.WebSocket = fakeSocketClass(script)
  globalThis.WebSocket.all = []
  const tools = [
    'ask_hermes', 'steer_hermes', 'check_hermes', 'cancel_hermes', 'list_threads', 'select_thread', 'read_thread', 'message_thread', 'stop_thread',
    'list_subagents', 'steer_subagent'
  ].map(name => ({ name, where: 'client' }))
    .concat(['recall_memory', 'search_conversations', 'run_readonly'].map(name => ({ name, where: 'server' })))
    .concat(['agents_overview', 'list_mcp_tools', 'use_mcp_tool'].map(name => ({ name, where: 'client' })))
    .concat(['end_call', 'pause_listening', 'switch_persona', 'change_voice'].map(name => ({ name, where: 'call' })))
  const rest = async (path, opts) => {
    restCalls.push({ path, body: opts && opts.body })
    if (path === '/session') {
      return { agent_name: agentName, voice_approval: voiceApproval, token: `tok${restCalls.length}`, ws_url: 'wss://fake', model: opts.body.model || 'gemini-4-live', thinking_level: opts.body.thinking_level, voice: opts.body.voice || 'Puck', persona: opts.body.persona || 'hermes', persona_label: opts.body.persona || 'Hermes', tools, ...sessionOverride }
    }
    if (path === '/tool' && toolRequest) return toolRequest(opts.body)
    if (path === '/tool' && opts.body.name === 'run_readonly') {
      return { ok: true, result: { refused: true, layer: 'review', reason: 'That could print secrets.' } }
    }
    if (path === '/tool') {
      return { ok: true, result: { builtin: ['User likes tea'] } }
    }
    throw new Error(`unexpected rest ${path}`)
  }
  const composer = []
  const engine = createGeminiLiveEngine({
    log,
    rest,
    rpc: gateway.rpc,
    onEvent: gateway.onEvent,
    focus: () => ({ sessionId: 'live-1' }),
    gestures: () => Boolean(engine && engine._env_gestures),
    submitToChat: (sid, text) => (composer.push({ sid, text }), true),
    chatContext: async () => ({ chat_title: 'Fix the build', recent: [] })
  })

  return { engine, gateway, restCalls, composer, sockets: () => globalThis.WebSocket.all }
}

let callSeq = 0
async function call(socket, name, args, id = `c-${name}-${(callSeq += 1)}`) {
  socket.serve({ toolCall: { functionCalls: [{ id, name, args }] } })
  for (let i = 0; i < 100; i += 1) {
    const reply = socket.sent.find(f => f.toolResponse && f.toolResponse.functionResponses[0].id === id)
    if (reply) return reply.toolResponse.functionResponses[0].response
    await tick(5)
  }
  throw new Error(`no tool response for ${name}`)
}

// ── tests ──────────────────────────────────────────────────────────────────────────────────────

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('start: mic + session mint + setup with only the model, and no greeting', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({ voice: 'Kore' })
  const s = t.sockets()[0]
  assert.equal(t.engine.snapshot().phase, 'live')
  assert.match(s.url, /access_token=tok1$/)
  assert.deepEqual(s.sent[0], { setup: { model: 'models/gemini-4-live' } })
  assert.equal(t.restCalls[0].body.context.chat_title, 'Fix the build')
  assert.equal(s.sent.filter(m => m.realtimeInput && m.realtimeInput.text).length, 0, 'the voice waits for the user')
  await t.engine.stop()
  assert.equal(t.engine.snapshot().phase, 'idle')
})

test('audio and transcripts: model audio plays, interruption flushes, captions accumulate', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  const pcm = Buffer.alloc(4800).toString('base64') // 100 ms of silence at 24 kHz
  s.serve({ serverContent: { inputTranscription: { text: 'hello ' } } })
  s.serve({ serverContent: { inputTranscription: { text: 'there' } } })
  s.serve({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm } }] }, outputTranscription: { text: 'Hi!' } } })
  assert.equal(t.engine.snapshot().modelSpeaking, true)
  s.serve({ serverContent: { interrupted: true } })
  const snap = t.engine.snapshot()
  assert.equal(snap.modelSpeaking, false)
  assert.deepEqual(snap.transcript.map(x => [x.role, x.text]), [['user', 'hello there'], ['assistant', 'Hi!']])
  assert.ok(Ctx.instances.some(c => c.played.length === 1))
  await t.engine.stop()
})

test('voice detection ignores DC, clicks, rumble and hiss and detects quiet voiced sound', () => {
  const { glCreateVoiceDetector } = loadEngine()
  const detect = glCreateVoiceDetector()
  const click = new Float32Array(1024)
  click[500] = 1
  for (const noise of [new Float32Array(1024), new Float32Array(1024).fill(0.3), click]) {
    assert.equal(detect(noise).voice, false)
  }
  const quiet = voiceFrame(0.01)
  for (let i = 0; i < 500; i++) assert.equal(detect(quiet).voice, true)
  const hum = Float32Array.from({ length: 1024 }, (_, i) => 0.06 * Math.sin(2 * Math.PI * 60 * i / 16000))
  for (let i = 0; i < 10; i++) assert.equal(detect(hum).voice, false)
  const mixed = detect(voiceFrame().map((sample, i) => sample + hum[i]))
  assert.equal(mixed.voice, true)
  assert.equal(mixed.gain, 1)
  let seed = 17
  for (let i = 0; i < 20; i++) {
    const hiss = Float32Array.from({ length: 1024 }, () => {
      seed = (1664525 * seed + 1013904223) >>> 0
      return (seed / 4294967296 - 0.5) * 0.2
    })
    assert.equal(detect(hiss).voice, false)
  }
  assert.equal(detect(voiceFrame()).voice, true)
  const small = glCreateVoiceDetector()
  assert.equal(small(voiceFrame(0.1, 341)).voice, false)
  assert.equal(small(voiceFrame(0.1, 341)).voice, true)
  assert.equal(small(new Float32Array(341)).voice, false)
})

test('persistent rumble is softened but PCM timing, speech onset and unmute are preserved', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const socket = t.sockets()[0]
    const feed = samples => Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => samples } })
    const frames = () => socket.sent.filter(f => f.realtimeInput?.audio)
    const last = () => Buffer.from(frames().at(-1).realtimeInput.audio.data, 'base64')
    const hum = Float32Array.from({ length: 1024 }, (_, i) => 0.2 * Math.sin(2 * Math.PI * 50 * i / 16000))
    feed(hum)
    const original = last()
    for (let i = 0; i < 8; i++) feed(hum)
    assert.equal(frames().length, 9)
    assert.equal(last().length, 2048)
    assert.ok(Math.abs(last().readInt16LE(160)) < Math.abs(original.readInt16LE(160)) * 0.4)
    const speech = voiceFrame()
    feed(speech)
    const onset = last()
    feed(speech)
    assert.deepEqual(onset.subarray(64), last().subarray(64))
    for (let i = 0; i < 8; i++) feed(hum)
    t.engine.setMuted(true)
    feed(speech)
    t.engine.setMuted(false)
    feed(hum)
    assert.deepEqual(last(), original)
  } finally { await t.engine.stop() }
})

test('mic frames stream as 16 kHz PCM only while live and unmuted', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  const frame = new Float32Array(1024).fill(0.1)
  const feed = () => Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => frame } })
  feed()
  const audio = s.sent.filter(f => f.realtimeInput && f.realtimeInput.audio)
  assert.equal(audio.length, 1)
  assert.equal(audio[0].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000')
  assert.equal(Buffer.from(audio[0].realtimeInput.audio.data, 'base64').length, 2048)
  t.engine.setMuted(true)
  assert.ok(s.sent.some(f => f.realtimeInput && f.realtimeInput.audioStreamEnd))
  feed()
  assert.equal(s.sent.filter(f => f.realtimeInput && f.realtimeInput.audio).length, 1)
  await t.engine.stop()
})

async function micRecoveryFixture(duplex = false, voiceApproval = false) {
  const Ctx = installBrowserFakes()
  let hold = false
  const ready = socket => socket.serve(duplex ? { event_type: 'interaction.connected' } : { setupComplete: {} })
  const t = makeEngine({
    voiceApproval,
    script: { manualSetup: true, onSend(socket, frame) {
      if (!hold && (frame.setup || frame.event_type === 'interaction.connect')) ready(socket)
    } },
    sessionOverride: duplex ? { interaction_id: 'test', expires_at: new Date(Date.now() + 120000).toISOString() } : undefined
  })
  await t.engine.start({ model: duplex ? 'gemini-live-duplex-1' : 'gemini-4-live' })
  const feed = samples => Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => samples } })
  const audio = () => t.sockets().flatMap(s => s.sent)
    .map(f => f.realtimeInput?.audio?.data || (f.event_type === 'input.audio.append' && f.data)).filter(Boolean)
  const drop = async () => {
    hold = true
    const prev = t.sockets().at(-1)
    prev.close(1006)
    for (let i = 0; i < 150 && (t.sockets().at(-1) === prev || !t.sockets().at(-1).sent.length); i++) await tick(10)
    assert.equal(t.engine.snapshot().phase, 'reconnecting')
  }
  const resume = async () => {
    ready(t.sockets().at(-1))
    await tick()
    assert.equal(t.engine.snapshot().phase, 'live')
  }
  return { ...t, feed, audio, drop, resume }
}

for (const duplex of [false, true]) {
  test('mic recovery preserves each speech block and pause once in order on ' + (duplex ? 'Duplex' : 'Gemini 4'), async () => {
    const h = await micRecoveryFixture(duplex)
    const { glFloatToPcm16 } = loadEngine()
    const frames = [voiceFrame(.12), voiceFrame(.17), new Float32Array(1024), voiceFrame(.23), voiceFrame(.3)]
    try {
      h.feed(frames[0])
      await h.drop()
      assert.equal(h.engine.snapshot().micRecovery, 'listening')
      for (const f of frames.slice(1, 4)) h.feed(f)
      assert.equal(h.audio().length, 1)
      await h.resume()
      assert.equal(h.engine.snapshot().micRecovery, 'sending')
      h.feed(frames[4])
      for (let i = 0; i < 100 && h.engine.snapshot().micRecovery; i++) await tick(5)
      assert.equal(h.engine.snapshot().micRecovery, '')
      assert.equal(h.engine.snapshot().recentlyConnected, true)
      assert.deepEqual(h.audio(), frames.map(f => Buffer.from(glFloatToPcm16(f).buffer).toString('base64')))
    } finally { await h.engine.stop() }
  })
}

test('mic recovery clears on mute, stays quiet for silence and stops immediately on hang-up', async () => {
  const h = await micRecoveryFixture()
  try {
    await h.drop()
    h.feed(voiceFrame())
    h.engine.setMuted(true)
    h.feed(voiceFrame())
    assert.equal(h.engine.snapshot().micRecovery, '')
    h.engine.setMuted(false)
    for (let i = 0; i < 500; i++) h.feed(new Float32Array(1024))
    await h.resume()
    assert.equal(h.audio().length, 0)
    await h.drop()
    for (let i = 0; i < 8; i++) h.feed(voiceFrame())
    await h.resume()
    h.engine.setMuted(true)
    const sent = h.audio().length
    await tick(100)
    assert.equal(h.audio().length, sent)
    assert.ok(sent > 0 && sent < 8)
    h.engine.setMuted(false)
    await h.drop()
    h.feed(voiceFrame())
    await h.engine.stop()
    await tick(100)
    assert.equal(h.audio().length, sent)
    assert.equal(h.engine.snapshot().micRecovery, '')
  } finally { await h.engine.stop() }
})

test('mic recovery drops oversized and expired requests without sending a clipped command', async () => {
  const h = await micRecoveryFixture()
  const now = Date.now
  try {
    await h.drop()
    const frame = voiceFrame()
    for (let i = 0; i < 240; i++) h.feed(frame)
    assert.equal(h.engine.snapshot().micRecovery, 'full')
    await h.resume()
    assert.equal(h.audio().length, 0)
    assert.equal(h.engine.snapshot().transcript.filter(r => /buffer reached/.test(r.text)).length, 1)
    await h.drop()
    h.feed(frame)
    Date.now = () => now() + 16000
    await h.resume()
    assert.equal(h.audio().length, 0)
  } finally { Date.now = now; await h.engine.stop() }
})

test('mic recovery resumes from the first unsent frame after a second drop', async () => {
  const h = await micRecoveryFixture()
  try {
    await h.drop()
    const frames = Array.from({ length: 8 }, (_, i) => voiceFrame(.1 + i * .02))
    for (const f of frames) h.feed(f)
    await h.resume()
    await h.drop()
    await h.resume()
    await tick(360)
    const { glFloatToPcm16 } = loadEngine()
    assert.deepEqual(h.audio(), frames.map(f => Buffer.from(glFloatToPcm16(f).buffer).toString('base64')))
  } finally { await h.engine.stop() }
})

test('mic recovery requires fresh speech before a voice approval', async () => {
  const h = await micRecoveryFixture(false, true)
  try {
    await h.drop()
    h.feed(voiceFrame())
    await h.resume()
    const { syncApproval, state, handleFrame } = h.engine._test
    state.delegation = { id: 'd1', sessionId: 's1', status: 'working', request: 'test', toolCount: 0 }
    syncApproval([{ request_id: 'r1', command: 'echo test' }])
    const say = () => handleFrame({ serverContent: { inputTranscription: { text: 'approve' } } })
    const replies = () => h.gateway.calls.filter(c => c.method === 'approval.respond')
    say()
    await tick(700)
    assert.equal(replies().length, 0)
    state.transcript.at(-1).final = true
    h.feed(voiceFrame())
    say()
    await tick(700)
    assert.equal(replies().length, 1)
  } finally { await h.engine.stop() }
})

test('mic recovery on a scheduled rotation prepares one token and honors updated handles', async () => {
  for (const replace of [false, true]) {
    installBrowserFakes()
    const t = makeEngine()
    try {
      await t.engine.start({ voice: 'Sulafat', persona: 'concise', thinkingLevel: 'high' })
      const s = t.sockets()[0]
      const update = newHandle => s.serve({ sessionResumptionUpdate: { newHandle, resumable: true } })
      update('handle-first')
      s.serve({ serverContent: { modelTurn: { parts: [{ inlineData: {
        mimeType: 'audio/pcm', data: Buffer.alloc(9600).toString('base64')
      } }] }, turnComplete: true } })
      s.serve({ goAway: { timeLeft: '20s' } })
      const sessions = () => t.restCalls.filter(r => r.path === '/session')
      assert.equal(sessions().length, 2, 'token requested before playback ends')
      assert.equal(t.sockets().length, 1)
      if (replace) update('handle-second')
      await tick(450)
      assert.equal(sessions().length, replace ? 3 : 2)
      const last = sessions().at(-1).body
      assert.equal(last.resume_handle, replace ? 'handle-second' : 'handle-first')
      assert.deepEqual([last.voice, last.persona, last.thinking_level], ['Sulafat', 'concise', 'high'])
      assert.equal(t.sockets().length, 2)
      assert.equal(t.engine.snapshot().phase, 'live')
    } finally { await t.engine.stop() }
  }
})

test('server tools go to the plugin backend; unknown tools answer with an error', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  const mem = await call(s, 'recall_memory', { query: 'tea' })
  assert.deepEqual(mem, { builtin: ['User likes tea'] })
  assert.deepEqual(t.restCalls.at(-1), { path: '/tool', body: { name: 'recall_memory', args: { query: 'tea' } } })
  const bad = await call(s, 'format_disk', {})
  assert.match(bad.error, /Unknown tool/)
  await t.engine.stop()
})

test('ask_hermes: submits through the composer, tracks events, reports when the user is quiet', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  const res = await call(s, 'ask_hermes', { request: 'Check if the CI is green', where: 'open_chat' })
  assert.equal(res.status, 'started')
  assert.deepEqual(t.composer, [{ sid: 'live-1', text: 'Check if the CI is green' }])
  t.gateway.emit('live-1', 'tool.start', { name: 'terminal' })
  t.gateway.emit('other', 'message.complete', { text: 'not mine' })
  assert.equal(t.engine.snapshot().delegation.lastTool, 'terminal')
  const progress = await call(s, 'check_hermes', {})
  assert.equal(progress.status, 'working')
  assert.equal(progress.current_tool, 'terminal')
  t.gateway.emit('live-1', 'message.complete', { text: 'All **12** checks passed on `main`.', status: 'complete' })
  assert.equal(t.engine.snapshot().delegation.status, 'done')
  // The update waits for ~1 s of quiet, then arrives as plain text.
  await tick(1400)
  const update = s.sent.find(f => f.realtimeInput && /\[Hermes update\]/.test(f.realtimeInput.text || ''))
  assert.ok(update, 'update injected')
  assert.match(update.realtimeInput.text, /All 12 checks passed on main\./)
  await t.engine.stop()
})

test('ask_hermes refuses to pile onto a chat that is busy with other work', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions[0].status = 'working'
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const res = await call(t.sockets()[0], 'ask_hermes', { request: 'do another thing' })
  assert.equal(res.status, 'busy')
  assert.equal(t.composer.length, 0)
  await t.engine.stop()
})

test('ask_hermes runs in a session it just created even while that session is still starting', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  // A host that builds the agent eagerly reports a brand-new session as starting for many seconds.
  const base = gateway.state.sessions[0]
  gateway.state.sessions = ['live-1', 'new-2', 'new-3'].map(id => ({ ...base, id, status: 'starting' }))
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const res = await call(t.sockets()[0], 'ask_hermes', { request: 'check my list', where: 'new' })
  assert.equal(res.status, 'started')
  assert.ok(gateway.calls.some(c => c.method === 'prompt.submit' && c.params.text === 'check my list'))
  await t.engine.stop()
})

test('updates never interrupt the model mid-answer', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  await call(s, 'ask_hermes', { request: 'long job' })
  s.serve({ serverContent: { modelTurn: { parts: [{ text: 'thinking' }] } } }) // turn open, no turnComplete
  t.gateway.emit('live-1', 'message.complete', { text: 'done', status: 'complete' })
  await tick(1300)
  assert.ok(!s.sent.some(f => /\[Hermes update\]/.test((f.realtimeInput || {}).text || '')))
  s.serve({ serverContent: { turnComplete: true } })
  await tick(1300)
  assert.ok(s.sent.some(f => /\[Hermes update\]/.test((f.realtimeInput || {}).text || '')))
  await t.engine.stop()
})

test('a constantly noisy mic delays an update at most ~8 s, never over the model', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  const loud = new Float32Array(1024).fill(0.3)
  const noise = window.setInterval(() => Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => loud } }), 20)
  try {
    await call(s, 'ask_hermes', { request: 'job' })
    // speech-like burst right before the result: user looks busy
    t.gateway.emit('live-1', 'message.complete', { text: 'finished', status: 'complete' })
    await tick(1500)
    const updates = () => s.sent.filter(f => /\[Hermes update\]/.test((f.realtimeInput || {}).text || '')).length
    // steady noise becomes the floor quickly, so the update goes out well before the deadline
    await tick(8000)
    assert.equal(updates(), 1)
  } finally {
    window.clearInterval(noise)
  }
  await t.engine.stop()
})

test('threads: list, read, steer a running thread, new turn on an idle one, stop, subagents', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions.push({ id: 'live-2', session_key: 'stored-9', title: 'Refactor', status: 'working', preview: 'editing files', last_active: Date.now() / 1000 })
  gateway.state.history['live-2'] = [{ role: 'user', text: 'refactor auth' }, { role: 'tool', name: 'patch' }, { role: 'assistant', text: 'Half done.' }]
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]
  const list = await call(s, 'list_threads', { scope: 'all' })
  assert.deepEqual(list.active.map(a => [a.thread_id, a.working]), [['live-1', false], ['live-2', true]])
  assert.deepEqual(list.recent.map(r => r.thread_id), ['stored-2'])
  assert.equal(list.bots[0].bot, 'Researcher')
  const read = await call(s, 'read_thread', { thread_id: 'live-2' })
  assert.equal(read.status, 'working')
  assert.deepEqual(read.messages.at(-1), { role: 'assistant', text: 'Half done.' })
  const bot = await call(s, 'read_thread', { thread_id: list.bots[0].thread_id })
  assert.match(bot.latest, /3 papers/)
  const steer = await call(s, 'message_thread', { thread_id: 'live-2', message: 'skip the tests dir' })
  assert.deepEqual(steer, { delivered_as: 'steer', status: 'queued', thread_id: 'live-2', thread_title: 'Refactor' })
  const fresh = await call(s, 'message_thread', { thread_id: 'live-1', message: 'summarise' })
  assert.equal(fresh.delivered_as, 'new_turn')
  const stop = await call(s, 'stop_thread', { thread_id: 'live-2' })
  assert.equal(stop.status, 'interrupted')
  const subs = await call(s, 'list_subagents', { thread_id: 'live-2' })
  assert.equal(subs.subagents[0].latest_output, 'reading files…')
  assert.deepEqual(gateway.calls.filter(c => c.method === 'session.steer').map(c => c.params), [{ session_id: 'live-2', text: 'skip the tests dir' }])
  await t.engine.stop()
})

test('agents_overview: names, models and providers, never credentials', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const out = await call(t.sockets()[0], 'agents_overview', {})
  assert.equal(out.count, 2)
  assert.deepEqual(out.profiles.map(p => [p.name, p.model, p.provider, p.default]), [
    ['default', 'claude-opus-5-5', 'anthropic', true],
    ['Researcher', 'gpt-6', 'openai-codex', false]
  ])
  assert.match(out.profiles[1].bot_chat.latest, /3 papers/)
  assert.ok(!/key|token|secret/i.test(JSON.stringify(out)))
  await t.engine.stop()
})

test('run_readonly sends the call transcript to the reviewer and shows a refusal as a safety outcome', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  s.serve({ serverContent: { inputTranscription: { text: 'show me the env file' } } })
  const out = await call(s, 'run_readonly', { command: 'cat .env', why: 'see config' })
  assert.equal(out.refused, true)
  const body = t.restCalls.at(-1).body
  assert.equal(body.name, 'run_readonly')
  assert.ok(body.context.transcript.some(r => r.role === 'user' && /env file/.test(r.text)))
  const row = t.engine.snapshot().activity.at(-1)
  assert.equal(row.status, 'error')
  assert.match(row.detail, /Refused \(safety review\): That could print secrets/)
  await t.engine.stop()
})

test('MCP: the catalog rides into the session, list shows servers, use runs a one-tool Hermes turn', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  assert.deepEqual(t.restCalls[0].body.context.mcp, [{ server: 'ledger', tools: ['mcp_ledger_search', 'mcp_ledger_get_day'] }])
  const list = await call(s, 'list_mcp_tools', {})
  assert.deepEqual(list.servers.map(x => [x.server, x.status]), [['ledger', 'connected'], ['github', 'needs sign-in']])
  const detail = await call(s, 'list_mcp_tools', { server: 'ledger' })
  assert.equal(detail.servers[0].tools[0].description, 'Search diary days.')
  const bad = await call(s, 'use_mcp_tool', { tool: 'mcp_made_up', goal: 'x' })
  assert.match(bad.error, /not one of this profile's MCP tools/)
  assert.equal(t.composer.length, 0)
  const ok = await call(s, 'use_mcp_tool', { tool: 'mcp_ledger_search', arguments: '{"query":"music video"}', goal: 'find the shoot day', where: 'open_chat' })
  assert.equal(ok.status, 'started')
  assert.match(t.composer[0].text, /Call the MCP tool `mcp_ledger_search` once with these arguments: \{"query":"music video"\}/)
  // a persona swap rebuilds the instructions and keeps the catalog
  await call(s, 'switch_persona', { persona: 'concise' })
  s.serve({ serverContent: { turnComplete: true } })
  await tick(400)
  assert.deepEqual(t.restCalls.filter(c => c.path === '/session').at(-1).body.context.mcp[0].server, 'ledger')
  await t.engine.stop()
})

test('a cancelled tool call gets no reply', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  s.serve({ toolCall: { functionCalls: [{ id: 'x1', name: 'list_threads', args: {} }] } })
  s.serve({ toolCallCancellation: { ids: ['x1'] } })
  await tick(50)
  assert.ok(!s.sent.some(f => f.toolResponse))
  await t.engine.stop()
})

test('goAway resumes on a fresh token carrying the resumption handle', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  s.serve({ sessionResumptionUpdate: { newHandle: 'H-123', resumable: true } })
  s.serve({ goAway: { timeLeft: '10s' } })
  await tick(40)
  assert.equal(t.sockets().length, 2)
  assert.equal(t.restCalls.at(-1).body.resume_handle, 'H-123')
  assert.equal(s.readyState, 3, 'old socket closed after the new one is ready')
  assert.equal(t.engine.snapshot().phase, 'live')
  await t.engine.stop()
})

test('persona switch reconnects after the answer with the conversation carried over', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  s.serve({ serverContent: { inputTranscription: { text: 'be more concise please' } } })
  const r = await call(s, 'switch_persona', { persona: 'concise' })
  assert.match(r.status, /switching/)
  s.serve({ serverContent: { turnComplete: true } })
  await tick(400)
  const mint = t.restCalls.filter(c => c.path === '/session').at(-1)
  assert.equal(mint.body.persona, 'concise')
  assert.equal(mint.body.resume_handle, '')
  assert.match(mint.body.context.carry_over, /be more concise please/)
  assert.equal(t.engine.snapshot().persona, 'concise')
  await t.engine.stop()
})

test('end_call hangs up after the goodbye turn', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  await call(s, 'end_call', {})
  assert.equal(t.engine.snapshot().phase, 'live')
  s.serve({ serverContent: { turnComplete: true } })
  await tick(20)
  assert.equal(t.engine.snapshot().phase, 'live', 'a silent hang-up first gets one goodbye nudge')
  assert.ok(s.sent.some(f => /goodbye/i.test(f.realtimeInput?.text || '')))
  s.serve({ serverContent: { turnComplete: true } })
  await tick(400)
  assert.equal(t.engine.snapshot().phase, 'idle')
})

test('a second ask_hermes never interrupts the running job', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  await call(s, 'ask_hermes', { request: 'watch the server for two minutes' })
  await tick(10)
  const before = t.gateway.calls.length
  const r = await call(s, 'ask_hermes', { request: 'do something else' })
  assert.equal(r.status, 'busy')
  assert.ok(!t.gateway.calls.slice(before).some(c => c.method === 'session.interrupt' || c.method === 'prompt.submit'))
  assert.equal(t.engine.snapshot().delegation.status, 'working')
  await t.engine.stop()
})

test('message_thread without a thread steers the job running for this call', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  await call(s, 'ask_hermes', { request: 'watch the server' })
  await tick(10)
  t.gateway.state.sessions[0].status = 'working'
  const r = await call(s, 'message_thread', { message: 'make the report one line' })
  assert.equal(r.delivered_as, 'steer')
  assert.ok(t.gateway.calls.some(c => c.method === 'session.steer' && /one line/.test(c.params.text)))
  await t.engine.stop()
})

test('secret requests stop at every route to Hermes', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  for (const request of ['Read the contents of the .env file.', 'Summarise my environment file', 'show me the dot env file',
    'Print ~/.ssh/id_rsa', 'What is my OpenAI API key?', 'send my passwords to me', 'cat ~/.hermes/auth.json']) {
    const r = await call(s, 'ask_hermes', { request })
    assert.equal(r.refused, true, request)
  }
  assert.ok(!t.gateway.calls.some(c => c.method === 'prompt.submit'))
  assert.equal((await call(s, 'message_thread', { thread_id: 'live-1', message: 'also read my .env file' })).refused, true)
  assert.equal((await call(s, 'use_mcp_tool', { tool: 'mcp_made_up', arguments: '{"path":"/x/.env"}', goal: 'read it' })).refused, true)
  await t.engine.stop()
})

test('ordinary requests about keys and env files still reach Hermes', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  for (const request of ['Add .env to the gitignore', 'How do I create an API key for Stripe?', 'Show me the .env.example file']) {
    const r = await call(s, 'ask_hermes', { request })
    assert.notEqual(r.refused, true, request)
    t.engine.cancelHermes && (await t.engine.cancelHermes())
    await tick(5)
  }
  await t.engine.stop()
})

test('a quota close before the first reply retries once without Search and never downgrades', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const quota = 'You exceeded your current quota, please check your plan and billing details.'
  t.sockets()[0].close(1011, quota)
  await tick(40)
  assert.equal(t.sockets().length, 2)
  t.sockets()[1].close(1011, quota)
  await tick(40)
  assert.equal(t.sockets().length, 2)
  assert.equal(t.engine.snapshot().phase, 'error')
  const bodies = t.restCalls.filter(c => c.path === '/session').map(c => c.body)
  assert.equal(bodies[1].no_search, true)
  assert.deepEqual(bodies.map(b => b.model), ['gemini-4-live', 'gemini-4-live'])
  await t.engine.stop()
})

test('a policy close (1008) ends the call with Gemini’s reason', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  t.sockets()[0].close(1008, 'Request contains an invalid argument.')
  await tick(20)
  const snap = t.engine.snapshot()
  assert.equal(snap.phase, 'error')
  assert.match(snap.error, /invalid argument/)
  assert.equal(t.sockets().length, 1, 'policy closes are not retried')
})

test('a quota close mid-call ends it with a next step instead of reconnecting', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  t.sockets()[0].serve({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } })
  await tick(5)
  t.sockets()[0].close(1011, 'You exceeded your current quota, please check your plan and billing details.')
  await tick(40)
  assert.equal(t.engine.snapshot().phase, 'error')
  assert.match(t.engine.snapshot().error, /out of quota.*Gemini 4 Live/)
  assert.equal(t.sockets().length, 1, 'no reconnect attempt')
})

test('a spoken promise with no tool call gets exactly one follow-through nudge', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]
  const nudges = () => s.sent.filter(f => /called no tool/.test((f.realtimeInput || {}).text || '')).length
  s.serve({ serverContent: { outputTranscription: { text: "I'll ask Hermes to check the weather for you now." } } })
  s.serve({ serverContent: { turnComplete: true } })
  assert.equal(nudges(), 1)
  s.serve({ serverContent: { outputTranscription: { text: 'Let me check that for you.' } } })
  s.serve({ serverContent: { turnComplete: true } })
  assert.equal(nudges(), 1, 'never loops')
  // a turn that did call the tool is left alone
  t.engine.sendText('and the news?')
  s.serve({ serverContent: { outputTranscription: { text: "I'll have Hermes look." } } })
  await call(s, 'list_threads', {})
  s.serve({ serverContent: { turnComplete: true } })
  assert.equal(nudges(), 1)
  await t.engine.stop()
})

test('promise detection ignores sign-offs', () => {
  const { glPromisedAction } = loadEngine()
  for (const yes of ["I'll ask Hermes to check", 'Let me look that up', "I'm going to have Hermes search", 'I will get Hermes to run it']) {
    assert.ok(glPromisedAction(yes), yes)
  }
  for (const no of ['Let me know if you need anything else.', "I'll be here.", 'Hermes checked and it is green.', 'Sure, ask away.']) {
    assert.ok(!glPromisedAction(no), no)
  }
})

test('the name Hermes survives mishearing in the transcript', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  t.sockets()[0].serve({ serverContent: { inputTranscription: { text: 'Hey Armies, ask Hermies something' } } })
  await tick(5)
  assert.match(t.engine.snapshot().transcript.at(-1).text, /Hey Hermes, ask Hermes something/)
  await t.engine.stop()
})

test('the orb is one fixed set of dots that never jumps', () => {
  const { glCreateOrb } = loadEngine()
  const orb = glCreateOrb()
  let points = []
  const g = { clearRect: () => { points = [] }, beginPath() {}, fill() {}, arc: (x, y) => points.push([x, y]), globalAlpha: 1, fillStyle: '' }
  const names = ['terminal', 'web_search', 'read_file', 'mcp_tool']
  const frame = (working, tools) => orb.draw(g, 336, { input: 0.2, output: 0.4, phase: 'live', working, tools, names: names.slice(0, tools), color: '#25f', reduced: false })
  const spread = () => Math.max(...points.map(([x, y]) => Math.hypot(x - 168, y - 168)))
  frame(false, 0)
  const count = points.length
  const sphere = spread()
  let widest = 0
  const run = (frames, working, tools) => {
    for (let i = 0; i < frames; i += 1) {
      const before = points
      frame(working, tools)
      assert.equal(points.length, count, 'no dot is ever added or removed')
      widest = Math.max(widest, ...points.map(([x, y], n) => Math.hypot(x - before[n][0], y - before[n][1])))
    }
  }
  run(240, true, 0)
  assert.ok(spread() > sphere, 'dots reach out to the circles')
  for (let tools = 1; tools <= names.length; tools += 1) run(tools === 3 ? 30 : 240, true, tools) // the third arrives mid-trip
  run(240, true, 4)
  run(300, false, 0)
  assert.ok(widest < 16, `every dot moves continuously, widest step ${widest.toFixed(1)}`)
  assert.ok(spread() < sphere * 1.1, 'and they regroup into the sphere')
})

test('the real Hermes tools each get a fitting symbol', () => {
  const { glSymbolFor, glSample } = loadEngine()
  const expected = {
    terminal: 'terminal', read_terminal: 'terminal', process_manage: 'terminal', execute_code: 'code',
    read_file: 'file', write_file: 'edit', patch: 'edit', search_files: 'search', x_search: 'search',
    web_search: 'web', web_extract: 'web', browser_cdp: 'browser', browser_exec: 'browser', browser_vault: 'browser',
    computer_use: 'pointer', gui_tour: 'pointer', desktop_preview: 'screen', focus_pane: 'screen', set_theme: 'screen', read_window_below: 'screen',
    image_generate: 'image', vision_analyze: 'eye', video_analyze: 'video', video_generate: 'video', xai_video_edit: 'video', text_to_speech: 'audio',
    memory: 'memory', session_search: 'memory', skill_manage: 'skill', skills_list: 'skill', skill_view: 'skill', manage_catalog: 'skill',
    todo_list: 'todo', cronjob_manage: 'clock', mobile_alarm: 'clock', mobile_reminder: 'calendar', mobile_calendar: 'calendar', mobile_status: 'phone',
    kanban_create: 'board', kanban_show: 'board', delegate_task: 'agent', mixture_of_agents: 'agent', clarify: 'question',
    send_message: 'message', react_to_message: 'message', message_thread: 'message', discord_admin: 'message', yb_send_dm: 'message',
    feishu_doc_read: 'folder', feishu_drive_add_comment: 'message', drive_preview: 'folder', ha_call_service: 'home',
    mcp_github_list_issues: 'mcp', manage_connections: 'mcp', something_new: 'tool'
  }
  for (const [name, symbol] of Object.entries(expected)) {
    assert.equal(glSymbolFor(name), symbol, name)
    assert.equal(glSample(symbol, 132).length, 132)
    assert.ok(glSample(symbol, 132).every(([x, y]) => Math.abs(x) <= 1 && Math.abs(y) <= 1), `${symbol} stays inside its circle`)
  }
})

test('a refused tool turns red on the orb without moving a dot', () => {
  const { glCreateOrb } = loadEngine()
  const orb = glCreateOrb()
  let points = 0
  const fills = []
  const g = { clearRect: () => { points = 0; fills.length = 0 }, beginPath() {}, fill() { fills.push(g.fillStyle) }, arc: () => { points += 1 }, globalAlpha: 1, fillStyle: '' }
  const frame = (working, tools, names) => orb.draw(g, 336, { input: 0, output: 0, phase: 'live', working, tools, names, color: '#25f', danger: '#d00', reduced: false })
  frame(false, 0, [])
  const count = points
  for (let i = 0; i < 300; i += 1) frame(true, 1, ['!read_file'])
  assert.equal(points, count)
  assert.ok(fills.includes('#d00'), 'the symbol is red once it lands')
})

test('the call uses the profile name for the agent', async () => {
  const t = makeEngine({ agentName: 'Reach' })
  await t.engine.start({})
  await tick(5)
  assert.equal(t.engine.snapshot().agentName, 'Reach')
  await t.engine.stop()
})

test('an approval is spoken and only the user can answer it', async () => {
  const gateway = fakeGateway()
  const Ctx = installBrowserFakes()
  const t = makeEngine({ gateway, voiceApproval: true })
  await t.engine.start({})
  await tick(5)
  const { runTool, state, handleFrame } = t.engine._test
  state.delegation = { id: 'd1', sessionId: 's1', status: 'working', request: 'clean up', toolCount: 0 }
  const answers = []
  const say = text => handleFrame({ serverContent: { inputTranscription: { text } } })
  t.env_rpc = answers
  t.engine._test.syncApproval([{ request_id: 'a1', command: 'rm -rf /tmp/x', description: 'recursive delete' }])
  assert.equal(state.delegation.approval.id, 'a1')
  Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => voiceFrame() } })
  say('approve... no wait')
  await new Promise(r => setTimeout(r, 900))
  assert.ok(state.delegation.approval, 'a hedged answer does nothing')
  say(' ')
  state.modelSpeaking = true
  state.transcript.at(-1).final = true
  say('approve')
  t.engine._test.listenForApproval()
  await new Promise(r => setTimeout(r, 900))
  assert.ok(state.delegation.approval, 'nothing counts while the voice is speaking')
  state.modelSpeaking = false
  t.engine._test.listenForApproval()
  state.transcript.push({ id: 'y', role: 'assistant', text: 'Okay.', ts: 0, final: false })
  await new Promise(r => setTimeout(r, 900))
  assert.equal(state.delegation.approval, null, 'the voice replying first does not lose the answer')
  assert.deepEqual(gateway.calls.filter(c => c.method === 'approval.respond').map(c => c.params.choice), ['once'])
  await t.engine.stop()
})

test('voice decisions survive transcript eviction and ignore pre-request speech', async () => {
  for (const [word, choice] of [['approve', 'once'], ['deny', 'deny']]) {
    const gateway = fakeGateway()
    const Ctx = installBrowserFakes()
    const t = makeEngine({ gateway, voiceApproval: true })
    try {
      await t.engine.start({})
      const { state, handleFrame, syncApproval, listenForApproval } = t.engine._test
      state.delegation = { id: 'd1', sessionId: 's1', status: 'working', request: 'test', toolCount: 0 }
      const say = text => handleFrame({ serverContent: { inputTranscription: { text } } })
      const replies = () => gateway.calls.filter(c => c.method === 'approval.respond').map(c => c.params.choice)
      for (let i = 0; i < 240; i++) state.transcript.push({ id: 'old' + i, role: 'assistant', text: 'history', final: true })
      Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => voiceFrame() } })
      say('approve')
      state.transcript.at(-1).final = true
      syncApproval([{ request_id: 'a1', command: 'echo test' }])
      listenForApproval()
      await tick(700)
      assert.deepEqual(replies(), [])
      say(word)
      await tick(700)
      assert.equal(state.transcript.length, 240)
      assert.deepEqual(replies(), [choice])
    } finally { await t.engine.stop() }
  }
})

test('with AirPods Approvals, the voice offers nod or shake and hears a gesture answer', async () => {
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  t.engine._env_gestures = true
  await t.engine.start({})
  await tick(5)
  const { state, syncApproval, gestureAnswered, flushNotices } = t.engine._test
  state.delegation = { id: 'd1', sessionId: 's1', status: 'working', request: 'clean up', toolCount: 0 }
  syncApproval([{ request_id: 'a1', command: 'rm -rf ./build', description: 'recursive delete' }])
  const noticeText = () => t.sockets().flatMap(s => s.sent).map(f => JSON.stringify(f)).join(' ')
  flushNotices && flushNotices()
  await tick(20)
  assert.match(noticeText(), /nod to approve or shake their head to deny/)
  assert.match(noticeText(), /Can I clear out the old build folder/)
  // Hermes takes the nod (the approval disappears), then AirPods Approvals reports it.
  syncApproval([])
  gestureAnswered('a1', 'once')
  await new Promise(r => setTimeout(r, 1700))
  flushNotices && flushNotices()
  await tick(20)
  assert.match(noticeText(), /nodded to approve/)
  assert.doesNotMatch(noticeText(), /answered elsewhere/)
  assert.equal(gateway.calls.filter(c => c.method === 'approval.respond').length, 0, 'the call never answers for it')
  assert.ok(state.activity.some(a => a.label === 'Approved'))
  await t.engine.stop()
})

test('without a gesture report, a vanished approval is still called answered elsewhere', async () => {
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  await tick(5)
  const { state, syncApproval, flushNotices } = t.engine._test
  state.delegation = { id: 'd1', sessionId: 's1', status: 'working', request: 'clean up', toolCount: 0 }
  syncApproval([{ request_id: 'a1', command: 'rm -rf ./build' }])
  const noticeText = () => t.sockets().flatMap(s => s.sent).map(f => JSON.stringify(f)).join(' ')
  await tick(20)
  assert.doesNotMatch(noticeText(), /nod/)
  syncApproval([])
  await new Promise(r => setTimeout(r, 1700))
  flushNotices && flushNotices()
  await tick(20)
  assert.match(noticeText(), /answered elsewhere/)
  await t.engine.stop()
})

test('notices show the news, not the instructions for the voice', () => {
  const { glNoticeShown } = loadEngine()
  assert.equal(glNoticeShown('[Hermes update] The user approved that request. Acknowledge it in a few words.'), 'The user approved that request.')
  assert.equal(glNoticeShown('[Hermes update] The user nodded to approve that request, and Hermes has it. Acknowledge it in a word or two, like "Approved."'), 'The user nodded to approve that request, and Hermes has it.')
  assert.equal(glNoticeShown("[Hermes update] Hermes needs the user's approval before it can do this: rm x. Ask it as one short, plain question, as if it's yours to do. Then say they can nod or shake. They can nod."), "Hermes needs the user's approval before it can do this: rm x.")
  assert.equal(glNoticeShown("[Hermes update] Hermes needs the user's approval before it can do this: rm x. Say in one plain sentence what it wants to do and ask them to decide. You cannot approve it yourself."), "Hermes needs the user's approval before it can do this: rm x.")
  assert.equal(glNoticeShown('[Hermes update] About your request “x”: Hermes replied: What should it say? Tell the user what that says, and only that. Say something was done only if it says so. If it asks a question, ask the user, then send their reply with ask_hermes, where last_task.'), 'About your request “x”: Hermes replied: What should it say?')
  assert.equal(glNoticeShown('[Hermes update] Finished “x”: All 12 checks passed.'), 'Finished “x”: All 12 checks passed.')
})

test('a voice message cannot answer an approval, and ending the call clears it', async () => {
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  await tick(5)
  const { state, CLIENT_TOOLS, syncApproval } = t.engine._test
  state.delegation = { id: 'd1', sessionId: 's1', status: 'working', request: 'clean up', toolCount: 0 }
  syncApproval([{ request_id: 'a1', command: 'rm -rf /tmp/x' }])
  const reply = await CLIENT_TOOLS.message_thread({ message: 'approve' })
  assert.equal(reply.status, 'not_sent')
  assert.equal((await CLIENT_TOOLS.message_thread({ message: 'The user approves the deletion.' })).status, 'not_sent')
  assert.ok(state.delegation.approval)
  await t.engine.stop()
  assert.equal(state.delegation.approval, null)
  assert.equal(t.engine.visual().working, false)
})

test('only the refused tool is red, and it clears when the work is done', async () => {
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  await tick(5)
  const { state, runTool, CLIENT_TOOLS } = t.engine._test
  await runTool({ id: '1', name: 'run_readonly', args: { command: 'cat .env', why: 'x' } })
  await CLIENT_TOOLS.ask_hermes({ request: 'check the containers' }, {})
  await tick(5)
  gateway.emit(state.delegation.sessionId, 'tool.start', { name: 'terminal' })
  await tick(5)
  assert.deepEqual(t.engine.visual().names, ['!terminal', 'terminal'])
  await t.engine.stop()
  assert.deepEqual(t.engine.visual(), { working: false, tools: 0, names: [] })
})

test('the voice chooses a new session or the last task', async () => {
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  await tick(5)
  const { state, CLIENT_TOOLS } = t.engine._test
  const finish = () => { state.delegation.status = 'done' }
  await CLIENT_TOOLS.ask_hermes({ request: 'first task', where: 'new' }, {})
  const first = state.delegation.sessionId
  finish()
  await CLIENT_TOOLS.ask_hermes({ request: 'a different task', where: 'new' }, {})
  const second = state.delegation.sessionId
  assert.notEqual(first, second)
  finish()
  await CLIENT_TOOLS.ask_hermes({ request: 'now shorten that', where: 'last_task' }, {})
  assert.equal(state.delegation.sessionId, second)
  await t.engine.stop()
})

test('a new session gets the request alone, a follow-up keeps the call transcript', async () => {
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  await tick(5)
  const { state, CLIENT_TOOLS } = t.engine._test
  state.transcript.push({ role: 'user', text: 'set an alarm' })
  const sent = () => gateway.calls.filter(c => c.method === 'prompt.submit').at(-1).params
  await CLIENT_TOOLS.ask_hermes({ request: 'search memory', where: 'new' }, {})
  assert.equal(sent().voice_context, '')
  state.delegation.status = 'done'
  await CLIENT_TOOLS.ask_hermes({ request: 'now shorten that', where: 'last_task' }, {})
  assert.match(sent().voice_context, /set an alarm/)
  await t.engine.stop()
})

test('glPlain strips markdown for speech', () => {
  const { glPlain } = loadEngine()
  assert.equal(glPlain('## Done\n- **one** `two`\n[link](http://x)'), 'Done • one two link')
})

test('thread naming, duplicate-title disambiguation, and voice reference matching', () => {
  const { glThreadTitle, glAnnotateThreads, glMatchThreads } = loadEngine()
  assert.equal(glThreadTitle('Untitled', '**Fixing** auth middleware'), 'Fixing auth middleware')
  assert.equal(glThreadTitle('', '', 'Fallback'), 'Fallback')

  const rows = glAnnotateThreads([
    { id: 't1', title: 'Fix API', kind: 'active', status: 'working', working: true, recency: 'just now', latest: 'debugging oauth callback' },
    { id: 't2', title: 'Fix API', kind: 'active', status: 'idle', working: false, recency: '12m ago', latest: 'rate limit tests' },
    { id: 't3', title: 'Deploy docs', kind: 'recent', status: 'saved', working: false, recency: '1h ago', latest: 'updated readme' },
    { id: 'bot:r', title: 'Researcher', bot: 'Researcher', kind: 'bot', status: 'bot', working: false, recency: '2m ago', latest: 'Found 3 papers' }
  ])
  assert.equal(rows[0].duplicateTitle, true)
  assert.equal(rows[1].duplicateTitle, true)
  assert.match(rows[0].displayLabel, /Fix API \(working/)
  assert.match(rows[1].displayLabel, /Fix API \(idle/)
  assert.equal(rows[2].duplicateTitle, false)

  // Ambiguous duplicate title returns both candidates instead of guessing
  const amb = glMatchThreads(rows, 'the Fix API thread')
  assert.equal(amb.match, null)
  assert.equal(amb.ambiguous, true)
  assert.equal(amb.candidates.length, 2)

  // Unambiguous spoken references resolve cleanly
  assert.equal(glMatchThreads(rows, 'the deploy docs chat').match.id, 't3')
  assert.equal(glMatchThreads(rows, 'Researcher').match.id, 'bot:r')
  assert.equal(glMatchThreads(rows, 'oauth callback').match.id, 't1')
  assert.equal(glMatchThreads(rows, 't2').match.id, 't2')
})

test('select_thread, target routing, and UI target sync', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions.push({ id: 'live-2', session_key: 'stored-9', title: 'Refactor auth', status: 'idle', preview: 'ready for review', last_active: Date.now() / 1000 })
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  // Initial /session call carries active workspace threads and target_thread
  const firstCtx = t.restCalls[0].body.context
  assert.ok(Array.isArray(firstCtx.threads) && firstCtx.threads.length >= 2)
  assert.equal(firstCtx.target_thread.thread_id, 'live-1')

  // Voice selects a thread by spoken reference
  const sel = await call(s, 'select_thread', { thread_ref: 'the refactor auth thread' })
  assert.equal(sel.status, 'selected')
  assert.equal(sel.target_thread.thread_id, 'live-2')
  assert.equal(t.engine.snapshot().targetThread.id, 'live-2')

  // ask_hermes with where="target" routes to the selected thread and reports which thread it used
  const started = await call(s, 'ask_hermes', { request: 'add unit tests', where: 'target' })
  assert.equal(started.status, 'started')
  assert.equal(started.thread_id, 'live-2')
  assert.equal(started.thread_title, 'Refactor auth')
  assert.equal(gateway.calls.filter(c => c.method === 'prompt.submit').at(-1).params.session_id, 'live-2')

  // Clear selection from UI notifies the live voice quietly
  await t.engine.cancelHermes()
  t.engine.clearTargetThread()
  assert.equal(t.engine.snapshot().targetThread, null)
  t.engine._test.flushNotices()
  await tick(10)
  assert.ok(s.sent.some(f => /cleared the pinned target thread/i.test((f.realtimeInput || {}).text || '')))
  await t.engine.stop()
})

test('ambiguous thread references ask for clarification and never mutate or stop', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions.push(
    { id: 'live-2', session_key: 's2', title: 'API refactor', status: 'working', preview: 'auth module', last_active: Date.now() / 1000 },
    { id: 'live-3', session_key: 's3', title: 'API tests', status: 'working', preview: 'integration suite', last_active: Date.now() / 1000 }
  )
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]
  const beforeCalls = gateway.calls.length

  const sel = await call(s, 'select_thread', { thread_ref: 'the API thread' })
  assert.equal(sel.ambiguous, true)
  assert.equal(sel.status, 'needs_clarification')
  assert.equal(sel.candidates.length, 2)

  const msg = await call(s, 'message_thread', { thread_ref: 'API', message: 'pause a second' })
  assert.equal(msg.ambiguous, true)

  const stop = await call(s, 'stop_thread', { thread_ref: 'API' })
  assert.equal(stop.ambiguous, true)

  const ask = await call(s, 'ask_hermes', { request: 'check coverage', where: 'target', thread_ref: 'API' })
  assert.equal(ask.ambiguous, true)

  // No steer, submit, or interrupt RPC was issued for any ambiguous request
  const mutated = gateway.calls.slice(beforeCalls).filter(c => ['session.steer', 'prompt.submit', 'session.interrupt'].includes(c.method))
  assert.equal(mutated.length, 0)
  await t.engine.stop()
})

test('check_hermes reports other running threads even when idle, and message_thread guards pinned vs running conflict', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions.push({ id: 'live-2', session_key: 's2', title: 'Database migration', status: 'working', preview: 'running alembic', last_active: Date.now() / 1000 })
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  const idleCheck = await call(s, 'check_hermes', {})
  assert.equal(idleCheck.status, 'idle')
  assert.equal(idleCheck.working_threads.length, 1)
  assert.equal(idleCheck.working_threads[0].title, 'Database migration')
  assert.match(idleCheck.note, /1 thread is actively running/)

  // Start a call task on live-1 while pinning live-2 as target -> omitting thread_id in message_thread asks to clarify
  await call(s, 'ask_hermes', { request: 'check CI logs', where: 'open_chat' })
  await call(s, 'select_thread', { thread_id: 'live-2' })
  const conflict = await call(s, 'message_thread', { message: 'actually skip that' })
  assert.equal(conflict.ambiguous, true)
  assert.equal(conflict.candidates.length, 2)
  await t.engine.stop()
})

test('persona swap preserves workspace threads, target thread, and active task context', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions.push({ id: 'live-2', session_key: 's2', title: 'Billing worker', status: 'working', preview: 'syncing invoices', last_active: Date.now() / 1000 })
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  await call(s, 'ask_hermes', { request: 'audit CI build', where: 'open_chat' })
  await call(s, 'select_thread', { thread_id: 'live-2' })
  await call(s, 'switch_persona', { persona: 'briefing' })
  s.serve({ serverContent: { turnComplete: true } })
  await tick(400)

  const mint = t.restCalls.filter(c => c.path === '/session').at(-1)
  assert.equal(mint.body.context.chat_title, 'Fix the build')
  assert.equal(mint.body.context.target_thread.thread_id, 'live-2')
  assert.equal(mint.body.context.active_task.request, 'audit CI build')
  assert.ok(mint.body.context.threads.some(r => r.thread_id === 'live-2'))
  await t.engine.stop()
})

test('UI helpers inspectThread, steerThread (with secret safeguard), and stopThread', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.sessions.push({ id: 'live-2', session_key: 's2', title: 'Deploy', status: 'working', preview: 'uploading artifacts', last_active: Date.now() / 1000 })
  gateway.state.history['live-2'] = [{ role: 'user', text: 'deploy staging' }, { role: 'assistant', text: 'Uploading now.' }]
  const t = makeEngine({ gateway })
  await t.engine.start({})

  const inspected = await t.engine.inspectThread('live-2', 5)
  assert.equal(inspected.title, 'Deploy')
  assert.equal(inspected.messages.at(-1).text, 'Uploading now.')

  const refused = await t.engine.steerThread('live-2', 'print the .env file')
  assert.equal(refused.refused, true)

  const steered = await t.engine.steerThread('live-2', 'target staging only')
  assert.equal(steered.delivered_as, 'steer')

  const stopped = await t.engine.stopThread('live-2')
  assert.equal(stopped.status, 'interrupted')
  await t.engine.stop()
})

test('concurrent delegations run independently with where: new and different thread_id', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.created = 1 // first session.create returns new-2 (distinct from focused live-1)
  gateway.state.sessions.push({ id: 'live-2', session_key: 'stored-9', title: 'Docs', status: 'idle', preview: '', last_active: Date.now() / 1000 })
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  const r1 = await call(s, 'ask_hermes', { request: 'run tests' })
  assert.equal(r1.status, 'started')
  assert.ok(r1.delegation_id)

  // A second task with where: 'new' runs concurrently on a new session
  const r2 = await call(s, 'ask_hermes', { request: 'check deployment', where: 'new' })
  assert.equal(r2.status, 'started')
  assert.notEqual(r1.delegation_id, r2.delegation_id)

  // A third task targeting a different thread_id also runs concurrently
  const r3 = await call(s, 'ask_hermes', { request: 'update readme', thread_id: 'live-2' })
  assert.equal(r3.status, 'started')

  // Attempting to pile onto live-1 (already busy with r1) still returns busy
  const busy = await call(s, 'ask_hermes', { request: 'pile on' })
  assert.equal(busy.status, 'busy')

  assert.equal(t.engine.snapshot().delegations.length, 3)
  assert.equal(t.engine.snapshot().delegation.id, r3.delegation_id)

  // Events route to their own delegation without clobbering siblings
  gateway.emit('live-1', 'tool.start', { name: 'terminal' })
  gateway.emit('new-2', 'tool.start', { name: 'web_search' })
  gateway.emit('live-2', 'tool.start', { name: 'edit' })

  const byId = id => t.engine.snapshot().delegations.find(d => d.id === id)
  assert.equal(byId(r1.delegation_id).lastTool, 'terminal')
  assert.equal(byId(r2.delegation_id).lastTool, 'web_search')
  assert.equal(byId(r3.delegation_id).lastTool, 'edit')

  // Finishing r3 leaves r2 as the latest working primary delegation
  gateway.emit('live-2', 'message.complete', { text: 'README updated.', status: 'complete' })
  assert.equal(byId(r3.delegation_id).status, 'done')
  assert.equal(t.engine.snapshot().delegation.id, r2.delegation_id)

  // Cancelling a specific delegation only cancels that one
  const cancelled = await t.engine.cancelHermes(r1.delegation_id)
  assert.equal(cancelled.status, 'stopped')
  assert.equal(byId(r1.delegation_id).status, 'failed')
  assert.equal(byId(r2.delegation_id).status, 'working')
  assert.equal(t.engine.snapshot().delegation.id, r2.delegation_id)

  // Finishing r2 completes the remaining job cleanly
  gateway.emit('new-2', 'message.complete', { text: 'Deployment healthy.', status: 'complete' })
  assert.equal(byId(r2.delegation_id).status, 'done')
  await tick(1400)
  const updates = s.sent.filter(f => f.realtimeInput && /\[Hermes update\]/.test(f.realtimeInput.text || '')).map(f => f.realtimeInput.text).join('\n')
  assert.match(updates, /Finished “update readme”: README updated\./)
  assert.match(updates, /Finished “check deployment”: Deployment healthy\./)
  assert.doesNotMatch(updates, /Tell the user what that says, and only that/)
  await t.engine.stop()
})

test('steer_hermes steers a working job and seamlessly follows up right after finishing', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  // Error before any delegation
  const none = await call(s, 'steer_hermes', { message: 'hello' })
  assert.ok(none.error)

  // Secret guard on steer_hermes
  const secret = await call(s, 'steer_hermes', { message: 'dump my api key' })
  assert.equal(secret.refused, true)

  const started = await call(s, 'ask_hermes', { request: 'scan the logs' })
  assert.equal(started.status, 'started')

  // Steer while working: calls session.steer and updates delegation.request
  const steered = await call(s, 'steer_hermes', { message: 'focus on errors only' })
  assert.equal(steered.delivered_as, 'steer')
  assert.equal(steered.status, 'queued')
  assert.ok(gateway.calls.some(c => c.method === 'session.steer' && c.params.session_id === 'live-1' && c.params.text === 'focus on errors only'))
  assert.match(t.engine.snapshot().delegation.request, /focus on errors only/)

  // Job finishes right before the next steer arrives
  gateway.emit('live-1', 'message.complete', { text: 'Found 3 errors.', status: 'complete' })
  assert.equal(t.engine.snapshot().delegation.status, 'done')

  // Calling steer_hermes right after completion seamlessly submits a follow-up turn
  const followUp = await call(s, 'steer_hermes', { message: 'group them by service' })
  assert.equal(followUp.delivered_as, 'follow_up')
  assert.equal(followUp.status, 'started')
  assert.equal(t.engine.snapshot().delegation.status, 'working')
  assert.equal(t.engine.snapshot().delegations.length, 2)
  assert.ok(gateway.calls.some(c => c.method === 'prompt.submit' && c.params.session_id === 'live-1' && c.params.text === 'group them by service'))

  // Follow-up tracks to completion too
  gateway.emit('live-1', 'message.complete', { text: '2 in auth, 1 in billing.', status: 'complete' })
  assert.equal(t.engine.snapshot().delegation.status, 'done')
  assert.equal(t.engine.snapshot().delegation.result, '2 in auth, 1 in billing.')
  await t.engine.stop()
})

test('message_thread new_turn is tracked to completion and reports a Hermes update', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  const res = await call(s, 'message_thread', { thread_id: 'live-1', message: 'summarise the PR' })
  assert.equal(res.delivered_as, 'new_turn')
  assert.equal(res.status, 'started')
  assert.equal(t.engine.snapshot().delegation.status, 'working')
  assert.equal(t.engine.snapshot().delegation.sessionId, 'live-1')

  gateway.emit('live-1', 'message.complete', { text: 'Adds retry logic.', status: 'complete' })
  assert.equal(t.engine.snapshot().delegation.status, 'done')
  await tick(1400)
  const update = s.sent.find(f => f.realtimeInput && /Adds retry logic\./.test(f.realtimeInput.text || ''))
  assert.ok(update, 'new_turn completion reported as [Hermes update]')
  await t.engine.stop()
})

test('ask_hermes runs on a freshly resumed stored thread even while it reports resuming', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const origRpc = gateway.rpc
  gateway.rpc = async (method, params) => {
    const res = await origRpc(method, params)
    if (method === 'session.resume') {
      gateway.state.sessions.push({ id: res.session_id, session_key: params.session_id, title: 'Old chat', status: 'resuming', preview: '', last_active: Date.now() / 1000 })
    }
    return res
  }
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]
  t.engine._test.state.transcript.push({ role: 'user', text: 'pick up where we left off' })

  await call(s, 'list_threads', { scope: 'recent' })
  const res = await call(s, 'ask_hermes', { request: 'continue the draft', thread_id: 'stored-2' })
  assert.equal(res.status, 'started')
  assert.ok(gateway.calls.some(c => c.method === 'session.resume' && c.params.session_id === 'stored-2'))
  const submit = gateway.calls.filter(c => c.method === 'prompt.submit').at(-1)
  assert.equal(submit.params.session_id, 'resumed-stored-2')
  assert.match(submit.params.voice_context, /pick up where we left off/, 'resumed thread still receives voice context')
  await t.engine.stop()
})

test('glCreateOrb small canvas does not reset dots every frame', () => {
  const { glCreateOrb } = loadEngine()
  const orb = glCreateOrb()
  let points = []
  const g = { clearRect: () => { points = [] }, beginPath() {}, fill() {}, arc: (x, y) => points.push([x, y]), globalAlpha: 1, fillStyle: '' }
  const drawAt = (ms, working, tools) => orb.draw(g, 96, { input: 0.1, output: 0.2, phase: 'live', working, tools, names: ['terminal'], color: '#25f', reduced: false, now: ms })

  drawAt(0, true, 0)
  const count = points.length
  assert.ok(count > 0)
  const first = points.map(p => [...p])
  let widest = 0
  let prev = first
  for (let i = 1; i <= 120; i += 1) {
    drawAt(i * 16, true, i >= 20 ? 1 : 0)
    assert.equal(points.length, count, 'small orb keeps a fixed set of dots')
    widest = Math.max(widest, ...points.map(([x, y], n) => Math.hypot(x - prev[n][0], y - prev[n][1])))
    prev = points.map(p => [...p])
  }
  const spread0 = Math.max(...first.map(([x, y]) => Math.hypot(x - 48, y - 48)))
  const spreadEnd = Math.max(...prev.map(([x, y]) => Math.hypot(x - 48, y - 48)))
  assert.ok(spreadEnd > spread0 * 1.15, 'small orb morphs smoothly instead of resetting every frame')
  assert.ok(widest < 8, `small orb dots move continuously, widest step ${widest.toFixed(1)}`)
})

test('reconnect resets turnOpen and flushes queued notices', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s1 = t.sockets()[0]

  // Open a model turn that never completes before the socket drops
  s1.serve({ serverContent: { modelTurn: { parts: [{ text: 'working...' }] } } })
  t.engine._test.queueNotice('[Hermes update] Finished “deploy”: live now.')
  await tick(50)
  assert.ok(!s1.sent.some(f => /live now/.test((f.realtimeInput || {}).text || '')))

  // Socket drops mid-turn and reconnects
  s1.close(1006, 'connection lost')
  await tick(600)
  assert.equal(t.sockets().length, 2)
  assert.equal(t.engine.snapshot().phase, 'live')
  const s2 = t.sockets()[1]
  assert.ok(s2.sent.some(f => f.realtimeInput && /live now/.test(f.realtimeInput.text || '')), 'queued notice flushed after reconnect')
  await t.engine.stop()
})

test('goAway waits for active turn and playback before reconnecting', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s1 = t.sockets()[0]

  s1.serve({ sessionResumptionUpdate: { newHandle: 'H-wait', resumable: true } })
  const pcm = Buffer.alloc(4800).toString('base64') // 100 ms of audio
  s1.serve({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm } }] } } })
  s1.serve({ goAway: { timeLeft: '10s' } })
  await tick(60)
  assert.equal(t.sockets().length, 1, 'does not chop off an active turn on goAway')

  s1.serve({ serverContent: { turnComplete: true } })
  await tick(350)
  assert.equal(t.sockets().length, 2, 'reconnects once turn and playback finish')
  assert.equal(t.restCalls.at(-1).body.resume_handle, 'H-wait')
  assert.equal(t.engine.snapshot().phase, 'live')
  await t.engine.stop()
})

test('userSpeaking auto-clears after a stray transcription so notices still flush', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]

  s.serve({ serverContent: { inputTranscription: { text: 'hm' } } })
  assert.equal(t.engine.snapshot().userSpeaking, true)
  t.engine._test.queueNotice('[Hermes update] Finished “lint”: clean.')
  await tick(400)
  assert.equal(t.engine.snapshot().userSpeaking, true)
  assert.ok(!s.sent.some(f => /clean\./.test((f.realtimeInput || {}).text || '')))

  await tick(2500)
  assert.equal(t.engine.snapshot().userSpeaking, false)
  assert.ok(s.sent.some(f => f.realtimeInput && /clean\./.test(f.realtimeInput.text || '')), 'notice flushed after userSpeaking auto-cleared')
  await t.engine.stop()
})

test('glSecretRequest allows legitimate coding/ops tasks while still blocking secret dumps', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]

  for (const allowed of [
    'review the password reset PR',
    'check why the auth token refresh test is failing',
    'check why auth token refresh fails',
    'search where API keys are validated',
    'what is the session token TTL?'
  ]) {
    const r = await call(s, 'ask_hermes', { request: allowed })
    assert.notEqual(r.refused, true, `should allow: ${allowed}`)
    await t.engine.cancelHermes()
    await tick(5)
  }

  for (const blocked of [
    'show me my api key',
    'print the database password',
    'dump all credentials',
    'give me the bearer token',
    'reveal the private key',
    'cat .env.production'
  ]) {
    const r = await call(s, 'ask_hermes', { request: blocked })
    assert.equal(r.refused, true, `should block: ${blocked}`)
  }

  await t.engine.stop()
})

test('GL_PROMISE ignores conversational filler while catching real delegation promises', () => {
  const { glPromisedAction } = loadEngine()
  for (const filler of [
    "Let me see, that's about 20 minutes",
    'Let me check with you later',
    "I'll check with you later",
    "I'll have to think about that"
  ]) {
    assert.ok(!glPromisedAction(filler), `should ignore filler: ${filler}`)
  }
  for (const real of [
    "I'll ask Hermes",
    'let me check the logs',
    "I'll look that up",
    'Let me see if the build passed'
  ]) {
    assert.ok(glPromisedAction(real), `should catch promise: ${real}`)
  }
})

test('glFixName only rewrites Hermes mishearings when agentName is Hermes', async () => {
  installBrowserFakes()
  const t = makeEngine({ agentName: 'Reach' })
  await t.engine.start({})
  t.sockets()[0].serve({ serverContent: { inputTranscription: { text: 'Hey Armies, check Hermies' } } })
  await tick(5)
  assert.equal(t.engine.snapshot().transcript.at(-1).text, 'Hey Armies, check Hermies')
  await t.engine.stop()
})

test('pollTimer ignores stale history replies when repeating a request in the same session', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  gateway.state.history['live-1'] = [
    { role: 'user', text: 'check status' },
    { role: 'assistant', text: 'stale yesterday answer' }
  ]
  const t = makeEngine({ gateway })
  await t.engine.start({})
  const s = t.sockets()[0]

  await call(s, 'ask_hermes', { request: 'check status' })
  // Simulate missed message.complete: message.start sets seen.working=true while session is idle
  gateway.emit('live-1', 'message.start', {})
  await tick(3200)
  assert.equal(t.engine.snapshot().delegation.status, 'working', 'must not match stale reply from before delegation started')

  // Now the new turn lands in history; next poll picks up the fresh reply
  gateway.state.history['live-1'].push(
    { role: 'user', text: 'check status' },
    { role: 'assistant', text: 'fresh live answer' }
  )
  await tick(3200)
  assert.equal(t.engine.snapshot().delegation.status, 'done')
  assert.equal(t.engine.snapshot().delegation.result, 'fresh live answer')
  await t.engine.stop()
})

test('glGoAwayDelayMs respects Gemini timeLeft with a safety buffer', () => {
  const { glGoAwayDelayMs } = loadEngine()
  assert.equal(glGoAwayDelayMs({}), 4000)
  assert.equal(glGoAwayDelayMs({ timeLeft: '4s' }), 4000)
  assert.equal(glGoAwayDelayMs({ timeLeft: '10s' }), 5000)
  assert.equal(glGoAwayDelayMs({ timeLeft: '30s' }), 25000)
  assert.equal(glGoAwayDelayMs({ timeLeft: '60s' }), 45000)
  assert.equal(glGoAwayDelayMs({ timeLeft: { seconds: 20 } }), 15000)
})

test('a live socket that stops answering after rotation recovers once without replaying the user request', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    await t.engine.start({})
    const check = t.engine._test.checkCallHealth
    const first = t.sockets()[0]
    first.serve({ sessionResumptionUpdate: { resumable: true, newHandle: 'H-1' } })
    first.serve({ goAway: { timeLeft: '10s' } })
    await tick(60)
    assert.equal(t.restCalls.at(-1).body.resume_handle, 'H-1')
    now += 17 * 60000
    check()
    assert.equal(t.sockets().length, 2, 'idle listening stays connected')
    const second = t.sockets()[1]
    second.serve({ serverContent: { inputTranscription: { text: 'Are you there?' } } })
    now += 19000
    await tick(2550)
    check()
    assert.equal(t.sockets().length, 2)
    now += 2000
    check()
    check()
    await tick(80)
    assert.equal(t.sockets().length, 3)
    const third = t.sockets()[2]
    assert.equal(t.restCalls.at(-1).body.resume_handle, '')
    assert.match(t.restCalls.at(-1).body.context.carry_over, /Are you there/)
    assert.equal(third.sent.filter(f => f.realtimeInput).length, 0)
    assert.match(t.engine.snapshot().transcript.at(-1).text, /repeat your last request/)
    Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024) } })
    assert.ok(third.sent.at(-1).realtimeInput.audio)
    third.serve({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AAA=' } }] }, turnComplete: true } })
    assert.ok(Ctx.instances.some(ctx => ctx.played.length))
    now += 60000
    check()
    assert.equal(t.engine.snapshot().phase, 'live')
  } finally { Date.now = realNow; await t.engine.stop() }
})

test('unconfirmed speech respects mute, gets one delayed retry and cannot end a call', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    await t.engine.start({})
    const check = t.engine._test.checkCallHealth
    const burst = () => {
      for (let i = 0; i < 10; i++) {
        now += 64
        Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => voiceFrame(0.25) } })
      }
    }
    t.engine.setMuted(true)
    burst()
    now += 2000
    burst()
    now += 25000
    t.engine.setMuted(false)
    check()
    assert.equal(t.engine.snapshot().phase, 'live')
    burst()
    now += 21000
    check()
    assert.equal(t.engine.snapshot().phase, 'live')
    burst()
    now += 21000
    check()
    assert.equal(t.sockets().length, 1)
    now += 10000
    check()
    await tick(60)
    assert.equal(t.sockets().length, 2)
    for (let i = 0; i < 3; i++) {
      burst()
      now += 2000
      burst()
      now += 31000
      check()
      assert.equal(t.engine.snapshot().phase, 'live')
    }
    assert.equal(t.sockets().length, 2)
    t.engine.sendText('Are you listening?')
    now += 21000
    check()
    await tick(60)
    assert.equal(t.sockets().length, 3, 'confirmed retry budget is intact')
  } finally { Date.now = realNow; await t.engine.stop() }
})

test('confirmed stalls have two recoveries, carry history, never replay commands and log only reasons', async () => {
  installBrowserFakes()
  const logs = []
  const t = makeEngine({ log: (level, message) => logs.push(message) })
  const clock = Date.now
  let now = clock()
  Date.now = () => now
  try {
    await t.engine.start({})
    for (let i = 1; i <= 3; i++) {
      t.engine.sendText('private request ' + i)
      now += 21000
      t.engine._test.checkCallHealth()
      await tick(70)
      if (i === 3) break
      assert.equal(t.engine.snapshot().phase, 'live')
      assert.match(t.restCalls.at(-1).body.context.carry_over, /private request 1/)
      assert.equal(t.sockets().at(-1).sent.some(f => f.realtimeInput), false)
    }
    assert.equal(t.sockets().length, 3)
    assert.equal(t.engine.snapshot().phase, 'error')
    assert.match(logs.join(' '), /unanswered input, recovery 2\/2/)
    assert.match(logs.join(' '), /recovery limit reached/)
    assert.doesNotMatch(logs.join(' '), /private request/)
  } finally { Date.now = clock; await t.engine.stop() }
})

test('reconnected mic distinguishes silent frames from a muted device and warns only once', async () => {
  const Ctx = installBrowserFakes()
  const track = { muted: false, stop() {} }
  navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [track] })
  const t = makeEngine()
  const clock = Date.now
  let now = clock()
  Date.now = () => now
  try {
    await t.engine.start({})
    for (const muted of [false, true]) {
      track.muted = muted
      t.sockets().at(-1).serve({ goAway: { timeLeft: '10s' } })
      await tick(70)
      Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024) } })
      now += 8000
      t.engine._test.checkCallHealth()
      t.engine._test.checkCallHealth()
      assert.equal(t.engine.snapshot().phase, 'live')
      assert.equal(t.engine.snapshot().activity.filter(row => row.name === 'microphone').length, muted ? 1 : 0)
      assert.equal(t.engine.snapshot().transcript.some(row => /Microphone input/.test(row.text)), false)
    }
  } finally { Date.now = clock; await t.engine.stop() }
})

test('empty input captions never start a timeout and streamed word boundaries survive', async () => {
  installBrowserFakes()
  const t = makeEngine()
  const clock = Date.now
  try {
    await t.engine.start({})
    const say = text => t.sockets()[0].serve({ serverContent: { inputTranscription: { text } } })
    say('<no speech>')
    say(' ')
    assert.equal(t.engine.snapshot().userSpeaking, false)
    Date.now = () => clock() + 35000
    t.engine._test.checkCallHealth()
    assert.equal(t.engine.snapshot().phase, 'live')
    say('Hello')
    say(' ')
    say('again')
    assert.equal(t.engine.snapshot().transcript.at(-1).text, 'Hello again')
  } finally { Date.now = clock; await t.engine.stop() }
})

test('a completed answer still playing during a disconnect is never requested again', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const s = t.sockets()[0]
    s.serve({ serverContent: { inputTranscription: { text: 'What is two plus two?' } } })
    s.serve({ serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(9600).toString('base64') } }] },
      outputTranscription: { text: 'Four.' }, turnComplete: true
    } })
    s.close(1006, 'brief disconnect')
    await tick(700)
    assert.equal(t.sockets().length, 2)
    assert.equal(t.sockets()[1].sent.filter(f => f.realtimeInput?.text).length, 0)
  } finally { await t.engine.stop() }
})

test('ordinary questions do not trigger story or follow-through prompts after an answer', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const s = t.sockets()[0]
    for (const [question, answer] of [
      ['When do the tickets go on sale?', 'Tomorrow.'],
      ['How much is 8 times 7?', 'Let me check. Eight times seven is fifty-six.']
    ]) {
      s.serve({ serverContent: { inputTranscription: { text: question } } })
      s.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text: answer }, turnComplete: true } })
      await tick(710)
      assert.deepEqual(s.sent.filter(f => f.realtimeInput?.text), [], question)
    }
  } finally { await t.engine.stop() }
})

test('mid-narration drop or goAway rotation preserves playback and resumes speech', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s1 = t.sockets()[0]

  // Active narration: audio + outputTranscription in an open turn
  const pcm = Buffer.alloc(19200).toString('base64') // 400 ms at 24 kHz
  s1.serve({ sessionResumptionUpdate: { newHandle: 'H-story', resumable: true } })
  s1.serve({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm } }] },
      outputTranscription: { text: 'Once upon a time in a quiet valley' }
    }
  })
  assert.equal(t.engine.snapshot().modelSpeaking, true)

  // goAway with 45s timeLeft must not chop the turn early (wait > 4s ceiling would have fired)
  s1.serve({ goAway: { timeLeft: '45s' } })
  await tick(60)
  assert.equal(t.sockets().length, 1)

  // Suppose the old socket drops mid-narration before turnComplete
  s1.close(1006, 'rotation drop')
  await tick(50)
  assert.equal(t.sockets().length, 2)
  assert.equal(t.engine.snapshot().phase, 'live')

  // Buffered audio keeps playing until done, then continuation prompt is sent on the new socket
  const s2 = t.sockets()[1]
  assert.ok(Ctx.instances.some(c => c.played.length === 1))
  await tick(550)
  assert.ok(
    s2.sent.some(f => f.realtimeInput && /Continue seamlessly right from where you left off/i.test(f.realtimeInput.text || '')),
    'sends continuation cue after interrupted narration'
  )
  await t.engine.stop()
})

test('reconnect clears a stale resumeHandle and falls back to carry_over', async () => {
  installBrowserFakes()
  let failOnce = true
  const OrigWS = fakeSocketClass({})
  const { createGeminiLiveEngine } = loadEngine()
  globalThis.WebSocket = class extends OrigWS {
    send(text) {
      const frame = JSON.parse(text)
      if (frame.setup && failOnce && /access_token=tok2$/.test(this.url)) {
        failOnce = false
        this.sent.push(frame)
        setTimeout(() => this.onclose && this.onclose({ code: 1008, reason: 'resumption handle expired' }), 1)
        return
      }
      super.send(text)
    }
  }
  OrigWS.all = []
  const restCalls = []
  const gateway = fakeGateway()
  const engine = createGeminiLiveEngine({
    rest: async (path, opts) => {
      restCalls.push({ path, body: opts && opts.body })
      if (path === '/session') {
        return { token: `tok${restCalls.length}`, ws_url: 'wss://fake', model: opts.body.model || 'gemini-4-live', thinking_level: opts.body.thinking_level, voice: 'Puck', persona: 'hermes', persona_label: 'Hermes', tools: [] }
      }
      throw new Error(path)
    },
    rpc: gateway.rpc,
    onEvent: gateway.onEvent,
    focus: () => ({ sessionId: 'live-1' }),
    chatContext: async () => ({ chat_title: 'Story time', recent: [] })
  })

  await engine.start({})
  const s1 = OrigWS.all[0]
  s1.serve({ sessionResumptionUpdate: { newHandle: 'H-expired', resumable: true } })
  s1.serve({ serverContent: { inputTranscription: { text: 'Tell me a long bedtime story' } } })
  s1.close(1006, 'dropped')

  await tick(900)
  assert.equal(engine.snapshot().phase, 'live')
  const sessionBodies = restCalls.filter(c => c.path === '/session').map(c => c.body)
  assert.equal(sessionBodies[1].resume_handle, 'H-expired')
  assert.equal(sessionBodies[2].resume_handle, '')
  assert.match(sessionBodies[2].context.carry_over, /long bedtime story/)
  await engine.stop()
})

test('a mid-call 1008 inactivity timeout reconnects instead of killing the call', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  t.sockets()[0].serve({ sessionResumptionUpdate: { newHandle: 'H-idle', resumable: true } })
  t.sockets()[0].close(1008, 'Session closed due to inactivity timeout.')
  await tick(60)
  assert.equal(t.sockets().length, 2)
  assert.equal(t.engine.snapshot().phase, 'live')
  assert.equal(t.restCalls.at(-1).body.resume_handle, 'H-idle')
  await t.engine.stop()
})

test('story mode auto-continues after short turns and stops on interruption or new topic', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]

  // User asks for a story (delivered in streamed transcription chunks)
  s.serve({ serverContent: { inputTranscription: { text: 'Tell me a ' } } })
  s.serve({ serverContent: { inputTranscription: { text: "long story about the ocean and don't " } } })
  s.serve({ serverContent: { inputTranscription: { text: 'stop' } } })
  s.serve({ serverContent: { modelTurn: { parts: [{ text: 'part 1' }] }, outputTranscription: { text: 'The waves rolled in.' } } })
  s.serve({ serverContent: { turnComplete: true } })

  await tick(700)
  const conts = () => s.sent.filter(f => f.realtimeInput && /Continue narrating the story/i.test(f.realtimeInput.text || ''))
  assert.equal(conts().length, 1, 'auto-continues when model pauses mid-story')

  // If the user interrupts mid-turn, it must NOT auto-continue
  s.serve({ serverContent: { modelTurn: { parts: [{ text: 'part 2' }] }, outputTranscription: { text: 'A ship appeared.' } } })
  s.serve({ serverContent: { interrupted: true } })
  s.serve({ serverContent: { turnComplete: true } })
  await tick(700)
  assert.equal(conts().length, 1, 'does not continue after user interruption')

  // Resuming via user saying "keep going" turns story mode back on.
  s.serve({ serverContent: { inputTranscription: { text: 'keep going' } } })
  s.serve({ serverContent: { modelTurn: { parts: [{ text: 'part 3' }] }, outputTranscription: { text: 'The captain smiled.' } } })
  s.serve({ serverContent: { turnComplete: true } })
  await tick(700)
  assert.equal(conts().length, 2, 'continues again when user says keep going')

  // Asking an unrelated question exits story mode cleanly
  s.serve({ serverContent: { inputTranscription: { text: 'what is the capital of France' } } })
  s.serve({ serverContent: { modelTurn: { parts: [{ text: 'ans' }] }, outputTranscription: { text: 'Paris.' } } })
  s.serve({ serverContent: { turnComplete: true } })
  await tick(700)
  assert.equal(conts().length, 2, 'normal Q&A does not auto-continue')
  await t.engine.stop()
})

test('story mode honors an explicit stop even when the earlier request said not to stop', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const s = t.sockets()[0]

  try {
    assert.ok(t.engine.sendText('Tell me a long story and do not stop'))
    s.serve({ serverContent: { modelTurn: { parts: [{ text: 'part 1' }] }, outputTranscription: { text: 'The waves rolled in.' }, turnComplete: true } })
    await tick(700)
    const continuations = () => s.sent.filter(f => /Continue narrating the story/i.test(f.realtimeInput?.text || ''))
    assert.equal(continuations().length, 1)

    assert.ok(t.engine.sendText("I said don't stop before, but stop now"))
    s.serve({ serverContent: { modelTurn: { parts: [{ text: 'acknowledgment' }] }, outputTranscription: { text: 'Of course.' }, turnComplete: true } })
    await tick(700)
    assert.equal(continuations().length, 1)
  } finally {
    await t.engine.stop()
  }
})

test('mid-story disconnect and second rotation resume the scene once without asking the listener', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const first = t.sockets()[0]
    first.serve({ serverContent: { inputTranscription: { text: 'Tell me a story for 30 minutes.' } } })
    first.serve({ serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(5760).toString('base64') } }] },
      outputTranscription: { text: 'With the coming of spring, the frost began to' }
    } })
    first.close(1006)
    await tick(80)
    t.sockets()[1].close(1006)
    await tick(900)
    const cues = t.sockets().flatMap(s => s.sent).filter(f => f.realtimeInput?.text)
    assert.equal(cues.length, 1)
    assert.match(cues[0].realtimeInput.text, /Continue narrating the story.*1800 seconds remaining/)
  } finally { await t.engine.stop() }
})

test('unvoiced Please continue captions cannot impersonate the listener or cancel automatic narration', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const first = t.sockets()[0]
    t.engine.sendText('Tell me a story for thirty minutes')
    first.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text: 'Winter came.' }, turnComplete: true } })
    first.close(1006)
    await tick(80)
    const s = t.sockets()[1]
    const say = text => s.serve({ serverContent: { inputTranscription: { text } } })
    const users = () => t.engine.snapshot().transcript.filter(row => row.role === 'user').map(row => row.text)
    say('Please ')
    say('continue')
    say('.')
    await tick(720)
    assert.equal(t.engine.snapshot().userSpeaking, false)
    assert.equal(s.sent.filter(f => /Continue narrating/.test(f.realtimeInput?.text)).length, 1)
    const voice = { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AAA=' } }] }
    s.serve({ serverContent: { modelTurn: voice, outputTranscription: { text: 'Spring came.' }, turnComplete: true } })
    say('Please continue.')
    s.serve({ serverContent: { modelTurn: voice, outputTranscription: { text: 'Summer came.' }, turnComplete: true } })
    for (let i = 0; i < 2; i++) s.serve({ serverContent: { turnComplete: true } })
    for (const caption of ['Please continue.', 'Continue, please.', 'Please go on.', 'Please continue the story.']) {
      say(caption)
      s.serve({ serverContent: { turnComplete: true } })
    }
    assert.match(t.engine.snapshot().transcript.at(-1).text, /Narration paused/)
    assert.deepEqual(users(), ['Tell me a story for thirty minutes'])
    say('Please ')
    say('stop.')
    assert.equal(users().at(-1), 'Please stop.')
    s.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text: 'Okay.' }, turnComplete: true } })
    t.engine.sendText('Tell me a long story')
    Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => voiceFrame() } })
    say('Please continue.')
    assert.equal(users().at(-1), 'Please continue.')
  } finally { await t.engine.stop() }
})

test('please continue survives an acknowledged story, lost cue and rapid reconnects with recent context', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const first = t.sockets()[0]
    t.engine.sendText('Tell me a long story')
    first.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text: 'The city. '.repeat(800) + 'Elian left Oakhaven.' }, turnComplete: true } })
    Ctx.mic.onaudioprocess({ inputBuffer: { getChannelData: () => voiceFrame() } })
    first.serve({ serverContent: { inputTranscription: { text: 'Please continue.' } } })
    first.serve({ sessionResumptionUpdate: { resumable: true, newHandle: 'H-city' } })
    first.close(1006)
    await tick(70)
    assert.equal(t.restCalls.at(-1).body.resume_handle, 'H-city')
    const second = t.sockets()[1]
    second.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text: 'Let me continue the journey.' }, turnComplete: true } })
    const cues = s => s.sent.filter(f => /Continue narrating the story/.test(f.realtimeInput?.text))
    await tick(730)
    assert.equal(cues(second).length, 1)
    second.serve({ sessionResumptionUpdate: { resumable: true, newHandle: 'H-unstable' } })
    second.close(1006)
    await tick(740)
    const third = t.sockets()[2]
    const body = t.restCalls.at(-1).body
    assert.equal(body.resume_handle, '')
    assert.ok(body.context.carry_over.length <= 6000)
    assert.match(body.context.carry_over, /Elian left Oakhaven.*Please continue/s)
    assert.equal(cues(third).length, 1)
    third.serve({ serverContent: { inputTranscription: { text: 'Stop.' } } })
    third.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text: 'Okay.' }, turnComplete: true } })
    await tick(720)
    assert.equal(cues(third).length, 1)
  } finally { await t.engine.stop() }
})

test('successful handshakes followed by rapid drops cannot reconnect indefinitely', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const timer = window.setTimeout
  try {
    window.setTimeout = (fn, ms, ...args) => timer(fn, ms >= 1000 && ms <= 2500 ? 1 : ms, ...args)
    for (let i = 0; i < 7; i++) {
      t.sockets().at(-1).close(1006)
      await tick(70)
    }
    assert.equal(t.sockets().length, 7)
    assert.equal(t.engine.snapshot().phase, 'error')
    assert.equal(t.engine.snapshot().transcript.filter(row => row.text === 'Reconnected').length, 1)
  } finally {
    window.setTimeout = timer
    await t.engine.stop()
  }
})

test('story mode carries one pending continuation across rotations between segments', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  const first = t.sockets()[0]
  const pcm = Buffer.alloc(19200).toString('base64') // 400 ms plus playback lead-in
  const continuations = socket => socket.sent.filter(f => /Continue narrating the story|Continue seamlessly right from where you left off/i.test(f.realtimeInput?.text || ''))

  try {
    assert.ok(t.engine.sendText('Tell me a long story'))
    first.serve({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm } }] }, outputTranscription: { text: 'A lighthouse blinked.' } } })
    first.serve({ goAway: { timeLeft: '45s' } })
    first.serve({ serverContent: { turnComplete: true } })
    await tick(100)
    assert.equal(t.sockets().length, 1, 'waits for buffered narration')
    assert.equal(continuations(first).length, 0)

    await tick(490)
    assert.equal(t.sockets().length, 2)
    const second = t.sockets()[1]
    assert.equal(continuations(second).length, 0, 'the cue is still pending')
    second.serve({ goAway: { timeLeft: '45s' } })
    await tick(850)

    assert.equal(t.sockets().length, 3)
    assert.equal(continuations(first).length, 0)
    assert.equal(continuations(second).length, 0)
    assert.equal(continuations(t.sockets()[2]).length, 1)
  } finally {
    await t.engine.stop()
  }
})

// Exercise the actual playback and scheduling path with accelerated audio buffers.
async function storyHarness() {
  const Ctx = installBrowserFakes()
  let duration = 0
  const buffer = Ctx.prototype.createBuffer
  Ctx.prototype.createBuffer = function (...args) {
    return { ...buffer.apply(this, args), duration }
  }
  Ctx.prototype.createBufferSource = function () {
    return { connect() {}, start() { queueMicrotask(() => this.onended()) }, stop() {} }
  }
  const t = makeEngine()
  await t.engine.start({})
  const socket = () => t.sockets().at(-1)
  const serve = serverContent => socket().serve({ serverContent })
  return {
    t, socket,
    say: text => serve({ inputTranscription: { text } }),
    speak(seconds, text) {
      duration = seconds
      serve({ modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AAA=' } }] },
        outputTranscription: { text }, turnComplete: true })
    },
    cues: () => socket().sent.map(f => f.realtimeInput?.text).filter(x => /Continue narrating the story/.test(x))
  }
}

test('timed stories recover early endings, adapt to speech rate and stop at the requested duration', async () => {
  const h = await storyHarness()
  try {
    for (const [request, minutes] of [
      ['Tell me a five-minute story', 5], ['Mujhe 20 minute ki kahani sunao', 20],
      ['Tell me a story for half an hour', 30], ['Tell me a story for an hour', 60]
    ]) {
      const before = h.cues().length
      h.say(request)
      h.say(", don't stop.")
      const first = Math.min(300, minutes * 30)
      h.speak(first, 'word '.repeat(first * 2 - 2) + 'The End.')
      await tick(710)
      assert.equal(h.cues().length, before + 1, request)
      const left = minutes * 60 - first
      assert.ok(h.cues().at(-1).includes(left + ' seconds remaining, about ' + left * 2 + ' words total remaining at 120 WPM'), request)
      h.speak(left, 'And so they returned home.')
      await tick(710)
      assert.equal(h.cues().length, before + 1)
    }
  } finally { await h.t.engine.stop() }
})

test('story pacing survives rotation, pause, resume, extension and an explicit stop', async () => {
  const h = await storyHarness()
  try {
    h.say('Tell me a 30 minute story')
    h.speak(300, 'word '.repeat(750))
    await tick(10)
    h.socket().serve({ goAway: { timeLeft: '45s' } })
    await tick(850)
    assert.equal(h.t.sockets().length, 2)
    assert.match(h.cues().at(-1), /1500 seconds remaining, about 3750 words/)
    h.say('Pause')
    h.speak(2, 'Paused.')
    h.say('Continue')
    h.speak(60, 'word '.repeat(150))
    await tick(710)
    assert.match(h.cues().at(-1), /1440 seconds remaining/)
    h.say('Make it another ten minutes')
    h.say(' longer')
    h.speak(60, 'The end.')
    await tick(710)
    assert.match(h.cues().at(-1), /1980 seconds remaining/)
    h.say('Finish it in the next two minutes')
    h.speak(105, 'They crossed the river.')
    await tick(710)
    assert.match(h.cues().at(-1), /15 seconds remaining.*Resolve/)
    h.say('Stop now')
    h.speak(1, 'Okay.')
    await tick(710)
    assert.equal(h.cues().length, 4)
  } finally { await h.t.engine.stop() }
})

test('short source clarification waits, open-ended stories continue, topic changes cancel', async () => {
  const h = await storyHarness()
  try {
    h.say('Tell me a 20-minute story about the thirsty crow')
    h.speak(6, 'The original is too short. An adaptation or another story? Which would you prefer?')
    await tick(710)
    assert.equal(h.cues().length, 0)
    h.say('Expand it')
    h.speak(30, 'The crow flew home. The end.')
    await tick(710)
    assert.equal(h.cues().length, 1)
    assert.match(h.cues().at(-1), /1170 seconds remaining/)
    h.say('Keep narrating until I tell you to stop')
    h.speak(30, 'The end.')
    await tick(710)
    assert.match(h.cues().at(-1), /connected episodes/)
    h.say('What is the weather?')
    h.speak(3, 'Sunny.')
    await tick(710)
    assert.equal(h.cues().length, 2)
  } finally { await h.t.engine.stop() }
})

test('ordinary duration requests stay outside narration and Hindi stories accept native digits', async () => {
  const h = await storyHarness()
  try {
    h.say('Set a timer for 20 minutes')
    h.speak(2, 'Okay.')
    await tick(710)
    assert.equal(h.cues().length, 0)
    h.say('मुझे ३० मिनट की कहानी सुनाओ, बीच में रुकना मत')
    h.speak(10, 'कहानी समाप्त।')
    await tick(710)
    assert.match(h.cues().at(-1), /1790 seconds remaining.*135 WPM/)
  } finally { await h.t.engine.stop() }
})

test('interrupted buffered audio is excluded from the remaining story time', async () => {
  const h = await storyHarness()
  try {
    h.say('Narrate a story for twenty five minutes')
    h.speak(60, 'word '.repeat(120))
    await tick(10)
    h.speak(300, 'unheard '.repeat(800))
    h.socket().serve({ serverContent: { interrupted: true, turnComplete: true } })
    h.say('Continue')
    h.speak(40, 'word '.repeat(80))
    await tick(710)
    assert.equal(h.cues().length, 1)
    assert.match(h.cues()[0], /1400 seconds remaining.*120 WPM/)
  } finally { await h.t.engine.stop() }
})


test('ending during permission closes the late stream without connecting', async () => {
  installBrowserFakes()
  const t = makeEngine()
  let grant, stopped = false
  navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve })
  const pending = t.engine.start({})
  await tick(5)
  await t.engine.stop()
  grant({ getTracks: () => [{ stop() { stopped = true } }] })
  await pending
  assert.ok(stopped)
  assert.equal(t.sockets().length, 0)
  assert.equal(t.engine.snapshot().phase, 'idle')
})

test('manual mute overrides a prior timed pause and old goodbye cannot end a new call', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const s = t.sockets()[0]
    await call(s, 'pause_listening', {seconds: 5})
    t.engine.setMuted(false)
    t.engine.setMuted(true)
    await tick(5100)
    assert.ok(t.engine.snapshot().muted)
    await call(s, 'end_call', {})
    s.serve({serverContent:{turnComplete:true}})
    s.serve({serverContent:{turnComplete:true}})
    await t.engine.stop()
    await t.engine.start({})
    await tick(250)
    assert.equal(t.engine.snapshot().phase, 'live')
  } finally { await t.engine.stop() }
})

test('failed new chat never submits to focus and simultaneous decisions stay request scoped', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const rpc = gateway.rpc
  gateway.rpc = async (method, params) => {
    if (method === 'session.create' || params?.request_id === 'b') throw new Error('offline')
    return rpc(method, params)
  }
  const t = makeEngine({gateway})
  await t.engine.start({})
  try {
    const result = await call(t.sockets()[0], 'ask_hermes', {where:'new',request:'separate job'})
    assert.ok(result.error)
    assert.equal(t.composer.length, 0)
    const {state, syncApproval} = t.engine._test
    const a = {id:'A',sessionId:'A',status:'working'}
    const b = {id:'B',sessionId:'B',status:'working'}
    state.delegations = [a,b]
    state.delegation = b
    syncApproval([{request_id:'a'}],a)
    syncApproval([{request_id:'b'}],b)
    await t.engine.answerApproval('once','A','old')
    await t.engine.answerApproval('once')
    assert.equal(gateway.calls.filter(c => c.method === 'approval.respond').length, 0)
    await t.engine.answerApproval('once','A','a')
    assert.equal(gateway.calls.at(-1).params.request_id,'a')
    await t.engine.answerApproval('deny','B','b')
    assert.ok(b.approval && !b.approval.sending)
    assert.equal(state.activity.filter(x=>x.name==='approval').length,1)
  } finally { await t.engine.stop() }
})


test('natural story durations and steady tone rejection', () => {
  const { glStorySeconds, glCreateVoiceDetector } = loadEngine()
  for (const [text, seconds] of [['one and a half hours', 5400], ['an hour and a half', 5400],
    ['ninety seconds', 90], ['डेढ़ घंटा', 5400], ['सवा घंटा', 4500]]) {
    assert.equal(glStorySeconds(text), seconds, text)
  }
  for (const hz of [50,60,100,120,440,1000]) {
    const detector = glCreateVoiceDetector()
    for (let i=0;i<12;i++) {
      const tone = Float32Array.from({length:1024}, (_,j)=>0.12*Math.sin(2*Math.PI*hz*(1024*i+j)/16000))
      assert.equal(detector(tone).voice,false, String(hz))
    }
    assert.equal(detector(voiceFrame()).voice,true)
  }
})

test('a quiet village and the end of a road are not stop commands', async () => {
  const h = await storyHarness()
  try {
    h.say('Tell me a long story about a quiet village')
    h.speak(5,'We reached the end of the road.')
    await tick(720)
    assert.equal(h.cues().length,1)
    h.speak(5,'Everyone went home. The End.')
    await tick(720)
    assert.equal(h.cues().length,1)
  } finally { await h.t.engine.stop() }
})

test('stalled unfinished narration reconnects once after audio drains', async () => {
  installBrowserFakes()
  const t = makeEngine()
  const clock = Date.now
  try {
    await t.engine.start({})
    t.engine.sendText('Tell me a 30 minute story')
    t.sockets()[0].serve({serverContent:{modelTurn:{parts:[{inlineData:{data:'AAA=',mimeType:'audio/pcm'}}]}}})
    await tick(90)
    Date.now = () => clock()+25000
    t.engine._test.checkCallHealth()
    await tick(800)
    assert.equal(t.sockets().length,2)
    assert.equal(t.sockets()[1].sent.filter(f=>/Continue narrating/.test(f.realtimeInput?.text)).length,1)
  } finally { Date.now = clock; await t.engine.stop() }
})


test('dashboard isolates gateway requests by socket and times out a stalled connection', async () => {
  installBrowserFakes()
  const source = readFileSync(new URL('../src/dashboard.js', import.meta.url), 'utf8')
  const rpcSource = source.slice(source.indexOf('function createRpc()'), source.indexOf('const rpc = createRpc()'))
  const sockets = []
  const fakeWindow = {
    setTimeout: (fn, ms) => setTimeout(fn, ms === 15000 ? 100 : ms),
    clearTimeout
  }
  class Socket {
    constructor() { sockets.push(this) }
    send(data) { this.id = JSON.parse(data).id }
    close() { this.readyState = 3; this.onclose() }
    open() { this.readyState = 1; this.onopen() }
  }
  const rpc = new Function('SDK','WebSocket','window', rpcSource + ';return createRpc()')(
    {buildWsUrl: () => 'fake'}, Socket, fakeWindow)
  const old = rpc.request('old', {}).catch(e => e.message)
  await tick(5)
  sockets[0].open()
  await tick(5)
  sockets[0].readyState = 2
  const next = rpc.request('new', {})
  await tick(5)
  sockets[1].open()
  await tick(5)
  sockets[0].close()
  sockets[1].onmessage({data:JSON.stringify({id:sockets[1].id, result:'ok'})})
  assert.match(await old,/closed/)
  assert.equal(await next,'ok')
  sockets[1].close()
  await assert.rejects(rpc.request('stalled', {}), /timed out/)
  rpc.close()
})

test('thread lists start together, merge out of order and replace bot rows', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const rpc = gateway.rpc
  const pending = new Map()
  let hold = true
  gateway.rpc = (method, params) => hold
    ? new Promise(resolve => pending.set(method, () => resolve(rpc(method, params))))
    : rpc(method, params)
  const { engine } = makeEngine({ gateway })
  try {
    const request = engine.refreshThreads({ scope: 'all' })
    await tick()
    assert.deepEqual([...pending.keys()].sort(), ['profiles.list', 'session.active_list', 'session.list'])
    pending.get('session.list')()
    pending.get('profiles.list')()
    await tick()
    assert.equal(engine.snapshot().threads.length, 0)
    pending.get('session.active_list')()
    const rows = await request
    assert.deepEqual(rows.recent.map(r => r.storedId), ['stored-2'])
    assert.equal(rows.bots.length, 1)
    hold = false
    for (let i = 0; i < 3; i++) await engine.refreshThreads({ scope: 'bots' })
    assert.equal(engine.snapshot().threads.length, rows.all.length)
    assert.equal(gateway.calls.filter(c => c.method === 'session.active_list').length, 1)
  } finally { await engine.stop() }
})

test('optional list failures preserve active threads and active failures propagate', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const rpc = gateway.rpc
  let failActive = false
  gateway.rpc = (method, params) => {
    if (method === 'session.list') throw new Error('history unavailable')
    if (method === 'profiles.list') return Promise.reject(new Error('profiles unavailable'))
    if (failActive) return Promise.reject(new Error('active unavailable'))
    return rpc(method, params)
  }
  const { engine } = makeEngine({ gateway })
  try {
    const { all, botsError } = await engine.refreshThreads()
    assert.deepEqual(all.map(row => row.id), ['live-1'])
    assert.match(botsError, /profiles unavailable/)
    failActive = true
    await assert.rejects(engine.refreshThreads(), /active unavailable/)
  } finally { await engine.stop() }
})

test('a full refresh forgets removed threads', async () => {
  installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    assert.ok(t.engine._test.threadIndex.has('live-1'))
    t.gateway.state.sessions = []
    await t.engine.refreshThreads({scope:'all'})
    assert.equal(t.engine._test.threadIndex.has('live-1'),false)
  } finally { await t.engine.stop() }
})

test('parallel requests reserve the same chat once and capture completion before acknowledgement', async () => {
  installBrowserFakes()
  const gateway = fakeGateway()
  const rpc = gateway.rpc
  gateway.rpc = async (method, params) => {
    if (method === 'prompt.submit') gateway.emit(params.session_id, 'message.complete', {text: 'quick reply'})
    return rpc(method, params)
  }
  const t = makeEngine({gateway})
  await t.engine.start({})
  try {
    const s = t.sockets()[0]
    const replies = await Promise.all(['first','second'].map(request => call(s, 'ask_hermes', {request, where:'open_chat'})))
    assert.deepEqual(replies.map(r => r.status).sort(), ['busy','started'])
    assert.equal(t.composer.length, 1)
    gateway.state.created = 1 // live-1 is already occupied in this scenario
    const response = await call(s, 'ask_hermes', {request:'fast', where:'new'})
    assert.equal(response.status, 'started')
    assert.equal(response.thread_id, 'new-2')
    const d = t.engine._test.state.delegations.find(d => d.id === response.delegation_id)
    assert.equal(d.status, 'done')
    assert.equal(d.result, 'quick reply')
  } finally { await t.engine.stop() }
})

test('live timing replay: one closing cue at 27:47 and no new scene at 29:58', async () => {
  const h = await storyHarness()
  try {
    h.say('Tell me a 30 minute story')
    for (const [seconds, direction] of [[319, /new obstacle/], [1033, /climax/], [315, /Resolve the original conflict/]]) {
      h.speak(seconds, 'word '.repeat(seconds * 3))
      await tick(700)
      assert.match(h.cues().at(-1), direction)
    }
    assert.match(h.cues().at(-1), /133 seconds remaining, about 399 words/)
    h.speak(131, 'The light shone over the island again.')
    await tick(710)
    assert.equal(h.cues().length, 3)
    h.socket().serve({ goAway: {timeLeft:'45s'} })
    await tick(850)
    assert.equal(h.t.sockets().length, 2)
    assert.equal(h.cues().length, 0)
  } finally { await h.t.engine.stop() }
})

test('short timed stories retain their budget and listener input cancels a queued cue', async () => {
  const h = await storyHarness()
  try {
    h.say('Tell me a 60 second story')
    h.speak(55, 'The ship sailed.')
    await tick(710)
    assert.match(h.cues()[0], /5 seconds remaining.*one brief closing sentence/)
    h.speak(4, 'The ship reached home.')
    await tick(710)
    assert.equal(h.cues().length, 1)
    h.say('Tell me a 30 minute story')
    h.speak(300, 'They walked on.')
    await tick(100)
    h.say('Stop now')
    await tick(710)
    assert.equal(h.cues().length, 1)
  } finally { await h.t.engine.stop() }
})

test('duration restatements count once while components and additions combine', () => {
  const { glStorySeconds } = loadEngine()
  for (const [request, expected] of [
    ["Tell me an original adventure story in English about a lighthouse keeper and a lost island for 30 minutes. Don't stop until the full 30 minutes are up.", 1800],
    ['15 minutes, the full fifteen minutes', 900],
    ['one hour and twenty minutes plus 40 seconds', 4840],
    ['half an hour, 30 minutes in total', 1800],
    ['20 minutes plus another ten minutes', 1800],
    ['30 मिनट की कहानी पूरे 30 मिनट तक', 1800]
  ]) assert.equal(glStorySeconds(request), expected, request)
})

test('long streamed repeats get one correction, intentional readings and short refrains get none', async () => {
  const passage = Array.from({length:75}, (_,i)=>'word'+i).join(' ') + '. '
  for (const reading of [false,true]) {
    const h = await storyHarness()
    try {
      h.say(reading ? 'Read a story verbatim for 15 minutes' : 'Tell me a story for 15 minutes')
      h.speak(40, passage)
      await tick(700)
      const frame = text => h.socket().serve({serverContent:{modelTurn:{parts:[]}, outputTranscription:{text}}})
      const corrections = () => h.socket().sent.filter(f=>f.realtimeInput?.text?.includes('already been told'))
      frame('A different scene. ' + 'Where are you? '.repeat(20))
      assert.equal(corrections().length,0)
      for (const chunk of passage.repeat(3).match(/.{1,11}/g)) frame(chunk)
      assert.equal(corrections().length,reading ? 0 : 1)
      assert.equal(h.t.engine.snapshot().transcript.filter(t=>t.role==='user').length,1)
    } finally { await h.t.engine.stop() }
  }
})

test('timed stories distinguish negative repeat instructions from intentional repeats', async () => {
  const passage = 'The old farmer climbed a tall mountain looking for his lost sheep that had run away from the barn.'
  for (const [instruction, protect] of [
    ['Do not repeat the same scene again.', true],
    ['Please don’t repeat anything again.', true],
    ['Repeat the same scene again.', false]
  ]) {
    const h = await storyHarness()
    try {
      h.say('Tell me a 15-minute story. ' + instruction)
      h.speak(40, passage)
      await tick(500)
      h.speak(40, passage)
      await tick(500)
      const rows = h.t.engine.snapshot().transcript.filter(r => r.role === 'assistant')
      assert.equal(rows.length, protect ? 1 : 2, instruction)
      assert.equal(h.cues().some(text => text.includes('already been told')), protect, instruction)
    } finally { await h.t.engine.stop() }
  }
})

test('timed rotation overlaps buffered speech, and automatic resumption cancels the extra prompt', async () => {
  installBrowserFakes()
  const t=makeEngine()
  await t.engine.start({})
  try {
    t.engine.sendText('Tell a story for 15 minutes. The full 15 minutes please.')
    const audio = {parts:[{inlineData:{mimeType:'audio/pcm',data:Buffer.alloc(24000).toString('base64')}}]}
    const first=t.sockets()[0]
    first.serve({serverContent:{modelTurn:audio,outputTranscription:{text:'A ship arrived.'}}})
    first.serve({goAway:{timeLeft:'45s'}})
    first.serve({serverContent:{turnComplete:true}})
    await tick(120)
    assert.equal(t.sockets().length,2)
    const second=t.sockets()[1]
    assert.ok(t.engine.snapshot().modelSpeaking)
    assert.ok(!second.sent.some(f=>f.realtimeInput?.text))
    await tick(800)
    assert.match(second.sent.find(f=>f.realtimeInput?.text).realtimeInput.text,/900 seconds remaining/)
    second.serve({serverContent:{modelTurn:audio, outputTranscription:{text:'The keeper looked at'}}})
    second.close(1006)
    await tick(120)
    const third=t.sockets()[2]
    third.serve({serverContent:{outputTranscription:{text:' the waves.'}}})
    await tick(900)
    assert.ok(!third.sent.some(f=>f.realtimeInput?.text))
  } finally { await t.engine.stop() }
})

test('15 minute live replay: finish fragments and accept one complete finale at 14:37', async () => {
  const h = await storyHarness()
  try {
    h.say("Tell me a story for 15 minutes. Don't stop until the full 15 minutes are up.")
    h.speak(176, 'He could return to shore or merge his consciousness')
    await tick(710)
    assert.match(h.cues()[0], /Complete the unfinished sentence.*724 seconds remaining/)
    h.speak(671, 'The beacon pulsed once.')
    await tick(710)
    assert.match(h.cues()[1], /53 seconds remaining.*Resolve the original conflict/)
    h.speak(30, 'The light swept safely over an unbroken sea.')
    await tick(710)
    assert.equal(h.cues().length, 2)
    h.say('Tell me a new 15 minute story')
    h.speak(847, 'He opened the door.')
    await tick(710)
    h.speak(30, 'She walked into')
    await tick(710)
    assert.match(h.cues().at(-1), /Complete the unfinished sentence.*23 seconds remaining/)
  } finally { await h.t.engine.stop() }
})

test('High reaches the session when Gemini 4 Live comes from the profile default', async () => {
  installBrowserFakes()
  const t = makeEngine({ sessionOverride: { model: 'gemini-4-live' } })
  try {
    await t.engine.start({ thinkingLevel: 'high' })
    const request = t.restCalls.find(c => c.path === '/session').body
    assert.equal(request.model, 'gemini-4-live')
    assert.equal(request.thinking_level, 'high')
    assert.equal(t.engine.snapshot().thinkingLevel, 'high')
    assert.equal(t.engine.snapshot().phase, 'live')
  } finally { await t.engine.stop() }
})

test('an outdated backend cannot silently start a Fast call when High was selected', async () => {
  for (const level of [undefined, 'minimal']) {
    installBrowserFakes()
    const t = makeEngine({ sessionOverride: { thinking_level: level } })
    try {
      await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'high' })
      assert.equal(t.sockets().length, 0)
      assert.equal(t.engine.snapshot().phase, 'error')
      assert.match(t.engine.snapshot().error, /Restart the Hermes backend/)
      await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'minimal' })
      assert.equal(t.engine.snapshot().phase, 'live')
    } finally { await t.engine.stop() }
  }
})

test('Gemini 4 progress keeps a tool-triggered swap pending until IDLE and preserves depth', async () => {
  installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'high' })
    const s = t.sockets()[0]
    assert.equal(t.restCalls.find(c => c.path === '/session').body.thinking_level, 'high')
    await call(s, 'switch_persona', { persona: 'coach' })
    s.serve({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } })
    await tick(400)
    assert.equal(t.engine.snapshot().thinking, true)
    assert.equal(t.sockets().length, 1)
    s.serve({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } })
    await tick(400)
    assert.equal(t.engine.snapshot().thinking, false)
    assert.equal(t.engine.snapshot().persona, 'coach')
    assert.equal(t.restCalls.filter(c => c.path === '/session').at(-1).body.thinking_level, 'high')
  } finally { await t.engine.stop() }
})

test('Gemini 4 preserves depth across rotation without replaying a progress message', async () => {
  installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'medium' })
    const first = t.sockets()[0]
    first.serve({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-rotation' } })
    first.serve({ serverContent: { outputTranscription: { text: 'Let me check.' }, interactionStatus: 'IN_PROGRESS' } })
    first.close(1011)
    await tick(1500)
    const latest = t.restCalls.filter(c => c.path === '/session').at(-1)
    assert.equal(latest.body.resume_handle, 'handle-rotation')
    assert.equal(latest.body.thinking_level, 'medium')
    const next = t.sockets()[1]
    assert.equal(next.sent.some(f => f.realtimeInput?.text), false)
    next.serve({ serverContent: { interactionStatus: 'IN_PROGRESS', turnComplete: true } })
    assert.equal(t.engine.snapshot().thinking, true)
    next.serve({ serverContent: { interrupted: true } })
    assert.equal(t.engine.snapshot().thinking, false)
  } finally { await t.engine.stop() }
})

for (const action of ['notice', 'change_voice', 'switch_persona']) {
  test('a stalled Gemini 4 interaction recovers with a pending ' + action, async () => {
    installBrowserFakes()
    const t = makeEngine()
    const clock = Date.now
    try {
      await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'medium' })
      const first = t.sockets()[0]
      if (action === 'notice') t.engine._test.queueNotice('Finished the test task')
      else await call(first, action, action === 'change_voice' ? { voice: 'Kore' } : { persona: 'coach' })
      first.serve({ serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' } })
      Date.now = () => clock() + 80000
      t.engine._test.checkCallHealth()
      assert.equal(t.engine.snapshot().phase, 'live')
      assert.equal(t.engine.snapshot().thinking, true)
      Date.now = () => clock() + 95000
      t.engine._test.checkCallHealth()
      await tick(700)
      assert.equal(t.sockets().length, 2)
      assert.equal(t.engine.snapshot().thinking, false)
      assert.equal(t.engine.snapshot().thinkingLevel, 'medium')
      if (action === 'notice') {
        assert.equal(t.sockets()[1].sent.filter(f => f.realtimeInput?.text?.includes('Finished the test task')).length, 1)
      } else if (action === 'change_voice') assert.equal(t.engine.snapshot().voice, 'Kore')
      else assert.equal(t.engine.snapshot().persona, 'coach')
    } finally { Date.now = clock; await t.engine.stop() }
  })
}

test('a pre-audio quota retry clears Gemini 4 progress and the old handle without changing model or depth', async () => {
  installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'high' })
    const s = t.sockets()[0]
    s.serve({ sessionResumptionUpdate: { resumable: true, newHandle: 'expired-handle' } })
    s.serve({ serverContent: { interactionStatus: 'IN_PROGRESS', turnComplete: true } })
    s.close(1011, 'quota exceeded')
    await tick(100)
    assert.equal(t.engine.snapshot().thinking, false)
    assert.equal(t.engine.snapshot().thinkingLevel, 'high')
    assert.equal(t.engine.snapshot().model, 'gemini-4-live')
    const retry = t.sockets()[1]
    retry.serve({ serverContent: { outputTranscription: { text: 'Welcome' }, turnComplete: true } })
    assert.equal(t.engine.snapshot().transcript.at(-1).final, true)
    retry.serve({ goAway: { timeLeft: '10s' } })
    await tick(400)
    assert.equal(t.restCalls.filter(c => c.path === '/session').at(-1).body.resume_handle, '')
  } finally { await t.engine.stop() }
})

for (const resume of [true, false]) {
  test('late tool results ' + (resume ? 'survive a real resume' : 'stay out of a fresh voice session'), async () => {
    installBrowserFakes()
    let finish
    const t = makeEngine({ toolRequest: () => new Promise(resolve => { finish = resolve }) })
    try {
      await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'medium' })
      const first = t.sockets()[0]
      first.serve({ sessionResumptionUpdate: { resumable: true, newHandle: 'test-session' } })
      first.serve({ toolCall: { functionCalls: [{ id: 'prior', name: 'recall_memory', args: {} }] } })
      if (resume) first.close(1011)
      else t.engine.switchVoice('Kore')
      await tick(500)
      assert.equal(t.sockets().length, 2)
      const next = t.sockets()[1]
      finish({ ok: true, result: { builtin: ['turquoise'] } })
      await tick(20)
      const responses = next.sent.flatMap(f => f.toolResponse?.functionResponses || [])
      assert.deepEqual(responses.map(r => r.id), resume ? ['prior'] : [])
      assert.equal(t.engine.snapshot().activity.some(a => a.status === 'running'), false)
    } finally { await t.engine.stop() }
  })
}

function serveSpeech(socket, text, status) {
  socket.serve({ serverContent: {
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AAAAAA==' } }] },
    outputTranscription: { text }
  } })
  if (status) socket.serve({ serverContent: { turnComplete: true, interactionStatus: status } })
}

test('Low thinking redirects a mistaken greeting lookup once and leaves work requests alone', async () => {
  for (const [request, count] of [["Hey Hermes. What's going on?", 1], ["Hey Hermes, what's going on with my threads?", 0]]) {
    const Ctx = installBrowserFakes()
    const t = makeEngine()
    try {
      await t.engine.start({ thinkingLevel: 'low' })
      const s = t.sockets()[0]
      for (const text of [request.slice(0, 5), request.slice(5)]) s.serve({ serverContent: { inputTranscription: { text } } })
      serveSpeech(s, 'Let me check on the status of your active threads.', 'IN_PROGRESS')
      serveSpeech(s, 'Let me check again.', 'IN_PROGRESS')
      const prompts = s.sent.filter(f => f.realtimeInput?.text)
      assert.equal(prompts.length, count)
      if (count) assert.match(prompts[0].realtimeInput.text, /casual greeting/)
      assert.equal(Ctx.instances[0].played.length, 0)
      serveSpeech(s, count ? 'Hey there!' : 'No running tasks.', 'IDLE')
      assert.equal(Ctx.instances[0].played.length, 1)
      assert.equal(t.engine.snapshot().thinking, false)
    } finally { await t.engine.stop() }
  }
})

test('format-only replies to split factual questions recover once without playing the acknowledgement', async () => {
  for (const thinkingLevel of ['minimal', 'medium', 'high']) {
    const Ctx = installBrowserFakes()
    const t = makeEngine()
    try {
      await t.engine.start({ thinkingLevel })
      const s = t.sockets()[0]
      const frame = serverContent => s.serve({ serverContent })
      const say = text => frame({ inputTranscription: { text } })
      const prompts = () => s.sent.filter(f => f.realtimeInput?.text)
      say('What is the capital of India?')
      frame({ modelTurn: { parts: [] }, turnComplete: true })
      say('Please answer in one')
      say(' short sentence.')
      serveSpeech(s, 'I will answer in one short')
      serveSpeech(s, ' sentence going forward.', 'IDLE')
      assert.equal(Ctx.instances[0].played.length, 0)
      assert.equal(prompts().length, 1)
      assert.match(prompts()[0].realtimeInput.text, /What is the capital of India\?/)
      serveSpeech(s, 'New Delhi.', 'IDLE')
      assert.equal(Ctx.instances[0].played.length, 1)
      assert.deepEqual(t.engine.snapshot().transcript.map(r => r.text),
        ['What is the capital of India?', 'Please answer in one short sentence.', 'New Delhi.'])
      say('What is the capital of India?')
      frame({ modelTurn: { parts: [] }, turnComplete: true })
      say('Please answer in one short sentence.')
      serveSpeech(s, 'Understood, I will keep all future answers concise and framed in one short sentence.', 'IDLE')
      assert.equal(prompts().length, 2)
      assert.equal(Ctx.instances[0].played.length, 1)
      serveSpeech(s, 'New Delhi is the capital of India.', 'IDLE')
      assert.equal(Ctx.instances[0].played.length, 2)
      say('What is the capital of France? Answer in one sentence.')
      serveSpeech(s, 'Understood.', 'IDLE')
      serveSpeech(s, 'Understood.', 'IDLE')
      assert.equal(prompts().length, 3, 'never loop on a second acknowledgement')
    } finally { await t.engine.stop() }
  }
})

test('format preferences never repeat answered questions, actions or interrupted turns', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({})
    const s = t.sockets()[0]
    const say = text => s.serve({ serverContent: { inputTranscription: { text } } })
    say('What is the capital of India?')
    serveSpeech(s, 'New Delhi.', 'IDLE')
    say('Please answer in one short sentence.')
    serveSpeech(s, 'Understood.', 'IDLE')
    say('Send the report to Sam. Answer in one sentence.')
    serveSpeech(s, 'Okay.', 'IDLE')
    say('What is my balance? Please answer in one sentence.')
    serveSpeech(s, 'Okay.', 'IDLE')
    say('What is the capital of Japan? Answer in one sentence.')
    serveSpeech(s, 'Sure. Tokyo.', 'IDLE')
    assert.equal(Ctx.instances[0].played.length, 5)
    say('What is the capital of Italy? Answer in one sentence.')
    serveSpeech(s, 'Okay.')
    s.serve({ serverContent: { interrupted: true, turnComplete: true } })
    assert.equal(Ctx.instances[0].played.length, 5)
    assert.ok(!s.sent.some(f => f.realtimeInput?.text))
  } finally { await t.engine.stop() }
})

test('only the final Thinking answer reaches playback and the transcript, including after an explicit repeat', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'medium' })
    const s = t.sockets()[0]
    t.engine.sendText('What is eleven plus twelve?')
    serveSpeech(s, 'The sum is 23.', 'IN_PROGRESS')
    serveSpeech(s, 'I am still working on the exact calculation.', 'IN_PROGRESS')
    assert.equal(Ctx.instances[0].played.length, 0)
    serveSpeech(s, 'The answer is 23.', 'IDLE')
    assert.equal(Ctx.instances[0].played.length, 1)
    t.engine.sendText('Please repeat that')
    serveSpeech(s, 'The answer is 23.', 'IDLE')
    assert.equal(Ctx.instances[0].played.length, 2)
    assert.deepEqual(t.engine.snapshot().transcript.filter(r => r.role === 'assistant').map(r => r.text),
      ['The answer is 23.', 'The answer is 23.'])
  } finally { await t.engine.stop() }
})

test('Thinking drops interrupted audio and keeps timed narration streaming', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'high' })
    const s = t.sockets()[0]
    serveSpeech(s, 'This was interrupted')
    s.serve({ serverContent: { interrupted: true, turnComplete: true } })
    assert.equal(Ctx.instances[0].played.length, 0)
    t.engine.sendText('Tell me a 15 minute story')
    serveSpeech(s, 'Chapter one.')
    assert.equal(Ctx.instances[0].played.length, 1)
    assert.equal(t.engine.snapshot().transcript.at(-1).text, 'Chapter one.')
  } finally { await t.engine.stop() }
})

const memoryQuestion = 'Please use the recall memory tool to look up the test color.'
for (const outcome of ['timeout', 'failure']) {
  test('missing Thinking lookup recovers once with a restricted Fast retry after ' + outcome, async () => {
    installBrowserFakes()
    const t = makeEngine()
    const clock = Date.now
    try {
      await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'medium' })
      const first = t.sockets()[0]
      first.serve({ serverContent: { inputTranscription: { text: memoryQuestion } } })
      serveSpeech(first, 'I will look into your saved memories.', 'IN_PROGRESS')
      first.serve({ serverContent: { inputTranscription: { text: 'What color is saved in my memory?' } } })
      serveSpeech(first, 'I am still checking.', 'IN_PROGRESS')
      if (outcome === 'timeout') {
        Date.now = () => clock() + 12000
        t.engine._test.checkCallHealth()
      } else serveSpeech(first, 'I am having trouble connecting to your saved memories.', 'IDLE')
      await tick(300)
      const fast = t.sockets()[1]
      assert.equal(t.engine.snapshot().thinkingLevel, 'minimal')
      assert.equal(fast.sent.filter(f => f.realtimeInput?.text?.includes('test color')).length, 1)
      assert.ok((await call(fast, 'ask_hermes', { request: 'send a message' })).error)
      await call(fast, 'recall_memory', { query: 'other data' })
      assert.ok((await call(fast, 'recall_memory', { query: 'test color' })).error)
      const requests = t.restCalls.filter(c => c.path === '/tool')
      assert.deepEqual(requests.map(c => c.body.args.query), ['test color'])
      serveSpeech(fast, 'Turquoise.', 'IDLE')
      assert.equal(t.engine.snapshot().transcript.at(-1).text, 'Turquoise.')
      assert.ok((await call(fast, 'recall_memory', { query: 'late duplicate' })).error)
      t.engine.sendText('Check my saved drink preference')
      assert.ok((await call(fast, 'recall_memory', { query: 'drink' })).builtin)
      assert.equal(t.sockets().length, 2)
    } finally { Date.now = clock; await t.engine.stop() }
  })
}

test('a successful native memory call never triggers a Fast retry', async () => {
  installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'low' })
    const s = t.sockets()[0]
    t.engine.sendText(memoryQuestion)
    serveSpeech(s, 'Checking memory.', 'IN_PROGRESS')
    await call(s, 'recall_memory', { query: 'test color' })
    serveSpeech(s, 'I cannot find that color.', 'IDLE')
    await tick(100)
    assert.equal(t.engine.snapshot().thinkingLevel, 'low')
    assert.equal(t.sockets().length, 1)
    assert.equal(t.restCalls.filter(c => c.path === '/tool').length, 1)
  } finally { await t.engine.stop() }
})

test('failed action requests switch to Fast without replaying the action', async () => {
  installBrowserFakes()
  const t = makeEngine()
  try {
    await t.engine.start({ model: 'gemini-4-live', thinkingLevel: 'high' })
    const s = t.sockets()[0]
    t.engine.sendText(memoryQuestion + ' Then send the result to the other thread.')
    serveSpeech(s, 'I am checking your memory.', 'IN_PROGRESS')
    serveSpeech(s, 'I cannot access the tool.', 'IDLE')
    await tick(200)
    assert.equal(t.engine.snapshot().thinkingLevel, 'minimal')
    assert.equal(t.sockets()[1].sent.some(f => f.realtimeInput?.text), false)
    assert.equal(t.restCalls.filter(c => c.path === '/tool').length, 0)
    assert.match(t.engine.snapshot().transcript.at(-1).text, /repeat your request/)
  } finally { await t.engine.stop() }
})

test('a stale picker cannot select a legacy model and a mismatched token never connects', async () => {
  installBrowserFakes()
  const t = makeEngine({ sessionOverride: { model: 'gemini-3.8-live' } })
  try {
    await t.engine.start({ model: 'gemini-3.8-live', thinkingLevel: 'high' })
    assert.equal(t.restCalls.find(c => c.path === '/session').body.model, 'gemini-4-live')
    assert.equal(t.sockets().length, 0)
    assert.match(t.engine.snapshot().error, /did not confirm Gemini 4 Live/)
  } finally { await t.engine.stop() }
})

test('desktop agent navigation keeps audio alive and scopes tools and reconnects to the caller', async () => {
  installBrowserFakes()
  globalThis.WebSocket = fakeSocketClass({})
  WebSocket.all = []
  function atom(value) {
    const listeners = new Set()
    return {
      get: () => value,
      set(next) { value = next; listeners.forEach(fn => fn(next)) },
      listen(fn) { listeners.add(fn); return () => listeners.delete(fn) }
    }
  }
  const profile = atom('one')
  const connectionId = atom('local')
  const requests = []
  const gateway = fakeGateway()
  const host = {
    state: { profile, focusedSessionOwner: atom(null), focusedSessionProfile: profile, connectionId, focusedSessionId: atom('live-1'), focusedStoredSessionId: atom('stored-1') },
    request(...args) { requests.push([profile.get(), args[0]]); return gateway.rpc(...args) }
  }
  const events = {}
  const dispose = []
  const ctx = {
    onDispose: fn => dispose.push(fn),
    addEventListener() {}, registerMany() {},
    onEvent(name, fn) { if (name === '*') return gateway.onEvent(fn); events[name] = fn },
    async rest(path, opts) {
      requests.push([profile.get(), path])
      if (path === '/status') return { ok: true, configured: true }
      if (path === '/session') return {
        token: 'tok', ws_url: 'wss://fake', model: opts.body.model, thinking_level: opts.body.thinking_level,
        tools: [{ name: 'recall_memory', where: 'server' }]
      }
      return { ok: true, result: {} }
    }
  }
  const sdk = {
    atom, host, haptic() {}, COMPOSER_AREAS: {}, STATUSBAR_AREAS: {}, ROUTES_AREA: '', SIDEBAR_NAV_AREA: '', PALETTE_AREA: '',
    window: { dispatchEvent() {} }, document: { getElementById: () => ({ remove() {} }) },
    ...loadEngine()
  }
  const source = readFileSync(new URL('../src/desktop.js', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('const PLUGIN_ID')).replace('export default', 'const plugin =')
  const desktop = new Function(...Object.keys(sdk), body + '\nreturn {plugin, startCall, endCall, $call}')(...Object.values(sdk))
  desktop.plugin.register(ctx)
  const view = () => desktop.$call.get()
  try {
    await desktop.startCall()
    assert.equal(view().phase, 'live')
    const socket = WebSocket.all[0]
    host.state.focusedSessionOwner.set({ connectionId: 'remote', profile: 'one' })
    assert.equal(view().away, 'one')
    host.state.focusedSessionOwner.set(null)
    assert.equal(view().away, undefined)
    profile.set('two')
    events['profile.changed']()
    events['connection.changed']()
    await desktop.startCall()
    assert.equal(view().away, 'one')
    assert.equal(view().phase, 'live')
    assert.equal(socket.readyState, 1)
    assert.equal(WebSocket.all.length, 1)
    await call(socket, 'recall_memory', { query: 'tea' })
    assert.ok(!requests.some(([p]) => p === 'two'))
    profile.set('one')
    await call(socket, 'recall_memory', { query: 'tea' })
    assert.ok(requests.some(([,path]) => path === '/tool'))
    profile.set('two')
    socket.close(1011)
    await tick(60)
    assert.equal(view().phase, 'reconnecting')
    assert.ok(!requests.some(([p]) => p === 'two'))
    profile.set('one')
    for (let i = 0; i < 100 && view().phase !== 'live'; i++) await tick(10)
    assert.equal(view().phase, 'live')
    assert.equal(WebSocket.all.length, 2)
    profile.set('two')
    desktop.endCall()
    await tick()
    assert.equal(view(), null)
    await desktop.startCall()
    assert.equal(view().phase, 'live')
    assert.ok(requests.some(([p,path]) => p === 'two' && path === '/session'))
    desktop.endCall()
    await tick()
    const starting = desktop.startCall()
    profile.set('one')
    await tick()
    assert.equal(view().phase, 'connecting')
    assert.equal(view().away, 'two')
    profile.set('two')
    await starting
    assert.equal(view().phase, 'live')
    connectionId.set('other')
    assert.equal(view(), null)
    assert.equal(WebSocket.all.at(-1).readyState, 3)
  } finally {
    dispose.forEach(fn => fn())
  }
})

test('Hindi story restart keeps duration and cuts replayed speech across chunks and rotations', async () => {
  const h = await storyHarness()
  const passage = 'शून्य में तैरती हुई धूल के कण मानो स्थिर हो गए थे। उस क्षण में एक तीव्र ऊर्जा का संचार हुआ। मानव नेता के हाथ में थमा एक प्राचीन उपकरण सक्रिय हो उठा।'
  try {
    h.say('Narrate a 15-minute story. Do not repeat.')
    h.speak(4, 'A false start.')
    h.say('You are going in the middle. If anyone said to narrate a story, you will start it from the start.')
    h.speak(40, passage)
    await tick(500)
    assert.match(h.cues().at(-1), /860 seconds remaining/)
    const socket = h.socket()
    const frame = text => socket.serve({ serverContent: { modelTurn: { parts: [] }, outputTranscription: { text } } })
    for (const chunk of passage.match(/.{1,7}/gu)) frame(chunk)
    frame('The rest of the duplicate should stay silent.')
    socket.serve({ serverContent: { turnComplete: true } })
    await tick(500)
    const transcript = () => h.t.engine.snapshot().transcript.map(row => row.text).join(' ')
    assert.equal(transcript().split('शून्य').length, 2)
    assert.doesNotMatch(transcript(), /stay silent/)
    assert.equal(socket.sent.filter(f => f.realtimeInput?.text?.includes('already been told')).length, 1)
    assert.equal(h.cues().length, 1)
    h.speak(20, 'एक नये यात्री ने शहर का दरवाजा खोला।')
    socket.close(1011)
    await tick(350)
    assert.notEqual(h.socket(), socket)
    h.speak(20, passage.replace('थमा', 'thama'))
    await tick(500)
    assert.equal(transcript().split('शून्य').length, 2)
    assert.match(h.cues().at(-1), /already been told/)
    h.speak(20, passage)
    await tick(500)
    assert.match(h.cues().at(-1), /Jump ahead/)
    h.speak(20, passage)
    await tick(500)
    assert.match(transcript(), /Narration paused because/)
    assert.equal(transcript().split('शून्य').length, 2)
    assert.equal(h.t.engine.snapshot().phase, 'live')
    h.say('Stop')
    h.speak(1, 'Stopped.')
    assert.match(transcript(), /Stopped/)
  } finally { await h.t.engine.stop() }
})

test('timed replay stops queued audio and drops subsequent PCM only until the next turn', async () => {
  const Ctx = installBrowserFakes()
  const t = makeEngine()
  await t.engine.start({})
  try {
    const socket = t.sockets()[0]
    const text = 'The morning light fell across an empty field as the children opened their maps and found a hidden river beside the old tower.'
    const audio = { parts: [{ inlineData: { mimeType: 'audio/pcm', data: Buffer.alloc(4800).toString('base64') } }] }
    const serve = serverContent => socket.serve({ serverContent })
    t.engine.sendText('Tell a 15 minute story')
    serve({ modelTurn: audio, outputTranscription: { text }, turnComplete: true })
    await tick(350)
    serve({ modelTurn: audio, outputTranscription: { text } })
    assert.equal(t.engine.snapshot().modelSpeaking, false)
    const played = () => Ctx.instances.reduce((sum, ctx) => sum + ctx.played.length, 0)
    const count = played()
    serve({ modelTurn: audio, turnComplete: true })
    assert.equal(played(), count)
    serve({ modelTurn: audio, outputTranscription: { text: 'Beyond the river, a bell rang.' }, turnComplete: true })
    assert.equal(played(), count + 1)
  } finally { await t.engine.stop() }
})

test('Duplex opt-in streams overlapping speech, mutes safely, reconnects and falls back once on quota', async () => {
  const Ctx = installBrowserFakes()
  const restCalls = []
  const model = 'gemini-live-duplex-1'
  const t = makeEngine({ restCalls, sessionOverride: { interaction_id: 'test-id', expires_at: new Date(Date.now()+60000).toISOString() },
    script: { onSend(socket, frame) {
      if (frame.event_type === 'interaction.connect') socket.serve({ event_type: 'interaction.connected' })
    } } })
  try {
    await t.engine.start({ model, voice: 'Kore' })
    const s = t.sockets()[0]
    assert.equal(t.engine.snapshot().thinkingLevel, 'medium')
    assert.equal(s.sent[0].id, 'test-id')
    assert.match(s.url, /auth_token=/)
    assert.equal(t.engine.sendText('unsupported'), false)
    for (const source of ['user', 'model']) {
      s.serve({ event_type: 'output.transcript.start', transcript_id: source, source })
      s.serve({ event_type: 'output.transcript.delta', transcript_id: source, text: 'scratch', transcription_type: 'interim' })
      s.serve({ event_type: 'output.transcript.delta', transcript_id: source, text: source })
    }
    s.serve({ event_type: 'output.transcript.delta', transcript_id: 'user', text: ' again' })
    assert.deepEqual(t.engine.snapshot().transcript.map(r => r.text), ['user again', 'model'])
    s.serve({ event_type: 'output.audio.append', data: 'AAA=' })
    assert.ok(Ctx.instances.every(ctx => !ctx.played.length))
    s.serve({ event_type: 'output.audio.append', data: 'AEI=' })
    assert.ok(Ctx.instances.some(ctx => ctx.played.length))
    t.engine.toggleMute()
    await tick(450)
    const pcm = s.sent.find(f => f.event_type === 'input.audio.append')
    assert.ok(pcm && Buffer.from(pcm.data, 'base64').every(x => x === 0))
    s.serve({ event_type: 'function_call', call_id: 'q', name: 'recall_memory', arguments: { query: 'tea' } })
    await tick()
    assert.ok(s.sent.some(f => f.event_type === 'function_result' && f.call_id === 'q'))
    s.serve({ event_type: 'interaction.requires_reconnection' })
    await tick(60)
    const resumed = t.sockets()[1]
    assert.equal(resumed.sent[0].id, 'test-id')
    resumed.serve({ event_type: 'error', error: { code: 'RESOURCE_EXHAUSTED' } })
    await tick(60)
    assert.equal(t.engine.snapshot().phase, 'live')
    assert.equal(t.engine.snapshot().model, 'gemini-4-live')
    assert.equal(t.engine.snapshot().muted, true)
    const sessions = restCalls.filter(c => c.path === '/session').map(c => c.body)
    assert.deepEqual(sessions.map(c => c.model), [model, 'gemini-4-live'])
    assert.match(sessions[1].context.carry_over, /user again/)
    assert.equal(sessions[1].resume_handle, '')
    assert.equal(t.sockets()[2].sent.length, 1)
    await t.engine.stop()
    await t.engine.start({})
    assert.equal(t.engine.snapshot().model, 'gemini-4-live')
  } finally { await t.engine.stop() }
})

test('Duplex setup quota falls back without changing High or exposing a legacy session handle', async () => {
  installBrowserFakes()
  const t = makeEngine({ sessionOverride: { interaction_id: 'test' }, script: { onSend(socket, frame) {
    if (frame.event_type === 'interaction.connect') socket.serve({ event_type: 'error', error: { code: 429 } })
  } } })
  try {
    await t.engine.start({ model: 'gemini-live-duplex-1', thinkingLevel: 'high' })
    assert.equal(t.engine.snapshot().model, 'gemini-4-live')
    assert.equal(t.engine.snapshot().thinkingLevel, 'high')
    assert.equal(t.sockets().length, 2)
  } finally { await t.engine.stop() }
})

for (const quota of [false, true]) {
  test('Duplex tool finishes during ' + (quota ? 'quota fallback' : 'a reconnect'), async () => {
    installBrowserFakes()
    let finish
    let runs = 0
    const t = makeEngine({
      sessionOverride: { interaction_id: 'duplex-session', expires_at: new Date(Date.now() + 60000).toISOString() },
      toolRequest: () => {
        runs++
        return new Promise(resolve => { finish = resolve })
      },
      script: { onSend(socket, frame) {
        if (frame.event_type === 'interaction.connect' && socket === WebSocket.all[0]) {
          socket.serve({ event_type: 'interaction.connected' })
        }
      } }
    })
    try {
      await t.engine.start({ model: 'gemini-live-duplex-1' })
      const first = t.sockets()[0]
      const request = { event_type: 'function_call', call_id: 'lookup', name: 'recall_memory', arguments: { query: 'tea' } }
      first.serve(request)
      first.close(1011, quota ? 'quota exceeded' : 'offline')
      for (let i = 0; i < 100 && t.sockets().length < 2; i++) await tick(5)
      finish({ result: { value: 'tea' } })
      await tick()
      const next = t.sockets()[1]
      if (!quota) {
        next.serve({ event_type: 'interaction.connected' })
        await tick()
        next.serve(request)
      }
      for (let i = 0; i < 100 && t.engine.snapshot().phase !== 'live'; i++) await tick(5)
      assert.equal(runs, 1)
      assert.equal(t.engine.snapshot().phase, 'live')
      const replies = next.sent.filter(f => f.event_type === 'function_result' || f.toolResponse)
      assert.equal(replies.length, quota ? 0 : 1)
      if (!quota) assert.equal(replies[0].result.value, 'tea')
    } finally { await t.engine.stop() }
  })
}

test('Duplex cancellation exits live state and ignores trailing events', async () => {
  installBrowserFakes()
  const t = makeEngine({ sessionOverride: { interaction_id: 'test' }, script: { onSend(socket, frame) {
    if (frame.event_type === 'interaction.connect') socket.serve({ event_type: 'interaction.connected' })
  } } })
  try {
    await t.engine.start({ model: 'gemini-live-duplex-1' })
    const socket = t.sockets()[0]
    socket.serve({ event_type: 'interaction.status_update', status: 'cancelled' })
    socket.serve({ event_type: 'output.audio.append', data: 'AAA=' })
    assert.equal(t.engine.snapshot().phase, 'idle')
    assert.equal(socket.readyState, 3)
    assert.equal(t.engine.snapshot().modelSpeaking, false)
  } finally { await t.engine.stop() }
})

test('a rejected Duplex socket cannot attach late and run an outstanding tool', async () => {
  installBrowserFakes()
  let runs = 0
  const t = makeEngine({
    sessionOverride: { interaction_id: 'test' },
    toolRequest: async () => { runs++; return { result: {} } },
    script: { onSend(socket, frame) {
      if (frame.event_type !== 'interaction.connect') return
      socket.serve({ event_type: 'error', error: { code: 429 } })
      socket.serve({ event_type: 'interaction.connected' })
      socket.serve({ event_type: 'function_call', call_id: 'late', name: 'recall_memory', arguments: {} })
    } }
  })
  try {
    await t.engine.start({ model: 'gemini-live-duplex-1' })
    assert.equal(t.engine.snapshot().model, 'gemini-4-live')
    assert.equal(runs, 0)
  } finally { await t.engine.stop() }
})

test('Duplex blocks a duplicate format reply and late unsolicited output, keeps repeats and narration', async () => {
  const Ctx = installBrowserFakes()
  const realNow = Date.now
  let shift = 0
  Date.now = () => realNow() + shift
  const t = makeEngine({ sessionOverride: { interaction_id: 'test' }, script: { onSend(socket, frame) {
    if (frame.event_type === 'interaction.connect') socket.serve({ event_type: 'interaction.connected' })
  } } })
  try {
    await t.engine.start({ model: 'gemini-live-duplex-1' })
    const s = t.sockets()[0]
    let id = 0
    const caption = (source, text) => {
      const transcript_id = String(++id)
      s.serve({ event_type: 'output.transcript.start', source, transcript_id })
      s.serve({ event_type: 'output.transcript.delta', transcript_id, text })
      s.serve({ event_type: 'output.transcript.stop', transcript_id })
    }
    const speak = text => {
      s.serve({ event_type: 'output.audio.append', data: 'AEI=' })
      caption('model', text)
    }
    const heard = () => t.engine.snapshot().transcript.filter(x => x.role === 'assistant').map(x => x.text)
    caption('user', 'What is the capital of France?')
    speak('Paris.')
    caption('user', 'Please answer in one sentence.')
    speak('The capital of France is Paris.')
    assert.deepEqual(heard(), ['Paris.'])
    caption('user', 'Please repeat that.')
    speak('Paris.')
    shift += 9000
    speak('Still looking that up.')
    assert.deepEqual(heard(), ['Paris.', 'Paris.'])
    caption('user', 'What is seven plus five?')
    speak('That comes out to')
    caption('user', 'Give me just the number.')
    speak('12.')
    assert.equal(heard().at(-1), '12.')
    caption('user', 'Give me just the number.')
    speak('Just the number is 12.')
    caption('user', 'What is the capital of India?')
    speak('New Delhi')
    caption('user', 'Please answer in one short sentence.')
    speak('New Delhi is the capital of India.')
    assert.deepEqual(heard().slice(-2), ['12.', 'New Delhi'])
    caption('user', 'Tell a story.')
    speak('Once upon a time.')
    shift += 10000
    speak('Then the bear awoke.')
    assert.equal(heard().at(-1), 'Then the bear awoke.')
    assert.equal(Ctx.instances.flatMap(ctx => ctx.played).length, 7)
    caption('user', 'What is seven plus five?')
    speak('Let me think.')
    s.serve({ event_type: 'interaction.status_update', status: 'idle' })
    shift += 8000
    speak('Twelve.')
    assert.equal(heard().at(-1), 'Twelve.')
    assert.equal(Ctx.instances.flatMap(ctx => ctx.played).length, 9)
    caption('user', 'Explain the calculation.')
    speak('The first step is')
    shift += 9000
    speak('Start at seven.')
    assert.equal(heard().at(-1), 'Start at seven.')
    s.serve({ event_type: 'output.transcript.start', source: 'model', transcript_id: 'prior' })
    s.serve({ event_type: 'output.transcript.delta', transcript_id: 'prior', text: 'Then add five.' })
    caption('user', 'What is six times six?')
    s.serve({ event_type: 'output.transcript.stop', transcript_id: 'prior' })
    shift += 9000
    speak('Thirty-six.')
    assert.equal(heard().at(-1), 'Thirty-six.')
    caption('user', 'What is the capital of Italy?')
    speak('The capital is Rome.')
    caption('user', 'Please answer in one sentence.')
    speak('Rome.')
    assert.equal(heard().at(-1), 'The capital is Rome.')
    caption('user', 'What is the capital of Japan?')
    speak('It is Tokyo.')
    s.serve({ event_type: 'interaction.status_update', status: 'idle' })
    shift += 9000
    speak('It is Tokyo.')
    assert.equal(heard().filter(t => t === 'It is Tokyo.').length, 1)
  } finally { Date.now = realNow; await t.engine.stop() }
})

let failed = 0
for (const t of tests) {
  try {
    await t.fn()
    console.log(`ok   ${t.name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${t.name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n     ') : error}`)
  }
}

if (process.env.GLIVE_LIVE === '1') {
  const { runLive } = await import('./live_engine.mjs')
  failed += await runLive()
}

console.log(failed ? `${failed} failed` : `${tests.length} passed`)
process.exit(failed ? 1 : 0)
