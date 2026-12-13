const { chromium } = require('playwright-core')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

const [phase, output] = process.argv.slice(2)
const endpoint = 'http://127.0.0.1:9347'
const restartName = /Restart (Now|in)|立即(?:重新启动|重启)|重新启动|重启/
const failureTitle = /Update Failed|更新失败/

async function connect() {
  const cutoff = Date.now() + 60_000
  while (Date.now() < cutoff) {
    try {
      return await chromium.connectOverCDP(endpoint, { timeout: 2_500 })
    } catch {
      await delay(1_000)
    }
  }
  throw new Error('The released TeamClu WebView did not expose a loopback debugging session')
}

async function windowWithVersion(browser, version) {
  const cutoff = Date.now() + 60_000
  while (Date.now() < cutoff) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        const versionButton = page.locator('button').filter({ hasText: version })
        if (await versionButton.first().isVisible().catch(() => false)) return { page, versionButton }
      }
    }
    await delay(1_000)
  }
  const pages = browser.contexts().flatMap((context) => context.pages())
  if (pages.length) await pages[0].screenshot({ path: path.join(output, 'unrecognized-window.png'), timeout: 5_000 })
  throw new Error(`The app did not show version ${version}`)
}

async function run() {
  const browser = await connect()
  if (phase === 'after') {
    const { page, versionButton } = await windowWithVersion(browser, 'v0.4.1-beta.140')
    console.log(`Read back new version in the relaunched app: ${await versionButton.first().innerText()}`)
    await page.screenshot({ path: path.join(output, 'after-restart.png') })
    return
  }

  const { page, versionButton } = await windowWithVersion(browser, 'v0.4.1-beta.139')
  if (phase === 'restart') {
    const dialog = page.getByRole('dialog')
    const restart = dialog.getByRole('button', { name: restartName })
    await restart.waitFor({ timeout: 15_000 })
    await restart.click({ timeout: 10_000, noWaitAfter: true })
    console.log('Clicked Restart Now in the official beta.139 updater')
    return
  }
  if (phase !== 'check') throw new Error('Unrecognized test phase')

  console.log(`Read starting version in the app: ${await versionButton.first().innerText()}`)
  await page.screenshot({ path: path.join(output, 'before-upgrade.png') })
  const dialog = page.getByRole('dialog')
  if (!(await dialog.isVisible()) && await versionButton.first().isEnabled()) {
    await versionButton.first().click({ timeout: 8_000 }).catch(async (error) => {
      if (!(await dialog.isVisible()) && await versionButton.first().isEnabled()) throw error
    })
  }
  await dialog.getByRole('button', { name: restartName }).or(
    dialog.getByRole('heading', { name: failureTitle }),
  ).first().waitFor({ timeout: 240_000 })
  await page.screenshot({ path: path.join(output, 'updater-result.png') })
  if (await dialog.getByRole('heading', { name: failureTitle }).isVisible()) {
    throw new Error(`Released updater failed: ${await dialog.innerText()}`)
  }
  if (!(await dialog.getByText('v0.4.1-beta.140', { exact: true }).isVisible())) {
    throw new Error('The released updater did not stage beta.140')
  }
  if (!(await dialog.getByRole('button', { name: restartName }).isVisible())) {
    throw new Error('Update did not reach the restart-to-install screen')
  }
  console.log('Official beta.139 detected beta.140 and reached the restart-to-install screen')
}

run().then(() => process.exit(0)).catch((error) => {
  console.error(error.message)
  process.exit(1)
})
