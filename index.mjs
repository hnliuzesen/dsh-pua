import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'

export const name = 'android-phone'
export const inject = ['tools', 'attachments', 'llm']

const exec = promisify(execFile)
const pngHeader = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const textLimit = 12_000
const formatText = (text) => ({ type: 'text', text })

function boundedText(buffer) {
  const text = buffer.toString('utf8')
  if (text.length <= textLimit) return text
  const half = textLimit / 2
  return `${text.slice(0, half)}\n[Output shortened]\n${text.slice(-half)}`
}

async function runAdb(adb, args, signal) {
  try {
    const result = await exec(adb, args, {
      encoding: 'buffer',
      signal,
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })
    return { exitCode: 0, ...result }
  } catch (error) {
    if (signal?.aborted) throw error
    if (error.code === 'ENOENT') {
      throw new Error(`ADB executable ${JSON.stringify(adb)} was not found. Install Android SDK Platform-Tools, add adb to the Harness process PATH, or set adb in the android-phone plugin configuration to its absolute path.`, { cause: error })
    }
    if (typeof error.code === 'number') {
      return { exitCode: error.code, stdout: error.stdout, stderr: error.stderr }
    }
    throw new Error(`ADB command could not complete: ${error.message}`, { cause: error })
  }
}

async function findDevice(adb, configuredSerial, signal) {
  const result = await runAdb(adb, ['devices', '-l'], signal)
  if (result.exitCode !== 0) throw new Error(`ADB device lookup failed: ${boundedText(result.stderr)}`)

  const devices = result.stdout.toString('utf8').split(/\r?\n/).flatMap((line) => {
    const match = /^(\S+)\s+(device|unauthorized|offline|no permissions|recovery|sideload|bootloader)(?:\s|$)/.exec(line)
    return match ? [{ serial: match[1], state: match[2] }] : []
  })
  const ready = devices.filter(({ state }) => state === 'device')
  if (configuredSerial) {
    const device = devices.find(({ serial }) => serial === configuredSerial)
    if (device?.state === 'device') return device.serial
    throw new Error(`Android device ${configuredSerial}: ${device?.state ?? 'not connected'}. Check USB and debugging authorization.`)
  }
  if (ready.length === 1) return ready[0].serial
  if (ready.length > 1) throw new Error('Multiple Android devices are connected. Set serial in the plugin configuration.')
  const states = devices.map(({ serial, state }) => `${serial}: ${state}`).join(', ')
  throw new Error(`No authorized Android device. ${states || 'Check USB and debugging authorization.'}`)
}

function capturePng(stdout) {
  // Some multi-display Samsung devices prepend a warning to the PNG.
  const start = stdout.subarray(0, 1024).indexOf(pngHeader)
  if (start < 0 || stdout.length < start + 24) throw new Error('ADB did not return a PNG screenshot.')
  const data = stdout.subarray(start)
  return { data, width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

function modelRoute(agent) {
  const config = agent?.session.requestHeader()?.config
  return {
    provider: config?.provider ?? agent?.options.provider,
    model: config?.model ?? agent?.options.model,
  }
}

export function apply(ctx, { adb = 'adb', serial } = {}) {
  let latestScreenshot
  let screenOperations = Promise.resolve()

  void runAdb(adb, ['version']).then(result => {
    if (result.exitCode !== 0) {
      ctx.logger.warn(`ADB version check failed (exit code ${result.exitCode}): ${boundedText(result.stderr)}`)
    }
  }).catch(error => ctx.logger.warn(error.message))

  function runScreenOperation(signal, operation) {
    const result = screenOperations.then(() => {
      signal?.throwIfAborted()
      return operation()
    })
    screenOperations = result.catch(() => {})
    return result
  }

  ctx.tools.register({
    name: 'phone_adb',
    description: 'Run an Android device command through ADB on the connected phone. Pass parameters as an argv array. '
      + 'Use shell or exec-out followed by an Android command, for example ["shell","input","keyevent","KEYCODE_BACK"]. '
      + 'For clicks based on a screenshot, use phone_tap. This tool uses Android device coordinates.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['args'],
      properties: {
        args: {
          type: 'array',
          minItems: 2,
          items: { type: 'string' },
          description: 'ADB argv starting with shell or exec-out. Omit adb and the device selector.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        required: ['serial', 'exitCode', 'stdout', 'stderr'],
        properties: {
          serial: { type: 'string' },
          exitCode: { type: 'integer' },
          stdout: { type: 'string' },
          stderr: { type: 'string' },
        },
      },
      render(_args, value) { return [formatText(JSON.stringify(value))] },
    },
    async execute({ args }, { signal }) {
      if (!Array.isArray(args) || args.length < 2 || !['shell', 'exec-out'].includes(args[0])
        || args.some((arg) => typeof arg !== 'string' || arg.includes('\0')) || !args[1].trim()) {
        throw new Error('Provide ADB argv starting with shell or exec-out followed by an Android command.')
      }
      const selected = await findDevice(adb, serial, signal)
      const result = await runAdb(adb, ['-s', selected, ...args], signal)
      return {
        serial: selected,
        exitCode: result.exitCode,
        stdout: boundedText(result.stdout),
        stderr: boundedText(result.stderr),
      }
    },
  })

  ctx.tools.register({
    name: 'phone_screenshot',
    description: 'Capture the current Android screen. Use the screenshot ID and preview pixel coordinates with phone_tap. Include any black margins in the coordinate space.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        required: ['serial', 'width', 'height', 'image'],
        properties: {
          serial: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          image: { type: 'object' },
          screenshotId: { type: 'string' },
          previewWidth: { type: 'integer' },
          previewHeight: { type: 'integer' },
        },
      },
      render(_args, value) {
        const screen = `Phone ${value.serial}, full screen ${value.width} × ${value.height} pixels.`
        const tap = value.screenshotId === undefined ? ''
          : ` Use phone_tap with screenshotId ${value.screenshotId} and coordinates in the ${value.previewWidth} × ${value.previewHeight} pixel preview below. The plugin converts them to device pixels.`
        return [formatText(screen + tap), { type: 'image', attachment: value.image }]
      },
    },
    execute(_args, { agent, signal }) {
      return runScreenOperation(signal, async () => {
        latestScreenshot = undefined
        const { provider, model } = modelRoute(agent)
        const selected = await findDevice(adb, serial, signal)
        const result = await runAdb(adb, ['-s', selected, 'exec-out', 'screencap', '-p'], signal)
        if (result.exitCode !== 0) throw new Error(`ADB screenshot failed: ${boundedText(result.stderr)}`)
        const { data, width, height } = capturePng(result.stdout)
        const image = await ctx.attachments.saveImage({ data, mediaType: 'image/png', name: 'android-screen.png' })
        signal?.throwIfAborted()
        const capture = { serial: selected, width, height, image }
        if (!agent || !provider || !model) return capture

        // The encoded preview can be smaller than the route's target when it must fit a byte budget.
        const target = ctx.llm.imageRequestTarget(provider, model, image)
        const preview = await ctx.attachments.readImageRequest(image, target, signal)
        signal?.throwIfAborted()
        const screenshotId = randomUUID()
        const previewSize = { previewWidth: preview.width, previewHeight: preview.height }
        latestScreenshot = { agentId: agent.id, provider, model, screenshotId, serial: selected, width, height, ...previewSize }
        return { ...capture, screenshotId, ...previewSize }
      })
    },
  })

  ctx.tools.register({
    name: 'phone_tap',
    description: 'Tap a point in the latest phone_screenshot preview. Pass its screenshotId and the preview pixel coordinates directly. Take a fresh screenshot before each tap.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['screenshotId', 'x', 'y'],
      properties: {
        screenshotId: { type: 'string', description: 'ID returned by the latest phone_screenshot.' },
        x: { type: 'integer', minimum: 0, description: 'Horizontal pixel in the screenshot preview.' },
        y: { type: 'integer', minimum: 0, description: 'Vertical pixel in the screenshot preview.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        required: ['serial', 'deviceX', 'deviceY'],
        properties: {
          serial: { type: 'string' },
          deviceX: { type: 'integer' },
          deviceY: { type: 'integer' },
        },
      },
      render(_args, value) { return [formatText(JSON.stringify(value))] },
    },
    execute({ screenshotId, x, y }, { agent, signal }) {
      return runScreenOperation(signal, async () => {
        const frame = latestScreenshot
        const { provider, model } = modelRoute(agent)
        if (!frame || frame.screenshotId !== screenshotId || frame.agentId !== agent?.id
          || frame.provider !== provider || frame.model !== model) {
          throw new Error('Take a fresh phone_screenshot in this session before calling phone_tap.')
        }
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0
          || x >= frame.previewWidth || y >= frame.previewHeight) {
          throw new Error(`Tap coordinates must be inside the ${frame.previewWidth} × ${frame.previewHeight} pixel preview.`)
        }

        const deviceX = Math.min(frame.width - 1, Math.round(x * frame.width / frame.previewWidth))
        const deviceY = Math.min(frame.height - 1, Math.round(y * frame.height / frame.previewHeight))
        latestScreenshot = undefined
        const result = await runAdb(adb, ['-s', frame.serial, 'shell', 'input', 'tap', String(deviceX), String(deviceY)], signal)
        if (result.exitCode !== 0) {
          throw new Error(`ADB tap failed: ${boundedText(result.stderr.length ? result.stderr : result.stdout)}`)
        }
        return { serial: frame.serial, deviceX, deviceY }
      })
    },
  })
}
