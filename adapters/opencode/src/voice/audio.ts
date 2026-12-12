/**
 * Phonic Voice — browser audio I/O.
 *
 * Microphone: getUserMedia -> inline AudioWorklet -> linear resampler ->
 * little-endian Int16 PCM -> base64, exactly one frame per `frameMs`.
 *
 * Player: base64 PCM16 -> AudioBuffer queue on a single AudioContext clock,
 * with a small lead so consecutive chunks join without clicks.
 *
 * Framework agnostic. No dependencies, no logging.
 */

export interface Microphone {
  stop(): void
  setMuted(muted: boolean): void
  level(): number
  /** Frames thrown away because the main thread fell behind. */
  dropped(): number
  /** Worst frame age seen, in milliseconds: how far the main thread lagged. */
  lag(): number
}

export interface Player {
  push(base64Pcm16: string): void
  flush(): void
  stop(): void
  level(): number
  /** Times queued speech was cut because playback fell far behind. */
  skips(): number
  /** Times playback ran dry between chunks, which is heard as a gap. */
  underruns(): number
  /** Total milliseconds the output device spent not running. */
  pausedMs(): number
  /** The audio context's current state, for diagnosing silence. */
  state(): string
  /** Tries to bring a stopped output device back. Returns true if it acted. */
  recover(): boolean
}

const DEFAULT_SAMPLE_RATE = 16_000
const DEFAULT_FRAME_MS = 20
const MIN_SAMPLE_RATE = 8_000
const MAX_SAMPLE_RATE = 96_000

/**
 * Seconds of lead used when playback starts from silence.
 *
 * Measured from the calls themselves: Phonic pauses its own output stream about
 * 28 times an hour, median 284 ms and p90 515 ms, roughly every 14 seconds. A
 * 250 ms lead was smaller than the median pause, so the first gap of every call
 * was guaranteed. Half a second covers the median with room, and the adaptive
 * extra below covers the tail.
 */
const PLAYER_LEAD = 0.5
/**
 * Extra lead this player has earned by surviving stalls, in seconds. Gaps are
 * not free: each one is silence in the middle of a word. The lead grows after a
 * stall so the next one is absorbed, and shrinks again once the thread is calm.
 */
const PLAYER_MAX_EXTRA = 0.9
/** Lead added on top of the measured gap, so the next stall has room. */
const PLAYER_GAP_MARGIN = 0.2
/** A quiet stretch this long forgives part of the extra lead. */
const PLAYER_FORGIVE_MS = 180_000
/** How much extra lead a quiet stretch gives back. */
const PLAYER_FORGIVE_STEP = 0.15
/**
 * Deepest the queue is rebuilt to after a gap, in seconds.
 *
 * This, not the start lead, is what the measurements say matters: replaying the
 * real pauses, raising it from 0.8 s to 1.2 s cut audible gaps from 115 to 61
 * over the same calls, at a cost of about 150 ms more average queue depth.
 */
const PLAYER_RESTART_CAP = 1.2
/**
 * Gemini answers in about half a second. The Phonic lead above was measured on
 * Phonic's own pauses and feels like lag on Gemini, so Gemini starts with a
 * short cushion and a shallower rebuild after a stall. Phonic values stay as-is.
 */
const GEMINI_PLAYER_LEAD = 0.15
const GEMINI_PLAYER_MAX_EXTRA = 0.35
const GEMINI_PLAYER_RESTART_CAP = 0.35
/**
 * How far ahead of the clock queued speech may run before we skip forward.
 * Phonic generates faster than real time, so a healthy call always sits a
 * little ahead; cutting at a short lead was chopping sentences in half.
 */
const PLAYER_MAX_LEAD = 4
/** If the queue is this far behind the clock, the backlog is stale: start over. */
const PLAYER_LATE_LIMIT = 1.5
/** Fade applied when stopping queued sources. */
const PLAYER_FADE = 0.006
/** Chunks kept when a suspended context starts again. */
const PLAYER_RESUME_CHUNKS = 3
/** Chunks buffered while the audio context cannot run. */
const PLAYER_PENDING_LIMIT = 12
/** Smoothing applied per level() sample. */
const LEVEL_SMOOTHING = 0.3
/**
 * Mic frames older than this are stale (main thread was throttled). Kept high:
 * for the input stream a late word is better than a lost word, since Phonic
 * transcribes in order, and a gap is exactly what hurts recognition.
 */
const MIC_MAX_AGE = 4
/** Frames this late are worth reporting: the main thread is falling behind. */
const MIC_LATE_MS = 0.2

/**
 * Runs on the audio thread. Resamples the device stream to the target rate with
 * a windowed-sinc interpolator: one lowpass kernel, tabulated per fractional
 * phase, evaluated directly at each output position.
 *
 * This replaces a single biquad followed by linear interpolation, which leaked
 * strong aliasing into the speech band (a 9 kHz tone arrived at 7 kHz just 6 dB
 * down) and drooped the 5-7 kHz band by up to 3 dB. Both hurt recognition of
 * sibilants, so the filter is the part that has to be sharp.
 */
const MIC_WORKLET = `
const PHASES = 128

class PhonicMicProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const opts = (options && options.processorOptions) || {}
    this.targetRate = opts.targetRate || 16000
    this.frameSize = opts.frameSize || 320
    this.ratio = sampleRate / this.targetRate
    this.muted = false

    // Enough taps for the transition band at this ratio, always odd.
    const wanted = 2 * Math.round(Math.ceil(this.ratio) * 11) + 1
    this.taps = Math.min(65, Math.max(17, wanted))
    this.half = (this.taps - 1) / 2

    // Cutoff at 45% of the target rate, as a fraction of the input rate.
    const fc = Math.min(0.49, (0.45 * this.targetRate) / sampleRate)
    const kernel = new Float32Array(PHASES * this.taps)
    for (let p = 0; p < PHASES; p += 1) {
      const frac = p / PHASES
      const row = p * this.taps
      let sum = 0
      for (let k = 0; k < this.taps; k += 1) {
        // Distance, in input samples, between the output instant and this tap.
        const t = frac + this.half - k
        const x = 2 * fc * t
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)
        const u = this.half === 0 ? 0 : (k - this.half) / this.half
        const window =
          u <= -1 || u >= 1
            ? 0
            : 0.42 - 0.5 * Math.cos(Math.PI * (u + 1)) + 0.08 * Math.cos(2 * Math.PI * (u + 1))
        const value = sinc * window
        kernel[row + k] = value
        sum += value
      }
      // Normalising each phase removes the ripple the fractional delay adds.
      if (sum !== 0) {
        for (let k = 0; k < this.taps; k += 1) kernel[row + k] /= sum
      }
    }
    this.kernel = kernel

    this.reset()

    this.port.onmessage = (event) => {
      const data = event.data || {}
      if (data.type === "mute") {
        this.muted = !!data.muted
      } else if (data.type === "reset") {
        this.reset()
      }
    }
  }

  reset() {
    // Seed with the history the first kernel needs, so index 0 lines up.
    this.samples = new Array(this.half).fill(0)
    this.start = -this.half
    this.pos = 0
    this.fill = 0
    this.frame = new Float32Array(this.frameSize)
  }

  emit(value) {
    this.frame[this.fill] = value
    this.fill += 1
    if (this.fill < this.frameSize) return
    const pcm = this.frame
    this.frame = new Float32Array(this.frameSize)
    this.fill = 0
    this.port.postMessage({ type: "frame", pcm: pcm, time: currentTime }, [pcm.buffer])
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0]
    if (!channel || channel.length === 0) return true
    const samples = this.samples
    const taps = this.taps
    const half = this.half
    const kernel = this.kernel
    const ratio = this.ratio

    for (let i = 0; i < channel.length; i += 1) samples.push(channel[i])

    const end = this.start + samples.length
    while (true) {
      const base = Math.floor(this.pos) - half
      if (base + taps > end) break
      if (base < this.start) {
        this.pos += ratio
        continue
      }
      const frac = this.pos - Math.floor(this.pos)
      const phase = (frac * PHASES + 0.5) | 0
      const row = (phase >= PHASES ? PHASES - 1 : phase) * taps
      const offset = base - this.start
      let acc = 0
      for (let k = 0; k < taps; k += 1) acc += samples[offset + k] * kernel[row + k]
      this.emit(this.muted ? 0 : acc)
      this.pos += ratio
    }

    const consumed = Math.floor(this.pos) - half - this.start
    if (consumed > 1024) {
      samples.splice(0, consumed)
      this.start += consumed
    }
    return true
  }
}

registerProcessor("phonic-mic", PhonicMicProcessor)
`

interface FrameMessage {
  type: "frame"
  pcm: Float32Array
  time: number
}

function isFrameMessage(value: unknown): value is FrameMessage {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.type === "frame" &&
    record.pcm instanceof Float32Array &&
    typeof record.time === "number"
  )
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/** Float32 in [-1, 1] -> little-endian Int16 -> base64. */
function encodeFrame(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i]
    const clamped = value < -1 ? -1 : value > 1 ? 1 : value
    view.setInt16(i * 2, Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff), true)
  }
  return bytesToBase64(bytes)
}

function frameRms(samples: Float32Array): number {
  if (samples.length === 0) return 0
  let sum = 0
  for (let i = 0; i < samples.length; i += 1) {
    sum += samples[i] * samples[i]
  }
  return Math.sqrt(sum / samples.length)
}

function microphoneError(error: unknown): Error {
  const name = error instanceof Error ? error.name : ""
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return new Error("microphone blocked: permission to use the microphone was denied")
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return new Error("no microphone: no input device was found")
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return new Error("microphone busy: the input device could not be opened")
  }
  if (name === "NotSupportedError") {
    return new Error("no microphone: this browser cannot capture audio")
  }
  const detail = error instanceof Error && error.message ? `: ${error.message}` : ""
  return new Error(`microphone unavailable${detail}`)
}

function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop()
  }
}

function audioContext(): AudioContext | null {
  if (typeof AudioContext === "undefined") return null
  try {
    return new AudioContext({ latencyHint: "interactive" })
  } catch {
    return null
  }
}

export async function listInputDevices(): Promise<Array<{ id: string; label: string }>> {
  const devices: Array<{ id: string; label: string }> = [{ id: "", label: "System default" }]
  const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined
  if (!media || typeof media.enumerateDevices !== "function") return devices

  let found: MediaDeviceInfo[]
  try {
    found = await media.enumerateDevices()
  } catch {
    return devices
  }

  const seen = new Set<string>([""])
  let fallback = 0
  for (const device of found) {
    if (!device || device.kind !== "audioinput") continue
    const id = device.deviceId ?? ""
    if (id === "default") continue
    if (seen.has(id)) continue
    seen.add(id)
    let label = device.label
    if (typeof label !== "string" || label.trim() === "") {
      fallback += 1
      label = `Microphone ${fallback}`
    }
    devices.push({ id, label })
  }
  return devices
}

export async function startMicrophone(
  onFrame: (base64Pcm16: string) => void,
  options: {
    sampleRate?: number
    frameMs?: number
    deviceId?: string
    /** Called when a captured frame reached the main thread late. */
    onLate?: (ageMs: number) => void
  } = {},
): Promise<Microphone> {
  const targetRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE
  const frameMs = options.frameMs ?? DEFAULT_FRAME_MS
  if (!Number.isFinite(targetRate) || targetRate < MIN_SAMPLE_RATE || targetRate > MAX_SAMPLE_RATE) {
    throw new Error("microphone unavailable: invalid sample rate")
  }
  if (!Number.isFinite(frameMs) || frameMs <= 0 || frameMs > 1000) {
    throw new Error("microphone unavailable: invalid frame duration")
  }
  const frameSize = Math.max(1, Math.round((targetRate * frameMs) / 1000))

  const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined
  if (!media || typeof media.getUserMedia !== "function") {
    throw new Error("no microphone: microphone access is not available")
  }

  const deviceId =
    typeof options.deviceId === "string" && options.deviceId !== "" ? options.deviceId : undefined

  let stream: MediaStream
  try {
    try {
      stream = await media.getUserMedia({
        audio: deviceId
          ? {
              deviceId: { exact: deviceId },
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: { ideal: 1 },
            }
          : {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
              channelCount: { ideal: 1 },
            },
        video: false,
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ""
      if (!deviceId || (name !== "OverconstrainedError" && name !== "NotFoundError")) {
        throw error
      }
      // The chosen device disappeared or cannot satisfy the exact constraint.
      stream = await media.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: { ideal: 1 },
        },
        video: false,
      })
    }
  } catch (error) {
    throw microphoneError(error)
  }

  const context = audioContext()
  if (!context) {
    stopStream(stream)
    throw new Error("microphone unavailable: audio could not start")
  }

  let node: AudioWorkletNode | null = null
  let source: MediaStreamAudioSourceNode | null = null
  let sink: GainNode | null = null
  let stopped = false
  let level = 0
  let dropped = 0
  let lag = 0
  let wasSuspended = context.state === "suspended"

  const onStateChange = (): void => {
    if (stopped) return
    if (context.state === "suspended") {
      wasSuspended = true
      return
    }
    if (context.state === "running" && wasSuspended) {
      wasSuspended = false
      node?.port.postMessage({ type: "reset" })
    }
  }

  const onVisibility = (): void => {
    if (stopped || typeof document === "undefined") return
    if (document.visibilityState !== "visible") return
    if (context.state === "suspended") {
      wasSuspended = false
      node?.port.postMessage({ type: "reset" })
      void context.resume().catch(() => undefined)
    }
  }

  const teardown = (): void => {
    if (stopped) return
    stopped = true
    level = 0
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility)
    }
    context.removeEventListener("statechange", onStateChange)
    if (node) {
      node.port.onmessage = null
      node.port.close()
      node.disconnect()
    }
    source?.disconnect()
    sink?.disconnect()
    stopStream(stream)
    void context.close().catch(() => undefined)
  }

  try {
    if (!context.audioWorklet) {
      throw new Error("microphone unavailable: AudioWorklet is not supported")
    }
    const url = URL.createObjectURL(new Blob([MIC_WORKLET], { type: "text/javascript" }))
    try {
      await context.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }

    node = new AudioWorkletNode(context, "phonic-mic", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { targetRate, frameSize },
    })
    source = context.createMediaStreamSource(stream)
    sink = context.createGain()
    sink.gain.value = 0

    source.connect(node)
    node.connect(sink)
    sink.connect(context.destination)

    node.port.onmessage = (event: MessageEvent<unknown>): void => {
      if (stopped || !isFrameMessage(event.data)) return
      const age = context.currentTime - event.data.time
      if (age * 1000 > lag) lag = age * 1000
      if (age > MIC_MAX_AGE) {
        dropped += 1
        return
      }
      if (age > MIC_LATE_MS) {
        try {
          options.onLate?.(Math.round(age * 1000))
        } catch {
          // Diagnostics must never break capture.
        }
      }
      const samples = event.data.pcm
      const rms = frameRms(samples)
      level += (rms - level) * LEVEL_SMOOTHING
      try {
        onFrame(encodeFrame(samples))
      } catch {
        // A throwing consumer must not break capture.
      }
    }

    context.addEventListener("statechange", onStateChange)
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }
    void context.resume().catch(() => undefined)
  } catch (error) {
    teardown()
    const message = error instanceof Error && error.message ? error.message : "microphone unavailable"
    throw new Error(message)
  }

  return {
    stop: teardown,
    setMuted(muted: boolean): void {
      if (stopped) return
      node?.port.postMessage({ type: "mute", muted })
      if (muted) level = 0
    },
    level(): number {
      return level < 0 ? 0 : level > 1 ? 1 : level
    },
    dropped(): number {
      return dropped
    },
    lag(): number {
      return Math.round(lag)
    },
  }
}

interface TimedLevel {
  start: number
  end: number
  rms: number
}

/** Sample count of a base64 PCM16 payload, without decoding it. */
function pcm16Count(base64Pcm16: string): number {
  if (base64Pcm16.length === 0) return 0
  const padding = base64Pcm16.endsWith("==") ? 2 : base64Pcm16.endsWith("=") ? 1 : 0
  const bytes = Math.floor((base64Pcm16.length * 3) / 4) - padding
  return Math.max(0, Math.floor(bytes / 2))
}

/**
 * base64 -> little-endian Int16 -> Float32 in [-1, 1], written straight into
 * the buffer that will be played, so a chunk costs one allocation instead of
 * three on the main thread.
 */
function decodeInto(base64Pcm16: string, target: Float32Array): number {
  let bytes: Uint8Array
  try {
    bytes = base64ToBytes(base64Pcm16)
  } catch {
    return 0
  }
  const count = Math.min(target.length, bytes.length >> 1)
  if (count === 0) return 0
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2)
  for (let i = 0; i < count; i += 1) {
    target[i] = view.getInt16(i * 2, true) / 32768
  }
  return count
}

function fadeIn(samples: Float32Array): void {
  const length = Math.min(64, samples.length)
  for (let i = 0; i < length; i += 1) {
    samples[i] *= i / length
  }
}

export function createPlayer(
  sampleRate = DEFAULT_SAMPLE_RATE,
  onGap?: (lateMs: number) => void,
  onState?: (state: string, pausedMs: number) => void,
  /** Which engine's timing to use. Omitted means Phonic, exactly as before. */
  profile: "phonic" | "gemini" = "phonic",
): Player {
  const rate =
    Number.isFinite(sampleRate) && sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE
      ? sampleRate
      : DEFAULT_SAMPLE_RATE
  const startLead = profile === "gemini" ? GEMINI_PLAYER_LEAD : PLAYER_LEAD
  const maxExtra = profile === "gemini" ? GEMINI_PLAYER_MAX_EXTRA : PLAYER_MAX_EXTRA
  const restartCap = profile === "gemini" ? GEMINI_PLAYER_RESTART_CAP : PLAYER_RESTART_CAP

  let context: AudioContext | null = null
  let output: GainNode | null = null
  let nextTime = 0
  let stopped = false
  let resuming = false
  let smoothing = 0
  let skips = 0
  let underruns = 0
  /** Earnt buffer, in seconds, from previous gaps. */
  let extraLead = 0
  let lastGapAt = 0
  /** Milliseconds the output device was not running: the silence nobody hears. */
  let pausedTotal = 0
  let pausedSince = 0
  let pending: string[] = []
  const sources = new Set<AudioBufferSourceNode>()
  const timeline: TimedLevel[] = []

  const dropSources = (at: number): void => {
    if (output) {
      const gain = output.gain
      gain.cancelScheduledValues(at)
      gain.setValueAtTime(1, at)
      gain.linearRampToValueAtTime(0, at + PLAYER_FADE)
      gain.setValueAtTime(1, at + PLAYER_FADE * 3)
    }
    for (const source of sources) {
      try {
        source.stop(at + PLAYER_FADE)
      } catch {
        // Source already ended.
      }
    }
    sources.clear()
    timeline.length = 0
    nextTime = 0
  }

  const schedule = (ctx: AudioContext, dest: GainNode, base64: string): void => {
    const count = pcm16Count(base64)
    if (count === 0) return
    const at = ctx.currentTime
    if (nextTime > at + PLAYER_MAX_LEAD) {
      // The queue is far ahead: jump forward so the reply does not drift.
      skips += 1
      dropSources(at)
    } else if (nextTime > 0 && at - nextTime > PLAYER_LATE_LIMIT) {
      // The main thread stalled long enough that the queue is stale; playing it
      // now would leave the call seconds behind the conversation.
      skips += 1
      dropSources(at)
    }

    const idle = nextTime <= 0
    const late = !idle && nextTime < at
    if (late) {
      underruns += 1
      const lateMs = Math.round((at - nextTime) * 1000)
      // Remember the stall: the next reply starts with enough lead to ride out
      // one this size, so a busy main thread costs latency instead of words.
      extraLead = Math.min(maxExtra, Math.max(extraLead, lateMs / 1000 + PLAYER_GAP_MARGIN))
      lastGapAt = Date.now()
      try {
        onGap?.(lateMs)
      } catch {
        // Diagnostics must never break playback.
      }
    } else if (extraLead > 0 && Date.now() - lastGapAt > PLAYER_FORGIVE_MS) {
      extraLead = Math.max(0, extraLead - PLAYER_FORGIVE_STEP)
      lastGapAt = Date.now()
    }
    // After a gap, wait for enough audio to build up again rather than
    // restarting on a single 20 ms chunk and gapping straight away.
    const restart = Math.min(restartCap, 0.15 + extraLead)
    const when = idle
      ? at + startLead + extraLead
      : late
        ? at + restart
        : nextTime

    const buffer = ctx.createBuffer(1, count, rate)
    const data = buffer.getChannelData(0)
    if (decodeInto(base64, data) === 0) return
    if (idle || late) fadeIn(data)

    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(dest)
    source.onended = (): void => {
      sources.delete(source)
      source.disconnect()
    }
    sources.add(source)
    source.start(when)
    nextTime = when + buffer.duration

    timeline.push({ start: when, end: nextTime, rms: frameRms(data) })
    while (timeline.length > 64) timeline.shift()
  }

  const drainPending = (): void => {
    if (stopped || !context || !output) return
    if (context.state !== "running" || pending.length === 0) return
    const recent = pending.slice(-PLAYER_RESUME_CHUNKS)
    pending = []
    for (const chunk of recent) schedule(context, output, chunk)
  }

  const requestResume = (ctx: AudioContext): void => {
    if (resuming || ctx.state === "running" || ctx.state === "closed") return
    resuming = true
    void ctx
      .resume()
      .then(() => {
        resuming = false
        drainPending()
      })
      .catch(() => {
        resuming = false
      })
  }

  const onStateChange = (): void => {
    if (stopped || !context) return
    const running = context.state === "running"
    if (!running && pausedSince === 0) pausedSince = Date.now()
    if (running && pausedSince > 0) {
      pausedTotal += Date.now() - pausedSince
      pausedSince = 0
    }
    try {
      onState?.(context.state, pausedTotal + (pausedSince > 0 ? Date.now() - pausedSince : 0))
    } catch {
      // Diagnostics must never break playback.
    }
    if (running) {
      resuming = false
      drainPending()
    }
  }

  const onVisibility = (): void => {
    if (stopped || !context || typeof document === "undefined") return
    if (document.visibilityState === "visible" && context.state !== "running") {
      requestResume(context)
    }
  }

  const ensureContext = (): AudioContext | null => {
    if (stopped) return null
    if (context) return context
    if (typeof AudioContext === "undefined") return null
    try {
      try {
        context = new AudioContext({ latencyHint: "interactive", sampleRate: rate })
      } catch {
        context = new AudioContext({ latencyHint: "interactive" })
      }
      output = context.createGain()
      output.gain.value = 1
      output.connect(context.destination)
      context.addEventListener("statechange", onStateChange)
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibility)
      }
      return context
    } catch {
      context = null
      output = null
      return null
    }
  }

  const push = (base64Pcm16: string): void => {
    if (stopped) return
    if (pcm16Count(base64Pcm16) === 0) return
    const ctx = ensureContext()
    if (!ctx || !output) return
    if (ctx.state === "running") {
      schedule(ctx, output, base64Pcm16)
      return
    }
    pending.push(base64Pcm16)
    if (pending.length > PLAYER_PENDING_LIMIT) pending = pending.slice(-PLAYER_PENDING_LIMIT)
    requestResume(ctx)
  }

  const flush = (): void => {
    if (!context || stopped) return
    dropSources(context.currentTime)
    pending = []
    smoothing = 0
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility)
    }
    if (context) {
      context.removeEventListener("statechange", onStateChange)
      for (const source of sources) {
        try {
          source.stop()
        } catch {
          // Source already ended.
        }
        source.disconnect()
      }
      sources.clear()
      output?.disconnect()
      void context.close().catch(() => undefined)
    }
    context = null
    output = null
    nextTime = 0
    pending = []
    timeline.length = 0
    smoothing = 0
    resuming = false
  }

  const level = (): number => {
    if (!context || stopped || context.state !== "running") {
      smoothing = 0
      return 0
    }
    const at = context.currentTime
    while (timeline.length > 0 && timeline[0].end <= at) timeline.shift()
    const current = timeline.length > 0 && timeline[0].start <= at ? timeline[0].rms : 0
    smoothing += (current - smoothing) * LEVEL_SMOOTHING
    return smoothing < 0 ? 0 : smoothing > 1 ? 1 : smoothing
  }

  return {
    push,
    flush,
    stop,
    level,
    skips: () => skips,
    underruns: () => underruns,
    pausedMs: () => pausedTotal + (pausedSince > 0 ? Date.now() - pausedSince : 0),
    state: () => context?.state ?? "closed",
    /**
     * Called when words are arriving but nothing is being heard. A suspended
     * context is the usual cause; resuming it also drains whatever was queued
     * while it was stopped.
     */
    recover(): boolean {
      if (stopped) return false
      const ctx = ensureContext()
      if (!ctx) return false
      if (ctx.state === "running") {
        drainPending()
        return false
      }
      requestResume(ctx)
      return true
    },
  }
}
