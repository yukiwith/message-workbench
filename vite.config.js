import { readFile } from 'node:fs/promises'
import { defineConfig } from 'vite'

const prototypeFiles = [
  'index.html', 'prototype.css', 'channels.css', 'setup.css', 'board.css',
  'workspace.css', 'visual.css', 'visual-work.css', 'visual-settings.css',
  'model.js', 'channels.js', 'setup.js', 'app.js',
]

export default defineConfig({
  plugins: [{
    name: 'workbench-offline-prototype',
    apply: 'build',
    async generateBundle() {
      const assets = await Promise.all(prototypeFiles.map(async file => ({
        type: 'asset',
        fileName: `prototype/${file}`,
        source: await readFile(new URL(`./docs/03-原型/${file}`, import.meta.url), 'utf8'),
      })))
      for (const asset of assets) this.emitFile(asset)
    },
  }],
})
