<script setup lang="ts">
import type { Live2DMotionControlPose } from '@proj-airi/stage-ui-live2d'

import workletUrl from '@proj-airi/stage-ui/workers/vad/process.worklet?worker&url'

import { errorMessageFrom } from '@moeru/std'
import { defaultLive2DMotionControlDynamics, Live2DScene, neutralLive2DMotionControlPose, useLive2DMotionControl, useLive2dParams } from '@proj-airi/stage-ui-live2d'
import { EMOTION_EmotionMotionName_value } from '@proj-airi/stage-ui/constants/emotions'
import { useVAD } from '@proj-airi/stage-ui/stores/ai/models/vad'
import { useOnboardingStore } from '@proj-airi/stage-ui/stores/onboarding'
import { useSettings } from '@proj-airi/stage-ui/stores/settings'
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'

type Emotion = keyof typeof EMOTION_EmotionMotionName_value

type StageMessage
  = | { type: 'hello', settleMs: number }
    | { type: 'bye' }
    | { type: 'play', id: string, durationMs: number }
    | { type: 'stop', id: string }
    | { type: 'act', name: string, emotion: Emotion, pose: Partial<Live2DMotionControlPose> }
    | { type: 'caption', text: string }
    | { type: 'reset' }

interface Clip {
  stopped: boolean
  source?: AudioBufferSourceNode
}

const POSE_OWNER = 'priestess:stage'
const MOUTH_GAIN = 6
const MIC_SAMPLE_RATE = 16000
const END_OF_SPEECH_MS = 800

const route = useRoute()
const runtime = computed(() => String(route.query.runtime ?? 'http://127.0.0.1:8770').replace(/\/+$/, ''))

const { stageModelRenderer, stageModelSelected, stageModelSelectedUrl, themeColorsHue, themeColorsHueDynamic } = storeToRefs(useSettings())
const { showingSetup } = storeToRefs(useOnboardingStore())
const { availableMotions, currentMotion } = storeToRefs(useLive2dParams())
const motionControl = useLive2DMotionControl()

const link = ref<'connecting' | 'connected' | 'lost' | 'replaced'>('connecting')
const started = ref(false)
const caption = ref('')
const heard = ref('')
const act = ref('neutral')
const draft = ref('')
const problem = ref('')
const mic = ref<'off' | 'starting' | 'listening' | 'hearing' | 'thinking'>('off')
const mouthOpenSize = ref(0)
const nowSpeaking = ref(false)
const sceneState = ref<'pending' | 'loading' | 'mounted'>('pending')

const clips = new Map<string, Clip>()
const samples = new Float32Array(1024)
let events: EventSource | undefined
let audio: AudioContext | undefined
let analyser: AnalyserNode | undefined
let microphone: MediaStream | undefined
let sounding = 0
let settleMs = 1500
let settleTimer: ReturnType<typeof setTimeout> | undefined
let frameId = 0

watch(showingSetup, (showing) => {
  if (showing)
    showingSetup.value = false
}, { immediate: true })

async function send(path: string, body: unknown, type = 'application/json') {
  const response = await fetch(`${runtime.value}${path}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body: type === 'application/json' ? JSON.stringify(body) : body as BodyInit,
  })
  const data = await response.json().catch(() => ({})) as Record<string, unknown>
  if (!response.ok)
    throw new Error(String(data.error ?? response.status))
  return data
}

function report(id: string, outcome: 'ended' | 'failed', detail?: string) {
  send('/stage/played', { id, outcome, detail }).catch(() => {})
}

function neutral() {
  act.value = 'neutral'
  motionControl.release(POSE_OWNER)
}

function settleLater() {
  clearTimeout(settleTimer)
  settleTimer = setTimeout(() => {
    if (sounding > 0)
      return
    neutral()
    caption.value = ''
  }, settleMs)
}

function show(message: Extract<StageMessage, { type: 'act' }>) {
  clearTimeout(settleTimer)
  act.value = message.name
  if (stageModelRenderer.value !== 'live2d')
    return
  if (Object.keys(message.pose).length)
    motionControl.setPose(POSE_OWNER, { ...neutralLive2DMotionControlPose, ...message.pose }, defaultLive2DMotionControlDynamics)
  else
    motionControl.release(POSE_OWNER)
  const group = EMOTION_EmotionMotionName_value[message.emotion]
  if (group && availableMotions.value.some(motion => motion.motionName === group))
    currentMotion.value = { group }
}

async function play(id: string) {
  const context = audio
  if (!context || !analyser || context.state !== 'running')
    return report(id, 'failed', 'the stage page has not been started')
  const clip: Clip = { stopped: false }
  clips.set(id, clip)
  clearTimeout(settleTimer)
  try {
    const response = await fetch(`${runtime.value}/stage/audio/${encodeURIComponent(id)}`)
    if (!response.ok)
      throw new Error(`audio ${response.status}`)
    const buffer = await context.decodeAudioData(await response.arrayBuffer())
    if (clip.stopped)
      return
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(analyser)
    clip.source = source
    sounding++
    source.onended = () => {
      sounding--
      clips.delete(id)
      if (!clip.stopped)
        report(id, 'ended')
      settleLater()
    }
    source.start()
  }
  catch (error) {
    clips.delete(id)
    if (!clip.stopped)
      report(id, 'failed', errorMessageFrom(error) ?? String(error))
  }
}

function stop(id: string) {
  const clip = clips.get(id)
  if (!clip)
    return
  clip.stopped = true
  try {
    clip.source?.stop()
  }
  catch {}
  if (!clip.source)
    clips.delete(id)
}

function reset() {
  for (const id of [...clips.keys()])
    stop(id)
  clearTimeout(settleTimer)
  caption.value = ''
  neutral()
}

function handle(message: StageMessage) {
  switch (message.type) {
    case 'hello':
      settleMs = message.settleMs
      break
    case 'bye':
      events?.close()
      link.value = 'replaced'
      reset()
      break
    case 'play':
      void play(message.id)
      break
    case 'stop':
      stop(message.id)
      break
    case 'act':
      show(message)
      break
    case 'caption':
      caption.value = message.text
      break
    case 'reset':
      reset()
      break
  }
}

function connect() {
  events?.close()
  link.value = 'connecting'
  events = new EventSource(`${runtime.value}/stage/stream`)
  events.onopen = () => {
    link.value = 'connected'
  }
  events.onerror = () => {
    if (link.value !== 'replaced')
      link.value = 'lost'
    reset()
  }
  events.onmessage = event => handle(JSON.parse(event.data) as StageMessage)
}

function moveMouth() {
  if (analyser && sounding > 0) {
    analyser.getFloatTimeDomainData(samples)
    let power = 0
    for (const sample of samples)
      power += sample * sample
    const level = Math.min(1, Math.sqrt(power / samples.length) * MOUTH_GAIN)
    mouthOpenSize.value += (level - mouthOpenSize.value) * 0.5
    nowSpeaking.value = true
  }
  else {
    mouthOpenSize.value = 0
    nowSpeaking.value = false
  }
  frameId = requestAnimationFrame(moveMouth)
}

function toWav(buffer: Float32Array) {
  const wav = new DataView(new ArrayBuffer(44 + buffer.length * 2))
  const write = (at: number, text: string) => [...text].forEach((char, i) => wav.setUint8(at + i, char.charCodeAt(0)))
  write(0, 'RIFF')
  wav.setUint32(4, 36 + buffer.length * 2, true)
  write(8, 'WAVEfmt ')
  wav.setUint32(16, 16, true)
  wav.setUint16(20, 1, true)
  wav.setUint16(22, 1, true)
  wav.setUint32(24, MIC_SAMPLE_RATE, true)
  wav.setUint32(28, MIC_SAMPLE_RATE * 2, true)
  wav.setUint16(32, 2, true)
  wav.setUint16(34, 16, true)
  write(36, 'data')
  wav.setUint32(40, buffer.length * 2, true)
  buffer.forEach((sample, i) => wav.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 0x7FFF, true))
  return wav.buffer
}

const vad = useVAD(workletUrl, {
  minSilenceDurationMs: END_OF_SPEECH_MS,
  onSpeechStart: () => {
    mic.value = 'hearing'
    send('/stage/mic', { kind: 'speech_started' }).catch(() => {})
  },
  onSpeechCancel: () => {
    mic.value = 'listening'
    send('/stage/mic', { kind: 'speech_aborted' }).catch(() => {})
  },
  onSpeechReady: async ({ buffer }) => {
    mic.value = 'thinking'
    try {
      const result = await send('/stage/utterance', toWav(buffer), 'audio/wav')
      heard.value = String(result.text ?? '')
      problem.value = ''
    }
    catch (error) {
      problem.value = `没听清：${errorMessageFrom(error) ?? error}`
    }
    finally {
      if (mic.value === 'thinking')
        mic.value = 'listening'
    }
  },
})

async function start() {
  if (!audio) {
    audio = new AudioContext()
    analyser = audio.createAnalyser()
    analyser.fftSize = samples.length * 2
    analyser.connect(audio.destination)
  }
  await audio.resume()
  started.value = audio.state === 'running'
}

async function toggleMic() {
  if (mic.value !== 'off') {
    vad.dispose()
    microphone?.getTracks().forEach(track => track.stop())
    microphone = undefined
    mic.value = 'off'
    return
  }
  mic.value = 'starting'
  try {
    await start()
    await vad.init()
    if (vad.inferenceError.value)
      throw new Error(vad.inferenceError.value)
    microphone = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    await vad.start(microphone)
    mic.value = 'listening'
    problem.value = ''
  }
  catch (error) {
    microphone?.getTracks().forEach(track => track.stop())
    microphone = undefined
    mic.value = 'off'
    problem.value = `麦克风没开成：${errorMessageFrom(error) ?? error}`
  }
}

async function say() {
  const text = draft.value.trim()
  if (!text)
    return
  draft.value = ''
  heard.value = text
  await start()
  send('/stage/text', { text }).catch((error) => {
    problem.value = `没送到：${errorMessageFrom(error) ?? error}`
  })
}

const linkText = computed(() => ({
  connecting: '正在连接运行时…',
  connected: '已连接',
  lost: '连不上运行时，正在重试',
  replaced: '另一个舞台页面接管了，这一页已停用',
})[link.value])

const micText = computed(() => ({
  off: '开麦',
  starting: '正在开麦…',
  listening: '在听（点一下关麦）',
  hearing: '听到你在说话…',
  thinking: '正在识别…',
})[mic.value])

onMounted(() => {
  connect()
  frameId = requestAnimationFrame(moveMouth)
})

onUnmounted(() => {
  cancelAnimationFrame(frameId)
  clearTimeout(settleTimer)
  events?.close()
  reset()
  vad.dispose()
  microphone?.getTracks().forEach(track => track.stop())
  void audio?.close()
})
</script>

<template>
  <div
    data-testid="priestess-stage"
    :data-link="link"
    :data-scene="sceneState"
    :data-act="act"
    :data-speaking="nowSpeaking"
    :data-mouth="mouthOpenSize.toFixed(3)"
    class="relative h-100dvh w-100vw overflow-hidden from-slate-100 to-slate-300 bg-gradient-to-b dark:from-slate-800 dark:to-slate-950"
  >
    <Live2DScene
      v-if="stageModelRenderer === 'live2d'"
      v-model:state="sceneState"
      class="h-full w-full"
      :model-src="stageModelSelectedUrl"
      :model-id="stageModelSelected"
      :mouth-open-size="mouthOpenSize"
      :now-speaking="nowSpeaking"
      :theme-colors-hue="themeColorsHue"
      :theme-colors-hue-dynamic="themeColorsHueDynamic"
      @error="problem = `形象没加载出来：${$event.message}`"
    />
    <div v-else class="h-full flex items-center justify-center p-8 text-center text-slate-600 dark:text-slate-300">
      这一页目前只接了 Live2D 形象。请在 AIRI 的设置里选一个 Live2D 模型（当前是 {{ stageModelRenderer }}）。
    </div>

    <div class="pointer-events-none absolute inset-x-0 bottom-28 flex flex-col items-center gap-2 px-6">
      <div v-if="heard" data-testid="priestess-heard" class="max-w-3xl rounded-xl bg-white/70 px-4 py-1.5 text-sm text-slate-600 backdrop-blur dark:bg-black/50 dark:text-slate-300">
        你：{{ heard }}
      </div>
      <div v-if="caption" data-testid="priestess-caption" class="max-w-3xl rounded-xl bg-white/85 px-5 py-2.5 text-lg text-slate-900 shadow backdrop-blur dark:bg-black/65 dark:text-slate-50">
        {{ caption }}
      </div>
    </div>

    <div class="absolute inset-x-0 bottom-0 flex flex-col items-center gap-2 p-4">
      <div v-if="problem" data-testid="priestess-problem" class="rounded-lg bg-red-500/90 px-3 py-1 text-sm text-white">
        {{ problem }}
      </div>
      <div class="max-w-3xl w-full flex items-center gap-2 rounded-2xl bg-white/80 p-2 shadow backdrop-blur dark:bg-black/60">
        <span
          class="ml-1 h-2.5 w-2.5 shrink-0 rounded-full"
          :class="link === 'connected' ? 'bg-emerald-500' : link === 'connecting' ? 'bg-amber-400' : 'bg-red-500'"
          :title="linkText"
        />
        <button
          v-if="!started"
          data-testid="priestess-start"
          class="shrink-0 rounded-xl bg-sky-600 px-3 py-1.5 text-sm text-white"
          @click="start"
        >
          点这里开始（开声音）
        </button>
        <button
          data-testid="priestess-mic"
          class="shrink-0 rounded-xl px-3 py-1.5 text-sm"
          :class="mic === 'off' ? 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-100' : 'bg-emerald-600 text-white'"
          :disabled="mic === 'starting'"
          @click="toggleMic"
        >
          {{ micText }}
        </button>
        <input
          v-model="draft"
          data-testid="priestess-input"
          class="min-w-0 flex-1 rounded-xl bg-white px-3 py-1.5 text-sm text-slate-900 outline-none dark:bg-slate-800 dark:text-slate-50"
          placeholder="也可以打字，回车发送"
          @keydown.enter="say"
        >
        <span class="shrink-0 pr-1 text-xs text-slate-500 dark:text-slate-400">{{ linkText }}</span>
      </div>
    </div>
  </div>
</template>

<route lang="yaml">
name: PriestessStagePage
meta:
  layout: stage
</route>
