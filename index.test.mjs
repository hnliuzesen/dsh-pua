import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from './index.mjs'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'android-phone-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const adb = join(dir, 'adb')
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000a5000000438', 'hex')
  await writeFile(join(dir, 'screen.png'), png)
  await writeFile(adb, `#!/bin/sh
dir=$(dirname "$0")
case "$1,$2,$3,$4" in
  version,*,*,*) printf 'Android Debug Bridge version 1.0.41\n' ;;
  devices,*,*,*) printf 'fixture device\n' ;;
  -s,fixture,exec-out,screencap) cat "$dir/screen.png" ;;
  -s,fixture,shell,input) printf '%s %s %s\n' "$5" "$6" "$7" >> "$dir/inputs" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })

  const tools = new Map()
  const image = { width: 2640, height: 1080 }
  const target = { width: 2000, height: 819 }
  const agent = {
    id: 'session-1',
    options: { provider: 'default-provider', model: 'default-model' },
    session: { requestHeader: () => ({ config: { provider: 'bohr', model: 'flash' } }) },
  }
  apply({
    logger: { warn(message) { assert.fail(message) } },
    tools: { register(tool) { tools.set(tool.name, tool) } },
    attachments: {
      async saveImage({ data }) {
        assert.deepEqual(data, png)
        return image
      },
      async readImageRequest(ref, requestTarget) {
        assert.equal(ref, image)
        assert.equal(requestTarget, target)
        return { width: 2000, height: 818 }
      },
    },
    llm: {
      imageRequestTarget(provider, model, ref) {
        assert.equal(provider, 'bohr')
        assert.equal(model, 'flash')
        assert.equal(ref, image)
        return target
      },
    },
  }, { adb })

  return {
    agent,
    screenshot: () => tools.get('phone_screenshot').execute({}, { agent }),
    render: value => tools.get('phone_screenshot').output.render({}, value),
    tap: (args, caller = agent) => tools.get('phone_tap').execute(args, { agent: caller }),
    rawTap: () => tools.get('phone_adb').execute({ args: ['shell', 'input', 'tap', '1008', '462'] }, { agent }),
    inputs: () => readFile(join(dir, 'inputs'), 'utf8'),
  }
}

test('maps the delivered preview pixels to ADB device pixels', async t => {
  const { screenshot, render, tap, inputs, rawTap } = await setup(t)
  const frame = await screenshot()
  assert.equal(frame.previewWidth, 2000)
  assert.equal(frame.previewHeight, 818)
  const [text, image] = render(frame)
  assert.ok(text.text.includes(frame.screenshotId))
  assert.match(text.text, /2000 × 818/)
  assert.equal(image.attachment, frame.image)

  const result = await tap({ screenshotId: frame.screenshotId, x: 1010, y: 480 })
  assert.deepEqual(result, { serial: 'fixture', deviceX: 1333, deviceY: 634 })
  assert.equal((await rawTap()).exitCode, 0)
  assert.equal(await inputs(), 'tap 1333 634\ntap 1008 462\n')
})

test('rejects stale, foreign, out-of-bounds and duplicate screenshot taps', async t => {
  const { agent, screenshot, tap, inputs } = await setup(t)
  const stale = await screenshot()
  const current = await screenshot()
  const args = { screenshotId: current.screenshotId, x: 1999, y: 817 }
  await assert.rejects(tap({ ...args, screenshotId: stale.screenshotId }), /fresh phone_screenshot/)
  await assert.rejects(tap(args, { ...agent, id: 'session-2' }), /fresh phone_screenshot/)
  await assert.rejects(tap({ ...args, x: 2000 }), /inside the .* pixel preview/)

  const firstTap = tap(args)
  const duplicate = tap(args)
  await assert.rejects(duplicate, /fresh phone_screenshot/)
  await firstTap
  assert.equal(await inputs(), 'tap 2639 1079\n')
})

test('warns at startup and explains how to install a missing ADB executable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'android-phone-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tools = new Map()
  const { promise: warning, resolve } = Promise.withResolvers()
  apply({
    logger: { warn: resolve },
    tools: { register(tool) { tools.set(tool.name, tool) } },
  }, { adb: join(dir, 'missing-adb') })

  const guidance = /Install Android SDK Platform-Tools.*PATH.*absolute path/
  assert.match(await warning, guidance)
  await assert.rejects(tools.get('phone_screenshot').execute({}, {}), guidance)
  await assert.rejects(tools.get('phone_adb').execute({ args: ['shell', 'id'] }, {}), guidance)
})
