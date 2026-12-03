/** What the desktop app's preload script offers; undefined in the browser. */
interface DesktopBridge {
  platform: string;
  pickFolder(): Promise<string | null>;
  openExternal(url: string): void;
  /** Opens a file with its default app; resolves to an error message, or '' on success. */
  openPath(file: string): Promise<string>;
  /** Shows a file selected in its folder; resolves to an error message, or '' once shown. A desktop app from before this gives nothing back. */
  showItem(file: string): Promise<string> | void;
  /** Saves a picture where the person picks in the app's save dialog. Absent in versions before it. */
  savePicture?(name: string, bytes: Uint8Array): Promise<{ saved: boolean; error?: string }>;
  /** The path of a file dropped or picked in the page. */
  pathForFile(file: File): string;
  setTitleBar(colors: { color: string; symbol: string; background: string }): void;
  /** Steps the page zoom by tenths (0 resets) and resolves to the new factor. */
  zoom(step: number): Promise<number>;
  /** Load the page again with the access token, when the page has lost its sign-in cookie. */
  reconnect(): void;
  /** Bring the window up (from a notification). */
  focusWindow?(): void;
  /** Close the app and run the update the engine downloaded and checked; resolves to an error message, or '' once it closes. Absent in versions without updates. */
  installUpdate?(): Promise<string>;
}

declare global {
  interface Window {
    favillaDesktop?: DesktopBridge;
  }
}

export const desktop: DesktopBridge | undefined = typeof window !== 'undefined' ? window.favillaDesktop : undefined;

/** Show a file selected in its folder, in the desktop app; resolves to what stood in the way (a key of i18n), or ''. */
export const showInFolder = (file: string): Promise<string> => Promise.resolve(desktop?.showItem(file)).then((err) => err || '');

export const isMac = (desktop?.platform ?? navigator.platform).toLowerCase().startsWith('mac') || desktop?.platform === 'darwin';

/** Join a session folder and a path the agent reported relative to it. */
export function absolutePath(cwd: string, file: string): string {
  if (/^([a-zA-Z]:[\\/]|\/|\\\\)/.test(file)) return file;
  const sep = cwd.includes('\\') ? '\\' : '/';
  return `${cwd.replace(/[\\/]+$/, '')}${sep}${file.replace(/^\.[\\/]/, '').replace(/[\\/]/g, sep)}`;
}
