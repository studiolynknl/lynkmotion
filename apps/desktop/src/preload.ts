// Bridge between the app's pages and the main process. Only these calls are exposed (see bridge.ts).
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { desktopBridge, TEST_FLAG, testBridge } from './bridge.ts';

contextBridge.exposeInMainWorld('lynkDesktop', desktopBridge(ipcRenderer, process.platform, (f) => webUtils.getPathForFile(f as File)));
// only in the app's own tests (LYNK_DESKTOP_TEST=1): main passes the flag and answers the calls
if (process.argv.includes(TEST_FLAG)) contextBridge.exposeInMainWorld('lynkDesktopTest', testBridge(ipcRenderer));
