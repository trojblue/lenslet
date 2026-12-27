export const BUILTIN_SORTS = {
  added: 'Date added',
  name: 'Filename',
  row: 'Table order',
  rating: 'Star rating',
  random: 'Random',
} as const

export type BuiltinSortKey = keyof typeof BUILTIN_SORTS

export function isBuiltinSortKey(key: unknown): key is BuiltinSortKey {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(BUILTIN_SORTS, key)
}
