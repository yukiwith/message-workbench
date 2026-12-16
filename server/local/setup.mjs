import { StringDecoder } from 'node:string_decoder'
import { createInterface } from 'node:readline'
import { hashPassword, isValidPassword } from '../access/password.mjs'

export { hashPassword }

export class SetupInputError extends Error {}

function setupCancelledError() {
  return new SetupInputError('标准输入已结束，当前设置操作已取消。请重新运行命令后重试。')
}

function abortError() {
  const error = new Error('口令输入已中断')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

function validatePassword(value) {
  if (!isValidPassword(value)) {
    throw new SetupInputError('口令须为 1 至 128 个字符。')
  }
  return value
}

function nextLine(iterator, signal) {
  if (!signal) return iterator.next()
  if (signal.aborted) return Promise.reject(abortError())

  return new Promise((resolve, reject) => {
    let settled = false

    const removeAbortListener = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      removeAbortListener()
      reject(abortError())
    }

    signal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(
      result => {
        if (settled) return
        settled = true
        removeAbortListener()
        resolve(result)
      },
      error => {
        if (settled) return
        settled = true
        removeAbortListener()
        reject(error)
      },
    )
  })
}

function createPipedReader(input, output, signal) {
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false })
  const iterator = lines[Symbol.asyncIterator]()

  return {
    async ask(prompt) {
      if (signal?.aborted) throw abortError()
      output.write(prompt)

      let result
      try {
        result = await nextLine(iterator, signal)
      } catch (error) {
        output.write('\n')
        throw error
      }

      output.write('\n')
      if (result.done) throw setupCancelledError()
      return result.value
    },

    close() {
      lines.close()
    },
  }
}

function createTerminalReader(input, output, signal) {
  if (typeof input.setRawMode !== 'function') {
    throw new SetupInputError('当前终端不支持隐藏口令输入。')
  }

  const originalRawMode = Boolean(input.isRaw)
  const wasFlowing = input.readableFlowing === true
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let activePrompt = null
  let ended = false
  let closed = false
  let skipLineFeed = false
  let escapeState = 0

  input.setRawMode(true)
  input.resume()

  function restoreInput() {
    if (closed) return
    closed = true
    input.removeListener('data', onData)
    input.removeListener('end', onEnd)
    input.removeListener('close', onClose)
    input.removeListener('error', onError)
    signal?.removeEventListener('abort', onAbort)

    if (!input.destroyed && Boolean(input.isRaw) !== originalRawMode) input.setRawMode(originalRawMode)
    if (!wasFlowing) input.pause()
  }

  function rejectActive(error) {
    if (!activePrompt) return
    const prompt = activePrompt
    activePrompt = null
    output.write('\r\n')
    prompt.reject(error)
  }

  function acceptActiveLine() {
    const prompt = activePrompt
    activePrompt = null
    output.write('\r\n')
    prompt.resolve(prompt.line)
  }

  function processBuffer() {
    if (!activePrompt || closed) return

    const characters = Array.from(buffer)
    let consumed = 0

    for (const character of characters) {
      consumed += 1

      if (skipLineFeed) {
        skipLineFeed = false
        if (character === '\n') continue
      }

      if (escapeState === 1) {
        escapeState = character === '[' || character === 'O' ? 2 : 0
        continue
      }
      if (escapeState === 2) {
        if (character >= '@' && character <= '~') escapeState = 0
        continue
      }
      if (character === '\u001b') {
        escapeState = 1
        continue
      }
      if (character === '\u0003') {
        buffer = characters.slice(consumed).join('')
        rejectActive(abortError())
        return
      }
      if (character === '\u0004') {
        buffer = characters.slice(consumed).join('')
        rejectActive(setupCancelledError())
        return
      }
      if (character === '\r' || character === '\n') {
        buffer = characters.slice(consumed).join('')
        skipLineFeed = character === '\r'
        acceptActiveLine()
        return
      }
      if (character === '\b' || character === '\u007f') {
        const currentCharacters = Array.from(activePrompt.line)
        if (currentCharacters.length > 0) {
          currentCharacters.pop()
          activePrompt.line = currentCharacters.join('')
          if (!activePrompt.hidden) output.write('\b \b')
        }
        continue
      }
      if (character < ' ') continue

      activePrompt.line += character
      if (!activePrompt.hidden) output.write(character)
    }

    buffer = characters.slice(consumed).join('')
    if (ended && activePrompt) {
      if (activePrompt.line.length > 0) acceptActiveLine()
      else rejectActive(setupCancelledError())
    }
  }

  function onData(chunk) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    processBuffer()
  }

  function onEnd() {
    if (ended) return
    ended = true
    buffer += decoder.end()
    processBuffer()
  }

  function onClose() {
    onEnd()
  }

  function onError(error) {
    rejectActive(error)
  }

  function onAbort() {
    rejectActive(abortError())
  }

  input.on('data', onData)
  input.once('end', onEnd)
  input.once('close', onClose)
  input.once('error', onError)
  signal?.addEventListener('abort', onAbort, { once: true })

  return {
    ask(prompt, { hidden = false } = {}) {
      if (signal?.aborted) return Promise.reject(abortError())
      output.write(prompt)

      return new Promise((resolve, reject) => {
        activePrompt = { line: '', hidden, resolve, reject }
        processBuffer()
      })
    },

    close: restoreInput,
  }
}

export async function promptForPassword({
  input = process.stdin,
  output = process.stdout,
  signal,
  prompt = '本机账号口令…',
  confirmationPrompt = '确认本机账号口令…',
} = {}) {
  if (signal?.aborted) throw abortError()

  const reader = input.isTTY
    ? createTerminalReader(input, output, signal)
    : createPipedReader(input, output, signal)

  try {
    const password = validatePassword(await reader.ask(prompt, { hidden: true }))
    const confirmation = await reader.ask(confirmationPrompt, { hidden: true })
    if (password !== confirmation) throw new SetupInputError('两次输入的口令不一致。')
    return password
  } finally {
    reader.close()
  }
}
