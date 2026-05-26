import { app, BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { registerIpcHandlers } from './ipc'
import { registerReindexHook } from './marfa'
import { registerSwProtocolHandler, registerSwSchemeAsPrivileged } from './protocol'
import { disableWatch } from './watcher'
import { getConfig } from './config'

// Local Marfa install build: redirect the app name + userData dir so this
// build coexists with an installed v0.2.x release without sharing config,
// Marfa tokens, or sync state. Must run before any module reads userData.
app.setName('superwhisper-analytics-marfa')
app.setPath('userData', join(app.getPath('appData'), 'superwhisper-analytics-marfa'))

// Privileged scheme registration must happen BEFORE app.whenReady — the
// renderer's session inherits these privileges at startup. Doing this at
// import time is safe; Electron caches the registration until ready.
registerSwSchemeAsPrivileged()

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    backgroundColor: '#fdfdfc',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 18, y: 18 },
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
    if (getConfig().devTools) mainWindow.webContents.openDevTools()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('me.cyzr.superwhisper-analytics-marfa')

  // In dev, the dock icon comes from Electron's bundled framework .app —
  // not from build/icon.icns (which only applies to packaged builds).
  // Force the dock icon at runtime so dev matches production.
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setIcon(icon)
  }

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  registerIpcHandlers()
  registerSwProtocolHandler()
  // Light up the optional Marfa integration's reindex hook so a sync
  // fires whenever the recording set changes. Stays inert until the
  // user connects via Settings → Integrations → Marfa.
  registerReindexHook()

  createWindow()

  // Auto-updater intentionally disabled for the local Marfa install build —
  // the upstream release channel ships v0.2.x without Marfa code.

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  disableWatch()
})
