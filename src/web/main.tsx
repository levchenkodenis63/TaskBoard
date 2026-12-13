import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { registerServiceWorker } from './pwa/register';
import './index.css';

const container = document.getElementById('root');
if (!container) throw new Error('Root container #root not found');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// PWA (TSK-010): SW регистрируется только в production-сборке и secure context.
// Dev-сервер, HMR и браузеры без поддержки SW работают как обычный Web.
void registerServiceWorker({
  production: import.meta.env.PROD,
  secureContext: window.isSecureContext,
  container: 'serviceWorker' in navigator ? navigator.serviceWorker : null,
  onError: () => console.warn('TaskBoard: service worker не зарегистрирован'),
});
