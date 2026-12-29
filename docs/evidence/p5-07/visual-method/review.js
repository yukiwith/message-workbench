const get = id => document.getElementById(id)
const images = { a: get('image-a'), b: get('image-b') }
const presets = document.body.hasAttribute('data-case-images') ? { a: 'A-desktop-color.png', b: 'B-desktop-color.png' } : {}
const uploadedUrls = new Map()
const comparison = get('comparison')
const compareMode = get('compare-mode')
const trialMode = get('trial-mode')
const trialImage = get('trial-image')
const trialFrame = get('trial-frame')
const trialQuestions = get('trial-questions')
const trialStatus = get('trial-status')
const start = get('start-trial')
const variant = get('trial-variant')
let trialTimer
let trialRun = 0

for (const [key, image] of Object.entries(images)) {
  const empty = get(`empty-${key}`)
  image.addEventListener('load', () => { image.hidden = false; empty.hidden = true })
  image.addEventListener('error', () => { image.hidden = true; empty.hidden = false })
  if (presets[key]) image.src = presets[key]
  get(`upload-${key}`).addEventListener('change', event => {
    const file = event.target.files[0]
    if (!file) return
    const prior = uploadedUrls.get(key)
    if (prior) URL.revokeObjectURL(prior)
    const url = URL.createObjectURL(file)
    uploadedUrls.set(key, url)
    image.src = url
  })
}

function hideTrialImage() {
  trialRun += 1
  clearTimeout(trialTimer)
  trialTimer = undefined
  trialFrame.hidden = true
  trialImage.hidden = true
  start.disabled = false
  variant.disabled = false
}

function setMode(firstLook) {
  hideTrialImage()
  compareMode.hidden = firstLook
  trialMode.hidden = !firstLook
  trialQuestions.hidden = true
  trialStatus.textContent = ''
  if (firstLook) start.focus()
}

get('picture-filter').addEventListener('change', event => { comparison.dataset.filter = event.target.value })
get('open-trial').addEventListener('click', () => setMode(true))
get('back-to-compare').addEventListener('click', () => {
  setMode(false)
  get('open-trial').focus()
})
start.addEventListener('click', async () => {
  const image = images[variant.value]
  if (!image.complete || image.naturalWidth === 0) {
    trialStatus.textContent = '这版还没有截图。请回到对照上传图片。'
    return
  }
  trialQuestions.hidden = true
  get('trial-notes').value = ''
  start.disabled = true
  variant.disabled = true
  const source = image.src
  const run = ++trialRun
  trialImage.src = source
  try {
    await trialImage.decode()
  } catch {
    if (run !== trialRun) return
    hideTrialImage()
    trialStatus.textContent = '图片读取失败。请换一张截图。'
    return
  }
  if (run !== trialRun) return
  if (document.hidden) {
    hideTrialImage()
    trialStatus.textContent = '试读已暂停，请重新开始。'
    return
  }
  trialFrame.hidden = false
  trialImage.hidden = false
  trialStatus.textContent = '截图正在显示。'
  trialTimer = setTimeout(() => {
    hideTrialImage()
    trialStatus.textContent = '截图已收起。'
    trialQuestions.hidden = false
    trialQuestions.focus()
  }, 5000)
})
document.addEventListener('visibilitychange', () => {
  if (!document.hidden || !trialTimer) return
  hideTrialImage()
  trialStatus.textContent = '试读已暂停，请重新开始。'
})
if (new URLSearchParams(location.search).get('mode') === 'first-look') setMode(true)
