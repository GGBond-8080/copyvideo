import { createRoot } from 'react-dom/client';
import type { ReactElement } from 'react';
import type { Root } from 'react-dom/client';

export const initAppWithShadow = ({ id, app, inlineCss }: { id: string; inlineCss: string; app: ReactElement }) => {
  const root = document.createElement('div');
  root.id = id;

  document.body.append(root);

  const rootIntoShadow = document.createElement('div');
  rootIntoShadow.id = `shadow-root-${id}`;

  const shadowRoot = root.attachShadow({ mode: 'open' });

  if (navigator.userAgent.includes('Firefox')) {
    /**
     * In the firefox environment, adoptedStyleSheets cannot be used due to the bug
     * @url https://bugzilla.mozilla.org/show_bug.cgi?id=1770592
     *
     * Injecting styles into the document, this may cause style conflicts with the host page
     */
    const styleElement = document.createElement('style');
    styleElement.innerHTML = inlineCss;
    shadowRoot.appendChild(styleElement);
  } else {
    /** Inject styles into shadow dom */
    const globalStyleSheet = new CSSStyleSheet();
    globalStyleSheet.replaceSync(inlineCss);
    shadowRoot.adoptedStyleSheets = [globalStyleSheet];
  }

  shadowRoot.appendChild(rootIntoShadow);
  createRoot(rootIntoShadow).render(app);
};

/**
 * Lazy version: returns mount/unmount controls so the caller decides when to inject.
 * Uses a randomized ID to avoid anti-extension DOM fingerprinting.
 */
export const createLazyShadowApp = ({ app, inlineCss }: { inlineCss: string; app: ReactElement }) => {
  let host: HTMLDivElement | null = null;
  let reactRoot: Root | null = null;

  const mount = () => {
    // If host exists but was detached from DOM (SPA navigation, page rebuild),
    // clean up and re-mount from scratch.
    if (host && !host.isConnected) {
      reactRoot?.unmount();
      reactRoot = null;
      host = null;
    }
    if (host) return; // already mounted and still in DOM

    host = document.createElement('div');
    // Use a generic attribute rather than a detectable id
    host.dataset.ext = '1';
    host.style.cssText = 'position:fixed;z-index:99999;pointer-events:none;top:0;left:0;width:0;height:0;';

    const inner = document.createElement('div');
    inner.style.pointerEvents = 'auto';

    const shadow = host.attachShadow({ mode: 'closed' });

    if (navigator.userAgent.includes('Firefox')) {
      const style = document.createElement('style');
      style.innerHTML = inlineCss;
      shadow.appendChild(style);
    } else {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(inlineCss);
      shadow.adoptedStyleSheets = [sheet];
    }

    shadow.appendChild(inner);
    document.body.appendChild(host);
    reactRoot = createRoot(inner);
    reactRoot.render(app);
  };

  const unmount = () => {
    if (!host) return;
    reactRoot?.unmount();
    reactRoot = null;
    host.remove();
    host = null;
  };

  const isMounted = () => !!host && host.isConnected;

  return { mount, unmount, isMounted };
};
