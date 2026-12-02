/**
 * The Slack adapter: decoding Chromium's IndexedDB blob, and reading Slack's persisted store
 * into bots. Fixture-driven — the store is built here and written in the same envelope the
 * desktop app uses, so nothing reads a real Slack install.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import v8 from 'node:v8'
import { readIdbBlob, snappyDecompress } from '../server/lib/chromium-idb.mjs'
import { plainText, resolveSlackData, threadsFromStore } from '../server/harnesses/slack.mjs'
import { schemeOf } from '../server/lib/xdg.mjs'
import { withEnv } from './support/env.mjs'

const TEAM = 'T0TEAM0001'
const ME = 'U0ME000001'
const ANA = 'U0ANA00001'
const NOW = Date.UTC(2026, 11, 1, 12)
const ts = (msAgo) => ((NOW - msAgo) / 1000).toFixed(6)
const HOUR = 3600 * 1000
const DAY = 24 * HOUR

// ── the envelope ──────────────────────────────────────────────────────────────

const varint = (n) => {
  const out = []
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}

/** Snappy as literals only, plus one back-reference when the input repeats — enough to exercise both. */
function snappyLiterals(buf) {
  const parts = [varint(buf.length)]
  for (let i = 0; i < buf.length; i += 60) {
    const chunk = buf.subarray(i, i + 60)
    parts.push(Buffer.from([(chunk.length - 1) << 2]), chunk)
  }
  return Buffer.concat(parts)
}

/** What Slack's blob files look like: Blink header with a trailer pointer, V8 inside, Snappy around. */
function blinkBlob(value, { compress = true, v8Version } = {}) {
  const body = v8.serialize(value)
  if (v8Version) body[1] = v8Version
  const inner = Buffer.concat([Buffer.from([0xff, 0x15, 0xfe]), Buffer.alloc(12), body])
  return compress ? Buffer.concat([Buffer.from([0xff, 0x11, 0x02]), snappyLiterals(inner)]) : inner
}

test('a Snappy back-reference copies from what was already written', () => {
  // "abcd" as a literal, then copy-1 of length 4 at offset 4: "abcdabcd".
  const stream = Buffer.concat([varint(8), Buffer.from([3 << 2]), Buffer.from('abcd'), Buffer.from([((4 - 4) << 2) | 1, 4])])
  assert.equal(snappyDecompress(stream).toString(), 'abcdabcd')
  assert.throws(() => snappyDecompress(Buffer.concat([varint(8), Buffer.from([1, 9])])), /out of range/)
})

test('an IndexedDB blob decodes compressed or not', () => {
  const value = { hello: 'world', n: [1, 2, 3] }
  assert.deepEqual(readIdbBlob(blinkBlob(value)), value)
  assert.deepEqual(readIdbBlob(blinkBlob(value, { compress: false })), value)
})

test('a blob from a V8 one serializer version ahead is still read', () => {
  // Electron's V8 writes version 16, which this Node refuses outright though nothing in the
  // payload is new.
  assert.deepEqual(readIdbBlob(blinkBlob({ a: 1 }, { v8Version: 16 })), { a: 1 })
})

// ── the store ─────────────────────────────────────────────────────────────────

function store(overrides = {}) {
  const general = { id: 'C0GENERAL1', name: 'general', is_channel: true, is_member: true, created: (NOW - 30 * DAY) / 1000 }
  const quiet = { id: 'C0QUIET001', name: 'quiet', is_channel: true, is_member: true, created: (NOW - 30 * DAY) / 1000 }
  const busy = { id: 'C0BUSY0001', name: 'busy', is_channel: true, is_member: true, created: (NOW - 30 * DAY) / 1000 }
  const muted = { id: 'C0MUTED001', name: 'noise', is_channel: true, is_member: true, created: 1 }
  const notMine = { id: 'C0OTHER001', name: 'elsewhere', is_channel: true, is_member: false, created: 1 }
  const dm = { id: 'D0ANA00001', is_im: true, user: ANA, is_open: true, created: 1 }
  const closedDm = { id: 'D0CLOSED01', is_im: true, user: ANA, is_open: false, created: 1 }
  return {
    bootData: { user_id: ME },
    selfTeamIds: { teamId: TEAM },
    teams: { [TEAM]: { id: TEAM, name: 'Acme', domain: 'acme' } },
    members: { [ANA]: { id: ANA, profile: { display_name: 'Ana' } } },
    channels: Object.fromEntries([general, quiet, busy, muted, notMine, dm, closedDm].map((c) => [c.id, c])),
    mutedChannels: { [muted.id]: true },
    unreadChannelCounts: {
      [general.id]: { unreadCnt: 3, unreadHighlightCnt: 1 },
      [busy.id]: { unreadCnt: 5, unreadHighlightCnt: 0 },
      [dm.id]: { unreadCnt: 1, unreadHighlightCnt: 0 },
      [muted.id]: { unreadCnt: 9, unreadHighlightCnt: 0 },
    },
    channelLatests: { [general.id]: ts(HOUR), [quiet.id]: ts(10 * DAY) },
    threadSub: {
      [`${general.id}-${ts(5 * HOUR)}`]: { subscribed: true, lastRead: ts(4 * HOUR) },
      [`${quiet.id}-${ts(50 * HOUR)}`]: { subscribed: true, lastRead: ts(49 * HOUR) },
    },
    userPrefs: { mentions_exclude_at_channels: true },
    messages: {
      [quiet.id]: {
        // Your own thread, followed only in the subscription list, and someone has replied.
        [ts(50 * HOUR)]: { ts: ts(50 * HOUR), thread_ts: ts(50 * HOUR), user: ME, reply_count: 2, latest_reply: ts(HOUR), reply_users: [ME, ANA], text: 'my question' },
        [ts(49 * HOUR)]: { ts: ts(49 * HOUR), thread_ts: ts(50 * HOUR), user: ME, text: 'more context' },
        [ts(HOUR)]: { ts: ts(HOUR), thread_ts: ts(50 * HOUR), user: ANA, text: 'here is the answer' },
        // Someone else's thread you wrote in, where the only new reply is your own.
        [ts(60 * HOUR)]: { ts: ts(60 * HOUR), thread_ts: ts(60 * HOUR), user: ANA, reply_count: 1, latest_reply: ts(2 * HOUR), _last_read: ts(59 * HOUR), _subscribed: true, reply_users: [ME], text: 'their thread' },
        [ts(2 * HOUR)]: { ts: ts(2 * HOUR), thread_ts: ts(60 * HOUR), user: ME, text: 'my reply' },
      },
      [general.id]: {
        [ts(5 * HOUR)]: {
          ts: ts(5 * HOUR), thread_ts: ts(5 * HOUR), reply_count: 2, latest_reply: ts(2 * HOUR), _subscribed: true,
          text: 'Deploy plan for <@U0ANA00001> — see <https://example.com/doc|the doc>',
        },
        [ts(6 * HOUR)]: { ts: ts(6 * HOUR), thread_ts: ts(6 * HOUR), reply_count: 1, latest_reply: ts(5 * HOUR), _subscribed: true, text: 'no read mark' },
        [ts(7 * HOUR)]: { ts: ts(7 * HOUR), thread_ts: ts(7 * HOUR), reply_count: 4, latest_reply: ts(6 * HOUR), _subscribed: false, text: 'not followed' },
        // A followed thread where a reply since your last read tags you.
        [ts(20 * HOUR)]: { ts: ts(20 * HOUR), thread_ts: ts(20 * HOUR), reply_count: 2, latest_reply: ts(3 * HOUR), _last_read: ts(18 * HOUR), _subscribed: true, text: 'budget' },
        [ts(19 * HOUR)]: { ts: ts(19 * HOUR), thread_ts: ts(20 * HOUR), text: 'read already, mentions <@U0ME000001>' },
        [ts(3 * HOUR)]: { ts: ts(3 * HOUR), thread_ts: ts(20 * HOUR), text: '<@U0ME000001> can you approve?' },
        // A followed thread with new replies that only say @here, which you asked Slack not to badge.
        [ts(30 * HOUR)]: { ts: ts(30 * HOUR), thread_ts: ts(30 * HOUR), reply_count: 1, latest_reply: ts(2 * HOUR), _last_read: ts(29 * HOUR), _subscribed: true, text: 'lunch' },
        [ts(2 * HOUR)]: { ts: ts(2 * HOUR), thread_ts: ts(30 * HOUR), text: '<!here> pizza' },
        // A followed thread you have read to the end.
        [ts(40 * HOUR)]: { ts: ts(40 * HOUR), thread_ts: ts(40 * HOUR), reply_count: 1, latest_reply: ts(39 * HOUR), _last_read: ts(39 * HOUR), _subscribed: true, text: 'done deal' },
        [ts(8 * HOUR)]: { ts: ts(8 * HOUR), text: 'review the PR', saved: { state: 'in_progress', todo_state: 'to_do', date_due: (NOW - DAY) / 1000 } },
        [ts(9 * HOUR)]: { ts: ts(9 * HOUR), text: 'old chore', saved: { state: 'completed', date_completed: (NOW - DAY) / 1000 } },
      },
    },
    ...overrides,
  }
}

const byId = (threads) => Object.fromEntries(threads.map((t) => [t.id, t]))

test('a mention holds a `?`, plain unreads are working, and read conversations have no bot', () => {
  const t = byId(threadsFromStore(store(), { now: NOW }))
  const general = t[`slack:${TEAM}:C0GENERAL1`]
  assert.equal(general.title, '#general')
  assert.deepEqual([general.unread, general.running, general.archived], [true, false, false], 'tagged: `?`, not working')
  assert.match(general.preview, /^3 unread · 1 mention/)
  assert.equal(general.project, 'Slack · Acme', 'one zone per workspace')
  assert.equal(general.lastActivityAt, Math.round(parseFloat(ts(HOUR)) * 1000))

  const busy = t[`slack:${TEAM}:C0BUSY0001`]
  assert.deepEqual([busy.unread, busy.running, busy.archived], [false, true, false], 'unread without you: working')

  assert.equal(t[`slack:${TEAM}:C0QUIET001`].unread, true, 'quiet itself, but a reply in your thread there wants you')
  assert.equal(t[`slack:${TEAM}:C0MUTED001`].archived, true, 'a muted channel never pulls at you')
  assert.equal(t[`slack:${TEAM}:C0OTHER001`], undefined, 'a channel you are not in is not yours')
  const dm = t[`slack:${TEAM}:D0ANA00001`]
  assert.equal(dm.title, 'Ana', 'a DM is named for the person')
  assert.deepEqual([dm.unread, dm.running], [true, false], 'an unread DM asks for you even with no mention counted')
  assert.equal(t[`slack:${TEAM}:D0CLOSED01`], undefined, 'a closed DM with nothing new stays out')
})

test('a followed thread works while it has new replies, and asks once one of them tags you', () => {
  const t = byId(threadsFromStore(store(), { now: NOW }))
  const thread = (at) => t[`slack:${TEAM}:C0GENERAL1:${ts(at)}`]

  const newReplies = thread(5 * HOUR)
  assert.equal(newReplies.source, 'thread')
  assert.match(newReplies.title, /^#general · Deploy plan for @Ana — see the doc/)
  assert.equal(newReplies.running, true, 'the read mark comes from the subscription list when the message has none')
  assert.equal(newReplies.unread, false)

  const tagged = thread(20 * HOUR)
  assert.deepEqual([tagged.unread, tagged.running], [true, false], 'a new reply tags you')
  assert.match(tagged.preview, /1 new · you were mentioned/)

  assert.deepEqual([thread(30 * HOUR).unread, thread(30 * HOUR).running], [false, true], '@here is not a mention when Slack is told so')
  assert.equal(thread(40 * HOUR).archived, true, 'read to the end: no bot')
  assert.equal(thread(6 * HOUR).archived, true, 'no read mark at all is not news')
  assert.equal(thread(7 * HOUR), undefined, 'an unfollowed thread is not a bot')
})

test('a reply in a thread you started or wrote in asks for you, on the thread and its conversation', () => {
  const t = byId(threadsFromStore(store(), { now: NOW }))
  const mine = t[`slack:${TEAM}:C0QUIET001:${ts(50 * HOUR)}`]
  assert.ok(mine, 'a thread followed only in the subscription list is still a bot')
  assert.deepEqual([mine.unread, mine.running, mine.archived], [true, false, false])
  assert.match(mine.preview, /1 new · a reply to your thread/)

  const quiet = t[`slack:${TEAM}:C0QUIET001`]
  assert.deepEqual([quiet.unread, quiet.running, quiet.archived], [true, false, false], 'the conversation asks too')
  assert.match(quiet.preview, /1 thread wants you/)

  const own = t[`slack:${TEAM}:C0QUIET001:${ts(60 * HOUR)}`]
  assert.equal(own.unread, false, 'your own reply is not news to you')

  const someoneElses = t[`slack:${TEAM}:C0GENERAL1:${ts(5 * HOUR)}`]
  assert.equal(someoneElses.unread, false, "new replies in a thread you only follow are working, not a `?`")
})

test('a conversation with nothing unread and no thread wanting you has no bot', () => {
  const s = store()
  delete s.messages.C0QUIET001
  const t = byId(threadsFromStore(s, { now: NOW }))
  assert.equal(t[`slack:${TEAM}:C0QUIET001`].archived, true)
  assert.equal(t[`slack:${TEAM}:C0QUIET001`].running, false)
})

test('a thread mention Slack counted but did not cache still asks', () => {
  const s = store({ unreadCounts: { threadsMentionCountByChannel: { C0GENERAL1: 1 } } })
  const t = byId(threadsFromStore(s, { now: NOW }))
  assert.equal(t[`slack:${TEAM}:C0GENERAL1:${ts(5 * HOUR)}`].unread, true)
})

test('a saved to-do waits until done, and alarms once overdue', () => {
  const t = byId(threadsFromStore(store(), { now: NOW }))
  const todo = t[`slack:${TEAM}:C0GENERAL1:${ts(8 * HOUR)}:saved`]
  assert.equal(todo.unread, true)
  assert.equal(todo.hasError, true)
  assert.equal(todo.starred, true)
  assert.equal(todo.lastActivityAt, NOW - DAY, 'the alarm runs from the due date')
  const done = t[`slack:${TEAM}:C0GENERAL1:${ts(9 * HOUR)}:saved`]
  assert.equal(done.archived, true, 'a completed to-do goes home')
  assert.equal(done.unread, false)
})

test('every thread is fully populated and every id is prefixed', () => {
  for (const t of threadsFromStore(store(), { now: NOW })) {
    assert.ok(t.id.startsWith('slack:'), t.id)
    for (const [k, v] of Object.entries(t)) assert.notEqual(v, undefined, `${t.id}.${k}`)
    assert.equal(typeof t.sizeBytes, 'number')
    assert.equal(t.canBreak, false, 'a break is not something Slack bots take; Slack has its own snooze')
    assert.equal(t.canArchive, false, 'reading it in Slack is what sends a Slack bot home')
  }
})

test("Slack's markup reads as a person would type it", () => {
  const names = { U1: 'Ana' }
  assert.equal(plainText('hi <@U1> in <#C1|dev> &amp; <!here>', (id) => names[id]), 'hi @Ana in #dev & @here')
  assert.equal(plainText('<https://x.test/a|link> and <https://x.test/b>'), 'link and https://x.test/b')
})

// ── the adapter, against a fake install ───────────────────────────────────────

async function fakeSlack(blobs) {
  const data = await fsp.mkdtemp(path.join(os.tmpdir(), 'slack-fixture-'))
  const dir = path.join(data, 'IndexedDB', 'https_app.slack.com_0.indexeddb.blob', '1', '00')
  await fsp.mkdir(dir, { recursive: true })
  for (const [name, bytes] of Object.entries(blobs)) await fsp.writeFile(path.join(dir, name), bytes)
  return data
}

const slackAt = (data) =>
  withEnv({ BOT_CROSSING_SLACK_DATA: data }, async () => (await import(`../server/harnesses/slack.mjs?${data}`)).default)

test('the adapter reads the blob Slack wrote and opens through slack://', async () => {
  const data = await fakeSlack({ 7: blinkBlob(store()) })
  try {
    const h = await slackAt(data)
    assert.equal(await h.detect(), true)
    const threads = await h.scanThreads()
    assert.ok(threads.some((t) => t.id === `slack:${TEAM}:C0GENERAL1`))
    assert.equal(await h.diagnostic(), '')

    const thread = threads.find((t) => t.source === 'thread')
    const opened = h.openThread(thread.ref)
    assert.equal(opened.ok, true)
    assert.equal(schemeOf(opened.url), 'slack')
    assert.equal(new URL(opened.url).searchParams.get('message'), thread.ref.ts)

    // The ref comes back from the page; anything that is not a Slack id is refused.
    assert.equal(h.openThread({ team: TEAM, channel: 'C0GENERAL1&x=1' }).ok, false)
    assert.equal(h.openThread({ team: [TEAM], channel: 'C0GENERAL1' }).ok, false)
    assert.equal(h.openThread(null).ok, false)
    assert.equal(h.newSession('/tmp').ok, false)
  } finally {
    await fsp.rm(data, { recursive: true, force: true })
  }
})

test('a blob that will not decode is said out loud, not silently empty', async () => {
  const data = await fakeSlack({ 3: Buffer.from([0xff, 0x11, 0x02, 0x40, 1, 2, 3]) })
  try {
    const h = await slackAt(data)
    assert.deepEqual(await h.scanThreads(), [])
    assert.match(await h.diagnostic(), /could not be decoded/)
  } finally {
    await fsp.rm(data, { recursive: true, force: true })
  }
})

test('the data folder follows each platform', () => {
  const home = '/home/me'
  assert.equal(resolveSlackData({ platform: 'darwin', env: {}, home }), '/home/me/Library/Application Support/Slack')
  assert.equal(resolveSlackData({ platform: 'linux', env: {}, home }), '/home/me/.config/Slack')
  assert.equal(resolveSlackData({ platform: 'win32', env: { APPDATA: 'C:\\AppData' }, home }), path.join('C:\\AppData', 'Slack'))
  assert.equal(resolveSlackData({ platform: 'darwin', env: { BOT_CROSSING_SLACK_DATA: '/x' }, home }), '/x')
})
