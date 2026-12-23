/** Presentation only. Stored names remain keys for bindings and workspace identity. */
export function displayFactorName(name: string): string {
  return name.replace(/\s*:\s*/g, ' › ')
}

/** Whether two factor names look the same once displayed: "Model:Temperature"
 * and "Model › Temperature" are one name to the user, so they must not both
 * be declared. */
export function sameFactorName(a: string, b: string): boolean {
  return displayFactorName(a.trim()) === displayFactorName(b.trim())
}
