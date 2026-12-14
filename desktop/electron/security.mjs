export const SHELL_URL = 'reroll://shell/index.html';

export function rendererPreferences(session, preload) {
  return {
    session, sandbox: true, contextIsolation: true, nodeIntegration: false,
    nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
    webSecurity: true, webviewTag: false,
    ...(preload ? {preload} : {}),
  };
}

export function allowedShellSender(event, contents) {
  if (!contents || event.sender !== contents) return false;
  const frame = event.senderFrame;
  return Boolean(frame && frame === contents.mainFrame && frame.url === SHELL_URL && frame.origin === 'reroll://shell');
}

export function isCanvasNavigation(value, origin, mainFrame) {
  try {
    const url = new URL(value);
    if (!mainFrame && ['about:blank', 'about:srcdoc'].includes(url.href)) return true;
    return ['http:', 'https:'].includes(url.protocol) && url.origin === origin && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function denyPermissions(session) {
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
}

export function guardShell(contents) {
  contents.setWindowOpenHandler(() => ({action: 'deny'}));
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || event.url !== SHELL_URL) event.preventDefault();
  });
  contents.on('will-redirect', event => event.preventDefault());
}

export function guardCanvas(contents, origin, openPopup) {
  const check = event => {
    if (!isCanvasNavigation(event.url, origin, event.isMainFrame)) event.preventDefault();
  };
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-frame-navigate', check);
  contents.on('will-redirect', check);
  contents.setWindowOpenHandler(details => {
    if (openPopup && !details.postBody && isCanvasNavigation(details.url, origin, true)) {
      openPopup(details.url);
    }
    return {action: 'deny'};
  });
}
