type NetworkHints = { saveData?: boolean; effectiveType?: string }

export function networkHints(): NetworkHints | undefined {
  return (globalThis.navigator as Navigator & { connection?: NetworkHints })?.connection
}
