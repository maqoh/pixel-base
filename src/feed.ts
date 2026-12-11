// Live agent data from Orca (Phase 4).
//
// Rules this module follows (from the Pixel Base plan):
//  - Only what Orca reports is shown: no invented agents and no guessed "thinking" state.
//  - `agents.list` is the source of truth; `agent.status.changed` / `workspace.changed` events only
//    tell us *when* to look again (and carry the outcome of a finished run).
//  - No AI/API calls of any kind: this is a read-only mirror of Orca's own agent runtime.

import { STATUS_COLOR } from './character'
import type { VisualStatus } from './character'

export type OrcaState = 'working' | 'blocked' | 'waiting' | 'done'

/** One line of the ACTIVITY dock: a state change Orca reported (or, in demo mode, a simulated one). */
export interface ActivityItem {
  /** Epoch milliseconds: for real agents the time Orca says the state began. */
  t: number
  label: string
  text: string
  color: string
}

export const ACTIVITY_MAX = 30

/** Newest first, capped. */
export function pushActivity(list: ActivityItem[], item: ActivityItem): void {
  list.push(item)
  list.sort((a, b) => b.t - a.t)
  if (list.length > ACTIVITY_MAX) list.length = ACTIVITY_MAX
}

function activityFor(raw: OrcaState, task: string, outcome: string | undefined): { text: string; status: VisualStatus } {
  switch (raw) {
    case 'working':
      return { text: task ? `is working on: ${task}` : 'started working', status: 'working' }
    case 'waiting':
      return { text: 'is waiting for you', status: 'waiting' }
    case 'blocked':
      return { text: 'is blocked', status: 'blocked' }
    case 'done':
      return outcome === 'failure'
        ? { text: `failed${task ? `: ${task}` : ''}`, status: 'failed' }
        : { text: `finished${task ? `: ${task}` : ''}`, status: 'completed' }
  }
}

export interface RawAgent {
  terminalId: string | null
  title: string | null
  agent: string | null
  state: OrcaState
  stateStartedAt: number
  sessionId?: string | null
  task?: { title: string } | null
}

/** The slice of `window.orca` Pixel Base uses. */
export interface HostLike {
  host: {
    has(method: string): boolean
    call(method: string, params?: unknown): Promise<unknown>
  }
  on(event: string, handler: (payload: never) => unknown): { dispose(): void } | void
  /** Talks to this plugin's own worker (`plugin.request`); absent in a plain browser. */
  plugin?: { request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<unknown> }
}

/** A workspace (worktree, folder or bot home) as the plugin worker lists it. */
export interface WorkspaceInfo {
  id: string
  name: string
  kind: string
  branch: string | null
  hostId?: string | null
  /** False when Orca says the workspace has no terminal, so no agent can run there. */
  likelyAgents?: boolean
}

/** An agent on a paired Orca server (another computer), as the plugin worker reports it. */
export interface RemoteAgentInfo {
  key: string
  host: string
  kind: string
  chat: boolean
  state: OrcaState
  title: string
  workspaceName: string
  updatedAt: number
}

/** A paired Orca server and whether it answered. */
export interface RemoteHostInfo {
  id: string
  name: string
  ok: boolean
  stale: boolean
  truncated: boolean
  agents: number
}

/** The focused workspace as Orca last reported it. */
export interface WorkspaceContext {
  workspaceId?: string
  displayName: string
  branch: string
}

export interface AgentView {
  key: string
  /** The terminal Orca says the agent runs in (needed to focus it), if reported. */
  terminalId: string | null
  /** The workspace the agent belongs to, when known. */
  workspaceId: string | null
  workspaceName: string
  /** The paired Orca server the agent runs on; null for this computer. */
  host: string | null
  name: string
  kind: string
  title: string
  task: string
  raw: OrcaState
  since: number
  status: VisualStatus
  /** Index into DESKS, or -1 when every desk is taken. */
  deskIndex: number
}

const COMPLETED_FOR = 3 // seconds a finished agent shows the check mark
const CELEBRATE_FOR = 2.5 // seconds of celebration after a successful run

/**
 * Orca only reports working / blocked / waiting / done. Pixel Base adds two *illustrative* states
 * derived from `done`: a short "completed" beat, a celebration after a clean run, then idle.
 */
export function visualStatus(raw: OrcaState, since: number, outcome: string | undefined, now: number): VisualStatus {
  switch (raw) {
    case 'working':
      return 'working'
    case 'blocked':
      return 'blocked'
    case 'waiting':
      return 'waiting'
    case 'done': {
      const age = (now - since) / 1000
      // Only an outcome Orca explicitly reports as a failure makes the character cry.
      if (age < COMPLETED_FOR) return outcome === 'failure' ? 'failed' : 'completed'
      const clean = outcome === undefined || outcome === 'success' || outcome === 'unconfirmed'
      if (clean && age < COMPLETED_FOR + CELEBRATE_FOR) return 'celebrating'
      return 'idle'
    }
  }
}

interface Rec {
  key: string
  terminalId: string | null
  workspaceId: string | null
  workspaceName: string
  host: string | null
  order: number
  kind: string
  title: string
  task: string
  raw: OrcaState
  since: number
  deskIndex: number
}

const POLL_MS = 15000 // safety net; events normally trigger refreshes much sooner
const READ_PARALLEL = 4 // agents.list calls at a time (Orca rate-limits a panel's calls)

interface Found {
  raw: RawAgent
  ws: WorkspaceInfo | null
  /** Set for an agent on a paired server: it never borrows the focused workspace. */
  remote?: { host: string; workspaceName: string }
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export class AgentFeed {
  /** Called whenever the agent list, a state or the workspace label changed. */
  onChange: () => void = () => {}
  workspaceLabel: string | null = null
  /** State changes Orca reported, newest first. */
  readonly activity: ActivityItem[] = []
  /** The focused workspace's id, name and branch (for "Open workspace"). */
  context: WorkspaceContext | null = null
  /** The last failure to read agents (cleared by the next successful read). */
  error: string | null = null
  /** False when Orca refused the event subscription: we then poll every few seconds instead. */
  eventsOk = true
  live = false
  /** Paired Orca servers and whether they answered (empty when there are none). */
  hosts: RemoteHostInfo[] = []

  private readonly recs = new Map<string, Rec>()
  private readonly outcomes = new Map<string, string>()
  private readonly disposers: Array<() => void> = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private poll: ReturnType<typeof setInterval> | undefined
  private busy = false
  private again = false
  private counter = 0
  /** Orca asked us to slow down (`rate_limited`): no reads before this time. */
  private pauseUntil = 0
  /** Workspaces an event named since the last refresh: always read, even if they looked idle. */
  private readonly hinted = new Set<string>()

  private readonly orca: HostLike
  /** One entry per desk: true for a desk in the remote room (home of agents on paired servers). */
  private readonly deskRemote: boolean[]

  constructor(orca: HostLike, deskRemote: boolean[] | number) {
    this.orca = orca
    this.deskRemote = typeof deskRemote === 'number' ? Array.from({ length: deskRemote }, () => false) : deskRemote
  }

  /** Subscribes and loads the first list. Resolves false when this Orca cannot list agents. */
  async start(): Promise<boolean> {
    if (!this.orca.host.has('agents.list')) {
      this.error = 'This Orca version cannot list agents'
      return false
    }
    this.live = true
    try {
      const sub = this.orca.on('agent.status.changed', ((e: { terminalId?: string; workspaceListId?: string; mainAgent?: { outcome?: string } }) => {
        if (e.terminalId && e.mainAgent?.outcome) this.outcomes.set(e.terminalId, e.mainAgent.outcome)
        if (e.workspaceListId) this.hinted.add(e.workspaceListId)
        this.scheduleRefresh()
      }) as never)
      if (sub) this.disposers.push(() => sub.dispose())
      const ws = this.orca.on('workspace.changed', ((e: { context?: WorkspaceContext | null }) => {
        this.workspaceLabel = e?.context?.displayName ?? null
        this.context = e?.context ?? null
        this.scheduleRefresh()
      }) as never)
      if (ws) this.disposers.push(() => ws.dispose())
    } catch {
      // No agent:read approval for events: fall back to polling faster.
      this.eventsOk = false
      for (const d of this.disposers.splice(0)) d()
    }
    this.poll = setInterval(() => {
      if (!document.hidden) this.scheduleRefresh()
    }, this.eventsOk ? POLL_MS : 4000)
    await this.refresh()
    return true
  }

  stop(): void {
    for (const d of this.disposers.splice(0)) d()
    clearTimeout(this.timer)
    clearInterval(this.poll)
    this.live = false
    this.recs.clear()
  }

  scheduleRefresh(delayMs = 150): void {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.refresh(), delayMs)
  }

  /** Workspaces known to Orca (via the worker); null when the worker cannot be reached. */
  workspaces: WorkspaceInfo[] | null = null

  private async loadWorkspaces(): Promise<WorkspaceInfo[] | null> {
    if (!this.orca.plugin?.request) return null
    try {
      const out = (await this.orca.plugin.request('pixel.listWorkspaces', {}, { timeoutMs: 6000 })) as { workspaces?: WorkspaceInfo[] }
      return Array.isArray(out?.workspaces) ? out.workspaces : null
    } catch {
      return null // no worker (e.g. workspace access not approved): fall back to the focused workspace
    }
  }

  private async loadRemote(): Promise<{ hosts: RemoteHostInfo[]; agents: RemoteAgentInfo[] } | null> {
    if (!this.orca.plugin?.request) return null
    try {
      const out = (await this.orca.plugin.request('pixel.remoteAgents', {}, { timeoutMs: 12000 })) as { hosts?: RemoteHostInfo[]; agents?: RemoteAgentInfo[] }
      return { hosts: Array.isArray(out?.hosts) ? out.hosts : [], agents: Array.isArray(out?.agents) ? out.agents : [] }
    } catch {
      return null // an older worker or a worker error: keep what we had
    }
  }

  async refresh(): Promise<void> {
    if (this.busy) {
      this.again = true
      return
    }
    const wait = this.pauseUntil - Date.now()
    if (wait > 0) {
      clearTimeout(this.timer)
      this.timer = setTimeout(() => void this.refresh(), wait)
      return
    }
    this.busy = true
    try {
      const remotePromise = this.loadRemote()
      this.workspaces = await this.loadWorkspaces()
      const found: Found[] = []
      let successes = 0
      let failures = 0
      let lastError: unknown = null
      const read = async (ws: WorkspaceInfo | null): Promise<void> => {
        if (this.pauseUntil > Date.now()) {
          failures++
          return
        }
        try {
          const res = (await this.orca.host.call('agents.list', ws ? { workspaceId: ws.id } : {})) as { agents?: RawAgent[] }
          successes++
          for (const raw of res.agents ?? []) found.push({ raw, ws })
        } catch (error) {
          failures++
          lastError = error // one workspace failing must not hide the others
          const e = error as { code?: string; retryAfterMs?: number }
          if (e?.code === 'rate_limited') this.pauseUntil = Date.now() + Math.max(500, Math.min(30000, e.retryAfterMs ?? 2000))
        }
      }
      // Every workspace where Orca says a terminal is open (bots included), every one an event
      // named, plus the focused one as a safety net.
      const focused = this.workspaces?.find((w) => w.name === this.context?.displayName) ?? null
      const hinted = new Set(this.hinted)
      this.hinted.clear()
      const targets = (this.workspaces ?? []).filter((w) => w.likelyAgents !== false || hinted.has(w.id) || w === focused)
      await Promise.all([read(null), eachLimited(targets, READ_PARALLEL, read)])
      if (this.pauseUntil > Date.now()) {
        // Look again once Orca allows it; hinted workspaces that were not read stay hinted.
        for (const id of hinted) this.hinted.add(id)
        this.scheduleRefresh(this.pauseUntil - Date.now())
      }
      if (successes === 0 && this.recs.size === 0) throw lastError ?? new Error('could not read agents')
      // A slow or sleeping server must not hold up this computer's agents: use the last list and look again when it answers.
      const remote = await Promise.race([remotePromise, new Promise<undefined>((r) => setTimeout(() => r(undefined), 1500))])
      if (remote === undefined) void remotePromise.then((late) => late && this.scheduleRefresh())
      if (remote) {
        this.hosts = remote.hosts
        this.remoteFound = remote.agents.map((r) => this.fromRemote(r))
      }
      found.push(...this.remoteFound)
      this.error = null
      // After a partial read, keep agents that were not seen rather than make them vanish.
      this.reconcile(found, focused, failures > 0)
    } catch (error) {
      this.error = describe(error)
    } finally {
      this.busy = false
      this.onChange()
      if (this.again) {
        this.again = false
        this.scheduleRefresh()
      }
    }
  }

  /** The last remote agents (kept when one request fails; the worker itself drops a server that stays away). */
  private remoteFound: Found[] = []

  /**
   * A remote agent as a list entry. Orca's CLI gives no start time for a state, only when the agent
   * last changed: a state's start is when Pixel Base first saw it (or that last change, at first sight).
   */
  private fromRemote(r: RemoteAgentInfo): Found {
    const prev = this.recs.get(r.key)
    const now = Date.now()
    const since = prev ? (prev.raw === r.state ? prev.since : now) : Math.min(r.updatedAt || now, now)
    return {
      raw: { terminalId: null, title: r.title, agent: r.kind, state: r.state, stateStartedAt: since, sessionId: r.key, task: null },
      ws: null,
      remote: { host: r.host, workspaceName: r.workspaceName }
    }
  }

  private reconcile(list: Found[], focused: WorkspaceInfo | null, partial = false): void {
    const seen = new Set<string>()
    // Workspace-specific reads come first so a duplicate from the unscoped (focused) read never wins.
    const ordered = [...list].sort((a, b) => Number(!!b.ws) - Number(!!a.ws))
    for (const { raw: a, ws: known, remote } of ordered) {
      const ws = remote ? null : (known ?? focused)
      const key = a.terminalId ?? a.sessionId ?? `${ws?.id ?? ''}:${a.agent ?? 'agent'}:${a.title ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      let rec = this.recs.get(key)
      let created = false
      if (!rec) {
        created = true
        rec = {
          key,
          terminalId: null,
          workspaceId: null,
          workspaceName: '',
          host: null,
          order: this.counter++,
          kind: '',
          title: '',
          task: '',
          raw: a.state,
          since: a.stateStartedAt,
          deskIndex: -1
        }
        this.recs.set(key, rec)
      }
      const changed = !created && rec.raw !== a.state
      rec.workspaceId = ws?.id ?? null
      rec.workspaceName = remote ? remote.workspaceName : (ws?.name ?? '')
      rec.host = remote ? remote.host : null
      rec.terminalId = a.terminalId
      rec.kind = a.agent ?? 'agent'
      rec.title = a.title ?? ''
      rec.task = a.task?.title ?? ''
      rec.raw = a.state
      rec.since = a.stateStartedAt
      if (created || changed) {
        const what = activityFor(a.state, rec.task, this.outcomes.get(key))
        const label = (rec.workspaceName || rec.kind || 'agent').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 9) || 'AGENT'
        pushActivity(this.activity, { t: a.stateStartedAt, label, text: what.text, color: STATUS_COLOR[what.status] })
      }
      if (a.state !== 'done') this.outcomes.delete(key)
    }
    for (const [key, rec] of [...this.recs]) {
      if (seen.has(key)) continue
      // A remote agent's list is complete whenever it arrives; a local one may just not have been read.
      if (partial && rec.host === null) continue
      this.recs.delete(key)
    }
    this.assignDesks()
  }

  /**
   * Stable desks: an agent keeps its desk while it exists. A newcomer takes the lowest free desk in
   * its home room (the dev room for this computer, the remote room for a paired server), else any
   * free desk. When the office is full, an agent that is busy (working / waiting / blocked) takes
   * the desk of the agent that has been idle the longest, home room first, so the people doing
   * something are always visible. A busy agent at home also moves a guest out of its home room.
   */
  private assignDesks(): void {
    const owner = new Map<number, Rec>()
    for (const r of this.recs.values()) if (r.deskIndex >= 0) owner.set(r.deskIndex, r)
    const busy = (r: Rec): boolean => r.raw !== 'done'
    const home = (r: Rec, desk: number): boolean => this.deskRemote[desk] === (r.host !== null)
    const waiting = [...this.recs.values()].filter((r) => r.deskIndex < 0).sort((a, b) => Number(busy(b)) - Number(busy(a)) || a.order - b.order)
    const desks = this.deskRemote.map((_, i) => i)
    // First every newcomer that finds a free desk in its home room, so no one is a guest needlessly.
    for (const r of waiting) {
      const desk = desks.find((i) => !owner.has(i) && home(r, i)) ?? -1
      if (desk >= 0) {
        r.deskIndex = desk
        owner.set(desk, r)
      }
    }
    for (const r of waiting) {
      if (r.deskIndex >= 0) continue
      const free = desks.filter((i) => !owner.has(i))
      let desk = -1
      if (busy(r)) {
        // An idle agent at a desk in this agent's home room (a guest first), else any idle agent.
        const idle = [...owner.values()].filter((o) => !busy(o))
        const order = (o: Rec): number => (home(r, o.deskIndex) ? (home(o, o.deskIndex) ? 1 : 0) : 2)
        const victim = idle.sort((a, b) => order(a) - order(b) || a.since - b.since)[0]
        if (victim && (order(victim) === 0 || free.length === 0)) {
          desk = victim.deskIndex
          victim.deskIndex = -1
          owner.delete(desk)
        }
      }
      if (desk < 0) desk = free.find((i) => !owner.has(i)) ?? -1
      if (desk >= 0) {
        r.deskIndex = desk
        owner.set(desk, r)
      }
    }
  }

  get count(): number {
    return this.recs.size
  }

  /** Agents that did not get a desk because the office is full. */
  get overflow(): number {
    let n = 0
    for (const r of this.recs.values()) if (r.deskIndex < 0) n++
    return n
  }

  views(now: number): AgentView[] {
    const recs = [...this.recs.values()].sort((a, b) => a.order - b.order)
    const seenNames = new Map<string, number>()
    return recs.map((r) => {
      // Named after the workspace the agent belongs to ("JACKIE"), else after the agent's kind.
      const label = r.workspaceName || r.kind || 'agent'
      const base = label.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'AGENT'
      const n = (seenNames.get(base) ?? 0) + 1
      seenNames.set(base, n)
      const name = (n > 1 ? `${base.slice(0, 7)} ${n}` : base).slice(0, 9)
      return {
        key: r.key,
        terminalId: r.terminalId,
        workspaceId: r.workspaceId,
        workspaceName: r.workspaceName,
        host: r.host,
        name,
        kind: r.kind,
        title: r.title,
        task: r.task,
        raw: r.raw,
        since: r.since,
        status: visualStatus(r.raw, r.since, this.outcomes.get(r.key), now),
        deskIndex: r.deskIndex
      }
    })
  }
}

function describe(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { code?: string; message?: string }
    return e.code ? `${e.code}${e.message ? `: ${e.message}` : ''}` : (e.message ?? 'unknown error')
  }
  return String(error)
}
