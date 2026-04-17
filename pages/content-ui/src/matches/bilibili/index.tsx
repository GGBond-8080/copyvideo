import inlineCss from '../../../dist/bilibili/index.css?inline';
import { createLazyShadowApp } from '@extension/shared';
import App from '@src/matches/bilibili/App';

// Use lazy mount with periodic presence check so the menu
// re-appears after page refresh or SPA navigation.
const shadowApp = createLazyShadowApp({ app: <App />, inlineCss });
shadowApp.mount();

setInterval(() => {
  if (!shadowApp.isMounted()) shadowApp.mount();
}, 3000);
