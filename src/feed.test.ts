// Run with `orca plugin test .` (Node). The panel's agent feed over a stubbed Orca host.
import { assert, test } from 'orca/testing'
import { AgentFeed } from './feed'
import type { HostLike } from './feed'

function ws(id: string, likelyAgents: boolean) {
  return { id, name: id.toUpperCase(), kind: 'worktree', branch: null, hostId: 'local', likelyAgents }
}

function stub(workspaces: unknown[], remote: unknown, perWorkspace: Record<string, unknown[]> = {}) {
  const asked: string[] = []
  const host: HostLike = {
    host: {
      has: () => true,
      call: async (_method: string, params?: unknown) => {
        const id = (params as { workspaceId?: string } | undefined)?.workspaceId ?? '(focused)'
        asked.push(id)
        return { agents: perWorkspace[id] ?? [] }
      }
    },
    on: () => undefined,
    plugin: {
      request: async (name: string) => (name === 'pixel.listWorkspaces' ? { workspaces } : remote)
    }
  }
  return { host, asked }
}

const working = (terminalId: string) => ({ terminalId, title: 'Claude Code', agent: 'claude', state: 'working', stateStartedAt: Date.now() - 1000 })

test('every workspace is reachable, but only those with a terminal are read', async () => {
  const list = Array.from({ length: 46 }, (_, i) => ws(`w${i}`, i === 40))
  const { host, asked } = stub(list, { hosts: [], agents: [] }, { w40: [working('t40')] })
  const feed = new AgentFeed(host, [false, false, true])
  await feed.refresh()
  assert.deepEqual(asked.sort(), ['(focused)', 'w40'])
  assert.equal(feed.count, 1)
})

test('when Orca rate-limits the panel, known agents stay and the feed waits as asked', async () => {
  let limited = false
  const { host } = stub([ws('w1', true), ws('w2', true)], { hosts: [], agents: [] }, { w1: [working('t1')], w2: [working('t2')] })
  const call = host.host.call
  host.host.call = async (method: string, params?: unknown) => {
    if (limited && (params as { workspaceId?: string } | undefined)?.workspaceId === 'w2') throw Object.assign(new Error('too many'), { code: 'rate_limited', retryAfterMs: 60000 })
    return call(method, params)
  }
  const feed = new AgentFeed(host, [false, false, true])
  await feed.refresh()
  assert.equal(feed.count, 2)
  limited = true
  await feed.refresh()
  assert.equal(feed.count, 2) // t2 was not read this time, but it is still there
  assert.equal(feed.error, null)
  feed.stop()
})

test('agents on a paired server join the office with their host and never borrow the focused workspace', async () => {
  const remote = {
    hosts: [{ id: 'e1', name: 'MacMini', ok: true, stale: false, truncated: false, agents: 1 }],
    agents: [{ key: 'r:e1:abc', host: 'MacMini', kind: 'claude', chat: false, state: 'working', title: 'Fix login', workspaceName: 'login', updatedAt: Date.now() - 5000 }]
  }
  const { host } = stub([ws('w1', true)], remote, { w1: [working('t1')] })
  const feed = new AgentFeed(host, [false, false, true])
  feed.context = { workspaceId: 'w1', displayName: 'W1', branch: '' }
  await feed.refresh()
  const views = feed.views(Date.now())
  const mini = views.find((v) => v.key === 'r:e1:abc')
  assert.ok(mini)
  assert.equal(mini.host, 'MacMini')
  assert.equal(mini.workspaceId, null)
  assert.equal(mini.workspaceName, 'login')
  assert.equal(mini.terminalId, null)
  assert.equal(views.find((v) => v.key === 't1')?.host, null)
  assert.deepEqual(feed.hosts.map((h) => h.name), ['MacMini'])
})

test("agents on a paired server sit in the remote room; this computer's agents use it only when their room is full", async () => {
  const remoteAgent = (n: number) => ({ key: `r:e1:${n}`, host: 'MacMini', kind: 'claude', chat: false, state: 'working', title: '', workspaceName: 'x', updatedAt: Date.now() })
  const remote = { hosts: [{ id: 'e1', name: 'MacMini', ok: true, stale: false, truncated: false, agents: 1 }], agents: [remoteAgent(1)] }
  // desks 0 and 1 are the dev room, 2 and 3 the remote room
  const { host } = stub([ws('w1', true)], remote, { w1: [working('t1'), working('t2'), working('t3')] })
  const feed = new AgentFeed(host, [false, false, true, true])
  await feed.refresh()
  const desk = new Map(feed.views(Date.now()).map((v) => [v.key, v.deskIndex]))
  assert.equal(desk.get('r:e1:1'), 2)
  assert.deepEqual([desk.get('t1'), desk.get('t2'), desk.get('t3')], [0, 1, 3])
})
