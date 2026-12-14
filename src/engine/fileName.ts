export const MOCKUP_FILE_EXTENSION = '.mckp';
export const LOAD_FILE_ACCEPT = `${MOCKUP_FILE_EXTENSION},image/*`;

/** One portable base for media downloads, editable projects and archive metadata. */
export function safeFileName(name: string): string {
  const base = name.normalize('NFC').trim()
    // Strip pasted suffixes so a download never becomes "name.mockup.mckp".
    .replace(/(?:\.(?:mckp|mockup|mckup)(?:\.png)?)+$/i, '')
    .replace(/[<>:"/\\|?*\p{Cc}]+/gu, '-')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!base || /^-+$/.test(base)) return 'mockup';
  const portable = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(base) ? '_' + base : base;
  // Leave room for extensions and generated sample suffixes, including on UTF-8 filesystems.
  const bytes = new TextEncoder().encode(portable);
  if (bytes.length <= 200) return portable;
  return new TextDecoder().decode(bytes.subarray(0, 200), { stream: true }).trimEnd();
}
