import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DesktopRoot } from './shell/WindowRouter';

createRoot(document.getElementById('app')!).render(
  <StrictMode>
    <DesktopRoot />
  </StrictMode>,
);
