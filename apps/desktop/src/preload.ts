// Bridge between the app's pages and the main process. Only these calls are exposed (see bridge.ts).
import { contextBridge, ipcRenderer } from 'electron';
import { desktopBridge } from './bridge.ts';

contextBridge.exposeInMainWorld('lynkDesktop', desktopBridge(ipcRenderer, process.platform));
