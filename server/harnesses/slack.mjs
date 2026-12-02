/**
 * Harness adapter: Slack desktop — your conversations, followed threads and to-dos.
 *
 * Slack runs no agent, but it is full of conversations moving without you and a few that want
 * you. So each Slack workspace is a zone, and a conversation you are in (channel, DM, group DM)
 * or a thread you follow is a bot only while it has something you have not read:
 *
 *   - unread, nobody tagged you  → working: people are busy there, but it does not need you;
 *   - unread with a mention      → holding a `?`: someone tagged you (Slack's mention badge),
 *                                  wrote to you in a one-to-one DM, or replied in a thread you
 *                                  started or wrote in (what Slack lists under Activity) — that
 *                                  last one lifts the conversation's `?` as well as the thread's;
 *   - all read                   → archived: no bot. It walks back the moment something new lands.
 *
 * Every saved-for-later to-do Slack has on disk is a bot too, holding a `?` until it is done, and
 * slumped red for three days once it is overdue.
 *
 * Where it comes from. The desktop app is the web client in Electron, and it persists its whole
 * Redux store as one IndexedDB value: a blob file under
 * `<Slack>/IndexedDB/https_app.slack.com_0.indexeddb.blob/`, rewritten under a new name every
 * minute or two while the app runs. It is not encrypted. `../lib/chromium-idb.mjs` decodes it;
 * this file only knows which keys of the store mean what. The keys are Slack's internals and
 * can move in any release — when they do, `diagnostic()` says so rather than the zone emptying
 * without a word.
 *
 * Not covered, and why:
 *   - The Activity feed. The app fetches it live (`activity.feed`) every time and never writes it
 *     down; the only trace on disk is badge counts. Unread mentions show up anyway, on the
 *     conversation or thread they happened in.
 *   - Sidebar sections as zones. The store keeps the sections but not which channels are in them.
 *   - Saved items Slack has not cached. The Later list itself is not persisted, only the `saved`
 *     state on messages the app happens to hold, so a to-do in a channel you have not opened
 *     lately is missing until you do.
 *   - The Mac App Store build. Its data sits in a sandbox container that macOS asks permission to
 *     read, and a poll that raises a privacy prompt is worse than not seeing it.
 *
 * Read-only, no subprocess, no network, and nothing read from inside `Slack.app`. Message text
 * goes no further than a title and a short preview.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { exists, listDirs, listFiles } from '../lib/fsutil.mjs'
import { readIdbBlob } from '../lib/chromium-idb.mjs'

const HOME = os.homedir()

/** The desktop app's data folder for a direct download, per platform. Pure for the tests. */
export function resolveSlackData({ platform = process.platform, env = process.env, home = HOME } = {}) {
  if (env.BOT_CROSSING_SLACK_DATA) return env.BOT_CROSSING_SLACK_DATA
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Slack')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Slack')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Slack')
}

const DATA = resolveSlackData()
const BLOBS = path.join(DATA, 'IndexedDB', 'https_app.slack.com_0.indexeddb.blob')

/** Slack ids: T… / E… for workspaces and orgs, C… / G… / D… for conversations. */
const TEAM_ID = /^[TE][A-Z0-9]{4,}$/
const CONVO_ID = /^[CGD][A-Z0-9]{4,}$/
const TS = /^\d{9,11}\.\d{1,6}$/

const tsMs = (ts) => (typeof ts === 'string' && TS.test(ts) ? Math.round(parseFloat(ts) * 1000) : 0)
const newer = (a, b) => tsMs(a) > tsMs(b)

/** Every blob file, newest first. Usually one; briefly two while Slack swaps them. */
async function blobFiles() {
  const out = []
  for (const db of await listDirs(BLOBS)) {
    for (const bucket of await listDirs(db)) {
      for (const file of await listFiles(bucket, () => true)) {
        try {
          const st = await fsp.stat(file)
          if (st.size) out.push({ file, mtime: st.mtimeMs, size: st.size })
        } catch {
          /* swapped out between listing and stat */
        }
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** Is this decoded value the persisted Redux store? Other origins' values can share the folder. */
const isStore = (s) => s && typeof s === 'object' && s.channels && s.selfTeamIds && s.messages

// ── text ────────────────────────────────────────────────────────────────────

/**
 * Slack's markup as a person would read it: `<@U123>` → `@Ana`, `<#C1|general>` → `#general`,
 * `<https://x|label>` → `label`. Only ever trimmed to a title or a preview.
 */
export function plainText(text, nameOf = () => '') {
  return String(text || '')
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, label) => `@${label || nameOf(id) || 'someone'}`)
    .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, (_, name) => `#${name}`)
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_, label) => label || '@group')
    .replace(/<((?:https?|mailto):[^|>]+)(?:\|([^>]*))?>/g, (_, url, label) => label || url)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

// ── the store → threads ─────────────────────────────────────────────────────

/** Pure: one decoded store in, the colony's threads out. Exported for the tests. */
export function threadsFromStore(store, { now = Date.now() } = {}) {
  const selfId = store.bootData?.user_id || ''
  const teamId = store.selfTeamIds?.teamId || ''
  const team = store.teams?.[teamId] || {}
  const project = `Slack · ${team.name || team.domain || 'workspace'}`
  const members = store.members || {}
  const muted = store.mutedChannels || {}
  const counts = store.unreadChannelCounts || {}
  const latests = store.channelLatests || {}
  const messages = store.messages || {}

  /**
   * Did this message tag you? Your own id always counts; `@here` / `@channel` / `@everyone` count
   * unless you told Slack not to badge them (`mentions_exclude_at_channels`), as Slack does.
   */
  const atChannelCounts = store.userPrefs?.mentions_exclude_at_channels !== true
  const tagsMe = (text) => {
    const t = String(text || '')
    return Boolean(selfId && t.includes(`<@${selfId}`)) || (atChannelCounts && /<!(here|channel|everyone)[|>]/.test(t))
  }
  const threadMentionsIn = store.unreadCounts?.threadsMentionCountByChannel || {}

  /**
   * Unread and mentioned → the colony's two pulls: `running` shows people at work there, `unread`
   * puts the `?` up. Both at once would read as working, since the colony checks that first, so a
   * mention wins outright. Nothing unread is archived: the conversation has no bot.
   */
  const activity = (hasUnread, mentioned) => ({
    running: hasUnread && !mentioned,
    unread: mentioned,
    archived: !hasUnread && !mentioned,
  })

  /** A thread's last-read mark: on the message itself, else in the subscription list. */
  const lastRead = (channel, m) => m._last_read || store.threadSub?.[`${channel}-${m.thread_ts}`]?.lastRead || ''

  const nameOf = (userId) => {
    const m = members[userId]
    if (!m) return ''
    return m.profile?.display_name || m.profile?.real_name || m.real_name || m.name || ''
  }

  const labelOf = (c) => {
    if (c.is_im) return c.user === selfId ? 'Notes to self' : nameOf(c.user) || 'Direct message'
    if (c.is_mpim) {
      const who = String(c.purpose?.value || '').replace(/^Group messaging with:\s*/i, '')
      return who ? plainText(who, nameOf) : 'Group DM'
    }
    return `#${c.name || c.id}`
  }

  const ref = (channel, ts, threadTs) => ({ team: teamId, channel, ...(ts ? { ts } : {}), ...(threadTs ? { threadTs } : {}) })
  const base = {
    project,
    projectPath: '',
    worktree: '',
    cwd: '',
    gitBranch: '',
    model: '',
    effort: '',
    lastFocusedAt: 0,
    running: false,
    hasError: false,
    starred: false,
    routine: '',
    prState: '',
    canOpen: Boolean(teamId),
    // Parking a Slack conversation here would only hide it: unread is unread until you read it,
    // and a to-do is snoozed or rescheduled in Slack, where its reminder lives.
    canBreak: false,
    // Nor archived: a conversation's id never changes, so an archive here would hide its next
    // mention too. Read it in Slack and the bot goes home by itself.
    canArchive: false,
  }

  const threads = []
  for (const c of Object.values(store.channels || {})) {
    if (!c || !CONVO_ID.test(c.id || '')) continue
    if (c.is_channel || c.is_group) {
      if (c.is_member === false) continue
    } else if (!c.is_im && !c.is_mpim) continue

    const label = labelOf(c)
    const byTs = messages[c.id] || {}
    const cached = Object.values(byTs).filter((m) => m && typeof m === 'object')
    const n = counts[c.id] || {}
    const unreadCnt = muted[c.id] ? 0 : Number(n.unreadCnt) || 0
    const mentions = muted[c.id] ? 0 : Number(n.unreadHighlightCnt) || 0
    // A DM you closed stays out unless it has something new in it.
    if (c.is_im && c.is_open === false && !unreadCnt) continue

    const last = [...cached].sort((a, b) => tsMs(b.ts) - tsMs(a.ts))[0]
    const lastActivityAt = tsMs(latests[c.id]) || tsMs(last?.ts) || c.updated || (c.created || 0) * 1000
    const state = unreadCnt || mentions ? `${unreadCnt} unread${mentions ? ` · ${mentions} mention${mentions > 1 ? 's' : ''}` : ''}` : ''
    const said = last ? plainText(last.text, nameOf) : plainText(c.topic?.value || c.purpose?.value, nameOf)

    const convo = {
      ...base,
      id: `slack:${teamId}:${c.id}`,
      title: clip(label, 120),
      preview: clip([state, said].filter(Boolean).join(' — '), 240),
      createdAt: (c.created || 0) * 1000 || lastActivityAt,
      lastActivityAt,
      // A one-to-one DM is written to you, so any unread in it asks for you whether or not Slack
      // counts it as a mention. Group DMs and your own notes follow the mention count.
      ...activity(unreadCnt > 0, mentions > 0 || Boolean(c.is_im && c.user !== selfId && unreadCnt > 0)),
      ...(c.is_archived ? { running: false, unread: false, archived: true } : {}),
      sizeBytes: cached.reduce((sum, m) => sum + Buffer.byteLength(String(m.text || '')), 0),
      source: c.is_im ? 'dm' : c.is_mpim ? 'group-dm' : 'channel',
      ref: ref(c.id),
    }
    threads.push(convo)
    // Replies in this conversation's threads that want you — they lift its `?` too, since the
    // conversation is where Slack sends you to read them.
    let threadsWantingYou = 0

    for (const m of cached) {
      const opener = plainText(m.text, nameOf) || 'a message'
      // A thread you follow. `_last_read` is per thread, so its unread state is exact. Following
      // is on the message, or only in the subscription list when the app has not stamped it yet.
      const followed = m._subscribed ?? store.threadSub?.[`${c.id}-${m.thread_ts}`]?.subscribed
      if (m.reply_count > 0 && followed === true && TS.test(m.thread_ts || '')) {
        const replies = cached.filter((r) => r.thread_ts === m.thread_ts && r.ts !== m.ts)
        // No last-read on record means unknowable, not unread: guessing "unread" would bring
        // back every old thread the app happens to hold.
        const read = muted[c.id] ? '' : lastRead(c.id, m)
        const hasUnread = Boolean(read) && newer(m.latest_reply, read)
        const fresh = hasUnread ? replies.filter((r) => newer(r.ts, read)) : []
        // The replies that tagged you are usually cached with the thread. When they are not,
        // Slack's per-channel count of thread mentions is the only other word on it.
        const mentioned = hasUnread && (fresh.length ? fresh.some((r) => tagsMe(r.text)) : Number(threadMentionsIn[c.id]) > 0)
        // A thread you started or wrote in is yours: a new reply from someone else there is one
        // Slack lists under Activity, and it wants you as much as a mention does.
        const yours = m.user === selfId || (Array.isArray(m.reply_users) && m.reply_users.includes(selfId)) || replies.some((r) => r.user === selfId)
        const repliedToYou = hasUnread && yours && (fresh.length ? fresh.some((r) => r.user !== selfId) : true)
        const wantsYou = mentioned || repliedToYou
        if (wantsYou && !c.is_archived) threadsWantingYou++
        threads.push({
          ...base,
          id: `slack:${teamId}:${c.id}:${m.thread_ts}`,
          title: clip(`${label} · ${opener}`, 120),
          preview: clip(`${m.reply_count} repl${m.reply_count === 1 ? 'y' : 'ies'}${fresh.length ? ` · ${fresh.length} new` : ''}${mentioned ? ' · you were mentioned' : repliedToYou ? ' · a reply to your thread' : ''} — ${opener}`, 240),
          createdAt: tsMs(m.ts),
          lastActivityAt: tsMs(m.latest_reply) || tsMs(m.ts),
          ...activity(hasUnread, wantsYou),
          ...(c.is_archived ? { running: false, unread: false, archived: true } : {}),
          sizeBytes: [m, ...replies].reduce((sum, r) => sum + Buffer.byteLength(String(r.text || '')), 0),
          source: 'thread',
          ref: ref(c.id, m.thread_ts, m.thread_ts),
        })
      }
      // A saved-for-later item. Done or archived in Slack, the bot goes home.
      const saved = m.saved
      if (saved && typeof saved === 'object' && TS.test(m.ts || '')) {
        const done = saved.state === 'completed' || saved.todo_state === 'completed' || Boolean(saved.date_completed)
        const due = Number(saved.date_due) > 0 ? Number(saved.date_due) * 1000 : 0
        const overdue = !done && due > 0 && due < now
        threads.push({
          ...base,
          id: `slack:${teamId}:${c.id}:${m.ts}:saved`,
          title: clip(`To-do · ${opener}`, 120),
          preview: clip(`${label}${due ? ` — due ${new Date(due).toISOString().slice(0, 10)}` : ''}`, 240),
          createdAt: tsMs(m.ts),
          // An overdue to-do alarms for three days from its due date, then keeps holding its `?`.
          lastActivityAt: overdue ? due : Math.max(tsMs(m.ts), due && due < now ? due : 0),
          unread: !done,
          hasError: overdue,
          starred: true,
          archived: done || Boolean(saved.is_archived),
          sizeBytes: Buffer.byteLength(String(m.text || '')),
          source: 'saved',
          ref: ref(c.id, m.ts, TS.test(m.thread_ts || '') && m.thread_ts !== m.ts ? m.thread_ts : ''),
        })
      }
    }

    if (threadsWantingYou) {
      Object.assign(convo, { running: false, unread: true, archived: false })
      const note = `${threadsWantingYou} thread${threadsWantingYou > 1 ? 's' : ''} want${threadsWantingYou > 1 ? '' : 's'} you`
      convo.preview = clip([state, note, said].filter(Boolean).join(' — '), 240)
    }
  }
  return threads
}

// ── scan ────────────────────────────────────────────────────────────────────

/** Decoding is kept against path, mtime and size: the blob only changes when Slack rewrites it. */
const cache = new Map()
let lastProblem = ''

async function scanThreads() {
  const files = await blobFiles()
  const byId = new Map()
  const teamsSeen = new Set()
  let problem = files.length ? '' : 'Slack has not saved anything yet — sign in to the desktop app and leave it open a minute.'

  for (const f of files.slice(0, 8)) {
    let entry = cache.get(f.file)
    if (!entry || entry.mtime !== f.mtime || entry.size !== f.size) {
      entry = { mtime: f.mtime, size: f.size, store: null, error: '' }
      try {
        const value = readIdbBlob(await fsp.readFile(f.file))
        if (isStore(value)) entry.store = value
      } catch (err) {
        entry.error = err?.message || String(err)
      }
      cache.set(f.file, entry)
    }
    if (entry.error && !problem) problem = `Slack's saved state could not be decoded (${entry.error}) — a Slack update may have changed its format.`
    if (!entry.store) continue
    // Newest file first, so the first store seen for a workspace is the current one.
    const team = entry.store.selfTeamIds?.teamId || ''
    if (teamsSeen.has(team)) continue
    teamsSeen.add(team)
    for (const t of threadsFromStore(entry.store)) if (!byId.has(t.id)) byId.set(t.id, t)
  }
  for (const key of cache.keys()) if (!files.some((f) => f.file === key)) cache.delete(key)

  if (!teamsSeen.size && files.length && !problem) problem = "Slack's saved state was readable but held no workspace — its layout may have changed."
  lastProblem = teamsSeen.size ? '' : problem
  return [...byId.values()]
}

// ── open ────────────────────────────────────────────────────────────────────

/**
 * `slack://channel?team=…&id=…` is the deep link the desktop app registers. A thread or saved
 * message adds `message=<ts>`, which the app uses to jump to it; an app that ignores it still
 * lands in the right conversation. Every id is checked, because the ref comes back from the page.
 */
function openThread(ref) {
  const team = typeof ref?.team === 'string' ? ref.team : ''
  const channel = typeof ref?.channel === 'string' ? ref.channel : ''
  if (!TEAM_ID.test(team) || !CONVO_ID.test(channel)) return { ok: false, error: 'That is not a Slack conversation this adapter reported' }
  const params = new URLSearchParams({ team, id: channel })
  const ts = typeof ref.ts === 'string' && TS.test(ref.ts) ? ref.ts : ''
  if (ts) params.set('message', ts)
  return { ok: true, url: `slack://channel?${params}` }
}

/** A folder means nothing to Slack. Said plainly, so the page greys the button out. */
function newSession() {
  return { ok: false, error: 'Slack has no sessions to start in a folder' }
}

const detect = () => exists(BLOBS)

/**
 * Present but unreadable, said in a sentence — see DECISIONS.md. It may be asked before the first
 * scan, so it runs one; an unchanged blob is answered from the cache.
 */
async function diagnostic() {
  await scanThreads()
  return lastProblem
}

export default {
  id: 'slack',
  name: 'Slack',
  detect,
  scanThreads,
  openThread,
  newSession,
  diagnostic,
  paths: { DATA, BLOBS },
}
