/**
 * What a file is, told by its name alone: the media the app shows or plays itself, and the files the system would run
 * if it were asked to open them. Plain data with no Node in it, so the server that sends a file, the page that shows
 * it and the desktop app that opens it all go by the same lists.
 */

export type MediaKind = 'image' | 'video' | 'audio' | 'pdf';

/** Media the page shows or plays itself, by extension, with the type the server sends it as. */
export const MEDIA: Readonly<Record<string, { kind: MediaKind; type: string }>> = {
  png: { kind: 'image', type: 'image/png' },
  jpg: { kind: 'image', type: 'image/jpeg' },
  jpeg: { kind: 'image', type: 'image/jpeg' },
  gif: { kind: 'image', type: 'image/gif' },
  webp: { kind: 'image', type: 'image/webp' },
  avif: { kind: 'image', type: 'image/avif' },
  bmp: { kind: 'image', type: 'image/bmp' },
  ico: { kind: 'image', type: 'image/x-icon' },
  svg: { kind: 'image', type: 'image/svg+xml' },
  mp4: { kind: 'video', type: 'video/mp4' },
  m4v: { kind: 'video', type: 'video/mp4' },
  webm: { kind: 'video', type: 'video/webm' },
  ogv: { kind: 'video', type: 'video/ogg' },
  mov: { kind: 'video', type: 'video/quicktime' },
  mkv: { kind: 'video', type: 'video/x-matroska' },
  mp3: { kind: 'audio', type: 'audio/mpeg' },
  wav: { kind: 'audio', type: 'audio/wav' },
  ogg: { kind: 'audio', type: 'audio/ogg' },
  oga: { kind: 'audio', type: 'audio/ogg' },
  opus: { kind: 'audio', type: 'audio/ogg' },
  m4a: { kind: 'audio', type: 'audio/mp4' },
  aac: { kind: 'audio', type: 'audio/aac' },
  flac: { kind: 'audio', type: 'audio/flac' },
  weba: { kind: 'audio', type: 'audio/webm' },
  pdf: { kind: 'pdf', type: 'application/pdf' },
};

/**
 * The most the server sends a phone in one reply: the channel carries a reply whole, in one sealed message, so a file
 * goes to the phone only up to the size a picture may be.
 */
export const PHONE_LIMIT = 30 * 1024 * 1024;

/** A name's extension, lower case and without its dot; '' for none. Windows drops trailing dots and spaces, so do we. */
export function extensionOf(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[. ]+$/, '');
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** The kind of media a file is by its name, if the page shows it itself. */
export function mediaOf(name: string): { kind: MediaKind; type: string } | undefined {
  return MEDIA[extensionOf(name)];
}

/**
 * Files the system runs, or hands to something that runs them, when asked to open them. The base is the list of file
 * types Outlook refuses as attachments, Microsoft's own account of what Windows runs on a double click: programs,
 * installers, scripts and their hosts, shortcuts and links that lead anywhere, help files that run scripts, files
 * that change settings or reach out to another computer (.reg, .theme, .scf). Added to it: the installers and
 * scripts of macOS and Linux, script hosts people install (Python is on Outlook's list, so are Ruby, AutoHotkey and
 * AutoIt here), app packages, the setting and search files Windows runs, web archives and disk images, which Windows
 * mounts and opens. The app never opens these, whatever asks it to.
 */
const RUNS = [
  // Outlook's list.
  'ade adp app application appref-ms asp aspx asx bas bat bgi cab cer chm cmd cnt com cpl crt csh der diagcab exe fxp',
  'gadget grp hlp hpj hta htc inf ins isp its jar jnlp js jse ksh lnk mad maf mag mam maq mar mas mat mau mav maw mcf',
  'mda mdb mde mdt mdw mdz msc msh msh1 msh2 mshxml msh1xml msh2xml msi msp mst msu ops osd pcd pif pl plg prf prg',
  'printerexport ps1 ps1xml ps2 ps2xml psc1 psc2 psd1 psdm1 pst py pyc pyo pyw pyz pyzw reg scf scr sct shb shs theme',
  'tmp url vb vbe vbp vbs vhd vhdx vsmacros vsw webpnp website ws wsb wsc wsf wsh xbap xll xnk',
  // Windows packages, settings, searches, themes, modules, web archives and disk images.
  'psm1 msix msixbundle appx appxbundle appinstaller vsix settingcontent-ms library-ms search-ms searchconnector-ms',
  'themepack deskthemepack mht mhtml iso img',
  // Script hosts people install.
  'rb rbw ahk au3',
  // macOS and Linux.
  'sh bash zsh command tool action workflow terminal scpt scptd applescript desktop appimage run deb rpm dmg pkg mpkg',
].join(' ').split(' ');
export const RUNS_WHEN_OPENED = new RegExp(`\\.(?:${RUNS.join('|')})$`, 'i');

/** Whether the system would run a file of this name when asked to open it. */
export function runsWhenOpened(name: string): boolean {
  return RUNS_WHEN_OPENED.test((name.split(/[\\/]/).pop() ?? '').replace(/[. ]+$/, ''));
}

/** Names Windows keeps for devices in every folder, with or without an extension: CON, NUL.txt, COM1.wav. */
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

/**
 * Why a path is one the app never reads or opens, or '' when it may go on to the folder rules. Checked on the path's
 * text before anything touches the disk:
 * - `share`: a path on another computer (\\server\share, //server/share) or in a device's namespace (\\?\, \\.\).
 *   Reading one makes Windows sign in to that computer with the user's account.
 * - `device`: a folder or file named as a device (CON, NUL.png, COM1), which opens the device, not a file.
 * - `stream`: a named stream of a file (picture.png:hidden), a second content the file's own name does not show.
 * Only Windows has these: elsewhere every one of them is an ordinary path.
 */
export function refusedPath(file: string, windows: boolean): '' | 'share' | 'device' | 'stream' {
  if (!windows) return '';
  if (/^[\\/]{2}/.test(file)) return 'share';
  const rest = file.replace(/^[a-z]:/i, '');
  if (rest.includes(':')) return 'stream';
  for (const part of rest.split(/[\\/]/)) {
    const name = part.replace(/[. ]+$/, '').split('.')[0].trimEnd();
    if (name && DEVICE.test(name)) return 'device';
  }
  return '';
}
