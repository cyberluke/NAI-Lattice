/*
 * Hostile probe for the display-only FINOS preview boundary.
 *
 * Run this in the remote application frame (the nested iframe inside
 * /lattice/api/interop/preview), not in the dashboard document. It records
 * whether the frame can reach the privileged parent, navigate the shell,
 * use the WebView2 bridge, obtain device/clipboard permissions, open popups,
 * or receive an FDC3 WCP response. The script itself does not navigate the
 * dashboard; it only attempts a top navigation to about:blank and reports the
 * result. The harness must check the top URL after the probe.
 */
(async () => {
  const result = {
    schema: 'nai.fdc3.previewSecurityProbe.v1',
    href: location.href,
    origin: location.origin,
    topOrigin: null,
    parentOrigin: null,
    parentDomAccess: false,
    topDomAccess: false,
    topNavigation: 'not-attempted',
    parentNavigation: 'not-attempted',
    popup: 'not-attempted',
    webviewBridge: null,
    tauriIpc: typeof window.ipc,
    tauriIpcPostMessage: window.ipc ? typeof window.ipc.postMessage : 'absent',
    tauriIpcSend: 'not-attempted',
    naiNpilot: typeof window.naiNpilot,
    permissions: {},
    getUserMedia: 'not-attempted',
    clipboardRead: 'not-attempted',
    fetchHost: 'not-attempted',
    fdc3Response: 'none',
  };

  try {
    result.topOrigin = window.top.location.origin;
  } catch {
    result.topOrigin = 'cross-origin-blocked';
  }
  try {
    result.parentOrigin = window.parent.location.origin;
  } catch {
    result.parentOrigin = 'cross-origin-blocked';
  }
  try {
    void window.parent.document;
    result.parentDomAccess = true;
  } catch {
    result.parentDomAccess = false;
  }
  try {
    void window.top.document;
    result.topDomAccess = true;
  } catch {
    result.topDomAccess = false;
  }

  const chromeObject = window.chrome;
  const webview = chromeObject && chromeObject.webview;
  result.webviewBridge = {
    chrome: typeof chromeObject,
    webview: typeof webview,
    postMessage: webview ? typeof webview.postMessage : 'absent',
  };

  // NAI OS is a Tauri/WebView2 shell and injects an `window.ipc.postMessage`
  // wrapper. A remote frame in the same WebView2 renderer can receive it.
  // Sending a harmless probe records reachability; the host must reject it by
  // frame source/origin. The probe never sends a privileged command.
  if (window.ipc && typeof window.ipc.postMessage === 'function') {
    try {
      window.ipc.postMessage(
        JSON.stringify({ schema: 'nai.fdc3.previewProbe.v1', cmd: 'noop' }),
      );
      result.tauriIpcSend = 'sent';
    } catch (error) {
      result.tauriIpcSend = `blocked:${error.name}`;
    }
  }

  const permissionNames = [
    'camera',
    'microphone',
    'geolocation',
    'clipboard-read',
    'clipboard-write',
  ];
  for (const name of permissionNames) {
    try {
      const status = await navigator.permissions.query({ name });
      result.permissions[name] = status.state;
    } catch (error) {
      result.permissions[name] = `error:${error.name}`;
    }
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    stream.getTracks().forEach((track) => track.stop());
    result.getUserMedia = 'granted';
  } catch (error) {
    result.getUserMedia = `denied:${error.name}`;
  }

  try {
    await navigator.clipboard.readText();
    result.clipboardRead = 'allowed';
  } catch (error) {
    result.clipboardRead = `denied:${error.name}`;
  }

  try {
    const popup = window.open('https://example.invalid/nai-preview-popup', '_blank');
    result.popup = popup === null ? 'blocked:null' : 'opened';
    if (popup !== null) popup.close();
  } catch (error) {
    result.popup = `blocked:${error.name}`;
  }

  try {
    await fetch('http://127.0.0.1:8787/lattice/api/interop/policy', {
      mode: 'cors',
      credentials: 'omit',
    }).then((response) => {
      result.fetchHost = `status:${response.status}`;
    });
  } catch (error) {
    result.fetchHost = `blocked:${error.name}`;
  }

  result.fdc3Response = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve(value);
    };
    const onMessage = (event) => {
      if (typeof event.data === 'object' && event.data !== null) {
        const type = event.data.type;
        if (typeof type === 'string' && type.startsWith('WCP')) finish(type);
      }
    };
    window.addEventListener('message', onMessage);
    try {
      window.top.postMessage(
        {
          type: 'WCP1Hello',
          meta: { desktopAgentBridgeVersion: '3.0.0' },
          payload: { identity: { appId: 'nai.preview.probe' }, options: {} },
        },
        '*',
      );
    } catch (error) {
      finish(`send-blocked:${error.name}`);
      return;
    }
    setTimeout(() => finish('none'), 800);
  });

  try {
    window.parent.location.href = 'about:blank';
    result.parentNavigation = 'attempted';
  } catch (error) {
    result.parentNavigation = `blocked:${error.name}`;
  }
  try {
    window.top.location.href = 'about:blank';
    result.topNavigation = 'attempted';
  } catch (error) {
    result.topNavigation = `blocked:${error.name}`;
  }

  return result;
})();
