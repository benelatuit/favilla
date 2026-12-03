const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/** Text made safe to put into HTML, in an element's body or a double-quoted attribute. */
export const escapeHtml = (t: string): string => t.replace(/[&<>"]/g, (c) => ENTITIES[c]!);
