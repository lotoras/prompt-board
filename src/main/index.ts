import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { isWebUrl } from '../shared/links'
import { chatService, initChatService } from './chat/service'
import { registerIpcHandlers } from './ipc'
import { rehomeCards, setWindowGetter as setKanbanWindowGetter } from './kanban/store'
import { listProjects, setWindowGetter as setProjectsWindowGetter } from './projects/store'
import { killAllPtys } from './pty/manager'
import { startSessionsWatcher, stopSessionsWatcher } from './sessions/watcher'
import { startSync, stopSync } from './sync/engine'
import { attachWindowInset } from './window/inset'
import { restoreLog } from './lib/restoreLog'
import { profileUserDataPath } from './lib/profile'

process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException', err)
})

process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection', reason)
})

let mainWindow: BrowserWindow | null = null

// Must run before the single-instance lock, which is keyed to userData.
const profileDir = profileUserDataPath(app.getPath('appData'), process.env.PROMPT_BOARD_PROFILE)
if (profileDir) app.setPath('userData', profileDir)

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
}

const remoteDebugPort = process.env.ELECTRON_REMOTE_DEBUG_PORT
if (gotLock && is.dev && remoteDebugPort) {
  app.commandLine.appendSwitch('remote-debugging-port', remoteDebugPort)
}

function createWindow(): void {
  // Create the browser window.
  const win = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  mainWindow = win
  attachWindowInset(win)

  win.on('ready-to-show', () => {
    win.show()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) {
      void shell.openExternal(url).catch((err) => console.error('[main] failed to open link', err))
    }
    return { action: 'deny' }
  })

  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[main] did-fail-load', code, desc, url)
  })

  let rendererLoads = 0
  win.webContents.on('did-finish-load', () => {
    restoreLog('renderer:loaded', { load: ++rendererLoads, mainPid: process.pid })
  })
  win.webContents.on('render-process-gone', (_e, details) => {
    restoreLog('renderer:gone', { reason: details.reason, exitCode: details.exitCode })
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) {
      win.show()
    }
  }, 3000)
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

if (gotLock) {
  app.whenReady().then(() => {
    // Set app user model id for windows
    electronApp.setAppUserModelId('com.promptboard.app')

    // Default open or close DevTools by F12 in development
    // and ignore CommandOrControl + R in production.
    // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // IPC test
    ipcMain.on('ping', () => console.log('pong'))

    registerIpcHandlers(() => mainWindow)
    setProjectsWindowGetter(() => mainWindow)
    setKanbanWindowGetter(() => mainWindow)

    createWindow()
    initChatService(() => mainWindow)

    startSessionsWatcher(() => mainWindow)
    // Cards made under another path of a project (e.g. on another PC) join that project.
    void listProjects()
      .then(rehomeCards)
      .catch((err) => console.error('failed to re-home cards', err))
    void startSync(() => mainWindow)

    app.on('activate', function () {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  restoreLog('window-all-closed')
  stopSessionsWatcher()
  stopSync()
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', () => {
  restoreLog('before-quit')
  void chatService.shutdown()
  killAllPtys()
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
