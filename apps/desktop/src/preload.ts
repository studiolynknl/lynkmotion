// Bridge between the app's pages and the main process. Only these calls are exposed.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('lynkDesktop', {
  platform: process.platform,
  info: () => ipcRenderer.invoke('lynk:info'),
  newProject: () => ipcRenderer.invoke('lynk:new'),
  openProject: (dir?: string) => ipcRenderer.invoke('lynk:open', dir),
  forget: (dir: string) => ipcRenderer.invoke('lynk:forget', dir),
  welcome: () => ipcRenderer.invoke('lynk:welcome'),
});
