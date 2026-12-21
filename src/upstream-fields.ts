/**
 * The fields of the body of the provider.
 *
 * The body of the provider comes in many shapes, and every reader of it asks the same
 * questions about it: is this value an object, and what does this field hold.
 */

/** Whether a value is an object with fields, and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Read a field of a value that may not be an object. */
export function readField(value: unknown, field: string): unknown {
  if (!isRecord(value)) return undefined
  return value[field]
}

/** The body of an answer, or undefined when it is not JSON. */
export function parseBody(text: string): unknown {
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
