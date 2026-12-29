import { createRoot } from 'react-dom/client';
import { ExtensionWorkbench } from '../../renderer/popup/ExtensionWorkbench';

createRoot(document.getElementById('root')!).render(<ExtensionWorkbench />);
