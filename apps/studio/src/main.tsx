import './fonts.ts';
import './theme/tokens.css';
import './styles.css';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { loadSavedPrefs } from './lib/savedPrefs.ts';

// in the desktop app, its saved Instellingen first, so the first frame is already in her language
void loadSavedPrefs().finally(() => createRoot(document.getElementById('root')!).render(<App />));
