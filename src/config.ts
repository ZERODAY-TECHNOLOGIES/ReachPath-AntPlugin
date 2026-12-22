// The key, the address and the versions. The address is fixed when the plugin is built, so that
// no project can send the key somewhere else.

export const PLUGIN_VERSION = '0.1.0'
export const MIN_CLAUDE_CODE = '2.1.295'

// A release build drops the development code below. In tests there is no build, and the code stays.
declare const __REACHPATH_DEV__: boolean | undefined
const DEV_CODE = typeof __REACHPATH_DEV__ === 'undefined' ? true : __REACHPATH_DEV__

export type Build = { baseUrl: string; dev: boolean }

export type Config = {
  /** Why the plugin cannot connect, in words for the user. Null when it can. */
  problem: string | null
  key: string
  baseUrl: string | null
  dataDir: string
  projectDir: string
  sessionId: string | null
  pluginVersion: string
  /** Multiplies every waiting time. Always 1 outside development builds. */
  timeScale: number
}

type Env = Record<string, string | undefined>

const KEY = /^rpc_[A-Za-z0-9_-]{43}$/

export function loadConfig(env: Env, build: Build, cwd: string): Config {
  const key = env.REACHPATH_KEY ?? ''
  const dataDir = env.REACHPATH_DATA ?? ''
  let baseUrl = releaseUrl(build.baseUrl)
  let timeScale = 1
  if (DEV_CODE && build.dev) {
    baseUrl = devUrl(env.REACHPATH_DEV_URL)
    const scale = Number(env.REACHPATH_DEV_TIME_SCALE)
    if (scale > 0 && scale <= 1) timeScale = scale
  }

  let problem: string | null = null
  if (!baseUrl) {
    problem = 'ReachPath is not configured: this version of the plugin was built without a ReachPath address.'
  } else if (!KEY.test(key)) {
    problem = 'ReachPath is not configured: the computer key is missing or incomplete. In ReachPath, open Claude sessions and choose Add this computer, then enter the key in the plugin settings.'
  } else if (!dataDir) {
    problem = 'ReachPath is not configured: Claude Code did not provide the plugin data folder.'
  }

  return {
    problem,
    key,
    baseUrl: problem ? null : baseUrl,
    dataDir,
    projectDir: env.CLAUDE_PROJECT_DIR || cwd,
    sessionId: env.CLAUDE_CODE_SESSION_ID || null,
    pluginVersion: PLUGIN_VERSION,
    timeScale,
  }
}

function parse(url: string | undefined): URL | null {
  return url && URL.canParse(url) ? new URL(url) : null
}

function releaseUrl(value: string): string | null {
  const url = parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password ? url.origin : null
}

function devUrl(value: string | undefined): string | null {
  const url = parse(value)
  return url?.protocol === 'http:' && url.hostname === '127.0.0.1' && !url.username && !url.password ? url.origin : null
}

export function claudeCodeVersion(client: { name: string; version: string } | undefined): string {
  return client?.name === 'claude-code' && /^\d+\.\d+\.\d+/.test(client.version) ? client.version : 'unknown'
}

export function isSupported(version: string): boolean {
  const have = version.split('.').map((part) => Number.parseInt(part, 10))
  const need = MIN_CLAUDE_CODE.split('.').map(Number)
  for (let i = 0; i < need.length; i++) {
    const a = have[i] ?? Number.NaN
    const b = need[i] as number
    if (Number.isNaN(a) || a < b) return false
    if (a > b) return true
  }
  return true
}
