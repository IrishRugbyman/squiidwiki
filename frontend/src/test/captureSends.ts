import { onTestFinished, vi } from 'vitest'

/**
 * Records the `FormData` each XMLHttpRequest is sent with, and lets it go on to msw.
 *
 * Reading a multipart body back out of msw does not work in this environment:
 * jsdom's `File` loses its name (and its bytes) on the way through undici, so a
 * handler sees `blob`. The `FormData` the code under test built is the thing worth
 * asserting on anyway, and here its files still carry their real names.
 *
 * msw swaps the global `XMLHttpRequest` for its own class whose `send` is not on the
 * prototype, so spying on `XMLHttpRequest.prototype.send` sees nothing. Wrapping the
 * constructor does: each instance is a proxy that notes the body and forwards.
 * The real constructor is put back when the test ends.
 */
export function captureSends(): FormData[] {
  const bodies: FormData[] = []
  const Real = globalThis.XMLHttpRequest

  function Capturing(this: unknown) {
    const xhr = new Real()
    return new Proxy(xhr, {
      get(target, key) {
        if (key === 'send') {
          return (body?: Document | XMLHttpRequestBodyInit | null) => {
            if (body instanceof FormData) bodies.push(body)
            return target.send(body)
          }
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
      set(target, key, value) {
        return Reflect.set(target, key, value)
      },
    })
  }

  // The property is read-only on the global, so it is redefined, not assigned.
  vi.stubGlobal('XMLHttpRequest', Capturing)
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  return bodies
}
