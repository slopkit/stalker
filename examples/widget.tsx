// A .tsx file: Stalker's function finder does not read JSX, so Function Coverage reports this
// file whole (granularity "script") while the rest of the product is reported per function.
export function widget(label: string): string {
  return `<${label}>`;
}
