#!/usr/bin/env node

/**
 * Isolated visual and task acceptance for the P5-07 visual study prototype.
 *
 * Safety boundary:
 * - serves only the literal file allowlist below from an ephemeral 127.0.0.1 port;
 * - launches a fresh Playwright Chromium process against that fixture only;
 * - blocks every browser request except allowlisted fixture paths and blob/data URLs;
 * - has no API routes and never opens the previously confirmed prototype page.
 */

import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..')
const evidenceDir = path.join(repoRoot, 'docs', 'evidence', 'p5-07', 'visual-method')
const studyHtml = path.join(repoRoot, 'docs', '03-原型', 'p5-07', 'visual-study', 'index.html')
const studyCss = path.join(repoRoot, 'docs', '03-原型', 'p5-07', 'visual-study', 'settings-study.css')
const sharedCss = path.join(repoRoot, 'docs', '03-原型')
const studyJs = path.join(repoRoot, 'docs', '03-原型', 'p5-07', 'p5-07.js')
const reviewHtml = path.join(evidenceDir, 'review.html')

const routes = new Map([
  ['/p5-07/visual-study/index.html', studyHtml],
  ['/p5-07/visual-study/settings-study.css', studyCss],
  ['/p5-07/p5-07.css', path.join(repoRoot, 'docs', '03-原型', 'p5-07', 'p5-07.css')],
  ['/p5-07/p5-07.js', studyJs],
  ['/prototype.css', path.join(sharedCss, 'prototype.css')],
  ['/workspace.css', path.join(sharedCss, 'workspace.css')],
  ['/visual.css', path.join(sharedCss, 'visual.css')],
  ['/visual-settings.css', path.join(sharedCss, 'visual-settings.css')],
  // The study-only review tool and exactly its two screenshot inputs.
  ['/visual-method/review.html', reviewHtml],
  ['/visual-method/review.css', path.join(evidenceDir, 'review.css')],
  ['/visual-method/review.js', path.join(evidenceDir, 'review.js')],
  ['/visual-method/A-desktop-color.png', path.join(evidenceDir, 'A-desktop-color.png')],
  ['/visual-method/B-desktop-color.png', path.join(evidenceDir, 'B-desktop-color.png')],
])

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'],
])

const npmRoot = process.env.VISUAL_QA_NPM_ROOT
  ? path.resolve(process.env.VISUAL_QA_NPM_ROOT)
  : path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules')
const globalRequire = createRequire(path.join(npmRoot, 'p5-07-visual-study-runner.cjs'))
const { chromium } = globalRequire('playwright')
const AxeBuilder = globalRequire('@axe-core/playwright').default

const chromeCandidates = [
  process.env.PLAYWRIGHT_CHROME_EXECUTABLE,
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean)
const chromePath = chromeCandidates.find(candidate => fsSync.existsSync(candidate))
if (!chromePath) throw new Error(`Chrome executable not found. Checked: ${chromeCandidates.join(', ')}`)

const report = {
  title: 'P5-07 visual study acceptance',
  createdAt: new Date().toISOString(),
  fixture: {
    binding: '127.0.0.1, ephemeral port',
    apiRoutes: 0,
    workspaceData: 'synthetic in-memory state from docs/03-原型/p5-07/p5-07.js',
    allowlistedPaths: [...routes.keys()],
    blockedRequests: [],
  },
  browser: { engine: 'Playwright Chromium', executable: chromePath, viewportRuns: [] },
  screenshots: [],
  measurements: [],
  tasks: [],
  accessibility: [],
  fiveSecondReview: {
    status: 'pending',
    humanRecall: 'not collected by automation',
    note: 'Automated checks only measure initial visibility and timer behavior. The local review page is used for the human recall trial.',
  },
  failures: [],
}

function mimeFor(filePath) {
  return mimeTypes.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream'
}

function check(condition, name, details = {}) {
  const item = { name, passed: Boolean(condition), ...details }
  report.tasks.push(item)
  if (!condition) {
    const error = new Error(`${name} failed`)
    error.check = item
    throw error
  }
  return item
}

async function runCase(name, operation) {
  const start = Date.now()
  try {
    await operation()
    report.failures.push({ case: name, passed: true, durationMs: Date.now() - start })
  } catch (error) {
    report.failures.push({
      case: name,
      passed: false,
      durationMs: Date.now() - start,
      error: error instanceof Error ? error.message : String(error),
      check: error?.check,
    })
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function startFixture() {
  const server = http.createServer(async (request, response) => {
    const parsed = new URL(request.url || '/', 'http://127.0.0.1')
    const mappedFile = routes.get(parsed.pathname)
    if (!mappedFile || (request.method !== 'GET' && request.method !== 'HEAD')) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      response.end('Fixture route not allowlisted')
      return
    }

    const absoluteFile = path.resolve(mappedFile)
    const rootPrefix = `${repoRoot}${path.sep}`
    if (absoluteFile !== repoRoot && !absoluteFile.startsWith(rootPrefix)) {
      response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      response.end('Fixture path outside repository')
      return
    }

    try {
      const contents = await fs.readFile(absoluteFile)
      response.writeHead(200, {
        'content-type': mimeFor(absoluteFile),
        'content-length': contents.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self' blob: data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",
      })
      response.end(request.method === 'HEAD' ? undefined : contents)
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      response.end('Allowlisted fixture file not found')
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const origin = `http://127.0.0.1:${address.port}`
  return { server, origin }
}

function installNetworkBoundary(context, origin) {
  context.route('**/*', async route => {
    const requestUrl = new URL(route.request().url())
    if (requestUrl.protocol === 'blob:' || requestUrl.protocol === 'data:') {
      await route.continue()
      return
    }
    if (requestUrl.origin === origin && routes.has(requestUrl.pathname)) {
      await route.continue()
      return
    }
    report.fixture.blockedRequests.push({ url: requestUrl.href, resourceType: route.request().resourceType() })
    await route.abort('blockedbyclient')
  })
}

async function openStudy(browser, origin, viewport, query = '') {
  const context = await browser.newContext({ viewport, acceptDownloads: true, deviceScaleFactor: 1 })
  installNetworkBoundary(context, origin)
  const page = await context.newPage()
  const url = `${origin}/p5-07/visual-study/index.html${query}`
  await page.goto(url, { waitUntil: 'networkidle', timeout: 15000 })
  await page.locator('#workspace-picker').waitFor({ state: 'visible', timeout: 8000 })
  await page.evaluate(() => window.scrollTo(0, 0))
  return { context, page, url }
}

async function saveScreenshot(page, filename, variant = 'color') {
  const screenshotPath = path.join(evidenceDir, filename)
  if (variant !== 'color') {
    const effect = variant === 'grayscale' ? 'gray' : 'blur'
    await page.evaluate(value => { document.documentElement.dataset.visualEffect = value }, effect)
  }
  await page.screenshot({ path: screenshotPath, fullPage: false, animations: 'disabled' })
  if (variant !== 'color') await page.evaluate(() => { delete document.documentElement.dataset.visualEffect })
  report.screenshots.push({ file: path.relative(repoRoot, screenshotPath).replaceAll(path.sep, '/'), variant })
}

async function measurePage(page, layout, viewportLabel) {
  const measurement = await page.evaluate(({ layout, viewportLabel }) => {
    const css = selector => {
      const node = document.querySelector(selector)
      if (!node) return null
      const rect = node.getBoundingClientRect()
      const style = getComputedStyle(node)
      return {
        text: (node.innerText || node.textContent || '').trim().replace(/\s+/gu, ' ').slice(0, 500),
        visible: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden',
        box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right, bottom: rect.bottom },
        font: { family: style.fontFamily, size: style.fontSize, weight: style.fontWeight, lineHeight: style.lineHeight },
        color: style.color,
        background: style.backgroundColor,
      }
    }
    const root = document.documentElement
    const body = document.body
    return {
      layout,
      viewportLabel,
      viewport: { width: innerWidth, height: innerHeight },
      scroll: {
        documentWidth: root.scrollWidth,
        documentClientWidth: root.clientWidth,
        bodyWidth: body.scrollWidth,
        bodyClientWidth: body.clientWidth,
        documentHeight: root.scrollHeight,
      },
      elements: Object.fromEntries([
        '#workspace-picker', '#page-title', '#upcoming-disclosure', '#upcoming-summary',
        '#upcoming-items', '#retention-default', '#export-actions', '#timezone-select', '#danger-section',
      ].map(selector => [selector, css(selector)])),
      dataLayout: body.dataset.layout || null,
      retentionText: css('#retention-default')?.text || '',
      upcomingText: css('#upcoming-summary')?.text || '',
      upcomingItemIds: [...document.querySelectorAll('#upcoming-items [data-item-id]')].map(node => node.dataset.itemId),
      timezone: document.querySelector('#timezone-select')?.value || null,
    }
  }, { layout, viewportLabel })
  report.measurements.push(measurement)
  return measurement
}

async function setDemoToolsOpen(page) {
  const details = page.locator('#demo-tools')
  if (!(await details.evaluate(node => node.open))) await details.locator('summary').click()
}

async function chooseRole(page, userName) {
  await setDemoToolsOpen(page)
  await page.locator(`#role-options [data-action="select-role"][data-value="${userName}"]`).click()
}

async function submitDialog(page, formSelector) {
  await page.locator(`${formSelector} button[type="submit"]`).click()
}

async function generateExport(page, password = process.env.P5_07_DEMO_PASSWORD || 'p507-demo') {
  await page.locator('#export-actions [data-action="start-export"]').click()
  await page.locator('#confirmation-password').waitFor({ state: 'visible' })
  await page.locator('#confirmation-password').fill(password)
  await submitDialog(page, '#export-confirmation')
  await page.locator('#dialog [data-action="download-export"]').waitFor({ state: 'visible', timeout: 6000 })
}

async function runAxe(page, stateName) {
  const axeResults = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'])
    .analyze()
  const item = {
    state: stateName,
    tags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'],
    violations: axeResults.violations.map(violation => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      helpUrl: violation.helpUrl,
      nodes: violation.nodes.map(node => ({ target: node.target, summary: node.failureSummary })),
    })),
    passes: axeResults.passes.length,
    incomplete: axeResults.incomplete.map(result => ({
      id: result.id,
      impact: result.impact,
      help: result.help,
      nodes: result.nodes.map(node => ({ target: node.target, summary: node.failureSummary })),
    })),
  }
  report.accessibility.push(item)
  console.log(`AXE ${stateName}: ${item.violations.length} violation rule(s), ${item.passes} passed rules`)
  return item
}

async function runVisualPass(browser, origin) {
  const desktop = { width: 1365, height: 900 }
  const b = await openStudy(browser, origin, desktop)
  try {
    const bMeasure = await measurePage(b.page, 'B: attention priority (default)', 'desktop-1365x900')
    check(bMeasure.dataLayout !== 'rows', 'B layout is the default priority layout', { actual: bMeasure.dataLayout })
    check(bMeasure.elements['#upcoming-summary']?.visible, 'B upcoming summary is visible', { box: bMeasure.elements['#upcoming-summary']?.box })
    check(bMeasure.elements['#upcoming-summary']?.box.bottom <= desktop.height, 'B upcoming summary is within first viewport', { bottom: bMeasure.elements['#upcoming-summary']?.box.bottom, viewportHeight: desktop.height })
    check(bMeasure.elements['#upcoming-summary']?.box.y < bMeasure.elements['#retention-default']?.box.y, 'B upcoming summary precedes retention default', {
      upcomingY: bMeasure.elements['#upcoming-summary']?.box.y,
      retentionY: bMeasure.elements['#retention-default']?.box.y,
    })
    const sectionOrder = await b.page.evaluate(() => {
      const timezoneSection = document.querySelector('#timezone-form')?.closest('.study-section')
      const dangerSection = document.querySelector('#danger-section')
      return {
        timezoneSectionId: timezoneSection?.id || null,
        dangerSectionId: dangerSection?.id || null,
        dangerFollowsTimezone: Boolean(timezoneSection && dangerSection && (timezoneSection.compareDocumentPosition(dangerSection) & Node.DOCUMENT_POSITION_FOLLOWING)),
      }
    })
    check(sectionOrder.dangerFollowsTimezone, 'Danger section follows timezone settings in document order', sectionOrder)
    check(bMeasure.scroll.documentWidth <= bMeasure.scroll.documentClientWidth, 'B desktop has no horizontal overflow', { scroll: bMeasure.scroll })
    check(bMeasure.upcomingItemIds.length === 2, 'B default release workspace shows two expiring items', { itemIds: bMeasure.upcomingItemIds })
    check(bMeasure.retentionText.includes('90 天'), 'B shows the 90-day default retention', { retentionText: bMeasure.retentionText })
    await saveScreenshot(b.page, 'B-desktop-color.png')
    await saveScreenshot(b.page, 'B-desktop-grayscale.png', 'grayscale')
    await saveScreenshot(b.page, 'B-desktop-blur.png', 'blur')

    const fiveSecondStartedAt = Date.now()
    await b.page.waitForTimeout(5000)
    const firstLook = await b.page.evaluate(() => ({
      visibleTitle: document.querySelector('#page-title')?.innerText?.trim() || '',
      visibleWorkspace: document.querySelector('#workspace-data-name')?.innerText?.trim() || '',
      visibleUpcoming: document.querySelector('#upcoming-summary')?.innerText?.trim() || '',
      visibleRetention: document.querySelector('#retention-default')?.innerText?.trim() || '',
      visibleExport: Boolean(document.querySelector('#export-actions button')?.getClientRects().length),
      dangerInViewport: (() => {
        const rect = document.querySelector('#danger-section')?.getBoundingClientRect()
        return Boolean(rect && rect.top < innerHeight && rect.bottom > 0)
      })(),
    }))
    await saveScreenshot(b.page, 'B-desktop-first-5s.png')
    report.fiveSecondReview.automatedFirstView = {
      elapsedMs: Date.now() - fiveSecondStartedAt,
      screenshot: 'docs/evidence/p5-07/visual-method/B-desktop-first-5s.png',
      observed: firstLook,
      status: 'visibility-proxy-only',
    }

    const axeDefault = await runAxe(b.page, 'B desktop, default administrator view')
    check(true, 'WCAG A/AA axe report recorded (violations are reported separately)', {
      violations: axeDefault.violations.length,
      ruleIds: axeDefault.violations.map(item => item.id),
    })
  } finally {
    await b.context.close()
  }

  const a = await openStudy(browser, origin, desktop, '?layout=rows')
  try {
    const aMeasure = await measurePage(a.page, 'A: ordinary settings rows', 'desktop-1365x900')
    const defaultB = report.measurements.find(item => item.layout === 'B: attention priority (default)')
    check(aMeasure.dataLayout === 'rows', 'A layout query selects ordinary settings rows', { actual: aMeasure.dataLayout })
    check(aMeasure.retentionText === defaultB?.retentionText, 'A and B contain the same retention default information', {
      a: aMeasure.retentionText,
      b: defaultB?.retentionText,
    })
    const aSize = Number.parseFloat(aMeasure.elements['#upcoming-summary']?.font.size || '0')
    const bSize = Number.parseFloat(defaultB?.elements['#upcoming-summary']?.font.size || '0')
    const aWeight = Number.parseInt(aMeasure.elements['#upcoming-summary']?.font.weight || '0', 10)
    const bWeight = Number.parseInt(defaultB?.elements['#upcoming-summary']?.font.weight || '0', 10)
    check(aSize < bSize && aWeight <= bWeight, 'A presents the same near-expiry summary with lower typographic emphasis', {
      a: { fontSize: aMeasure.elements['#upcoming-summary']?.font.size, fontWeight: aMeasure.elements['#upcoming-summary']?.font.weight },
      b: { fontSize: defaultB?.elements['#upcoming-summary']?.font.size, fontWeight: defaultB?.elements['#upcoming-summary']?.font.weight },
    })
    check(aMeasure.upcomingItemIds.join('|') === defaultB?.upcomingItemIds.join('|'), 'A and B show the same synthetic expiring items', {
      a: aMeasure.upcomingItemIds,
      b: defaultB?.upcomingItemIds,
    })
    check(aMeasure.scroll.documentWidth <= aMeasure.scroll.documentClientWidth, 'A desktop has no horizontal overflow', { scroll: aMeasure.scroll })
    await saveScreenshot(a.page, 'A-desktop-color.png')
    await saveScreenshot(a.page, 'A-desktop-grayscale.png', 'grayscale')
    await saveScreenshot(a.page, 'A-desktop-blur.png', 'blur')
  } finally {
    await a.context.close()
  }

  const mobile = await openStudy(browser, origin, { width: 390, height: 844 })
  try {
    const mobileMeasure = await measurePage(mobile.page, 'B: attention priority (default)', 'mobile-390x844')
    check(mobileMeasure.dataLayout !== 'rows', 'B mobile uses the priority layout', { actual: mobileMeasure.dataLayout })
    check(mobileMeasure.elements['#upcoming-summary']?.box.bottom <= 844, 'B mobile keeps the upcoming summary in the first viewport', {
      bottom: mobileMeasure.elements['#upcoming-summary']?.box.bottom,
    })
    check(mobileMeasure.scroll.documentWidth <= mobileMeasure.scroll.documentClientWidth, 'B mobile has no horizontal overflow', { scroll: mobileMeasure.scroll })
    await saveScreenshot(mobile.page, 'B-mobile-390x844-color.png')
    const targets = await mobile.page.evaluate(() => [...document.querySelectorAll('button, select, summary, a[href]')]
      .filter(node => {
        const rect = node.getBoundingClientRect()
        const style = getComputedStyle(node)
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden'
      })
      .map(node => {
        const rect = node.getBoundingClientRect()
        return { label: (node.innerText || node.getAttribute('aria-label') || '').trim().replace(/\s+/gu, ' ').slice(0, 80), width: rect.width, height: rect.height }
      }))
    report.browser.viewportRuns.push({ viewport: mobileMeasure.viewport, touchTargets: targets })
    const axeMobile = await runAxe(mobile.page, 'B mobile, default administrator view')
    check(true, 'WCAG A/AA mobile axe report recorded', { violations: axeMobile.violations.length })
  } finally {
    await mobile.context.close()
  }
}

async function runWorkspaceAndTimezoneTasks(browser, origin) {
  const stateRun = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = stateRun
    const releaseItems = await page.locator('#upcoming-items [data-item-id]').evaluateAll(nodes => nodes.map(node => node.dataset.itemId))
    check(releaseItems.length === 2 && releaseItems.includes('release-01') && releaseItems.includes('release-02'), 'Multiple-expiry state contains the two administrator-readable release items', { itemIds: releaseItems })

    await page.locator('#workspace-picker').selectOption('personal')
    const personalIds = await page.locator('#upcoming-items [data-item-id]').evaluateAll(nodes => nodes.map(node => node.dataset.itemId))
    const personalSummary = await page.locator('#upcoming-summary').innerText()
    check(personalIds.length === 0 && personalSummary.includes('暂无'), 'Zero-expiry task state is clear in the personal workspace', { itemIds: personalIds, summary: personalSummary })
    check((await page.locator('#workspace-data-name').innerText()).includes('个人工作区'), 'Workspace switch updates visible context', { workspace: await page.locator('#workspace-data-name').innerText() })

    await page.locator('#workspace-picker').selectOption('release')
    await page.locator('#timezone-select').selectOption('Asia/Tokyo')
    check(await page.locator('#timezone-edit-actions').isVisible(), 'Timezone edit controls appear only after a change')
    await setDemoToolsOpen(page)
    await page.locator('#simulate-zone-error').check()
    await page.locator('#timezone-save').click()
    await page.locator('#timezone-status').filter({ hasText: '保存失败，草稿已保留' }).waitFor({ state: 'visible', timeout: 5000 })
    const retainedValue = await page.locator('#timezone-select').inputValue()
    check(retainedValue === 'Asia/Tokyo', 'Timezone draft remains selected after the simulated one-shot save error', { value: retainedValue })
    check(await page.locator('#timezone-edit-actions').isVisible(), 'Timezone actions remain available after save error')
    check(!(await page.locator('#simulate-zone-error').isChecked()), 'Timezone failure simulation is one-shot')
    await page.locator('#timezone-save').click()
    await page.getByText('工作区时区已保存。', { exact: true }).waitFor({ state: 'visible', timeout: 5000 })
    check(!(await page.locator('#timezone-edit-actions').isVisible()), 'Timezone draft clears after successful retry')

    await page.locator('#timezone-select').selectOption('America/Los_Angeles')
    await page.locator('#timezone-cancel').click()
    check((await page.locator('#timezone-select').inputValue()) === 'Asia/Tokyo', 'Timezone cancel restores the saved value')
    check(!(await page.locator('#timezone-edit-actions').isVisible()), 'Timezone cancel hides dirty-only actions')
  } finally {
    await stateRun.context.close()
  }
}

async function runExportTasks(browser, origin) {
  const pass = process.env.P5_07_DEMO_PASSWORD || 'p507-demo'
  const wrongPassword = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = wrongPassword
    await page.locator('#export-actions [data-action="start-export"]').click()
    await page.locator('#confirmation-password').fill('incorrect-study-password')
    await submitDialog(page, '#export-confirmation')
    const feedback = await page.locator('#dialog-feedback').innerText()
    check(feedback.includes('口令不正确'), 'Wrong export password is rejected with inline feedback', { feedback })
    check(!(await page.locator('#dialog [data-action="download-export"]').count()), 'Wrong password does not create a downloadable export')
  } finally {
    await wrongPassword.context.close()
  }

  const exportRun = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = exportRun
    await generateExport(page, pass)
    const downloadButton = page.locator('#dialog [data-action="download-export"]')
    const downloadPromise = page.waitForEvent('download', { timeout: 8000 })
    await downloadButton.click()
    const download = await downloadPromise
    check(download.url().startsWith('blob:'), 'Export download uses an in-page blob URL', { urlScheme: new URL(download.url()).protocol })
    const downloadedPath = await download.path()
    if (!downloadedPath) throw new Error('Playwright returned no local download path')
    const payload = JSON.parse(await fs.readFile(downloadedPath, 'utf8'))
    const ids = Array.isArray(payload.records) ? payload.records.map(record => record.id) : []
    check(payload.workspace?.id === 'release', 'Admin export is bound to the selected release workspace', { workspaceId: payload.workspace?.id })
    check(ids.includes('release-01') && ids.includes('release-02') && ids.includes('release-04'), 'Admin JSON includes the administrator-owned and shared readable records', { recordIds: ids })
    check(!ids.includes('release-03'), 'Admin JSON excludes Zhou Lan private release-03', { recordIds: ids })
    check(ids.length === 3, 'Admin JSON contains exactly the readable records in the fixture', { recordIds: ids })
    report.tasks.push({ name: 'Downloaded synthetic JSON parsed in memory', passed: true, recordIds: ids, filePersisted: false })

    await page.locator('#dialog details summary').click()
    await page.locator('#dialog [data-action="preview-expired"]').click()
    const expiredState = await page.locator('#export-status').innerText()
    check(expiredState.includes('过期'), 'Expired download state is visible after the demo expiry action', { status: expiredState })
  } finally {
    await exportRun.context.close()
  }

  const permissionInvalidation = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = permissionInvalidation
    await generateExport(page, pass)
    await page.locator('#dialog details summary').click()
    await page.locator('#dialog [data-action="preview-permission-change"]').click()
    const status = await page.locator('#export-status').innerText()
    check(status.includes('权限') || status.includes('工作区'), 'Permission or workspace changes invalidate an existing export', { status })
  } finally {
    await permissionInvalidation.context.close()
  }

  const member = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = member
    await chooseRole(page, '周岚')
    const memberItems = await page.locator('#upcoming-items [data-item-id]').evaluateAll(nodes => nodes.map(node => node.dataset.itemId))
    check(memberItems.includes('release-03') && !memberItems.includes('release-02'), 'Member view contains the member private item and excludes Lin Ning private release-02', { itemIds: memberItems })
    check(!(await page.locator('#export-actions [data-action="start-export"]').count()), 'Member role has no export action')
    check(!(await page.locator('#purge-actions [data-action="start-purge"]').count()), 'Member role has no purge action')
    check((await page.locator('#management-access').innerText()).includes('有数据管理权限'), 'Member read-only status explains management access', { status: await page.locator('#management-access').innerText() })
    check(await page.locator('#timezone-select').isDisabled(), 'Member cannot edit workspace timezone')
    const axeMember = await runAxe(page, 'B desktop, member read-only view')
    check(true, 'WCAG A/AA member axe report recorded', { violations: axeMember.violations.length })
  } finally {
    await member.context.close()
  }
}

async function runPurgeTasks(browser, origin) {
  const password = process.env.P5_07_DEMO_PASSWORD || 'p507-demo'
  const wrongName = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = wrongName
    await page.locator('#purge-actions [data-action="start-purge"]').click()
    await page.locator('#confirm-workspace-name').fill('Wrong workspace name')
    await page.locator('#confirmation-password').fill(password)
    await submitDialog(page, '#purge-confirmation')
    const feedback = await page.locator('#dialog-feedback').innerText()
    check(feedback.includes('名称不匹配'), 'Wrong full workspace name is rejected', { feedback })
    check((await page.locator('#upcoming-items [data-item-id]').count()) === 2, 'Wrong name does not clear workspace records')
    await page.locator('#dialog [data-action="close-dialog"]').last().click()
    check(!(await page.locator('#dialog').evaluate(node => node.open)), 'Cancel closes the purge confirmation dialog')
    check((await page.locator('#upcoming-items [data-item-id]').count()) === 2, 'Cancel leaves workspace data intact')
  } finally {
    await wrongName.context.close()
  }

  const success = await openStudy(browser, origin, { width: 1365, height: 900 })
  try {
    const { page } = success
    const workspaceName = await page.locator('#workspace-picker option:checked').innerText()
    await page.locator('#purge-actions [data-action="start-purge"]').click()
    await page.locator('#confirm-workspace-name').fill(workspaceName)
    await page.locator('#confirmation-password').fill(password)
    await submitDialog(page, '#purge-confirmation')
    await page.locator('#dialog-title').filter({ hasText: '清除完成' }).waitFor({ state: 'visible', timeout: 7000 })
    const resultText = await page.locator('#dialog').innerText()
    check(resultText.includes('清除完成') && resultText.includes('AUD-P507-'), 'Successful purge reports completion and audit ID', { resultText })
    check(resultText.includes('保留 2 名成员和 2 项连接设置'), 'Successful purge reports retained workspace members and connections', { resultText })
    await page.locator('#dialog [data-action="close-dialog"]').last().click()
    check((await page.locator('#purge-status').innerText()).includes('已清除'), 'Purge result remains visible in the page after closing dialog')
    check((await page.locator('#workspace-picker option').count()) === 2, 'Purge retains both workspace entries')
    check((await page.locator('#upcoming-items [data-item-id]').count()) === 0, 'Purged release workspace has no remaining near-expiry records')

    await page.locator('#workspace-picker').selectOption('personal')
    await chooseRole(page, '周岚')
    const otherWorkspaceIds = await page.locator('#upcoming-items [data-item-id]').evaluateAll(nodes => nodes.map(node => node.dataset.itemId))
    check(otherWorkspaceIds.includes('personal-02'), 'Other workspace data remains after release purge and is readable to its owner', { itemIds: otherWorkspaceIds })
    check((await page.locator('#workspace-data-name').innerText()).includes('个人工作区'), 'Other workspace remains selectable after purge')
  } finally {
    await success.context.close()
  }
}

async function runFiveSecondReview(browser, origin) {
  if (!fsSync.existsSync(reviewHtml)) {
    report.fiveSecondReview.status = 'review-page-not-present'
    report.fiveSecondReview.expectedFile = path.relative(repoRoot, reviewHtml).replaceAll(path.sep, '/')
    return
  }
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, acceptDownloads: false })
  installNetworkBoundary(context, origin)
  const page = await context.newPage()
  try {
    await page.goto(`${origin}/visual-method/review.html?mode=first-look`, { waitUntil: 'networkidle', timeout: 12000 })
    check(!(await page.locator('#trial-image').isVisible()), 'Five-second review starts with comparison images hidden')
    check(!(await page.locator('#trial-questions').isVisible()), 'Five-second review starts with recall questions hidden')
    const started = Date.now()
    await page.locator('#start-trial').click()
    await page.locator('#trial-image').waitFor({ state: 'visible', timeout: 1500 })
    await page.locator('#trial-questions').waitFor({ state: 'visible', timeout: 6500 })
    const elapsedMs = Date.now() - started
    check(elapsedMs >= 4500 && elapsedMs <= 6500, 'Five-second review reveals recall questions at about five seconds', { elapsedMs })
    report.fiveSecondReview = {
      status: 'ui-and-timer-verified-human-recall-pending',
      elapsedMs,
      humanRecall: 'not collected by automation',
      screenshots: ['docs/evidence/p5-07/visual-method/A-desktop-color.png', 'docs/evidence/p5-07/visual-method/B-desktop-color.png'],
    }
  } finally {
    await context.close()
  }
}

async function writeReport() {
  const reportPath = path.join(evidenceDir, 'visual-study-results.json')
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`Report: ${path.relative(repoRoot, reportPath)}`)
  console.log(`Screenshots: ${report.screenshots.length}`)
  console.log(`Task checks: ${report.tasks.filter(item => item.passed).length} passed, ${report.tasks.filter(item => !item.passed).length} failed`)
  console.log(`AXE reports: ${report.accessibility.map(item => `${item.state}=${item.violations.length}`).join(', ') || 'none'}`)
}

async function main() {
  await fs.mkdir(evidenceDir, { recursive: true })
  const required = [studyHtml, studyCss, studyJs, reviewHtml, ...[...routes.entries()]
    .filter(([route]) => ['/prototype.css', '/workspace.css', '/visual.css', '/visual-settings.css', '/p5-07/p5-07.css'].includes(route))
    .map(([, file]) => file), path.join(evidenceDir, 'review.css'), path.join(evidenceDir, 'review.js')]
  const missing = required.filter(file => !fsSync.existsSync(file))
  if (missing.length) throw new Error(`Study fixture files are not ready: ${missing.map(file => path.relative(repoRoot, file)).join(', ')}`)

  const { server, origin } = await startFixture()
  let browser
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: chromePath,
      args: ['--no-first-run', '--no-default-browser-check'],
    })
    await runCase('visual hierarchy, layout comparison, screenshots and responsive overflow', () => runVisualPass(browser, origin))
    await runCase('workspace states and timezone error/retry/cancel', () => runWorkspaceAndTimezoneTasks(browser, origin))
    await runCase('admin export scope, wrong password, stale exports and member read-only', () => runExportTasks(browser, origin))
    await runCase('purge wrong name, cancel, completion and workspace isolation', () => runPurgeTasks(browser, origin))
    await runCase('five-second review tool visibility and timer', () => runFiveSecondReview(browser, origin))
  } finally {
    if (browser) await browser.close()
    await new Promise(resolve => server.close(resolve))
    await writeReport()
  }

  if (report.failures.some(item => !item.passed) || report.fixture.blockedRequests.length) {
    if (report.fixture.blockedRequests.length) console.error(`Blocked ${report.fixture.blockedRequests.length} non-allowlisted browser request(s); see the JSON report.`)
    process.exitCode = 1
  }
}

main().catch(async error => {
  report.failures.push({ case: 'runner setup', passed: false, error: error instanceof Error ? error.message : String(error) })
  console.error(error)
  try {
    await fs.mkdir(evidenceDir, { recursive: true })
    await writeReport()
  } catch (writeError) {
    console.error(writeError)
  }
  process.exitCode = 1
})

