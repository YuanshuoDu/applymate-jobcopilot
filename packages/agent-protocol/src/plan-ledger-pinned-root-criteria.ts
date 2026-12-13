/** Validates the optional Worker-owned Root criteria without reading getters. */
export function validTaskGraphPinnedRootCriteria(value: unknown, encoder: { encode(text: string): Uint8Array }): boolean {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false
  const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > 5
    || Reflect.ownKeys(value).length !== length + 1) return false
  const seen = new Set<string>()
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    const criterion: unknown = descriptor?.value
    if (descriptor?.enumerable !== true || !Object.hasOwn(descriptor, 'value') || typeof criterion !== 'string'
      || criterion.length === 0 || criterion.trim() !== criterion || seen.has(criterion)
      || encoder.encode(criterion).byteLength > (index === 0 ? 2_000 : 512)) return false
    seen.add(criterion)
  }
  return true
}
