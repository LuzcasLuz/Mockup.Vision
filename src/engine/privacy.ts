/** Shared by legacy imports, project export and local session recovery. */
function privateField(key: string) {
  return /prompt|^(?:api[-_]?key|access[-_]?token|authorization)$/i.test(key);
}

export function projectField(key: string, value: unknown) {
  return privateField(key) ? undefined : value;
}

export function readProjectJson(text: string) {
  try {
    return JSON.parse(text, projectField);
  } catch {
    // JSON parser diagnostics can contain fragments of the original document.
    throw new Error('Invalid project data.');
  }
}

/** Preserve shared references, binary layers and geometry without serializing them to JSON. */
export function cleanSession<T>(value: T): T {
  const seen = new WeakMap<object, unknown>();
  function copy(item: unknown): unknown {
    if (!item || typeof item !== 'object' || item instanceof Blob ||
        item instanceof ArrayBuffer || ArrayBuffer.isView(item)) return item;
    if (seen.has(item)) return seen.get(item);
    if (Array.isArray(item)) {
      const result: unknown[] = [];
      seen.set(item, result);
      for (const entry of item) result.push(copy(entry));
      return result;
    }
    const result: Record<string, unknown> = {};
    seen.set(item, result);
    for (const [key, entry] of Object.entries(item)) {
      if (!privateField(key) && key !== '__proto__') result[key] = copy(entry);
    }
    return result;
  }
  return copy(value) as T;
}
