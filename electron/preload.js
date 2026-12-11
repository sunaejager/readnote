const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('readnoteDesktop', {
  getAccount: () => ipcRenderer.invoke('auth:account'),
  login: () => ipcRenderer.invoke('auth:login'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  getToken: force => ipcRenderer.invoke('auth:token', !!force),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  restart: () => ipcRenderer.invoke('app:restart'),
  onUpdateReady: cb => ipcRenderer.on('update:ready', (_e, info) => cb(info)),
  onOpenFiles: cb => {
    ipcRenderer.on('open-files', (_e, list) => cb(list));
    ipcRenderer.send('renderer-ready');
  },
});
