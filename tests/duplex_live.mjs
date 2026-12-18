// Windows voice regression. Requires a disposable GLIVE_HOME for live mode.
// No microphone, speaker or real Hermes tool execution. Live mode consumes quota.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { installBrowserFakes, loadEngine, NativeWebSocket } from './fakes.mjs'
import { backend } from './live_engine.mjs'

const four = process.env.GLIVE_FOUR_LIVE === '1'
assert.ok(!(four && process.env.GLIVE_DUPLEX_LIVE === '1'), 'Choose one live model')
const model = four ? 'gemini-4-live' : 'gemini-live-duplex-1'
const duration = four ? 900 : 600
const rotation = duration / 2
const times = four ? [4, 95, 198, 293, 380, 450.75, 600, 707, 800, 868] : [4, 65, 142, 196, 254, 324, 402, 472, 532, 575]
const [muteStart, muteEnd] = four ? [270, 339] : [180, 226]
const expected = [
  /\bparis\b/gi, /\b(?:12|twelve)\b/gi, /\btokyo\b/gi, null, /\bmars\b/gi,
  /\byes\b/gi, /\brome\b/gi, /\b(?:45|forty[- ]five)\b/gi, /\bpacific\b/gi, /\bnew delhi\b/gi
]
const slotFor = seconds => times.findLastIndex(t => seconds >= t && seconds < t + 24)

// Measure PCM scheduled by the engine, after mute/suppression, rather than
// counting the continuous stream of silence delivered by the socket.
function audibleSeconds(samples) {
  let active = 0
  for (const sample of samples) if (Math.abs(sample) > 0.01) active++
  return active / 24000
}

function verify({ transcript, played, inputSeconds, skipped, rotatedAt, offlineSeconds = 0, lostSpeech = 0 }) {
  assert.ok(rotatedAt >= rotation && rotatedAt < rotation + 24, 'Reconnect missed its test window')
  assert.equal(lostSpeech, 0, 'Speech lost while the microphone was unavailable')
  assert.ok(offlineSeconds < 24, 'Excessive total socket downtime')
  // Gemini 4 pauses input on mute. Duplex transmits silent PCM while muted.
  // Count actual disconnected slots, including automatic session rotations.
  const expectedInput = duration - (four ? muteEnd - muteStart : 0) - offlineSeconds
  assert.ok(inputSeconds >= expectedInput - 5 && inputSeconds <= expectedInput + offlineSeconds + 1, 'Input clock drift or missing audio')
  assert.ok(skipped * ms <= 2000, 'Too many skipped microphone blocks')
  assert.ok((played[-1] || 0) < 0.02, 'Unexpected speech between questions')
  const answers = times.map(() => [])
  for (const line of transcript) {
    if (line.role !== 'assistant' || !line.text.trim()) continue
    const slot = slotFor(line.seconds)
    assert.ok(slot >= 0, 'Unexpected reply between questions')
    answers[slot].push(line.text)
  }
  for (const [i, pattern] of expected.entries()) {
    const text = answers[i].join(' ')
    if (!pattern) {
      assert.ok(!text && !played[i], 'Muted question got a response')
      continue
    }
    assert.ok(played[i] >= 0.02, 'Missing audible playback at ' + times[i] + 's')
    assert.equal(text.match(pattern)?.length || 0, 1, 'Missing, incorrect or repeated answer at ' + times[i] + 's')
  }
}
const block = 1024
const ms = block * 1000 / 16000
const synth = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Speech
$v=New-Object System.Speech.Synthesis.SpeechSynthesizer
$fmt=[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
foreach($q in @('Hello. What is the capital of France? Please answer in one sentence.','What is seven plus five? Give me just the number.','What is the capital of Japan?','What color is grass?','Which planet is known as the red planet?','Can you hear me now? Say yes if you can.','What is the capital of Italy?','What is nine times five?','What is the largest ocean on Earth?','What is the capital of India? Please answer in one short sentence.')){
$m=[IO.MemoryStream]::new()
$v.SetOutputToAudioStream($m,$fmt)
$v.Speak($q)
$v.SetOutputToNull()
[Convert]::ToBase64String($m.ToArray())
$m.Dispose()
}
$v.Dispose()`
const clips = execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', synth],
  { encoding: 'utf8', windowsHide: true, maxBuffer: 5000000 }).trim().split(/\s+/).map(line => Buffer.from(line, 'base64'))
assert.equal(clips.length, times.length)

// Timers can wake early. A sample belongs to exactly one slot. Never resend
// a block or inject a backlog of speech after a suspended test process wakes.
function source() {
  let slot = -1
  let skipped = 0
  return elapsed => {
    const current = Math.floor(elapsed / ms)
    if (current <= slot) return null
    skipped += current - slot - 1
    slot = current
    const samples = new Float32Array(block)
    const index = times.findLastIndex(t => current >= Math.ceil(t * 1000 / ms))
    if (index >= 0) {
      const clip = clips[index]
      const offset = (current - Math.ceil(times[index] * 1000 / ms)) * block
      for (let j = 0; j < block && (offset + j) * 2 < clip.length; j++) {
        samples[j] = clip.readInt16LE((offset + j) * 2) / 32768
      }
    }
    return { samples, next: (current + 1) * ms, skipped }
  }
}

async function run() {
  const audio = installBrowserFakes()
  const played = times.map(() => 0)
  let startedAt
  audio.onPlayback = buffer => {
    const slot = slotFor((Date.now() - startedAt) / 1000)
    played[slot] = (played[slot] || 0) + audibleSeconds(buffer.getChannelData(0))
  }
  const socketList = []
  const { glCreateVoiceDetector, glFloatToPcm16 } = loadEngine()
  let detect = glCreateVoiceDetector()
  const pending = []
  let duringRotation = 0
  const audible = pcm => pcm.some(sample => Math.abs(sample) > 328)
  let inputSeconds = 0, outputSeconds = 0, muted = false, leaks = 0
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url) {
      super(url)
      socketList.push(this)
      this.addEventListener('message', e => {
        const frame = JSON.parse(typeof e.data === 'string' ? e.data : Buffer.from(e.data).toString())
        if (frame.event_type === 'output.audio.append') outputSeconds += Buffer.byteLength(frame.data, 'base64') / 48000
        for (const part of frame.serverContent?.modelTurn?.parts || []) {
          if (part.inlineData?.mimeType?.startsWith('audio/pcm')) outputSeconds += Buffer.byteLength(part.inlineData.data, 'base64') / 48000
        }
      })
    }
    send(data) {
      const f = JSON.parse(data)
      const pcm = f.event_type === 'input.audio.append' ? f.data : f.realtimeInput?.audio?.data
      if (pcm) {
        const bytes = Buffer.from(pcm, 'base64')
        inputSeconds += bytes.length / 32000
        if (muted && bytes.some(x => x)) leaks++
        if (audible(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2)) &&
            !bytes.equals(pending.shift() || Buffer.alloc(0))) lostSpeech++
      }
      super.send(data)
    }
  }
  const engine = loadEngine().createGeminiLiveEngine({
    log: (_, message) => { if (message.startsWith('reconnect: session')) console.log(message) },
    rest: async (path, opts) => path === '/session' ? backend('session', opts.body) : { result: { error: 'Disabled for test' } },
    rpc: async () => ({ sessions: [], profiles: [] }),
    onEvent: () => () => {}, focus: () => ({}), chatContext: async () => ({})
  })
  const read = source()
  let skipped = 0, rotatedAt = 0, report = 60, rotationSocket
  let offlineSeconds = 0, lostSpeech = 0
  try {
    await engine.start({ model, thinkingLevel: 'medium', voice: 'Laomedeia' })
    // A quota retry without Search can outlive start(). Start the test clock
    // only when the microphone can actually deliver its first question.
    const deadline = performance.now() + 45000
    while (['connecting', 'reconnecting'].includes(engine.snapshot().phase) && performance.now() < deadline) await wait(50)
    assert.equal(engine.snapshot().phase, 'live', 'Could not establish a live session')
    startedAt = Date.now()
    const start = performance.now()
    const elapsed = () => performance.now() - start
    while (elapsed() < duration * 1000) {
      const t = elapsed() / 1000
      const state = engine.snapshot()
      assert.ok(['live', 'reconnecting'].includes(state.phase), 'Call ended early')
      assert.equal(state.model, model, 'Unexpected model fallback')
      const mute = t >= muteStart && t < muteEnd
      if (muted !== mute) {
        muted = mute
        if (muted) detect = glCreateVoiceDetector()
        engine.toggleMute()
      }
      if (!rotationSocket && t >= rotation && state.phase === 'live') {
        rotationSocket = socketList.at(-1)
        rotationSocket.close(1000, 'rotate')
      } else if (rotationSocket && !rotatedAt && state.phase === 'live' && socketList.at(-1) !== rotationSocket) {
        rotatedAt = t
      }
      if (t >= report) {
        console.log(report, state.model, state.phase, { inputSeconds, outputSeconds, skipped })
        report += 60
      }
      const chunk = read(elapsed())
      if (chunk) {
        skipped = chunk.skipped
        // Match the actual wire PCM in order, even when sent several seconds later.
        if (!muted) {
          const { previousGain, gain } = detect(chunk.samples)
          const pcm = glFloatToPcm16(chunk.samples, previousGain, gain)
          if (audible(pcm)) {
            pending.push(Buffer.from(pcm.buffer))
            if (rotationSocket && !rotatedAt && state.phase === 'reconnecting') duringRotation++
          }
        }
        audio.mic.onaudioprocess?.({ inputBuffer: { getChannelData: () => chunk.samples } })
        if ((!muted || !four) && state.phase === 'reconnecting') offlineSeconds += ms / 1000
      }
      await wait(chunk ? Math.max(1, Math.ceil(chunk.next - elapsed())) : 1)
    }
    const state = engine.snapshot()
    lostSpeech += pending.length
    console.log('Speech blocks captured during forced rotation', duringRotation)
    if (four) assert.ok(duringRotation > 0, 'Test did not exercise speech during reconnection')
    console.log(state.model, { inputSeconds, outputSeconds, skipped, leaks, connections: socketList.length, rotatedAt, offlineSeconds, lostSpeech, played })
    for (const line of state.transcript) console.log(line.role, line.text)
    assert.equal(state.phase, 'live')
    assert.equal(leaks, 0)
    const transcript = state.transcript.map(row => ({ ...row, seconds: (row.ts - startedAt) / 1000 }))
    verify({ transcript, played, inputSeconds, skipped, rotatedAt, offlineSeconds, lostSpeech })
  } finally {
    await engine.stop()
  }
}

if (four || process.env.GLIVE_DUPLEX_LIVE === '1') {
  assert.ok(process.env.GLIVE_HOME, 'Set GLIVE_HOME to a disposable profile before a live test')
  await run()
} else {
  const read = source()
  let blocks = 0, active = 0
  for (let t = 0; t < 600000; t += ms) {
    const chunk = read(t)
    assert.equal(read(t + ms - 0.01), null)
    assert.equal(chunk.skipped, 0)
    if (chunk.samples.some(x => x)) active++
    blocks++
  }
  assert.equal(blocks * ms, 600000)
  assert.ok(active > 0)
  assert.equal(read(600000 + 3 * ms).skipped, 3)
  const transcript = ['Paris', '12', 'Tokyo', '', 'Mars', 'Yes', 'Rome', '45', 'Pacific', 'New Delhi']
    .map((text, i) => ({ role: 'assistant', text, seconds: times[i] + 5 }))
  const played = transcript.map(row => row.text ? audibleSeconds(new Float32Array(2400).fill(0.1)) : 0)
  const good = { transcript, played, inputSeconds: 598, skipped: 0, rotatedAt: 302, offlineSeconds: 2 }
  verify(good)
  assert.throws(() => verify({ ...good, lostSpeech: 1 }), /Speech lost/)
  assert.throws(() => verify({ ...good, offlineSeconds: 25 }), /downtime/)
  assert.throws(() => verify({ ...good, skipped: 375 }), /skipped/)
  assert.throws(() => verify({ ...good, inputSeconds: 576 }), /missing audio/)
  assert.throws(() => verify({ ...good, rotatedAt: 0 }), /Reconnect/)
  assert.throws(() => verify({ ...good, transcript: [...transcript, transcript[0]] }), /repeated/)
  assert.throws(() => verify({ ...good, transcript: transcript.slice(0, -1) }), /incorrect/)
  assert.throws(() => verify({ ...good, played: played.with(3, 0.1) }), /Muted/)
  assert.throws(() => verify({ ...good, played: played.with(5, audibleSeconds(new Float32Array(24000))) }), /playback/)
  console.log('Offline synthetic audio clock and response checks passed', { blocks, active })
}
