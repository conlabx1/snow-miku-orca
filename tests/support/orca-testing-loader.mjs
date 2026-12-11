import { registerHooks } from 'node:module'
import { extname } from 'node:path'

const testing = new URL('./orca-testing-shim.mjs', import.meta.url).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'orca/testing') return nextResolve(testing, context)
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ERR_MODULE_NOT_FOUND' ||
          !/^\.\.?\//.test(specifier) || extname(specifier)) throw error
      return nextResolve(specifier + '.ts', context)
    }
  }
})
