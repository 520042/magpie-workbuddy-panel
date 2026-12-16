// lib/upstream/freewindow.mjs — deepseek-v4.1-flash 免费额度窗口（从 magpie 的 usage.jsonl 账本 + routing 追踪计算）。
// 移植自 @magpie-community/opencode-workbuddy-auth 0.2.75（MIT License），函数名/常量与官方保持同名以便对照。
import { closeSync, createReadStream, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createGunzip } from "node:zlib";

const CN_FLASH_CAP = 2e8
const CN_WINDOWS = [
  {
    provider: "workbuddy",
    model: "deepseek-v4.1-flash",
    aliases: ["deepseek-v4.1-flash-sg"],
    cap: CN_FLASH_CAP,
    refusedOnly: true,
    // the card WorkBuddy's refusal makes: nothing in it is estimated
    refusedName: "deepseek-v4.1-flash tokens",
  },
]

// CN_ESTIMATE is the China build's switch (auth.options, off unless the user
// turns it on) that counts CN_WINDOWS from the ledger again and routes on
// the count (plugins#1806, zane668): the card reads the sum (in +
// cache_read + out) against the measured cap, and is not set aside, so the
// account's "cap at N%" stops the model before WorkBuddy refuses it. The
// reporter's accounts, spent through this machine's magpie alone, were
// refused within about 1% of 2e8, at the first request of the window + 24h.
//
// It is for such accounts only, and the switch says so: an account also
// spent in WorkBuddy's app or on another machine reads short (#641), and
// one whose credits are spent is not served whatever the sum says
// (Dazzle_sys) — the credits card stops it there. The size is the measured
// cap, the same for every account; magpie has no per-account setting for
// a plugin to declare. A refusal still wins, as it does with the switch off.
const CN_ESTIMATE = "cn_flash_estimate"

// cnWindows are the China build's windows as the switch has them: off,
// CN_WINDOWS as they are (refusedOnly); on, each counted and routed.
function cnWindows(estimate) {
  if (!estimate) return CN_WINDOWS
  return CN_WINDOWS.map((w) => ({
    ...w,
    refusedOnly: false,
    routed: true,
    name: `${w.model} tokens (est.)`,
    short: `~${w.cap / 1e6}M`,
    // no unit: the name already says tokens, and magpie's narrow account
    // cards cut a unit short ("tok…") beside the nine-digit numbers
    unit: "",
  }))
}

// WorkBuddy AI's window is deepseek-v4.1-flash's while WorkBuddy AI serves
// that model at x0.00. The card names the model and says its cap is an
// estimate, as the China build's does (plugins#663): "Free model tokens"
// read as an allowance for whatever model is free now, and the 1e8 was
// measured on deepseek only (plugins#1567). It is shown only while the
// account's model list, when there is one, still has deepseek free
// (aiWindowApplies).
const FREE_WINDOW_AI = {
  provider: "workbuddy-ai",
  model: "deepseek-v4.1-flash",
  aliases: ["deepseek-v4.1-flash-sg"],
  cap: 1e8,
  name: "deepseek-v4.1-flash tokens (est.)",
  refusedName: "deepseek-v4.1-flash tokens",
  short: "~100M",
  unit: "",
}

// aiWindowApplies says whether a model's window still applies to an account
// whose model list is `list` (liveModels' shape), or null for no list read.
// With a list it applies only while the model is in it and not priced: once
// WorkBuddy AI stops serving it free, the estimate is retired, and nothing
// carries its count or cap to the model that is free instead.
function aiWindowApplies(list, win = FREE_WINDOW_AI) {
  if (!Array.isArray(list)) return true
  const m = list.find((x) => x?.id === win.model)
  return !!m && m.free !== false
}
const FREE_WINDOW_SPAN = 24 * 3600 * 1000
// The lead: how far back of an edge the read goes on. A chain read from a row
// that opens a window needs the window the span makes of the rows above it,
// so the rows kept reach a day past the edge — the window opening at the
// request after it, minutes to hours into that day, whatever the first row
// after the edge falls on.
const FREE_WINDOW_LEAD = 86400 * 1000
// A gap this long between two of this account's answered rows ends every
// window before it, so the later row opens one: the window holding the
// earlier row began at most 24h before it, and so ended 24h after it at the
// latest. This is one of the two edges the ledger itself spells out.
const FREE_WINDOW_GAP = FREE_WINDOW_SPAN
// the model a window is counted for is its spec's `model`; `aliases` are the
// ids that share the window (-sg is the same model under its paid id), and
// both are named in the card's models so magpie's exact match finds them

// windowOffset is the UTC offset a refusal spells out, in minutes, from
// "UTC+8", "UTC+08:00", "UTC-5" or "GMT+8". null when it spells out none,
// which is not the same as +08:00: an offset guessed wrong puts the reset
// hours from where it is, so a reset that cannot be placed is not used as
// an edge at all.
function windowOffset(text) {
  const m = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(String(text ?? ""))
  if (!m) return null
  const min = Number(m[2]) * 60 + Number(m[3] ?? 0)
  if (min > 14 * 60) return null
  return m[1] === "-" ? -min : min
}

// windowReset is the instant a refusal names, or NaN when it names none or
// names it in an offset that cannot be read. Both builds name it — WorkBuddy
// AI in its English "will reset at …", the China build in its Chinese
// "将在 … 重置" — with the time in the same shape, so the two patterns share
// the group numbering and the offset below reads the "UTC+8" either way.
function windowReset(text) {
  const s = String(text ?? "")
  const at =
    /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s) ||
    /将在\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s)
  if (!at) return NaN
  const off = windowOffset(s)
  if (off === null) return NaN
  return Date.UTC(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6]) - off * 60000
}

// resetOf is the vendor reset a row names, whether its words spell it out or
// a routing trace handed it as the instant itself.
function resetOf(row) {
  const said = windowReset(row?.err)
  if (Number.isFinite(said)) return said
  const until = Number(row?.restUntil)
  return Number.isFinite(until) ? until : NaN
}

function windowModel(model, win) {
  return typeof model === "string" && (model.startsWith(win.model) || win.aliases.some((alias) => model.startsWith(alias)))
}

// freeWindowOf is the window account is in now, from rows (magpie's usage
// records), or null when it has lapsed — the next request opens a new one.
// now is passed in so the reading is testable; win is the build's window
// (which build's rows count, what cap they fill), AI by default.
//
// The window is a chain: it begins at the first request answered after the
// previous one ended, so where this window began depends on every window
// before it. A window ends at a refusal's reset when the ledger holds one,
// and otherwise a day after it began. ledgerBack (which see) stops on
// both, so that these rows read the same as the whole ledger.
function freeWindowOf(rows, account, now = Date.now(), win = FREE_WINDOW_AI) {
  const mine = (Array.isArray(rows) ? rows : []).filter(
    (r) =>
      r?.provider === win.provider &&
      r.providerAccount === account &&
      typeof r.model === "string" &&
      windowModel(r.model, win) &&
      r.t,
  )
  if (!mine.length) return null

  const at = (r) => {
    const t = Date.parse(r.t)
    return Number.isFinite(t) ? t : 0
  }
  const counted = (r) => (r.in ?? 0) + (r.cache_read ?? 0) + (r.out ?? 0)
  // two rows a day apart: the first of them opened a window that has ended by
  // the second. Written as a function so that no minifier folds the
  // subtraction into the comparison.
  const apart = (a, b) => a - b >= FREE_WINDOW_SPAN

  // a refusal names the end of the window it refused in
  const edges = []
  for (const r of mine) {
    if (Number(r.status) !== 429) continue
    const t = resetOf(r)
    if (Number.isFinite(t)) edges.push(t)
  }
  edges.sort((a, b) => a - b)

  const answered = mine.filter((r) => Number(r.status) === 200 && at(r) > 0).sort((a, b) => at(a) - at(b))
  if (!answered.length) return null

  const head = (from) => {
    let start = null
    let used = 0
    let edge = 0 // the refusals already read
    for (let i = from; i < answered.length; i++) {
      const r = answered[i]
      const t = at(r)
      // every refusal this row's window ended at closes it
      while (edge < edges.length && edges[edge] <= t) {
        start = null
        used = 0
        edge++
      }
      if (start === null) start = t
      else if (apart(t, start)) {
        start = t
        used = 0
      }
      used += counted(r)
    }
    return start === null ? null : { start, used }
  }

  // The rows may begin before the window now: ledgerBack goes a day past
  // the edge it stops at, so the run of rows that opens a window can start a
  // day after the first row kept. That window opens at a row with no answered
  // row of this account's within a day before it — where the chain is read
  // from. Read from the first row kept, the chain would begin shifted, a day
  // early: every window after it, the card with it.
  let w = null
  for (let i = 0; i < answered.length; i++) {
    if (i && !apart(at(answered[i]), at(answered[i - 1]))) continue
    const h = head(i)
    if (h === null) continue
    if (h.start + FREE_WINDOW_SPAN <= now) continue // lapsed before now
    w = h
    break
  }
  const start = w?.start
  const used = w?.used
  if (!(start > 0)) return null

  const end = start + FREE_WINDOW_SPAN
  if (now >= end) return null // lapsed: nothing is exhausted, a new window opens on the next request

  const card = (amount, resetsAt, refused) => windowCard(win, amount, resetsAt, refused)

  // A refusal still in force is exact: the account is spending this window
  // from elsewhere too, so the sum undercounts it, and the refusal is the
  // answer the vendor would give again. Its reset is the window's end,
  // named by the vendor rather than derived from start.
  let live = null
  for (const r of mine) {
    if (Number(r.status) !== 429) continue
    const t = resetOf(r)
    if (!Number.isFinite(t) || t <= now || t <= start) continue
    if (live === null || t > live) live = t
  }
  if (live !== null) return card(0, live, true)

  // the build's sum is not shown, only the vendor's refusal (CN_WINDOWS)
  if (win.refusedOnly) return null
  return card(used, end, false)
}

// windowCard is a window's card: the sum of a window open now (amount, its
// end resetsAt), or the vendor's refusal (refused, resetsAt the reset it
// named), which says no count.
function windowCard(win, amount, resetsAt, refused) {
  return {
    name: (refused && win.refusedName) || win.name,
    // A refusal is the vendor's word that the window is spent, and says
    // nothing of a count: the card says 100% used and when WorkBuddy said it
    // resets, with no tokens. It used to say the cap as its count,
    // "200,000,000 / 200,000,000" under "(est.)", a number nothing measured,
    // which read as magpie's estimate gone wrong (wsyfree on X).
    ...(refused
      ? { used: 100, display: "" }
      : {
          used: Math.min(100, (100 * amount) / win.cap),
          amount,
          limit: win.cap,
          unit: win.unit,
          display: `${tokensShort(amount)} / ${win.short}`,
        }),
    resetsAt: new Date(resetsAt).toISOString(),
    span: FREE_WINDOW_SPAN / 1000,
    // the window's own model and the ids that share it, so magpie's exact
    // match finds every id it limits
    models: [win.model, ...win.aliases],
    // the ledger's sum is an estimate, shown and set aside; the vendor's
    // refusal is the one that stops the model (see the window above). The
    // China build's with CN_ESTIMATE on is routed on: the user's switch
    // says the ledger is the account's whole spending
    ...(refused ? { refused: true } : win.routed ? {} : { aside: true }),
  }
}

// routedWindowOf is the China build's window with CN_ESTIMATE on: a card
// whatever the ledger holds, so that the switch reads as on. The window
// open now is freeWindowOf's (its start the first request answered after
// the last window ended, its end that + 24h, a refusal's reset winning);
// with none open, a refusal whose reset is still ahead is the card, and
// else nothing is spent yet: 0, with no end, as the next request opens it.
// rows null is a ledger that could not be read: the count is unknown, said
// as a card with no share, never as 0 used (which routing would spend on).
function routedWindowOf(rows, account, now = Date.now(), win) {
  if (!Array.isArray(rows)) {
    return { name: win.name, display: "?", models: [win.model, ...win.aliases], aside: true }
  }
  const open = freeWindowOf(rows, account, now, win)
  if (open) return open
  let live = null
  for (const r of rows) {
    if (r?.provider !== win.provider || r.providerAccount !== account || !windowModel(r.model, win)) continue
    if (Number(r.status) !== 429) continue
    const t = resetOf(r)
    if (Number.isFinite(t) && t > now && (live === null || t > live)) live = t
  }
  if (live !== null) return windowCard(win, 0, live, true)
  const { resetsAt, ...idle } = windowCard(win, 0, now, false)
  return idle
}

// tokensShort says a token count small: 11.9M, 812k. The credits card's
// compact() (2 decimals, credited to credits) reads a token count badly.
function tokensShort(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(Math.round(n))
}

// ledgerHeld is what the ledger has been read for, per file, build and
// model: every account's rows at once, and how far into the file they go.
// The ledger is only ever appended to, so a file that has grown is read on
// from where the last read stopped, and only the new lines are decoded.
//
// Reading the ledger whole was 48 ms on 2026-10-21 (10.3 MiB, 17925 lines:
// 6.4 ms to read, 32.8 ms to JSON.parse, 8 ms to find the window), spent
// synchronously on the plugin host's thread every time a panel opened or a
// card was asked about, which is what made the free-token window feel slow
// beside the credits, whose reading is a network call and so blocks nothing.
// A heavy ledger runs to hundreds of MiB, so the read starts at the end.
//
// Through 0.2.56 the rows held were one account's, read from the file's end
// for that account alone, and any call appended to the ledger dropped them.
// A server with ten-odd accounts at ~9 requests a second (plugins#2114, a
// 990 MB ledger) read the whole file once per account per usage poll, on
// the host's one thread, holding every decoded line: magpie-bun went to
// 2.5 GB and the machine swapped until it froze. Now one read takes every
// account's rows, each kept as the few fields the window is counted from,
// a call appended costs the bytes it added, and a long read gives the
// thread back every few MiB.
//
// A read for an earlier instant keeps all the rows a read for a later one
// would — the bounds are only further back, and an edge is the same time in
// either — so the rows held over answer for the later one too: freeWindowOf
// is what decides with its own now.
const ledgerHeld = new Map()
// ledgerReading is the reads under way, so that the usage polls of several
// accounts at once read the ledger once
const ledgerReading = new Map()
// ledgerReads counts the reads that start over, for a test
const ledgerReads = { count: 0, appended: 0 }

// routingParsed is the WorkBuddy refusals read from a routing file, keyed by
// that file, provider and model. The
// usage ledger beside it changes on every request; the routing files need not
// be read — least of all the gzip days — merely because usage did.
const routingParsed = new Map()
const routingReads = { count: 0 }

// freeWindowLedger is the ledgers looked for, in magpie's own folder order
// (appdir.Config()): the plugin host runs in that folder — the portable
// data folder when magpie runs portable, $XDG_CONFIG_HOME/magpie when that
// is set, ~/.config/magpie otherwise — so its cwd answers first; the other
// two are named as well, for a plugin asked outside the host. The first
// readable ledger wins: a stale copy in a folder magpie does not use must
// not hide the live one.
//
// $XDG_CONFIG_HOME counts only when it is absolute, as appdir.rooted has it:
// an empty or relative value is not where magpie keeps its ledger.
function freeWindowLedger(cwd = process.cwd()) {
  return [join(cwd, "usage.jsonl")]
}

// freeWindowRouting is the trace files a window can need, from the same root
// as the ledger. Magpie writes one plain file a day and gzips the days before,
// so only the local dates a 24h window and its lead can reach are named:
// three, from the day two days back through today. A busy day goes on past
// 256 MB in numbered files (2026-11-13.1.jsonl, magpie 5d93f6b3), each
// gzipped in turn, and every one of them is that day's too (#1077).
function freeWindowRouting(base, now = Date.now()) {
  const days = new Set()
  for (let at = new Date(now); days.size < 3; at.setDate(at.getDate() - 1)) {
    days.add(`${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`)
  }
  let names
  try {
    names = readdirSync(join(base, "routing"))
  } catch {
    return []
  }
  const found = []
  for (const day of days) {
    const of = []
    for (const name of names) {
      const m = /^(?:\.(\d+))?\.jsonl(\.gz)?$/.exec(name.startsWith(day) ? name.slice(day.length) : "")
      if (m) of.push({ name, n: Number(m[1] ?? 0), gz: m[2] ? 1 : 0 })
    }
    of.sort((a, b) => a.n - b.n || a.gz - b.gz)
    for (const { name } of of) found.push(join(base, "routing", name))
  }
  return found
}

// restIdentity reads the gateway rest key's exact shape,
// workbuddy@<account>/<model>: the provider must be this build's whole name,
// the model starts at the last slash, and the account is everything before it,
// so an account may itself contain @ or /.
function restIdentity(rest, win) {
  if (typeof rest?.key !== "string") return null
  if (!rest.key.startsWith(win.provider + "@")) return null
  const tail = rest.key.slice(win.provider.length + 1)
  const modelAt = tail.lastIndexOf("/")
  if (modelAt <= 0 || modelAt === tail.length - 1) return null
  const model = tail.slice(modelAt + 1)
  return windowModel(model, win) ? { account: tail.slice(0, modelAt), model } : null
}

// routingRefusals turns a routing trace's failed WorkBuddy attempts into the
// same shape as a usage row, so freeWindowOf can read the vendor reset an
// ordinary usage read never saw. An attempt is named either by order[]'s who
// or, when the gateway rest carries a reset, by rest.key's account and model;
// keyed accounts are compared case-insensitively, and an order's spelling is
// kept. Where both name different accounts the attempt is left out rather
// than guessed onto one of them.
function routingRefusals(win, text) {
  const rows = []
  for (const line of text.split("\n")) routingRefusal(win, line, rows)
  return rows
}

// routingRefusal adds one trace line's refusals to rows. Only a line that
// names a 429 and this build is decoded.
function routingRefusal(win, line, rows) {
  if (!/"status"\s*:\s*429/.test(line)) return
  if (!line.includes(win.provider)) return
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  const orders = Array.isArray(event?.order) ? event.order : []
  const named = new Map()
  const ambiguous = new Set()
  for (const order of orders) {
    if (order?.provider !== undefined && order.provider !== win.provider) continue
    if (typeof order.id !== "string" || typeof order.who !== "string") continue
    if (ambiguous.has(order.id)) continue
    const was = named.get(order.id)
    if (was === undefined) named.set(order.id, order.who)
    else if (was.toLowerCase() !== order.who.toLowerCase()) {
      named.delete(order.id)
      ambiguous.add(order.id)
    }
  }
  for (const attempt of Array.isArray(event?.tries) ? event.tries : []) {
    if (Number(attempt?.status) !== 429) continue
    if (attempt.provider !== undefined && attempt.provider !== win.provider) continue
    if (!windowModel(attempt.model, win)) continue
    const error = typeof attempt.error === "string" ? attempt.error : typeof attempt.error?.message === "string" ? attempt.error.message : ""
    const keyed = restIdentity(attempt.rest, win)
    let reset = windowReset(error)
    let restUntil = NaN
    if (!Number.isFinite(reset)) {
      restUntil = keyed && attempt.rest.by === "resets" ? Date.parse(typeof attempt.rest.until === "string" ? attempt.rest.until : "") : NaN
      if (Number.isFinite(restUntil)) reset = restUntil
    }
    if (!Number.isFinite(reset)) continue
    const ordered = named.get(String(attempt.id ?? ""))
    if (ordered !== undefined && keyed && ordered.toLowerCase() !== keyed.account.toLowerCase()) continue
    const account = ordered ?? keyed?.account
    if (typeof account !== "string" || !account) continue
    const keyedOnly = ordered === undefined
    rows.push({
      provider: win.provider,
      providerAccount: account,
      model: attempt.model,
      t: attempt.start ?? event?.time,
      status: 429,
      err: error,
      ...(keyedOnly ? { keyedOnly: true } : {}),
      ...(Number.isFinite(windowReset(error)) ? {} : { restUntil }),
    })
  }
}

// ROUTING_LINE_MAX is the longest trace line read; a longer one is passed
// over. A refusal's line is a few KiB, and the longest line of a 520 MB day
// was 88 KiB (#1077).
const ROUTING_LINE_MAX = 4 << 20

// routingLines calls each with every whole line of a routing trace, from
// byte `from` of a plain file on, unzipped as it is read when compressed.
// Only a chunk and one line are ever held, never the file: a busy day's .gz
// unzipped to 520 MB, and reading it whole took the plugin host past 1 GB
// on a 2 GB machine, where the kernel killed it and every request in flight
// with it (#1077). It resolves to the offset just past a plain file's last
// newline, where a later read goes on: a last line with none yet may be
// half written. A .gz's last line is passed whole, as magpie's own reader
// takes it. A read that fails part way resolves to how far it got, the
// lines before kept.
async function routingLines(path, compressed, from, each) {
  let offset = from
  let line = [] // the pieces of the line being read, while it fits
  let lineBytes = 0
  const add = (piece) => {
    if (lineBytes + piece.length <= ROUTING_LINE_MAX) line.push(piece)
    else line = null
    lineBytes += piece.length
  }
  const done = () => {
    if (line && lineBytes) each(Buffer.concat(line, lineBytes).toString("utf8"))
    offset += lineBytes
    line = []
    lineBytes = 0
  }
  const file = createReadStream(path, compressed ? undefined : { start: from })
  const stream = compressed ? file.pipe(createGunzip()) : file
  if (compressed) file.on("error", (e) => stream.destroy(e))
  try {
    for await (const chunk of stream) {
      let start = 0
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
        add(chunk.subarray(start, nl))
        done()
        offset++
        start = nl + 1
      }
      if (start < chunk.length) add(chunk.subarray(start))
    }
    if (compressed) done()
  } catch {
    file.destroy()
    stream.destroy()
  }
  return offset
}

// routingReading is the reads under way, so that two usage reads at once
// read a trace once.
const routingReading = new Map()

async function readRoutingRefusals(path, compressed, win) {
  let st
  try {
    st = statSync(path)
  } catch {
    return []
  }
  const key = `${path}|${win.provider}|${win.model}`
  const held = routingParsed.get(key)
  const fingerprint = `${st.mtimeMs}:${st.size}`
  if (held?.fingerprint === fingerprint) return held.rows
  const going = routingReading.get(key)
  if (going) return going
  const read = (async () => {
    routingReads.count++
    // magpie only appends to a day's plain file, so one that has grown is
    // read on from where the last read stopped; one that shrank or kept its
    // size was written anew, and is read whole
    const grown = !compressed && held && held.ino === st.ino && st.size > held.size
    const rows = grown ? [...held.rows] : []
    const offset = await routingLines(path, compressed, grown ? held.offset : 0, (line) => routingRefusal(win, line, rows))
    routingParsed.set(key, { key, path, fingerprint, size: st.size, ino: st.ino, offset, rows })
    return rows
  })()
  routingReading.set(key, read)
  try {
    return await read
  } finally {
    routingReading.delete(key)
  }
}

async function routingRefusalRows(path, compressed, now, account, win = FREE_WINDOW_AI, text) {
  const parsed = text === undefined ? await readRoutingRefusals(path, compressed, win) : routingRefusals(win, text)
  const rows = []
  const oldest = now - 2 * FREE_WINDOW_SPAN
  for (const attempt of parsed) {
    const t = Date.parse(attempt.t)
    if (!Number.isFinite(t) || t < oldest || t > now) continue
    if (attempt.providerAccount.toLowerCase() !== account.toLowerCase()) continue
    rows.push({ ...attempt, providerAccount: attempt.keyedOnly ? account : attempt.providerAccount })
  }
  return rows
}

// freeWindowRows reads magpie's usage ledger for account, oldest row first.
// null when no ledger can be read: the window is then left unknown rather
// than guessed.
//
// The ledger is appended to a line at a time, so a read that lands while a
// call is being written can catch that line half-written. Only the last
// line can be torn that way (everything before it was written whole), and
// only it is passed over in silence. A whole line in the middle that won't
// decode is a real fault — a truncated file, a writer that lost a record —
// and is said aloud, because passing it over quietly is how a window goes
// missing with nothing to point at: on 2026-10-21 a restart caught the
// ledger mid-write, the one row holding the free window's start was
// dropped without a word, and the panel showed no window at all until the
// next read happened to succeed.
async function freeWindowRows(account, now = Date.now(), cwd = process.cwd(), env = process.env, home = homedir(), win = FREE_WINDOW_AI) {
  if (!account) return null
  let found = null
  for (const path of freeWindowLedger(cwd)) {
    try {
      const st = statSync(path)
      if (!st.size) continue
      found = { path, st }
      break
    } catch {}
  }
  if (!found) return null
  const { path, st } = found
  let held
  try {
    held = await freeWindowIndex(path, st, now, win)
  } catch {
    return null
  }
  const own = held.rows.get(ledgerKey(win, account)) ?? []
  const routes = freeWindowRouting(dirname(path), now)
  const current = new Set(routes)
  for (const [key, held] of routingParsed) if (!current.has(held.path)) routingParsed.delete(key)
  const refused = []
  for (const route of routes) refused.push(...(await routingRefusalRows(route, route.endsWith(".gz"), now, account, win)))
  // each row's time read once, not at every comparison: an account a server
  // spends on all day has tens of thousands of rows
  return [...own, ...refused]
    .map((r) => [Date.parse(r.t), r])
    .sort((a, b) => a[0] - b[0])
    .map(([, r]) => r)
}

// LEDGER_T is where a row's time sits: "t" is among the first keys
// usage.Record writes, within this many bytes of the line's start, so every
// line's time is read without decoding the line — most of a ledger's lines
// belong to another provider, or to this account and out of reach.
const LEDGER_T = /"t"\s*:\s*"([^"]{10,64})"/

// LEDGER_ACCOUNT finds the account a line was written under, before the line
// is decoded. usage.Record writes providerAccount second.
const LEDGER_ACCOUNT = /"providerAccount"\s*:\s*"([^"]{0,256})"/

// rowTime is the instant a line is written at, from that "t", or NaN.
function rowTime(line) {
  const m = LEDGER_T.exec(line)
  return m ? Date.parse(m[1]) : NaN
}

// LEDGER_REPORTED finds what a client reported: POST /v1/magpie/usage/requests
// (#1874) appends a client's own calls to the same ledger, with the time the
// client gives them, and a past time is kept on purpose so history can be
// backfilled (docs/integrating.md). Such a row is written at the end of the
// file and dated anywhere, so it says nothing about where the file's own
// records have got to — magpie's index leaves it out of firstOwn for the same
// reason (log_index.go). It never carries providerAccount, being not in
// ingestFields, so it is never a row of this account either.
const LEDGER_REPORTED = /"source"\s*:\s*"reported"/

// rowReported is whether a line is one a client reported rather than one
// magpie wrote when it happened.
function rowReported(line) {
  return LEDGER_REPORTED.test(line)
}

// rowAccount is the account a line was written under, or null when the line
// names none (another record, or one cut short).
function rowAccount(line) {
  const m = LEDGER_ACCOUNT.exec(line)
  if (!m) return null
  try {
    return JSON.parse(`"${m[1]}"`)
  } catch {
    return null
  }
}

// ofAccount is whether a row belongs to the chain read for account: this
// account's own row of the window's model, either id. A refusal of another
// account's, of the other build, or of another model says nothing about
// where this chain opens.
function ofAccount(row, account, win = FREE_WINDOW_AI) {
  return (
    row?.provider === win.provider &&
    row.providerAccount === account &&
    typeof row.model === "string" &&
    windowModel(row.model, win)
  )
}

// readLedgerTail is ledgerBack (which see) for one account and window,
// read through at once: a test's way in.
function readLedgerTail(path, st, now, chunks, account, win = FREE_WINDOW_AI) {
  return drained(ledgerBack(path, st, now, [win], account, chunks), (got) => ({ rows: got.rows.get(ledgerKey(win, account)) ?? [], bad: got.bad }))
}

// drained runs a reader to its end at once, for a test
function drained(reader, then) {
  for (;;) {
    const step = reader.next()
    if (step.done) return then(step.value)
  }
}

// LEDGER_TRACKS are the windows the ledger is read for, all in one read
const LEDGER_TRACKS = [FREE_WINDOW_AI, ...CN_WINDOWS]

function trackOf(win) {
  return `${win.provider}|${win.model}`
}

function ledgerKey(win, account) {
  return `${trackOf(win)}\n${account}`
}

// ledgerLine is the account a line can be a row of one of tracks for, read
// without decoding it: its account, when it names a track's provider and
// model. Go writes neither with an escape in it. null for any other line.
function ledgerLine(line, tracks) {
  const account = rowAccount(line)
  if (account === null) return null
  for (const win of tracks) {
    if (!line.includes(win.provider)) continue
    if (line.includes(win.model) || win.aliases.some((alias) => line.includes(alias))) return account
  }
  return null
}

// ledgerRow is the few fields of a row the window is counted from: the
// three counts summed into in, and a refusal's words, which name its reset.
// A decoded line holds every field of the call — its price, conversation,
// client and error text — and a server's ledger holds millions of them.
const ledgerModels = new Map()
function ledgerRow(row, win, account) {
  let model = ledgerModels.get(row.model)
  if (model === undefined) {
    model = row.model
    if (ledgerModels.size < 64) ledgerModels.set(model, model)
  }
  const kept = {
    provider: win.provider,
    providerAccount: account,
    model,
    t: row.t,
    status: row.status,
    in: (row.in ?? 0) + (row.cache_read ?? 0) + (row.out ?? 0),
  }
  if (Number(row.status) === 429) {
    if (row.err) kept.err = row.err
    if (row.restUntil !== undefined) kept.restUntil = row.restUntil
  }
  return kept
}

// ledgerOf decodes line as a row of one of tracks for account, or answers
// null for a line of no window's; undefined is a line that would not decode.
function ledgerOf(line, account, tracks) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  for (const win of tracks) if (ofAccount(row, account, win)) return { win, row: ledgerRow(row, win, account) }
  return null
}

// ledgerBack decodes the ledger from its end backwards, every account's rows
// of each of tracks at once (or only's alone), and stops where each chain can
// still be read from. chunks is a test's way of counting reads; nothing else
// passes it. It yields after every chunk, so that a read of a large ledger
// can give the thread back (freeWindowIndex), and returns the rows of each
// track and account oldest first, the lines that would not decode, and the
// offset the file is read on from when it grows.
//
// Why it cannot stop at 48h: the window is a chain — each one starts at the
// first request answered after the previous one ended — so where the window
// now began depends on every window before it. A first row that is not an
// edge opens the window in the middle of a real one and every window after
// it is shifted: 4% on an account two hours from its cap, or 100% on one
// still served, which routing would then pass over. So the read goes back
// until the rows it keeps read the window now as the whole ledger does:
//
//   - a refusal of this account's, whose reset can be read: the window it
//     named ended there, and the next request opened another;
//   - a gap of 24h or more between two of this account's answered rows: the
//     window holding the earlier one has ended by then, and the later one
//     opens one;
//   - and with neither, it reads to the file's start, where the chain has no
//     earlier window to be shifted by.
//
// Each edge is passed by a day (FREE_WINDOW_LEAD), the window opening at the
// request after it, minutes to hours into the day.
//
// Two bounds keep that from being a whole file, and neither depends on how
// busy an account is:
//
//   - the ledger is appended in time order, so a line whose time is under an
//     account's edge — of whatever provider, of whatever account — ends that
//     account's read;
//   - a read that is past now - 24h with no answered free-model row of an
//     account has nothing to report for it: the window has lapsed, and
//     freeWindowOf says null. Its read stops there rather than going on to
//     the edges, and an account first met under that line is not read at
//     all. Should it be used again, the ledger has a day's gap before its
//     next row, which opens a window of its own.
//
// The whole read stops once it is past now - 24h and every account's read
// has stopped.
//
// Every line's time is read from its "t" before the line is decoded, so a
// line of another provider, model or finished account costs a match or two
// and no JSON.parse.
//
// What is not covered: magpie's providerAccount is the account's label, and a
// label two accounts share gets its slot added to it (pluginLabels,
// plugin_accounts.go). The label then no longer equals the accountId rows are
// written under, no row is found for this account at all, and the card
// reports no free window.
function* ledgerBack(path, st, now, tracks, only, chunks) {
  const CHUNK = 1 << 16
  const lapsed = now - FREE_WINDOW_SPAN // a read past this holds no window now
  const fd = openSync(path, "r")
  try {
    // A ledger whose last byte does not end a line has a call being written
    // at its end. That line is passed over, and read whole from where it
    // starts (offset) once it ends.
    let end = st.size
    if (end > 0) {
      const one = Buffer.allocUnsafe(1)
      readSync(fd, one, 0, 1, end - 1)
      if (one[0] !== 0x0a) end = lineStart(fd, end)
    }
    const offset = end
    const reads = new Map() // each track and account's read
    const live = new Map() // how many reads of each account are not stopped
    let active = 0
    let past = false // past now - 24h
    let bound = 0 // the highest edge of a read not stopped yet
    let bad = 0
    const open = (win, account) => {
      const read = { win, account, edge: pinning(), reach: 0, answered: false, done: false, rev: [] }
      reads.set(ledgerKey(win, account), read)
      live.set(account, (live.get(account) ?? 0) + 1)
      active++
      return read
    }
    const stop = (read) => {
      read.done = true
      live.set(read.account, live.get(read.account) - 1)
      active--
    }
    if (only !== undefined) for (const win of tracks) open(win, only)

    // one line, latest first: false when the whole read is done
    const take = (line) => {
      if (!line.trim()) return true
      const t = rowTime(line)
      // Under an edge or the bound, by time alone: nothing below it can be
      // kept, whatever wrote it — but a line a client reported is dated
      // where the client's call happened, not where the file has got to.
      if (Number.isFinite(t) && !rowReported(line)) {
        if (t < bound) {
          bound = 0
          for (const read of reads.values()) {
            if (read.done || !read.reach) continue
            if (t < read.reach) stop(read)
            else bound = Math.max(bound, read.reach)
          }
        }
        // A day back: an account with nothing answered and no edge in reach
        // is spending no window now, and nothing below can open one
        if (!past && t < lapsed) {
          past = true
          for (const read of reads.values()) if (!read.done && !read.reach && !read.answered) stop(read)
        }
        if (past && !active) return false
      }
      const account = ledgerLine(line, tracks)
      if (account === null) return true
      if (only !== undefined && account !== only) return true
      if (past && !live.get(account)) return true
      const got = ledgerOf(line, account, tracks)
      if (got === undefined) {
        bad++
        return true
      }
      if (got === null) return true
      let read = reads.get(ledgerKey(got.win, account))
      if (!read) {
        if (past) return true
        read = open(got.win, account)
      }
      if (read.done) return true
      read.rev.push(got.row)
      if (Number(got.row.status) === 200) read.answered = true
      if (!read.reach) {
        read.reach = read.edge(got.row)
        if (read.reach) bound = Math.max(bound, read.reach)
      }
      return true
    }

    // Lines are cut from bytes, not text, so that a character split across
    // two chunks is decoded whole.
    let pos = end
    let carry = Buffer.alloc(0)
    let going = true
    while (pos > 0 && going) {
      const len = Math.min(CHUNK, pos)
      pos -= len
      const buf = Buffer.allocUnsafe(len)
      readSync(fd, buf, 0, len, pos)
      if (chunks) chunks(1)
      const data = carry.length ? Buffer.concat([buf, carry]) : buf
      const first = pos > 0 ? data.indexOf(0x0a) : -1
      // the first line is begun in an earlier chunk, all but at the file's start
      if (pos > 0 && first < 0) {
        carry = data
        continue
      }
      carry = pos > 0 ? Buffer.from(data.subarray(0, first)) : Buffer.alloc(0)
      const lines = data.toString("utf8", first + 1).split("\n")
      for (let i = lines.length - 1; i >= 0 && going; i--) going = take(lines[i])
      if (going) yield
    }

    const rows = new Map()
    for (const [key, read] of reads) rows.set(key, read.rev.reverse())
    return { rows, bad, offset }
  } finally {
    closeSync(fd)
  }
}

// ledgerOn decodes what was appended to the ledger from offset to size, every
// account's rows of each of tracks, onto rows. It yields after every chunk,
// and returns where the next read goes on from: the start of a line still
// being written.
function* ledgerOn(path, offset, size, tracks, rows) {
  const CHUNK = 1 << 20
  const fd = openSync(path, "r")
  let bad = 0
  try {
    let pos = offset
    let carry = Buffer.alloc(0)
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos)
      const buf = Buffer.allocUnsafe(len)
      const n = readSync(fd, buf, 0, len, pos)
      if (n <= 0) break
      const from = pos - carry.length // where data starts in the file
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n)
      pos += n
      const end = data.lastIndexOf(0x0a)
      if (end < 0) {
        carry = Buffer.from(data)
        continue
      }
      for (const line of data.toString("utf8", 0, end).split("\n")) {
        if (!line.trim()) continue
        const account = ledgerLine(line, tracks)
        if (account === null) continue
        const got = ledgerOf(line, account, tracks)
        if (got === undefined) {
          bad++
          continue
        }
        if (got === null) continue
        const key = ledgerKey(got.win, account)
        let own = rows.get(key)
        if (!own) rows.set(key, (own = []))
        own.push(got.row)
      }
      carry = Buffer.from(data.subarray(end + 1))
      offset = from + end + 1
      yield
    }
    return { offset, bad }
  } finally {
    closeSync(fd)
  }
}

// ledgerPrune drops the rows of a chain under where it is read from (pinned),
// once it has doubled since the last time: the rows a read from the file's
// end would keep, so that an index read on for weeks holds days of rows.
// LEDGER_PRUNE.least is the rows a chain grows by before the first time; a
// test lowers it.
const LEDGER_PRUNE = { least: 4096 }
function ledgerPrune(held) {
  for (const [key, own] of held.rows) {
    const was = held.pruned.get(key) ?? 0
    if (own.length < 2 * was + LEDGER_PRUNE.least) continue
    const account = key.slice(key.indexOf("\n") + 1)
    const reach = pinned([...own].reverse(), account)
    const kept = reach ? own.filter((r) => !(Date.parse(r.t) < reach)) : own
    held.rows.set(key, kept)
    held.pruned.set(key, kept.length)
  }
}

// freeWindowIndex is the ledger at path read for win's track, as far as the
// file goes now: read on from where it stopped while the file has only
// grown, and read again from its end when it was replaced, cut or written
// over. A read already under way is shared. Its reads give the thread back
// every few MiB.
async function freeWindowIndex(path, st, now, win) {
  const tracks = LEDGER_TRACKS.some((w) => trackOf(w) === trackOf(win)) ? LEDGER_TRACKS : [win]
  const key = tracks === LEDGER_TRACKS ? path : `${path}|${trackOf(win)}`
  const going = ledgerReading.get(key)
  if (going) return going
  const read = (async () => {
    const held = ledgerHeld.get(key)
    const step = async (reader) => {
      let n = 0
      for (;;) {
        const next = reader.next()
        if (next.done) return next.value
        if (++n % 64 === 0) await new Promise((resolve) => setImmediate(resolve))
      }
    }
    const said = (bad) => {
      if (!bad) return
      console.error(
        `workbuddy: ${bad} whole line${bad === 1 ? "" : "s"} of ${path} could not be decoded ` +
          `(not the last line, so not a write in progress); the free-token window may read short`,
      )
    }
    if (held && held.ino === st.ino && st.size >= held.offset && lastByte(path, held.offset) === held.last) {
      if (st.size === held.offset) return held
      ledgerReads.appended++
      const got = await step(ledgerOn(path, held.offset, st.size, held.tracks, held.rows))
      held.offset = got.offset
      held.last = lastByte(path, got.offset)
      said(got.bad)
      ledgerPrune(held)
      return held
    }
    ledgerReads.count++
    const got = await step(ledgerBack(path, st, now, tracks, undefined, undefined))
    said(got.bad)
    const fresh = { ino: st.ino, offset: got.offset, last: lastByte(path, got.offset), tracks, rows: got.rows, pruned: new Map() }
    for (const [k, own] of fresh.rows) fresh.pruned.set(k, own.length)
    ledgerHeld.delete(key)
    ledgerHeld.set(key, fresh)
    // a ledger in another folder (a test's, or magpie's after a move) is
    // let go of once a few more are held
    while (ledgerHeld.size > 4) ledgerHeld.delete(ledgerHeld.keys().next().value)
    return fresh
  })()
  ledgerReading.set(key, read)
  try {
    return await read
  } finally {
    ledgerReading.delete(key)
  }
}

// lineStart is where the line that ends at end begins: just past the
// newline before it, or the file's start.
function lineStart(fd, end) {
  const CHUNK = 1 << 16
  let pos = end
  while (pos > 0) {
    const len = Math.min(CHUNK, pos)
    pos -= len
    const buf = Buffer.allocUnsafe(len)
    readSync(fd, buf, 0, len, pos)
    const nl = buf.lastIndexOf(0x0a)
    if (nl >= 0) return pos + nl + 1
  }
  return 0
}

// lastByte is the byte before offset in the file, which a file that has
// only grown still has: -1 at the file's start or when it cannot be read.
function lastByte(path, offset) {
  if (!(offset > 0)) return -1
  try {
    const fd = openSync(path, "r")
    try {
      const one = Buffer.allocUnsafe(1)
      return readSync(fd, one, 0, 1, offset - 1) === 1 ? one[0] : -1
    } finally {
      closeSync(fd)
    }
  } catch {
    return -1
  }
}

// pinned is where the chain of account's own rows (latest first) is read
// from: the time below which nothing is kept. 0 while the rows say nothing
// about it yet, and the read then goes to the file's start.
//
// A row whose time cannot be read is passed over rather than ending the
// chain there: one corrupt line used to cut it wherever it sat.
function pinned(rows, account) {
  const at = (r) => Date.parse(r?.t)
  const apart = (a, b) => a - b >= FREE_WINDOW_GAP
  // A refusal names where a window ended, and the next request opened
  // another. The loop walks oldest to newest and overwrites `denied`, so the
  // one kept is the *newest* readable refusal in the chain, not the earliest:
  // a later refusal is nearer to now, and its reset is the tighter bound on
  // where the chain can be read from. A refusal whose reset has already been
  // passed by a newer one therefore loses, which is what we want — the old
  // `reset < newest` test that used to guard this is gone, the overwrite does
  // the same job and keeps the latest.
  let denied = null
  for (let i = rows.length - 1; i >= 0; i--) {
    const reset = Number(rows[i]?.status) === 429 ? resetOf(rows[i]) : NaN
    if (Number.isFinite(reset)) denied = reset
  }
  if (denied !== null) return denied - FREE_WINDOW_LEAD
  // A day's gap between two answered rows ended every window before it, and
  // the day before the later row is where the span's reading of the rows
  // above it begins. The rows come latest first, so each is compared with the
  // one read before it — the row after it in time, `later`.
  let later = null
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    const t = at(r)
    if (!Number.isFinite(t)) continue
    if (Number(r.status) !== 200) continue
    if (later === null) {
      later = t
      continue
    }
    if (apart(t, later)) return later - FREE_WINDOW_LEAD
    later = t
  }
  // no edge among these rows: the read goes on to the file's start, which is
  // the whole ledger — the only place a chain needs nothing before it
  return 0
}

// pinning is pinned read a row at a time: it is handed the account's own
// rows latest first, as ledgerBack reads them, and answers each with what
// pinned would answer for every row handed so far — in constant time.
//
// The ledger's reader used to call pinned on its whole chain after each row, and
// pinned walks the chain, so a chain with no edge in it cost the square of
// its rows: 10.5 s for 16,000 rows on mote, a minute and more for an account
// a server spends on all day (a call a minute is 43,000 rows in a month).
// That ran on the plugin host's one thread at every usage read, and the
// ledger changes with every call, so nothing held it over: the host sat at
// 99% CPU and every session through it stalled (xmoon76 on Discord, the
// China build's window being read since 0.2.12).
//
// It holds because the rows only ever grow at their oldest end, and pinned
// was asked only while it answered 0 — no readable refusal and no day's gap
// among the rows so far — so the one new thing a row can bring is:
//
//   - a refusal with a readable reset: the newest such is the first read,
//     and pinned answers it whatever else the rows hold, once a row that is
//     not a refusal follows (the reader asked pinned for those alone);
//   - a day's gap between it and the oldest answered row before it, the only
//     pair of answered rows not already looked at. pinned answers that with
//     the older row of the pair, this one.
function pinning() {
  let denied = null // the newest readable refusal's reset
  let oldest = null // the oldest answered row's time so far
  return (row) => {
    const status = Number(row?.status)
    if (status === 429) {
      if (denied === null) {
        const reset = resetOf(row)
        if (Number.isFinite(reset)) denied = reset
      }
      return 0
    }
    if (denied !== null) return denied - FREE_WINDOW_LEAD
    if (status !== 200) return 0
    const t = Date.parse(row?.t)
    if (!Number.isFinite(t)) return 0
    if (oldest !== null && oldest - t >= FREE_WINDOW_GAP) return t - FREE_WINDOW_LEAD
    oldest = t
    return 0
  }
}


function cnEstimateOption() {
  const size = `${CN_FLASH_CAP / 1e6}M`
  return {
    key: CN_ESTIMATE,
    label: "Count deepseek-v4.1-flash's daily tokens",
    description: `For accounts used only through this magpie. Counts deepseek-v4.1-flash tokens from this computer's usage against the ${size} a day WorkBuddy was measured to allow, so an account's usage cap stops the model before WorkBuddy refuses it. Use elsewhere isn't counted.`,
    labels: {
      zh: "统计 deepseek-v4.1-flash 每日 token",
      "zh-TW": "統計 deepseek-v4.1-flash 每日 token",
      ja: "deepseek-v4.1-flash の 1 日の token を数える",
      de: "Tägliche Tokens von deepseek-v4.1-flash zählen",
    },
    descriptions: {
      zh: `只适用于仅通过本机 magpie 使用的账号。按本机用量统计 deepseek-v4.1-flash 的 token，对照实测的每日 ${size} 上限，账号的用量上限会在 WorkBuddy 拒绝之前停用这个模型。在别处的用量不计入。`,
      "zh-TW": `只適用於僅透過本機 magpie 使用的帳號。依本機用量統計 deepseek-v4.1-flash 的 token，對照實測的每日 ${size} 上限，帳號的用量上限會在 WorkBuddy 拒絕之前停用這個模型。在別處的用量不計入。`,
      ja: `この magpie だけで使うアカウント向けです。このコンピューターの使用量から deepseek-v4.1-flash の token を数え、実測の 1 日 ${size} に対して表示するので、WorkBuddy に断られる前にアカウントの使用上限でモデルを止められます。ほかでの使用は数えません。`,
      de: `Nur für Konten, die allein über dieses magpie genutzt werden. Zählt die Tokens von deepseek-v4.1-flash aus der Nutzung dieses Computers gegen die gemessenen ${size} pro Tag, sodass die Nutzungsgrenze des Kontos das Modell stoppt, bevor WorkBuddy ablehnt. Nutzung anderswo wird nicht gezählt.`,
    },
  }
}

export {
  CN_FLASH_CAP, CN_WINDOWS, CN_ESTIMATE, cnWindows, cnEstimateOption,
  FREE_WINDOW_AI, aiWindowApplies, freeWindowRows, freeWindowOf, routedWindowOf,
};
