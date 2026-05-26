import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type { HydratePayload } from '@shared/types'
import {
  defaultPath,
  getConfig,
  isPathInsideHome,
  isPathValid,
  resetConfig,
  resolveRecordingsPath,
  setConfig
} from './config'
import { hydrate, reindex, setFillerWords } from './cache'
import type { UpdaterStatus } from '../preload/api'
// Local Marfa install build: do not import './updater' — that pulls
// electron-updater into the bundle, and the pnpm-packaged asar is
// missing transitive deps (e.g. `ms`), which crashes the main process
// at module load. The Marfa build has auto-update disabled in main.ts
// anyway, so the renderer's "Check for updates" button is stubbed.
const getUpdaterStatus = (): UpdaterStatus => ({ kind: 'idle' })
const checkForUpdatesManually = async (): Promise<void> => {}
import { disableWatch, enableWatch } from './watcher'
import * as marfa from './marfa'
import { validBool, validString, validStringArray } from './validators'
import type {
  ConfigStatus,
  MarfaMapping,
  MarfaStatus,
  ProbeResult,
  TypeSummary
} from '../preload/api'

/**
 * Central IPC registration. Called once on app ready.
 *
 * Each `handle` mirrors a method on the typed bridge in
 * `src/preload/api.ts` — keep the channel names + signatures in sync.
 */

function buildStatus(): ConfigStatus {
  const config = getConfig()
  return {
    path: config.superwhisperPath,
    isValid: isPathValid(config.superwhisperPath),
    isInsideHome: isPathInsideHome(config.superwhisperPath),
    defaultPath: defaultPath(),
    fillerWords: config.fillerWords,
    watchFolder: config.watchFolder,
    transcriptsOnly: config.transcriptsOnly,
    demoMode: config.demoMode,
    autoHideSidebar: config.autoHideSidebar,
    devTools: config.devTools,
    sessionGapThresholdMinutes: config.sessionGapThresholdMinutes,
    recordingPipelineEnabled: config.marfa.recordingPipelineEnabled,
    sessionPipelineEnabled: config.marfa.sessionPipelineEnabled
  }
}

/** Sync the fs.watch state with whatever the persisted config says.
 *  Called after any config update that could change path or watch toggle. */
function syncWatcher(): void {
  const config = getConfig()
  if (config.watchFolder && config.superwhisperPath && isPathValid(config.superwhisperPath)) {
    enableWatch(config.superwhisperPath)
  } else {
    disableWatch()
  }
}

export function registerIpcHandlers(): void {
  ipcMain.handle('config:status', (): ConfigStatus => buildStatus())

  ipcMain.handle('config:setPath', (_, path: unknown): ConfigStatus => {
    // Accept string or null; ignore anything else.
    if (path !== null && !validString(path)) return buildStatus()
    // Auto-promote a SuperWhisper parent-folder pick to its `recordings/`
    // child if the parent itself isn't a valid recordings dir. Saves
    // users having to re-navigate via the picker when they grabbed the
    // SuperWhisper container by mistake.
    const resolved = path === null ? null : resolveRecordingsPath(path)
    setConfig({ superwhisperPath: resolved })
    syncWatcher()
    return buildStatus()
  })

  ipcMain.handle('config:setWatchFolder', (_, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    setConfig({ watchFolder: enabled })
    syncWatcher()
    return buildStatus()
  })

  ipcMain.handle('config:setTranscriptsOnly', (_, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    setConfig({ transcriptsOnly: enabled })
    return buildStatus()
  })

  ipcMain.handle('config:setDemoMode', (_, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    setConfig({ demoMode: enabled })
    // Disable the watcher when entering demo mode — watching disk in this
    // state is wasted work, and the demo dataset isn't affected by file
    // changes anyway. Re-engaging the watch toggle when leaving demo mode
    // is the user's call.
    if (enabled) disableWatch()
    else syncWatcher()
    return buildStatus()
  })

  ipcMain.handle('config:setAutoHideSidebar', (_, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    setConfig({ autoHideSidebar: enabled })
    return buildStatus()
  })

  ipcMain.handle('config:setDevTools', (event, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    setConfig({ devTools: enabled })
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) {
      if (enabled) win.webContents.openDevTools()
      else win.webContents.closeDevTools()
    }
    return buildStatus()
  })

  // Reset everything — wipes config.json back to defaults so the
  // welcome flow shows again on next hydrate. Used by the "Reset app"
  // affordance in Settings → About.
  ipcMain.handle('config:reset', (): ConfigStatus => {
    resetConfig()
    // Watch is keyed off path, which is now null — kill any active
    // watcher so we don't leak a handle pointing at the old folder.
    disableWatch()
    return buildStatus()
  })

  // Pipeline toggles — read by `syncRun` in engine.ts to decide whether
  // to project + upsert the corresponding kind. The engine also skips
  // soft-deletes for a disabled pipeline so flipping off doesn't trash
  // previously-synced items on the server.
  ipcMain.handle('config:setRecordingPipelineEnabled', (_, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    const existing = getConfig().marfa
    setConfig({ marfa: { ...existing, recordingPipelineEnabled: enabled } })
    return buildStatus()
  })

  ipcMain.handle('config:setSessionPipelineEnabled', (_, enabled: unknown): ConfigStatus => {
    if (!validBool(enabled)) return buildStatus()
    const existing = getConfig().marfa
    setConfig({ marfa: { ...existing, sessionPipelineEnabled: enabled } })
    return buildStatus()
  })

  // Session-gap threshold — minute count between recordings before they
  // start a new session. Read by `groupIntoSessions` in engine.ts.
  // Clamp to [1, 120] so the renderer can't push us into a silly state.
  ipcMain.handle('config:setSessionGapThresholdMinutes', (_, minutes: unknown): ConfigStatus => {
    if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return buildStatus()
    const clamped = Math.min(120, Math.max(1, Math.round(minutes)))
    setConfig({ sessionGapThresholdMinutes: clamped })
    return buildStatus()
  })

  ipcMain.handle('dialog:pickFolder', async (event): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const opts = {
      properties: ['openDirectory' as const, 'createDirectory' as const],
      title: 'Choose your SuperWhisper recordings folder'
    }
    const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })

  ipcMain.handle('shell:openExternal', async (_, url: unknown): Promise<void> => {
    if (!validString(url)) return
    // Reject anything that isn't http(s) — guards against javascript:,
    // file:, and other unintended openers reaching the system handler.
    if (!/^https?:\/\//i.test(url)) return
    await shell.openExternal(url)
  })

  ipcMain.handle('data:hydrate', (): HydratePayload => hydrate())
  ipcMain.handle('data:reindex', (): HydratePayload => reindex())
  ipcMain.handle('data:setFillerWords', (_, words: unknown): HydratePayload => {
    if (!validStringArray(words)) return hydrate()
    return setFillerWords(words)
  })

  // Updater — current snapshot + manual trigger. Push notifications
  // happen out-of-band via `updater:status` on each main → renderer
  // broadcast (see `updater.ts`).
  ipcMain.handle('updater:status', (): UpdaterStatus => getUpdaterStatus())
  ipcMain.handle('updater:check', async (): Promise<UpdaterStatus> => {
    await checkForUpdatesManually()
    return getUpdaterStatus()
  })

  // Marfa integration — optional, off by default. The renderer composes
  // the "disabled" UX (demo mode / no path) from configStore; main
  // always reports the sync engine's actual state. Push notifications
  // go out on `marfa:status` from `src/main/marfa/index.ts` whenever the
  // status transitions.
  ipcMain.handle('marfa:status', (): MarfaStatus => marfa.getStatus())
  ipcMain.handle('marfa:setEndpoint', (_, url: unknown): MarfaStatus => {
    if (!validString(url)) return marfa.getStatus()
    if (!/^https?:\/\//i.test(url)) return marfa.getStatus()
    return marfa.setEndpoint(url)
  })
  ipcMain.handle('marfa:connect', (): Promise<MarfaStatus> => marfa.connect())
  ipcMain.handle('marfa:useApiKey', (): MarfaStatus => marfa.useApiKey())
  ipcMain.handle('marfa:cancelConnect', (): MarfaStatus => marfa.cancelConnect())
  ipcMain.handle('marfa:submitApiKey', (_, key: unknown): Promise<MarfaStatus> => {
    if (!validString(key)) return Promise.resolve(marfa.getStatus())
    return marfa.submitApiKey(key)
  })
  ipcMain.handle('marfa:disconnect', (): MarfaStatus => marfa.disconnect())
  ipcMain.handle('marfa:syncNow', (): Promise<MarfaStatus> => marfa.syncNow())
  ipcMain.handle('marfa:cancelSync', (): MarfaStatus => marfa.cancelSync())
  ipcMain.handle('marfa:testSync', (): Promise<MarfaStatus> => marfa.testSync())
  ipcMain.handle(
    'marfa:purgeAllData',
    (): Promise<
      { ok: true; recordings: number; sessions: number } | { ok: false; error: string }
    > => marfa.purgeAllData()
  )
  ipcMain.handle('marfa:getMapping', (): MarfaMapping => marfa.getMapping())
  ipcMain.handle('marfa:setMapping', (_, mapping: unknown): MarfaMapping => {
    // Light validation: the structure must have `recording` and
    // `session` bindings each carrying mode/typeId/fieldMap. Anything
    // missing means a renderer bug or an injection attempt — return the
    // current mapping unchanged.
    if (!isMarfaMapping(mapping)) return marfa.getMapping()
    return marfa.setMapping(mapping)
  })
  ipcMain.handle('marfa:getModeFilter', (): string[] | null => marfa.getModeFilter())
  ipcMain.handle('marfa:setModeFilter', (_, modes: unknown): string[] | null => {
    if (modes === null) return marfa.setModeFilter(null)
    if (!validStringArray(modes)) return marfa.getModeFilter()
    return marfa.setModeFilter(modes)
  })
  ipcMain.handle('marfa:probeConnection', (): Promise<ProbeResult> => marfa.probeConnection())
  ipcMain.handle('marfa:listTypes', (): Promise<TypeSummary[] | null> => marfa.listServerTypes())
  ipcMain.handle('marfa:registerType', (_, schema: unknown): Promise<unknown> => {
    // The SDK validates the schema shape on register; we just
    // require it's an object so we don't crash the IPC layer.
    if (typeof schema !== 'object' || schema === null) return Promise.resolve(null)
    return marfa.registerType(schema as Parameters<typeof marfa.registerType>[0])
  })

  // Apply the persisted watch-folder preference on startup.
  syncWatcher()
}

function isMarfaMapping(value: unknown): value is MarfaMapping {
  if (typeof value !== 'object' || value === null) return false
  const v = value as { recording?: unknown; session?: unknown }
  return isBinding(v.recording) && isBinding(v.session)
}

function isBinding(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const v = value as { mode?: unknown; typeId?: unknown; fieldMap?: unknown }
  if (v.mode !== 'bundled' && v.mode !== 'existing' && v.mode !== 'authored') return false
  if (typeof v.typeId !== 'string' || v.typeId.length === 0) return false
  if (typeof v.fieldMap !== 'object' || v.fieldMap === null) return false
  return true
}
