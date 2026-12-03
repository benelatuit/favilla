/** Keep the public search facade's conservative token boundaries. The index also expands
 * short names and kebab-case, without loading the outline or SQLite engine in the facade. */
function expandIdentifiers(text: string, index: boolean): string {
  const tokens = index ? /[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*/g : /[A-Za-z_][A-Za-z0-9_]{2,}/g;
  return text.replace(tokens, id => {
    const parts = id.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').trim();
    return parts.includes(' ') ? `${id} ${parts}` : id;
  });
}

export const splitIdentifiers = (text: string) => expandIdentifiers(text, false);
export const splitIndexIdentifiers = (text: string) => expandIdentifiers(text, true);
