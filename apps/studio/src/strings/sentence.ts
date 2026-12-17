/** A name at the start of a sentence: "the AI" becomes "The AI"; "Claude" stays as it is. */
export function sentence(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}
