// The entry of `legal.html` (docs/design.md §22 「使用許諾契約書とプライバシーポリシー
// への同意」): `?doc=eula` or `?doc=privacy` shows that document. It makes no API call
// (the app opens it in a window without IPC or a startup token), so it needs nothing
// but the bundled text. Opened from `Help > License Agreement` / `Privacy Policy`.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import '../index.css';
import '../lib/applyTheme';
import { LEGAL_TITLES, parseLegalDoc } from '../lib/legal';
import { LegalPage } from './LegalPage';

const doc = parseLegalDoc(window.location.search);

document.title = doc === null ? 'serpiff' : `serpiff ${LEGAL_TITLES[doc]}`;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LegalPage doc={doc} />
  </StrictMode>,
);
