const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getDefaults: () => ipcRenderer.invoke('app:getDefaults'),
  openFolder: (folderPath) => ipcRenderer.invoke('app:openFolder', folderPath),
  getExtensionStatus: () => ipcRenderer.invoke('extension:getStatus'),
  updateExtensionConfig: (config) => ipcRenderer.invoke('extension:updateConfig', config),
  runExtensionAuto: (config) => ipcRenderer.invoke('extension:runAuto', config),
  runExtensionSelected: (payload) => ipcRenderer.invoke('extension:runSelected', payload),
  stopExtension: () => ipcRenderer.invoke('extension:stop'),
  listVideos: (status) => ipcRenderer.invoke('videos:list', status),
  renderVideo: (payload) => ipcRenderer.invoke('video:render', payload),
  previewGeminiTts: (payload) => ipcRenderer.invoke('tts:previewGemini', payload),
  onExtensionStatus: (callback) => {
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('extension:status', listener);
    return () => ipcRenderer.removeListener('extension:status', listener);
  },
  onLog: (callback) => {
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('scraper:log', listener);
    return () => ipcRenderer.removeListener('scraper:log', listener);
  },
  onProgress: (callback) => {
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('scraper:progress', listener);
    return () => ipcRenderer.removeListener('scraper:progress', listener);
  },
  onItemDone: (callback) => {
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('scraper:itemDone', listener);
    return () => ipcRenderer.removeListener('scraper:itemDone', listener);
  },
  onTrendsListLoaded: (callback) => {
    const listener = (_e, data) => callback(data);
    ipcRenderer.on('trends:listLoaded', listener);
    return () => ipcRenderer.removeListener('trends:listLoaded', listener);
  }
});
