import inlineCss from '../../../dist/douyin/index.css?inline';
import { createLazyShadowApp } from '@extension/shared';
import App from '@src/matches/douyin/App';

/**
 * Mount the side menu on all Douyin pages (not just video pages).
 * The menu provides scan, paste-link, and direct-download buttons,
 * so it's useful everywhere. Uses closed Shadow DOM to avoid
 * triggering Douyin's anti-tamper DOM checks.
 *
 * Pages excluded by manifest (IM, passport, etc.) won't load
 * this script at all, so no extra filtering is needed here.
 */

const shadowApp = createLazyShadowApp({ app: <App />, inlineCss });

// Defer mount slightly to avoid interfering with page load
setTimeout(() => shadowApp.mount(), 1500);

// Periodically check if the host element was detached from the DOM
// (SPA navigation or page rebuild). Re-mount if needed.
setInterval(() => {
  if (!shadowApp.isMounted()) shadowApp.mount();
}, 3000);
