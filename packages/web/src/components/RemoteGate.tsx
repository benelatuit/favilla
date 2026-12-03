import { useEffect, useMemo, useState } from 'react';
import { copyText } from '../lib/clipboard';
import { fill, useT } from '../lib/i18n';
import { inspectPhoneEnv, remote, remoteMode, type RemoteState } from '../lib/remote';
import { Copy, ShieldCheck } from './icons';
import { FavillaMark } from './LaunchIntro';
import { Pen } from './Pen';

export function useRemoteState(): RemoteState | null {
  const [s, setS] = useState<RemoteState | null>(remoteMode ? remote.state : null);
  useEffect(() => (remoteMode ? remote.onState(setS) : undefined), []);
  return s;
}

/**
 * On a phone, what stands before the window: non-destructive pairing confirmation (so iOS Code Scanner or in-app
 * WebViews never burn a one-time QR code silently), one-tap OS Passkey sign-in for switching browsers on a paired
 * device, or why the computer is offline / turned this browser away.
 */
export function RemoteGate({ state }: { state: RemoteState }) {
  const t = useT();
  const env = useMemo(() => inspectPhoneEnv(), []);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setNotice('');
    setBusy(false);
  }, [state]);

  const copyPairLink = async () => {
    const url = remote.pendingPair?.url;
    if (!url) return;
    await copyText(url, t);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const doPair = async (withPasskey: boolean) => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    const res = await remote.confirmPair({ withPasskey });
    if (!res.ok) {
      setBusy(false);
      if (res.canceled) {
        if (withPasskey && (env.inAppScanner || env.isIOS)) {
          setNotice(t('Passkey was canceled or blocked in this viewer. You can open the link in Safari or Chrome without rescanning, or pair this browser only.'));
        }
      } else if (res.error) {
        setNotice(res.error);
      }
    }
  };

  const doPasskeySignIn = async () => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    const res = await remote.signInWithPasskey();
    if (!res.ok) {
      setBusy(false);
      if (res.error) setNotice(res.error);
    }
  };

  if (state === 'confirm-pair') {
    const pcName = remote.pendingPair?.name ?? 'Favilla';
    return (
      <div className="remote-gate">
        <FavillaMark size={36} showGrid className="remote-gate-mark" />
        <h1>{fill(t('Pair this device with {n}'), pcName)}</h1>
        {env.inAppScanner ? (
          <div className="remote-gate-callout">
            <p>{t('This link opened inside a scanner or in-app browser. Your pairing code has not been used yet.')}</p>
            <p className="remote-gate-hint">{t('Copy the link and open it in Safari or Chrome so pairing stays available across sessions.')}</p>
          </div>
        ) : env.passkeyCapable ? (
          <p>{t('Save a device Passkey so Safari, Chrome, Edge and Home Screen on this phone all connect without scanning again.')}</p>
        ) : (
          <p>{t('If you scanned with iPhone Code Scanner, open this page in Safari or Chrome before tapping Pair. The code stays valid until you confirm.')}</p>
        )}

        <div className="remote-gate-actions">
          {env.inAppScanner ? (
            <>
              <button type="button" className="btn btn-primary remote-gate-btn" onClick={() => void copyPairLink()}>
                <Copy size={15} /> {copied ? t('Copied') : t('Copy pairing link')}
              </button>
              {env.passkeyCapable && (
                <button type="button" className="btn remote-gate-btn" disabled={busy} onClick={() => void doPair(true)}>
                  <ShieldCheck size={15} /> {t('Pair with Passkey')}
                </button>
              )}
              <button type="button" className="btn btn-quiet remote-gate-btn" disabled={busy} onClick={() => void doPair(false)}>
                {t('Pair this browser only')}
              </button>
            </>
          ) : env.passkeyCapable ? (
            <>
              <button type="button" className="btn btn-primary remote-gate-btn" disabled={busy} onClick={() => void doPair(true)}>
                <ShieldCheck size={15} /> {busy ? t('Waiting for Passkey…') : t('Pair with this device (Passkey)')}
              </button>
              <div className="remote-gate-secondary">
                <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void doPair(false)}>
                  {t('This browser only')}
                </button>
                <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void copyPairLink()}>
                  <Copy size={14} /> {copied ? t('Copied') : t('Copy link')}
                </button>
              </div>
            </>
          ) : (
            <>
              <button type="button" className="btn btn-primary remote-gate-btn" disabled={busy} onClick={() => void doPair(false)}>
                <ShieldCheck size={15} /> {t('Pair this browser')}
              </button>
              <button type="button" className="btn remote-gate-btn" disabled={busy} onClick={() => void copyPairLink()}>
                <Copy size={14} /> {copied ? t('Copied') : t('Copy pairing link')}
              </button>
            </>
          )}
        </div>

        {notice && <p className="remote-gate-error">{notice}</p>}
        {env.isIOS && !env.inAppScanner && (
          <p className="remote-gate-hint">
            {env.passkeyCapable
              ? t('Opened in iPhone Code Scanner? You can still tap the browser icon below to switch to Safari, or pair with Passkey right here to save it in Apple Passwords.')
              : t('On the same Wi-Fi (plain HTTP), browsers cannot share Passkeys. Open the copied link in your usual browser, or pair via the HTTPS relay for device-wide Passkey login.')}
          </p>
        )}
      </div>
    );
  }

  const title = state === 'unpaired' ? t('Connect to your computer') : state === 'refused' ? t('The computer did not let this phone in') : state === 'offline' ? t('Your computer is not online') : t('Connecting to your computer…');
  const body =
    state === 'unpaired'
      ? t('On the computer, open Favilla, go to Settings > Remote, turn it on and press "Pair a phone". Then scan the QR with this phone’s camera.')
      : state === 'refused'
        ? `${remote.error} ${t('Pair this phone again from Settings > Remote on the computer.')}`
        : state === 'offline'
          ? t('It connects by itself once the computer is on and Favilla is open there.')
          : t('Everything between this phone and the computer is sealed end to end.');
  // Opened straight from the computer on the same network: it answers only there, and at the address it had then.
  const sameNetwork = location.protocol === 'http:' && state !== 'unpaired' && state !== 'refused';
  const showPasskeySignIn = env.passkeyCapable && (state === 'unpaired' || state === 'refused');

  return (
    <div className="remote-gate">
      <FavillaMark size={36} showGrid className="remote-gate-mark" />
      <h1>{title}</h1>
      {showPasskeySignIn && (
        <div className="remote-gate-actions">
          <button type="button" className="btn btn-primary remote-gate-btn" disabled={busy} onClick={() => void doPasskeySignIn()}>
            <ShieldCheck size={15} /> {busy ? t('Waiting for Passkey…') : t('Sign in with this device (Passkey)')}
          </button>
          <p className="remote-gate-hint">{t('Already paired this phone in another browser? Use your saved Passkey to connect without scanning again.')}</p>
        </div>
      )}
      {notice && <p className="remote-gate-error">{notice}</p>}
      {showPasskeySignIn && <div className="remote-gate-divider" aria-hidden />}
      <p>{body}</p>
      {sameNetwork && <p className="remote-gate-hint">{t('This page reaches the computer on the same Wi-Fi only. If the computer’s address has changed, scan a new code from Settings > Remote.')}</p>}
      {state === 'connecting' && <Pen width={24} />}
    </div>
  );
}
