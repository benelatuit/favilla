import type { ComponentType, ReactNode } from 'react';
import { memo, Suspense, use, useCallback, useEffect, useRef, useState } from 'react';
import { actions, getState, setUi, toast, useStore } from './lib/store';
import { ApiError } from './lib/api';
import { productName, resolveLang, translate, useT } from './lib/i18n';
import { desktop, isMac } from './lib/desktop';
import { paintTitleBar } from './lib/titlebar';
import { plainTitle } from './lib/format';
import { TitleBar } from './components/TitleBar';
import { Sidebar } from './components/Sidebar';
import { watchDiagrams } from './lib/mermaid';
import { Composer, attachFiles } from './components/Composer';
import { FollowNote } from './components/FollowNote';
import { Jobs } from './components/Jobs';
import { ResizeHandle, usePaneWidths } from './components/Panes';
import { Welcome } from './components/Welcome';
import { pickFolder, revealFolder } from './components/Folders';
import { RemoteGate, useRemoteState } from './components/RemoteGate';
import { BootScreen, LaunchCurtain, launchClasses, useLaunchIntro } from './components/LaunchIntro';
import { SimpleBar } from './components/SimpleBar';
import { SimpleHome } from './components/SimpleHome';
import { matches, setComposing, useComposing, useMedia, useSimple, WIDE_PANEL, WIDE_SIDEBAR } from './lib/layout';
import { docSheet, shownDoc } from './lib/docs';
import { remoteMode, watchPictures } from './lib/remote';
import { watchPhone } from './lib/push';
import { contextEntries } from './components/contextMenu';
import { ContextMenuLayer, DialogLayer, ToastLayer, TooltipLayer } from './components/ui/Layers';
import { useFileRefClicks } from './lib/openRef';
import { useScrollChrome } from './lib/scroll-chrome';
import { loadMediaView } from './components/media-open';
import { findNext, getFind, openFind } from './lib/find';
import { getSelection } from './lib/useSweepSelect';
import { DEFAULT_THEME, readTheme, themeInForce } from './lib/themes';
import { loadedSessionStage, preloadSessionStage } from './lib/stage-preload';

/** `held`: what stands in the part's place while its code loads, so the page around it does not move when it comes. */
/** `peek`: the component when its code is already in memory by another road, drawn at once without a Suspense turn. */
function deferredPart(importer: () => Promise<ComponentType>, held: ReactNode = null, peek?: () => ComponentType | null) {
  let Resolved: ComponentType | null = null;
  let chunk: Promise<ComponentType> | null = null;
  const load = () =>
    (chunk ??= importer().then((Comp) => {
      Resolved = Comp;
      return Comp;
    }));
  // The same tree before and after the code comes. A part drawn first through a lazy stand-in and then as the loaded
  // component was mounted twice, and the second mount lost what opened it: Settings opened at a page on a phone showed
  // its list of pages instead.
  const Part = () => {
    const Ready = Resolved ?? peek?.() ?? use(load());
    return <Ready />;
  };
  const View = () => (
    <Suspense fallback={held}>
      <Part />
    </Suspense>
  );
  return { load, View };
}

/**
 * Heavy non-first-screen views split out of the boot bundle so mobile remote control, pairing, and welcome screens
 * paint immediately without parsing syntax grammars, markdown/diff engines, or desktop side panels first.
 */
const settingsPart = deferredPart(() => import('./components/Settings').then((m) => m.Settings));
// The conversation's room stands empty while its code loads: without it the composer stood at the top of the window
// and dropped to the foot once the conversation came. The store starts the same load early (lib/stage-preload.ts).
const sessionStagePart = deferredPart(
  () => preloadSessionStage().then((m) => m.SessionStage),
  <div className="scroll" aria-busy="true" />,
  loadedSessionStage,
);
const workPanelPart = deferredPart(() => import('./components/WorkPanel').then((m) => m.WorkPanel));
const docSheetPart = deferredPart(() => import('./components/WorkPanel').then((m) => m.DocSheet));
const palettePart = deferredPart(() => import('./components/CommandPalette').then((m) => m.CommandPalette));
const pickerPart = deferredPart(() => import('./components/FolderPicker').then((m) => m.FolderPicker));
const viewerPart = deferredPart(() => import('./components/ui/Viewer').then((m) => m.Viewer));
const childSheetPart = deferredPart(() => import('./components/ChildSheet').then((m) => m.ChildSheet));

/** Theme and language on the document; the desktop window's own buttons take the title bar's colours. */
function useAppearance(): void {
  const setting = useStore((s) => s.info?.config.theme ?? DEFAULT_THEME);
  // Until the settings arrive, the theme is the one main.tsx put on the document: applying the default meanwhile
  // turned a dark window light for the start screen, and kept that as the next start's theme.
  const known = useStore((s) => !!s.info);
  const lang = useStore((s) => resolveLang(s.info?.config.language));
  useEffect(() => {
    if (!known) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      // A setting that follows the system takes its palette's light or dark half; one no palette has, the default's.
      const { palette, mode } = readTheme(setting);
      const theme = themeInForce(palette, mode, media.matches);
      const root = document.documentElement;
      if (root.dataset.theme !== theme) {
        // Every control eases between its colours; a theme switched over at once repaints at once instead.
        root.classList.add('is-repainting');
        requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('is-repainting')));
      }
      root.dataset.theme = theme;
      try {
        // For the next start's first frame (main.tsx).
        localStorage.setItem('favilla.theme', theme);
      } catch {
        /* storage unavailable */
      }
      paintTitleBar();
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [setting, known]);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  // Only these overlays cover the window buttons. Drawers and tabs leave their colours as they were.
  const overlayKey = useStore((s) => `${!!s.ui.settings}|${s.ui.palette}|${s.ui.picker}|${!!s.ui.dialog}|${!!s.ui.viewer}|${!!s.ui.sheet}|${!!shownDoc(s)}`);
  useEffect(() => {
    const frame = requestAnimationFrame(paintTitleBar);
    return () => cancelAnimationFrame(frame);
  }, [overlayKey]);
}

function useWindowTitle(): void {
  const title = useStore((s) => plainTitle(s.session?.meta.title));
  useEffect(() => {
    document.title = title ? `${title} · ${productName}` : productName;
  }, [title]);
}

/** Keyboard shortcuts that work anywhere in the window. Mod is Ctrl, or ⌘ on a Mac. */
function useShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const ui = getState().ui;
      // The next and previous find match from anywhere while the find bar is open, as in a browser.
      const finding = getFind().open && !ui.dialog && !ui.palette && !ui.settings;
      if (finding && (e.key === 'F3' || (mod && !e.altKey && e.key.toLowerCase() === 'g'))) {
        e.preventDefault();
        e.stopPropagation();
        return findNext(e.shiftKey ? -1 : 1);
      }
      if (e.key === 'Escape' && !mod) {
        if (e.defaultPrevented || ui.menu || ui.dialog || ui.palette || ui.settings || ui.picker) return;
        // A document over the page, or the one in the panel while the keys are in it, closes first (FileView);
        // multi-select in the sidebar cancels confirmation and selection before closing a narrow drawer.
        if (docSheet() || document.activeElement?.closest('.panel-doc') || getSelection().selecting) return;
        const narrow = !window.matchMedia(WIDE_SIDEBAR).matches;
        if (narrow && ui.sidebar) setUi({ sidebar: false });
        if (!window.matchMedia(WIDE_PANEL).matches && ui.panel) setUi({ panel: false });
        return;
      }
      if (!mod || ui.dialog) return;
      const key = e.key.toLowerCase();
      const run = (f: () => unknown) => {
        e.preventDefault();
        e.stopPropagation();
        Promise.resolve(f()).catch((err) => toast(String(err), 'error'));
      };
      if (key === 'k' && !e.shiftKey && !e.altKey) return run(() => setUi({ palette: !ui.palette }));
      if (ui.palette) return;
      // Find in the open conversation; elsewhere (no session, a sheet over it) the key does what it would.
      if (key === 'f' && !e.shiftKey && !e.altKey && getState().session && !ui.settings && !ui.picker && !ui.sheet && !docSheet() && !document.activeElement?.closest('.panel-doc')) return run(openFind);
      if (key === 'n' && !e.shiftKey && !e.altKey) return run(() => actions.newSession());
      if (key === 'o' && !e.shiftKey && !e.altKey) return run(pickFolder);
      if (key === 'e' && e.shiftKey && !e.altKey) return run(() => revealFolder(getState().folder, (k) => k));
      if (key === 'b' && e.altKey) return run(() => setUi({ panel: !ui.panel }));
      if (key === 'b') return run(() => setUi({ sidebar: !ui.sidebar }));
      if (key === ',') return run(() => setUi({ settings: true }));
      if (key === 'l') return run(() => document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus());
      if (desktop && (key === '=' || key === '+')) return run(() => desktop!.zoom(1));
      if (desktop && key === '-') return run(() => desktop!.zoom(-1));
      if (desktop && key === '0') return run(() => desktop!.zoom(0));
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

/** In the desktop app, a page that lost its access reloads itself with the token instead of retrying forever. */
function useAccessRecovery(): void {
  const connection = useStore((s) => s.connection);
  useEffect(() => {
    if (connection !== 'unauthorized' || !desktop) return;
    const last = Number(sessionStorage.getItem('favilla.reconnectAt') ?? 0);
    if (Date.now() - last < 15_000) return;
    sessionStorage.setItem('favilla.reconnectAt', String(Date.now()));
    desktop.reconnect();
  }, [connection]);
}

/** The app's own right-click menu, and files dropped anywhere going to the composer. */
function useWindowEvents(): void {
  const t = useT();
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      e.preventDefault();
      const entries = contextEntries(e.target as Element, t);
      setUi({ menu: entries.length ? { x: e.clientX, y: e.clientY, entries } : null });
    };
    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer?.files.length) attachFiles([...e.dataTransfer.files]);
    };
    document.addEventListener('contextmenu', onMenu);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      document.removeEventListener('contextmenu', onMenu);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [t]);
}

// Each layer watches its own state. Heavy overlays mount and fetch their chunks only when opened.
const WindowLayers = memo(function WindowLayers() {
  const palette = useStore((s) => s.ui.palette);
  const hasViewer = useStore((s) => !!s.ui.viewer?.images.length);
  const hasDoc = useStore((s) => !!shownDoc(s));
  const hasSheet = useStore((s) => !!s.ui.sheet);
  return (
    <>
      {palette && <palettePart.View />}
      <ContextMenuLayer />
      <DialogLayer />
      {hasViewer && <viewerPart.View />}
      {hasDoc && <docSheetPart.View />}
      {hasSheet && <childSheetPart.View />}
      <ToastLayer />
      <TooltipLayer />
    </>
  );
});

export function App() {
  useAppearance();
  useWindowTitle();
  useShortcuts();
  useWindowEvents();
  useAccessRecovery();
  useFileRefClicks();
  useScrollChrome();
  useEffect(() => watchDiagrams(), []);
  const shell = useRef<HTMLDivElement>(null);
  usePaneWidths(shell);
  const loading = useStore((s) => s.loading);
  const reopening = useStore((s) => s.reopening);
  const hasSession = useStore((s) => !!s.session);
  const following = useStore((s) => !!s.session?.following);
  const ui = useStore((s) => s.ui);
  const wideSidebar = useMedia(WIDE_SIDEBAR);
  const closeSidebarDrawer = useCallback(() => {
    if (!wideSidebar) setUi({ sidebar: false });
  }, [wideSidebar]);
  const widePanel = useMedia(WIDE_PANEL);
  const remoteState = useRemoteState();
  const simple = useSimple();
  const composing = useComposing();
  // A pairing screen in the window's place: the window comes after it without the launch.
  const gated = remoteState === 'confirm-pair' || remoteState === 'unpaired' || remoteState === 'refused';
  // Once per page load, on the first ready frame: the sheet over the window lifts while the window settles under it.
  const launch = useLaunchIntro(!loading, gated);
  // A session opened (from the list, a notification, the first message of a new one) ends writing a new one.
  useEffect(() => {
    if (hasSession) setComposing(false);
  }, [hasSession]);

  useEffect(() => {
    // On a phone, pictures from the computer come over the sealed channel too.
    const stopPictures = remoteMode ? watchPictures() : undefined;
    const idle = window.requestIdleCallback
      ? (f: () => void) => window.requestIdleCallback(f, { timeout: 1200 })
      : (f: () => void) => window.setTimeout(f, 1200);
    actions
      .boot()
      .then(() => {
        // Warm the conversation stage right after boot so tapping any session renders synchronously with zero flash,
        // while keeping desktop-only panels off mobile phones until needed.
        void sessionStagePart.load().catch(() => {});
        idle(() => {
          void loadMediaView().catch(() => {});
          if (matches(WIDE_SIDEBAR)) {
            void workPanelPart.load().catch(() => {});
            void palettePart.load().catch(() => {});
          }
        });
        // A tapped notification opens its session; the computer hears while Favilla is in view here.
        return remoteMode && watchPhone((id) => void actions.open(id));
      })
      .catch((e) => toast(e instanceof ApiError ? e.message : `${translate(resolveLang(getState().info?.config.language), 'Cannot reach Favilla')}: ${(e as Error).message}`, 'error'));
    idle(() => void settingsPart.load().catch(() => {}));
    return stopPictures;
  }, []);

  // On the start page, the conversation's code loads once the page is drawn, so the first session opened or the first
  // message sent finds it in memory. Quietly after the first paint, not ahead of it.
  const startPage = !loading && !reopening && !hasSession;
  useEffect(() => {
    if (!startPage) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => void preloadSessionStage().catch(() => {}), 40);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [startPage]);

  // Drawers start closed on small windows, whatever was docked last time, and yield when settings open.
  useEffect(() => {
    if (!wideSidebar && getState().ui.sidebar) setUi({ sidebar: false });
  }, [wideSidebar, Boolean(ui.settings)]);
  useEffect(() => {
    if (!widePanel && getState().ui.panel) setUi({ panel: false });
  }, [widePanel]);
  // The simple layout (narrow, so the panel is a drawer) has the panel when its bar asks for it (SimpleBar's files): its
  // code loads then, and stays to ease out when shut.
  const panelAsked = useRef(false);
  if (ui.panel && hasSession) panelAsked.current = true;

  if (remoteState && (gated || (loading && remoteState !== 'open'))) return <RemoteGate state={remoteState} />;
  if (loading) return <BootScreen />;

  const panel = ui.panel && hasSession;
  const classes = [
    'app',
    simple && 'is-simple',
    !simple && ui.sidebar && 'has-sidebar',
    panel && 'has-panel',
    wideSidebar ? 'dock-sidebar' : 'drawer-sidebar',
    widePanel ? 'dock-panel' : 'drawer-panel',
    desktop && 'is-desktop',
    isMac && 'is-mac',
    ...launchClasses(launch),
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={classes} ref={shell}>
      {simple ? <SimpleBar /> : <TitleBar />}
      {!simple && <Sidebar onNavigate={closeSidebarDrawer} />}
      {((!simple && !wideSidebar && ui.sidebar) || (!widePanel && panel)) && (
        <div className="drawer-scrim" onClick={() => setUi(simple ? { panel: false } : { sidebar: wideSidebar ? ui.sidebar : false, panel: widePanel ? ui.panel : false })} aria-hidden />
      )}
      {!simple && wideSidebar && <ResizeHandle edge="sidebar" />}
      <main className="main">
        {hasSession ? (
          <>
            <sessionStagePart.View />
            <div className="dock">
              <Jobs readOnly={following} />
              {following ? <FollowNote /> : <Composer />}
            </div>
          </>
        ) : simple && !composing ? (
          <SimpleHome />
        ) : (
          <Welcome />
        )}
      </main>
      {hasSession && (!simple || panelAsked.current) && (
        <div className="panel-column">
          {widePanel && <ResizeHandle edge="panel" />}
          <workPanelPart.View />
        </div>
      )}
      {ui.settings && <settingsPart.View />}
      {ui.picker && <pickerPart.View />}
      <WindowLayers />
      <LaunchCurtain />
    </div>
  );
}
