import { z } from 'zod'
import { DATABASE_URL_HINT, databaseKind } from '../storage/kind'

const snowflake = z.string().regex(/^\d{17,20}$/, 'must be a Discord ID (17-20 digits)')

export class EnvError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment:\n${issues.map(i => `  - ${i}`).join('\n')}`)
    this.name = 'EnvError'
  }
}

/** Highest account number: account ids are stored as 1-99 (settings/accounts.ts). */
export const MAX_ACCOUNT_NUMBER = 99

const EXTRA_ACCOUNT_VARS = ['GUILD_CHANNEL_ID', 'OFFICER_CHANNEL_ID', 'RELAY_GROUP', 'LABEL', 'STAFF_ROLE_ID', 'HYPIXEL_API_KEY']

export const DEFAULT_GUILDLB_URL = 'https://guildlb.com'

export interface GuildLbEnv {
  apiUrl: string
  apiKey?: string
  guildKey?: string
}

export interface AccountEnv {
  index: number
  label?: string
  guildChannelId: string
  officerChannelId?: string
  relayGroup?: string
  staffRoleId?: string
  /** This account's own Hypixel API key (`ACCOUNT_<n>_HYPIXEL_API_KEY`). Falls back to the global `HYPIXEL_API_KEY` when unset. */
  hypixelApiKey?: string
}

export interface Env {
  discordToken: string
  hypixelApiKey?: string
  ownerId: string
  guildlb?: GuildLbEnv
  accounts: AccountEnv[]
  /** Every `ACCOUNT_<n>_HYPIXEL_API_KEY` by account number, including accounts added in /setup or the dashboard. */
  accountHypixelKeys?: Record<number, string>
  /** Problems that don't stop the bridge; logged at startup. */
  warnings?: string[]
  databaseUrl?: string
  sqlitePath: string
  onRailway: boolean
  staffRoleId?: string
  adminRoleId?: string
  discordServerId?: string
  logChannelId?: string
  restApi?: { port: number; token: string }
  /** DASHBOARD_API=true: the REST API also serves the dashboard endpoints. */
  dashboardApi: boolean
  minecraftHost: string
  logLevel: 'debug' | 'info' | 'warn' | 'error'
  isDev: boolean
}

type Raw = Record<string, string | undefined>

function blank(v: string | undefined): string | undefined {
  return v === undefined || v.trim() === '' ? undefined : v.trim()
}

/** Railway's raw editor keeps quotes typed around a value; strip one matching pair so they aren't sent as part of the key. */
function unquote(v: string | undefined): string | undefined {
  return v?.replace(/^(["'])(.*)\1$/, '$2')
}

/** Railway variables (docs.railway.com/reference/variables); RAILWAY_ENVIRONMENT is the older name, kept for existing services. */
export const RAILWAY_MARKERS = ['RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_ENVIRONMENT_ID', 'RAILWAY_PROJECT_ID'] as const

export function loadEnv(env: NodeJS.ProcessEnv = process.env): Env {
  const raw = env as Raw
  const issues: string[] = []
  const warnings: string[] = []

  const field = <T>(name: string, schema: z.ZodType<T>, value: string | undefined): T | undefined => {
    const r = schema.safeParse(value)
    if (r.success) return r.data
    issues.push(`${name}: ${value === undefined ? 'required' : r.error.issues[0].message}`)
    return undefined
  }
  const required = (name: string, schema: z.ZodType<string> = z.string().min(1)) => field(name, schema, blank(raw[name]))
  const optional = (name: string, schema: z.ZodType<string> = z.string().min(1)) =>
    blank(raw[name]) === undefined ? undefined : field(name, schema, blank(raw[name]))

  const accounts: AccountEnv[] = []
  const first = {
    index: 1,
    guildChannelId: required('GUILD_CHANNEL_ID', snowflake),
    officerChannelId: optional('OFFICER_CHANNEL_ID', snowflake),
    relayGroup: optional('RELAY_GROUP'),
    label: optional('ACCOUNT_LABEL'),
    staffRoleId: optional('ACCOUNT_1_STAFF_ROLE_ID', snowflake)
  }
  if (first.guildChannelId) accounts.push(strip(first as AccountEnv))

  const indexes = new Set<number>()
  for (const key of Object.keys(raw)) {
    const m = key.match(/^ACCOUNT_(\d+)_(.*)$/)
    // Hosting panels keep cleared variables as empty strings; those don't define an account.
    if (!m || blank(raw[key]) === undefined || Number(m[1]) < 2) continue
    if (EXTRA_ACCOUNT_VARS.includes(m[2]) && !m[1].startsWith('0')) indexes.add(Number(m[1]))
    else warnings.push(`Ignoring ${key}: not a variable the bridge knows. Check the spelling.`)
  }
  for (const n of [...indexes].filter(n => n > MAX_ACCOUNT_NUMBER).sort((a, b) => a - b)) {
    issues.push(`ACCOUNT_${n}_*: account numbers go from 2 to ${MAX_ACCOUNT_NUMBER}`)
    indexes.delete(n)
  }
  const accountHypixelKeys: Record<number, string> = {}
  for (const n of [...indexes].sort((a, b) => a - b)) {
    const p = `ACCOUNT_${n}_`
    const hypixelApiKey = unquote(optional(`${p}HYPIXEL_API_KEY`))
    if (hypixelApiKey) accountHypixelKeys[n] = hypixelApiKey
    if (blank(raw[`${p}GUILD_CHANNEL_ID`]) === undefined) {
      // The account may come from /setup or the dashboard, with only its key set here. Never stop the other guilds over it.
      const ignored = ['OFFICER_CHANNEL_ID', 'RELAY_GROUP', 'LABEL', 'STAFF_ROLE_ID'].map(s => p + s).filter(name => blank(raw[name]) !== undefined)
      if (ignored.length) warnings.push(`Ignoring ${ignored.join(', ')}: set ${p}GUILD_CHANNEL_ID too, or set these in /setup → Accounts instead.`)
      continue
    }
    const guildChannelId = optional(`${p}GUILD_CHANNEL_ID`, snowflake)
    if (!guildChannelId) continue
    accounts.push(
      strip({
        index: n,
        guildChannelId,
        officerChannelId: optional(`${p}OFFICER_CHANNEL_ID`, snowflake),
        relayGroup: optional(`${p}RELAY_GROUP`),
        label: optional(`${p}LABEL`),
        staffRoleId: optional(`${p}STAFF_ROLE_ID`, snowflake),
        hypixelApiKey
      })
    )
  }

  const databaseUrl = optional(
    'DATABASE_URL',
    z.string().refine(v => databaseKind(v) !== null, DATABASE_URL_HINT)
  )
  const volume = blank(raw.RAILWAY_VOLUME_MOUNT_PATH)
  const sqlitePath = `${(volume ?? './data').replace(/\/+$/, '')}/bridge.db`
  const onRailway = RAILWAY_MARKERS.some(key => blank(raw[key]) !== undefined)
  if (onRailway && blank(raw.DATABASE_URL) === undefined && volume === undefined) {
    issues.push(
      'DATABASE_URL: unset, so data is stored in SQLite, but this Railway service has no Volume — everything would be wiped on the next redeploy. ' +
        'Attach a Volume mounted at /app/data, or set DATABASE_URL to a MongoDB or Postgres URL.'
    )
  }
  const restToken = optional('REST_API_TOKEN', z.string().min(16, 'must be at least 16 characters'))
  const restPort = optional(
    'REST_API_PORT',
    z.string().refine(v => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535, 'must be a port number between 1 and 65535')
  )
  const dashboardApi = optional('DASHBOARD_API', z.enum(['true', 'false'], { message: 'must be true or false' })) === 'true'
  const logLevel = optional('LOG_LEVEL', z.enum(['debug', 'info', 'warn', 'error'])) as Env['logLevel'] | undefined

  const guildlbApiKey = optional('GUILDLB_API_KEY')
  const guildlbGuildKey = optional('GUILDLB_GUILD_KEY')
  const guildlbUrl = optional(
    'GUILDLB_API_URL',
    z.string().refine(isPlainHttpsUrl, 'must be an https base URL like https://guildlb.com (no query, fragment or credentials)')
  )
  if (guildlbApiKey && guildlbApiKey === guildlbGuildKey) issues.push('GUILDLB_GUILD_KEY: must be the guild-api key, not the same key as GUILDLB_API_KEY')
  const guildlb: GuildLbEnv | undefined =
    guildlbApiKey || guildlbGuildKey
      ? strip({ apiUrl: (guildlbUrl ?? DEFAULT_GUILDLB_URL).replace(/\/+$/, ''), apiKey: guildlbApiKey, guildKey: guildlbGuildKey })
      : undefined

  const out = {
    discordToken: required('DISCORD_TOKEN'),
    // Account 1's key and the fallback for any account without its own ACCOUNT_<n>_HYPIXEL_API_KEY.
    hypixelApiKey: unquote(optional('HYPIXEL_API_KEY')),
    ownerId: required('OWNER_ID', snowflake),
    guildlb,
    accounts,
    accountHypixelKeys: Object.keys(accountHypixelKeys).length ? accountHypixelKeys : undefined,
    warnings: warnings.length ? warnings : undefined,
    databaseUrl,
    sqlitePath,
    onRailway,
    staffRoleId: optional('STAFF_ROLE_ID', snowflake),
    adminRoleId: optional('ADMIN_ROLE_ID', snowflake),
    discordServerId: optional('DISCORD_SERVER_ID', snowflake),
    logChannelId: optional('LOG_CHANNEL_ID', snowflake),
    restApi: restToken ? { port: restPort ? Number(restPort) : 3000, token: restToken } : undefined,
    dashboardApi,
    minecraftHost: blank(raw.MINECRAFT_HOST) ?? 'mc.hypixel.net',
    logLevel: logLevel ?? 'info',
    isDev: raw.npm_lifecycle_event === 'dev'
  }

  if (issues.length) throw new EnvError(issues)
  return strip(out) as Env
}

/** False when DISCORD_SERVER_ID is set and the event came from any other server (or a DM). */
export function inBotServer(env: Pick<Env, 'discordServerId'>, guildId: string | null | undefined): boolean {
  return !env.discordServerId || guildId === env.discordServerId
}

/** https only; no credentials, query or fragment (even an empty `?` or `#`). Never reports the value itself. */
function isPlainHttpsUrl(v: string): boolean {
  if (v.includes('?') || v.includes('#')) return false
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.search === '' && u.hash === '' && u.host !== ''
  } catch {
    return false
  }
}

function strip<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
}
