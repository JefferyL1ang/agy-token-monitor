// ============================================================================
// [MODIFIED BEGIN] 2026-11-20 15:40:53
// Description: Add v0.5.1 backend optimization & feature tests covering A1
// swarm lookup equivalence, A2 zero-clone immutable summaries cache, A3 watcher
// pruning, B1 Windows atomic-write fallback, and C1 byWorkspace aggregation.
// ============================================================================

import assert from 'node:assert/strict';
// ============================================================================
// [MODIFIED BEGIN] 2026-12-14 16:52:19
// Description: Import child_process, net, vm, fs/os/path helpers, SQLite timeout
// symbols, and net_proxy async exports for v0.5.5 regression tests.
// ============================================================================
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  DEFAULT_FAILED_LOOKUP_COOLDOWN_MS,
  createSystemProxyManager,
  resolveProxyConfigAsync,
} from '../sidecars/monitor_pane/net_proxy.mjs';
import {
  DEFAULT_PREFS,
  LEDGER_SCHEMA_VERSION,
  MODEL_PRICING_CATALOG,
  SQLITE_READONLY_TIMEOUT_MS,
  VALID_MODEL_NAME_MODES,
  analyzeConversation,
  clearParserCache,
  createMetadataStore,
  createUsageLedger,
  findSwarmMembership,
  parseConversationDb,
  parseTranscript,
  readConversationSummariesBundle,
  resolveChildrenAndSwarm,
  resolveConversationPaths,
  summarizeGlobalAndRecent,
  syncWatchState,
  writeAtomicJsonSafe,
} from '../sidecars/monitor_pane/parser.mjs';
// ============================================================================
// [MODIFIED END] 2026-12-14 16:52:19
// ============================================================================

function makeTempDir(prefix = 'agy-tm-v051-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeTranscript(appDataDir, convId, steps) {
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const lines = steps.map((s) => JSON.stringify(s)).join('\n') + '\n';
  const transcriptPath = join(logsDir, 'transcript.jsonl');
  writeFileSync(transcriptPath, lines, 'utf-8');
  return transcriptPath;
}

function writeSwarmRoster(appDataDir, coordId, roster) {
  const swarmDir = join(appDataDir, 'brain', coordId, '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  const membersPath = join(swarmDir, 'members.json');
  writeFileSync(membersPath, JSON.stringify(roster, null, 2), 'utf-8');
  return membersPath;
}

function createSummariesDb(appDataDir, rows = [], parentRows = []) {
  mkdirSync(appDataDir, { recursive: true });
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT
      );
      CREATE TABLE IF NOT EXISTS conversation_parents (
        conversation_id TEXT,
        parent_id TEXT
      );
    `);
    const insRow = db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, workspace_uris, agent_name, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (const r of rows) {
      insRow.run(
        r.conversation_id,
        r.title || '',
        r.preview || '',
        r.workspace_uris || '',
        r.agent_name || '',
        r.parent_conversation_id || '',
      );
    }
    const insParent = db.prepare(
      'INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)',
    );
    for (const p of parentRows) {
      insParent.run(p.conversation_id, p.parent_id);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

test('A1: findSwarmMembership & resolveChildrenAndSwarm equivalence across coordinator, worker, and plain conv', () => {
  clearParserCache();
  const appData = makeTempDir('agy-tm-a1-');
  try {
    const coordId = '11111111-1111-4111-8111-111111111111';
    const workerAliveId = '22222222-2222-4222-8222-222222222222';
    const workerKilledId = '33333333-3333-4333-8333-333333333333';
    const grandchildId = '44444444-4444-4444-8444-444444444444';
    const plainId = '55555555-5555-4555-8555-555555555555';
    const nowIso = new Date().toISOString();

    const membersPath = writeSwarmRoster(appData, coordId, {
      title: 'v051 Test Swarm',
      members: {
        'worker-alive': {
          conversation_id: workerAliveId,
          role: 'worker',
          model: 'gemini-4-neon',
          killed: false,
          phase: 'WORKING',
        },
        'worker-killed': {
          conversation_id: workerKilledId,
          role: 'worker',
          model: 'gemini-4-hydrogen',
          killed: true,
          phase: 'KILLED',
        },
      },
    });

    writeTranscript(appData, coordId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Start swarm' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        content: 'Coordinating',
        input_tokens: 1000,
        cache_read_tokens: 4000,
        output_tokens: 200,
      },
    ]);

    writeTranscript(appData, workerAliveId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Do worker job' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        content: 'Spawning helper',
        input_tokens: 500,
        cache_read_tokens: 1500,
        output_tokens: 100,
        tool_calls: [{ name: 'invoke_subagent', args: { Name: 'helper-sub', Role: 'helper' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: nowIso,
        status: 'DONE',
        content: `Spawned subagent ${grandchildId}`,
      },
    ]);

    writeTranscript(appData, workerKilledId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Old worker' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        content: 'Finished',
        input_tokens: 300,
        cache_read_tokens: 900,
        output_tokens: 50,
      },
    ]);

    writeTranscript(appData, grandchildId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Sub task' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        content: 'Sub done',
        input_tokens: 200,
        cache_read_tokens: 600,
        output_tokens: 40,
      },
    ]);

    writeTranscript(appData, plainId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Standalone' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        content: 'Done',
        input_tokens: 400,
        cache_read_tokens: 800,
        output_tokens: 80,
      },
    ]);

    // 1. Coordinator membership & children
    const coordMembership = findSwarmMembership(coordId, [appData]);
    assert.equal(coordMembership?.isCoordinator, true);
    assert.equal(coordMembership?.coordinatorId, coordId);

    const coordParsed = parseTranscript(coordId, resolveConversationPaths(coordId, [appData]));
    const coordRes = resolveChildrenAndSwarm(coordId, coordParsed, new Map(), [appData]);
    assert.equal(coordRes.swarmInfo?.isCoordinator, true);
    assert.equal(coordRes.directDescriptors.length, 2);
    const byId = new Map(coordRes.directDescriptors.map((d) => [d.conversationId, d]));
    assert.equal(byId.get(workerAliveId)?.killed, false);
    assert.equal(byId.get(workerKilledId)?.killed, true);

    // 2. Worker membership uses fallback; resolveChildrenAndSwarm reads only own roster (no sibling leak)
    const workerMembership = findSwarmMembership(workerAliveId, [appData]);
    assert.equal(workerMembership?.isCoordinator, false);
    assert.equal(workerMembership?.coordinatorId, coordId);
    assert.equal(workerMembership?.selfName, 'worker-alive');

    const workerParsed = parseTranscript(
      workerAliveId,
      resolveConversationPaths(workerAliveId, [appData]),
    );
    const workerRes = resolveChildrenAndSwarm(workerAliveId, workerParsed, new Map(), [appData]);
    assert.equal(workerRes.swarmInfo, null);
    assert.deepEqual(
      workerRes.directDescriptors.map((d) => d.conversationId),
      [grandchildId],
    );

    // 3. Plain conversation
    assert.equal(findSwarmMembership(plainId, [appData]), null);
    const plainParsed = parseTranscript(plainId, resolveConversationPaths(plainId, [appData]));
    const plainRes = resolveChildrenAndSwarm(plainId, plainParsed, new Map(), [appData]);
    assert.equal(plainRes.swarmInfo, null);
    assert.deepEqual(plainRes.directDescriptors, []);

    // 4. Full analyzeConversation on worker preserves swarm parent & title semantics
    const workerAnalysis = analyzeConversation(workerAliveId, {
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
    });
    assert.equal(workerAnalysis.isChildSession, true);
    assert.equal(workerAnalysis.childKind, 'swarm');
    assert.equal(workerAnalysis.parentConversationId, coordId);
    assert.match(workerAnalysis.title, /worker-alive/);

    // 5. A3 check on coordinator: _activeWatchIds excludes killed workers while keeping alive ones
    const coordAnalysis = analyzeConversation(coordId, {
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
    });
    assert.equal(coordAnalysis._activeWatchIds.includes(coordId), true);
    assert.equal(coordAnalysis._activeWatchIds.includes(workerAliveId), true);
    assert.equal(coordAnalysis._activeWatchIds.includes(grandchildId), true);
    assert.equal(coordAnalysis._activeWatchIds.includes(workerKilledId), false);

    // 6. Cached listAllSwarms invalidates immediately when members.json changes
    writeSwarmRoster(appData, coordId, {
      title: 'v051 Test Swarm',
      members: {
        'worker-alive': {
          conversation_id: workerAliveId,
          role: 'worker',
          model: 'gemini-4-neon',
          killed: true,
          phase: 'KILLED',
        },
        'worker-killed': {
          conversation_id: workerKilledId,
          role: 'worker',
          model: 'gemini-4-hydrogen',
          killed: true,
          phase: 'KILLED',
        },
      },
    });
    const bumpTime = new Date(Date.now() + 2000);
    utimesSync(membersPath, bumpTime, bumpTime);
    const updatedMembership = findSwarmMembership(workerAliveId, [appData]);
    assert.equal(updatedMembership?.selfMember?.killed, true);
  } finally {
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

test('A2: readConversationSummariesBundle returns zero-clone frozen cache hits and blocks mutation', () => {
  clearParserCache();
  const appData1 = makeTempDir('agy-tm-a2-1-');
  const appData2 = makeTempDir('agy-tm-a2-2-');
  try {
    const convA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const convB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sqA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    createSummariesDb(
      appData1,
      [
        {
          conversation_id: convA,
          title: 'Alpha Session',
          workspace_uris: JSON.stringify(['file:///F:/Projects/alpha-repo']),
        },
      ],
      [{ conversation_id: sqA, parent_id: convA }],
    );

    createSummariesDb(appData2, [
      {
        conversation_id: convB,
        title: 'Beta Session',
        workspace_uris: JSON.stringify(['file:///F:/Projects/beta-repo']),
      },
    ]);

    // Single-dir cache hit must return identical frozen reference (zero cloning)
    const b1 = readConversationSummariesBundle([appData1]);
    const b2 = readConversationSummariesBundle([appData1]);
    assert.strictEqual(b1, b2);
    assert.strictEqual(b1.byConvId, b2.byConvId);
    assert.strictEqual(b1.sideQuestionsByParent, b2.sideQuestionsByParent);
    assert.strictEqual(b1.sideQuestionParentById, b2.sideQuestionParentById);

    assert.equal(b1.byConvId.get(convA)?.title, 'Alpha Session');
    assert.equal(b1.byConvId.get(convA)?.workspace, 'alpha-repo');
    assert.equal(b1.sideQuestionsByParent.get(convA)?.length, 1);

    // Mutation attempts on cached Maps, entries, arrays, and bundle must throw TypeError
    assert.throws(() => b1.byConvId.set(convB, { title: 'Injected' }), TypeError);
    assert.throws(() => b1.byConvId.delete(convA), TypeError);
    assert.throws(() => b1.byConvId.clear(), TypeError);
    assert.throws(() => {
      b1.byConvId.get(convA).title = 'Tampered';
    }, TypeError);
    assert.throws(() => b1.sideQuestionsByParent.set(convB, []), TypeError);
    assert.throws(() => {
      b1.sideQuestionsByParent.get(convA).push({ conversationId: convB, title: '' });
    }, TypeError);
    assert.throws(() => {
      b1.byConvId = new Map();
    }, TypeError);

    // Multi-dir combined cache hit also returns identical frozen reference
    const m1 = readConversationSummariesBundle([appData1, appData2]);
    const m2 = readConversationSummariesBundle([appData1, appData2]);
    assert.strictEqual(m1, m2);
    assert.strictEqual(m1.byConvId, m2.byConvId);
    assert.equal(m1.byConvId.get(convA)?.workspace, 'alpha-repo');
    assert.equal(m1.byConvId.get(convB)?.workspace, 'beta-repo');
    assert.throws(() => m1.byConvId.set('dddddddd-dddd-4ddd-8ddd-dddddddddddd', {}), TypeError);

    // metadataStore.get reuses pre-fetched summariesMap cleanly
    const metadataStore = createMetadataStore({ disableAgentApi: true });
    const meta = metadataStore.get(convA, {
      schedule: false,
      appDataDirs: [appData1],
      summariesMap: b1.byConvId,
    });
    assert.equal(meta.title, 'Alpha Session');
    assert.equal(meta.workspace, 'alpha-repo');
  } finally {
    clearParserCache();
    rmSync(appData1, { recursive: true, force: true });
    rmSync(appData2, { recursive: true, force: true });
  }
});

test('A3: syncWatchState tracks only active IDs and prunes watcherLastStat & watcherSeenSteps', () => {
  const activeA = '10000000-0000-4000-8000-000000000001';
  const activeB = '10000000-0000-4000-8000-000000000002';
  const endedC = '10000000-0000-4000-8000-000000000003';

  const watched = new Set([activeA, endedC]);
  const statMap = new Map([
    [activeA, 'stat-a'],
    [endedC, 'stat-c'],
  ]);
  const seenMap = new Map([
    [activeA, new Set([1, 2])],
    [endedC, new Set([1, 2, 3])],
  ]);

  syncWatchState(watched, statMap, seenMap, [activeA, activeB, 'invalid-id', '']);

  assert.deepEqual([...watched].sort(), [activeA, activeB].sort());
  assert.equal(statMap.has(activeA), true);
  assert.equal(statMap.get(activeA), 'stat-a');
  assert.equal(statMap.has(endedC), false);
  assert.equal(seenMap.has(activeA), true);
  assert.equal(seenMap.has(endedC), false);
});

test('B1: writeAtomicJsonSafe handles normal writes, Windows EPERM/EACCES/EBUSY fallbacks, and .tmp cleanup', () => {
  const dir = makeTempDir('agy-tm-b1-');
  try {
    // 1. Happy path atomic rename
    const normalPath = join(dir, 'state.json');
    const rNormal = writeAtomicJsonSafe(normalPath, { version: 1, ok: true }, { pretty: true });
    assert.equal(rNormal.ok, true);
    assert.equal(rNormal.usedFallback, false);
    assert.deepEqual(JSON.parse(readFileSync(normalPath, 'utf-8')), { version: 1, ok: true });
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.endsWith('.tmp')),
      [],
    );

    // 2. Retryable Windows lock codes fall back to direct write and clean up .tmp
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      const targetPath = join(dir, `fallback-${code}.json`);
      let unlinkCalls = 0;
      const res = writeAtomicJsonSafe(
        targetPath,
        { code, value: 42 },
        {
          tmpSuffix: `.test-${code}.tmp`,
          fsOps: {
            mkdirSync,
            writeFileSync,
            existsSync,
            unlinkSync(p) {
              unlinkCalls += 1;
              rmSync(p, { force: true });
            },
            renameSync() {
              const err = new Error(`Simulated ${code}`);
              err.code = code;
              throw err;
            },
          },
        },
      );
      assert.equal(res.ok, true);
      assert.equal(res.usedFallback, true);
      assert.equal(res.fallbackCode, code);
      assert.equal(unlinkCalls, 1);
      assert.deepEqual(JSON.parse(readFileSync(targetPath, 'utf-8')), { code, value: 42 });
      assert.equal(existsSync(`${targetPath}.test-${code}.tmp`), false);
    }

    // 3. Non-retryable rename error cleans up .tmp and rethrows
    const failPath = join(dir, 'fail.json');
    assert.throws(
      () =>
        writeAtomicJsonSafe(
          failPath,
          { bad: true },
          {
            tmpSuffix: '.fail.tmp',
            fsOps: {
              mkdirSync,
              writeFileSync,
              existsSync,
              unlinkSync(p) {
                rmSync(p, { force: true });
              },
              renameSync() {
                const err = new Error('Simulated ENOSPC');
                err.code = 'ENOSPC';
                throw err;
              },
            },
          },
        ),
      /ENOSPC/,
    );
    assert.equal(existsSync(`${failPath}.fail.tmp`), false);

    // 4. Verify main.mjs ledger flush throttle is within 5000..10000ms and pricing_sync.mjs uses writeAtomicJsonSafe
    const rootDir = join(fileURLToPath(new URL('..', import.meta.url)));
    const mainSrc = readFileSync(join(rootDir, 'sidecars', 'monitor_pane', 'main.mjs'), 'utf-8');
    const throttleMatch = mainSrc.match(/const\s+LEDGER_PERSIST_THROTTLE_MS\s*=\s*(\d+)/);
    assert.ok(throttleMatch, 'LEDGER_PERSIST_THROTTLE_MS should be defined in main.mjs');
    const throttleMs = Number(throttleMatch[1]);
    assert.ok(
      throttleMs >= 5000 && throttleMs <= 10000,
      `LEDGER_PERSIST_THROTTLE_MS (${throttleMs}) should be between 5000 and 10000`,
    );
    assert.match(mainSrc, /writeAtomicJsonSafe/);

    const pricingSrc = readFileSync(
      join(rootDir, 'sidecars', 'monitor_pane', 'pricing_sync.mjs'),
      'utf-8',
    );
    assert.match(pricingSrc, /writeAtomicJsonSafe/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('C1: summarizeGlobalAndRecent aggregates per-period byWorkspace with exact totals, cacheHitRatePct, sorting, and empty-key grouping', () => {
  clearParserCache();
  const appData = makeTempDir('agy-tm-c1-');
  try {
    const convAlpha1 = 'a1000000-0000-4000-8000-000000000001';
    const convAlpha2 = 'a2000000-0000-4000-8000-000000000002';
    const convBetaOld = 'b1000000-0000-4000-8000-000000000003';
    const convUngrouped = 'c1000000-0000-4000-8000-000000000004';

    const nowMs = Date.UTC(2026, 10, 20, 12, 0, 0); // 2026-11-20T12:00:00Z
    const todayIso = new Date(nowMs).toISOString();
    const tenDaysAgoIso = new Date(nowMs - 10 * 86400000).toISOString();

    createSummariesDb(appData, [
      {
        conversation_id: convAlpha1,
        title: 'Alpha 1',
        workspace_uris: JSON.stringify(['file:///F:/Work/project-alpha']),
      },
      {
        conversation_id: convAlpha2,
        title: 'Alpha 2',
        workspace_uris: JSON.stringify(['file:///F:/Work/project-alpha']),
      },
      {
        conversation_id: convBetaOld,
        title: 'Beta Old',
        workspace_uris: JSON.stringify(['file:///F:/Work/project-beta']),
      },
      {
        conversation_id: convUngrouped,
        title: 'No Workspace',
        workspace_uris: '',
      },
    ]);

    // Alpha 1 (today): high cost
    writeTranscript(appData, convAlpha1, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: todayIso,
        status: 'DONE',
        model: 'gemini-4-carbon',
        input_tokens: 100000,
        cache_read_tokens: 300000,
        output_tokens: 10000,
      },
    ]);
    // Alpha 2 (today): same workspace as Alpha 1, must merge
    writeTranscript(appData, convAlpha2, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: todayIso,
        status: 'DONE',
        model: 'gemini-4-carbon',
        input_tokens: 50000,
        cache_read_tokens: 150000,
        output_tokens: 5000,
      },
    ]);
    // Ungrouped (today): lower cost, empty workspace key ''
    writeTranscript(appData, convUngrouped, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: todayIso,
        status: 'DONE',
        model: 'gemini-4-hydrogen',
        input_tokens: 20000,
        cache_read_tokens: 80000,
        output_tokens: 2000,
      },
    ]);
    // Beta (10 days ago): highest cost overall, only appears in 30d and all
    writeTranscript(appData, convBetaOld, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: tenDaysAgoIso,
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 300000,
        cache_read_tokens: 700000,
        output_tokens: 30000,
      },
    ]);

    const metadataStore = createMetadataStore({ disableAgentApi: true });
    const ledger = createUsageLedger(null);
    const res = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs,
    });

    // todayByWorkspace mirrors periods.today.byWorkspace
    assert.deepEqual(res.todayByWorkspace, res.periods.today.byWorkspace);

    // Today has 2 workspaces: project-alpha (2 convs) then '' (1 conv)
    const todayWs = res.periods.today.byWorkspace;
    assert.equal(todayWs.length, 2);
    assert.equal(todayWs[0].workspace, 'project-alpha');
    assert.equal(todayWs[0].conversationsCount, 2);
    assert.equal(todayWs[0].stepsCount, 2);
    assert.equal(todayWs[0].inputTokens, 150000);
    assert.equal(todayWs[0].cacheReadTokens, 450000);
    assert.equal(todayWs[0].outputTokens, 15000);
    assert.equal(todayWs[0].totalTokens, 615000);
    assert.ok(Math.abs(todayWs[0].cacheHitRatePct - 75) < 1e-9);

    assert.equal(todayWs[1].workspace, '');
    assert.equal(todayWs[1].conversationsCount, 1);
    assert.equal(todayWs[1].totalTokens, 102000);
    assert.ok(Math.abs(todayWs[1].cacheHitRatePct - 80) < 1e-9);
    assert.ok(todayWs[0].costActual > todayWs[1].costActual);

    // 7d excludes project-beta (10 days ago); 30d & all include project-beta sorted first by cost
    assert.deepEqual(
      res.periods['7d'].byWorkspace.map((w) => w.workspace),
      ['project-alpha', ''],
    );
    assert.deepEqual(
      res.periods['30d'].byWorkspace.map((w) => w.workspace),
      ['project-beta', 'project-alpha', ''],
    );
    assert.deepEqual(
      res.periods.all.byWorkspace.map((w) => w.workspace),
      ['project-beta', 'project-alpha', ''],
    );

    // Conservation invariant across all 4 periods
    for (const key of ['today', '7d', '30d', 'all']) {
      const p = res.periods[key];
      const sumCost = p.byWorkspace.reduce((acc, w) => acc + w.costActual, 0);
      const sumTokens = p.byWorkspace.reduce((acc, w) => acc + w.totalTokens, 0);
      const sumConvs = p.byWorkspace.reduce((acc, w) => acc + w.conversationsCount, 0);
      const sumSteps = p.byWorkspace.reduce((acc, w) => acc + w.stepsCount, 0);
      assert.ok(Math.abs(sumCost - p.costActual) < 1e-9, `${key} cost mismatch`);
      assert.equal(sumTokens, p.totalTokens, `${key} tokens mismatch`);
      assert.equal(sumConvs, p.conversationsCount, `${key} conv count mismatch`);
      assert.equal(sumSteps, p.stepsCount, `${key} steps mismatch`);
    }
  } finally {
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

// ============================================================================
// [MODIFIED END] 2026-11-20 15:40:53
// ============================================================================


// ============================================================================
// [MODIFIED BEGIN] 2026-11-24 10:13:17
// Description: Add v0.5.4 C1+routed test verifying Ledger v6 byRawModel and
// Tab 2 byWorkspace/byModel 1e-9 conservation across canonical vs routed modes
// over multi-day spans and multiple workspaces.
// ============================================================================
test('v0.5.4 C1+routed: Ledger v6 byRawModel preserves exact byWorkspace and period totals across canonical vs routed modes', () => {
  assert.equal(LEDGER_SCHEMA_VERSION, 6);
  assert.deepEqual(VALID_MODEL_NAME_MODES, ['canonical', 'routed']);

  clearParserCache();
  const appData = makeTempDir('agy-tm-v054-c1-');
  try {
    const convA = 'a5400000-0000-4000-8000-000000000001';
    const convB = 'b5400000-0000-4000-8000-000000000002';
    const convC = 'c5400000-0000-4000-8000-000000000003';

    const nowMs = Date.UTC(2026, 10, 24, 12, 0, 0);

    createSummariesDb(appData, [
      {
        conversation_id: convA,
        title: 'Alpha Worker',
        workspace_uris: JSON.stringify(['file:///F:/Work/project-alpha']),
      },
      {
        conversation_id: convB,
        title: 'Alpha Main',
        workspace_uris: JSON.stringify(['file:///F:/Work/project-alpha']),
      },
      {
        conversation_id: convC,
        title: 'Beta Opus',
        workspace_uris: JSON.stringify(['file:///F:/Work/project-beta']),
      },
    ]);

    const convsDir = join(appData, 'conversations');
    mkdirSync(convsDir, { recursive: true });

    const encodeVarint = (num) => {
      let v = BigInt(num);
      const out = [];
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const encodeVarintField = (fieldNo, val) =>
      Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(val)]);
    const encodeBytesField = (fieldNo, buf) => {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'utf-8');
      return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
    };
    const encodeTimestampMs = (ms) => {
      const sec = Math.floor(ms / 1000);
      const nanos = (ms % 1000) * 1000000;
      const parts = [encodeVarintField(1, sec)];
      if (nanos > 0) parts.push(encodeVarintField(2, nanos));
      return Buffer.concat(parts);
    };
    const writeDbStep = (cid, { enumId, rawModel, displayModel, input, cacheRead, output, createdMs, botId }) => {
      const db = new DatabaseSync(join(convsDir, `${cid}.db`));
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB);
      `);
      const usageBuf = Buffer.concat([
        encodeVarintField(1, enumId),
        encodeVarintField(2, input),
        encodeVarintField(3, output),
        encodeVarintField(5, cacheRead),
        encodeBytesField(7, botId),
      ]);
      const genInner = Buffer.concat([
        encodeBytesField(4, usageBuf),
        encodeBytesField(19, rawModel),
        encodeBytesField(20, Buffer.concat([encodeBytesField(1, 'cascade_id'), encodeBytesField(2, cid)])),
        encodeBytesField(21, displayModel),
      ]);
      const genTop = Buffer.concat([encodeBytesField(1, genInner), encodeBytesField(2, encodeVarint(1))]);
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, genTop, genTop.length);
      const stepField20 = Buffer.concat([encodeVarintField(2, 1), encodeBytesField(4, cid)]);
      const metaBuf = Buffer.concat([
        encodeBytesField(1, encodeTimestampMs(createdMs)),
        encodeBytesField(7, encodeTimestampMs(createdMs + 1000)),
        encodeBytesField(9, usageBuf),
        encodeBytesField(20, stepField20),
      ]);
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, metaBuf);
      db.close();
    };

    writeDbStep(convA, {
      enumId: 1669,
      rawModel: 'gemini-flash-worker-agy',
      displayModel: 'Gemini 4 Hydrogen (Orchestrator)',
      input: 40_000,
      cacheRead: 120_000,
      output: 4_000,
      createdMs: nowMs,
      botId: 'perf-v054-a',
    });
    writeDbStep(convB, {
      enumId: 1525,
      rawModel: 'gemini-4-hydrogen',
      displayModel: 'Gemini 4 Hydrogen (High)',
      input: 25_000,
      cacheRead: 75_000,
      output: 2_500,
      createdMs: nowMs + 1000,
      botId: 'perf-v054-b',
    });
    writeDbStep(convC, {
      enumId: 1501,
      rawModel: 'claude-opus-5-5-high',
      displayModel: 'Claude Opus 5.5 (High)',
      input: 60_000,
      cacheRead: 140_000,
      output: 6_000,
      createdMs: nowMs - 8 * 86400000,
      botId: 'perf-v054-c',
    });

    const metadataStore = createMetadataStore({ disableAgentApi: true });
    const ledger = createUsageLedger(null);

    const canon = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: { ...DEFAULT_PREFS, modelNameMode: 'canonical' },
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs,
    });
    const routed = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: { ...DEFAULT_PREFS, modelNameMode: 'routed' },
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs,
    });

    assert.equal(ledger.getData().version, 6);
    assert.notEqual(canon._etagPart, routed._etagPart);

// ============================================================================
// [MODIFIED BEGIN] 2026-12-19 10:10:25
// Description: Update canonical Hydrogen label assertions from 'Gemini 4 Hydrogen' to 'Gemini Hydrogen' for v0.5.6.
// ============================================================================
    // Today merges into 1 canonical Hydrogen row vs splits into 2 routed Hydrogen slugs
    assert.deepEqual(
      canon.periods.today.byModel.map((m) => m.model),
      ['Gemini Hydrogen'],
    );
// ============================================================================
// [MODIFIED END] 2026-12-19 10:10:25
// ============================================================================
    assert.deepEqual(
      routed.periods.today.byModel.map((m) => m.model).sort(),
      ['gemini-4-hydrogen', 'gemini-flash-worker-agy'],
    );

    // All periods conserve totalTokens, costActual, byModel sums, and byWorkspace within 1e-9
    for (const key of ['today', '7d', '30d', 'all']) {
      const pC = canon.periods[key];
      const pR = routed.periods[key];
      assert.equal(pR.totalTokens, pC.totalTokens, `${key} totalTokens mismatch`);
      assert.ok(Math.abs(pR.costActual - pC.costActual) < 1e-9, `${key} costActual mismatch`);
      assert.equal(
        pR.byModel.reduce((a, r) => a + r.totalTokens, 0),
        pR.totalTokens,
        `${key} routed byModel tokens vs period`,
      );
      assert.ok(
        Math.abs(pR.byModel.reduce((a, r) => a + r.costActual, 0) - pR.costActual) < 1e-9,
        `${key} routed byModel cost vs period`,
      );
      assert.deepEqual(
        pR.byWorkspace.map((w) => [w.workspace, w.totalTokens, w.conversationsCount]),
        pC.byWorkspace.map((w) => [w.workspace, w.totalTokens, w.conversationsCount]),
      );
      for (let i = 0; i < pC.byWorkspace.length; i += 1) {
        assert.ok(Math.abs(pR.byWorkspace[i].costActual - pC.byWorkspace[i].costActual) < 1e-9);
      }
    }

    // Recent sessions carry canonical activeModelLabel and exact activeRawModel
    const recentById = new Map(routed.recentConversations.map((c) => [c.conversationId, c]));
// ============================================================================
// [MODIFIED BEGIN] 2026-12-19 10:10:25
// Description: Update recentConversations activeModelLabel assertions to unnumbered 'Gemini Hydrogen' for v0.5.6.
// ============================================================================
    assert.equal(recentById.get(convA)?.activeModelLabel, 'Gemini Hydrogen');
    assert.equal(recentById.get(convA)?.activeRawModel, 'gemini-flash-worker-agy');
    assert.equal(recentById.get(convB)?.activeModelLabel, 'Gemini Hydrogen');
// ============================================================================
// [MODIFIED END] 2026-12-19 10:10:25
// ============================================================================
    assert.equal(recentById.get(convB)?.activeRawModel, 'gemini-4-hydrogen');
  } finally {
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});
// ============================================================================
// [MODIFIED END] 2026-11-24 10:13:17
// ============================================================================

// ============================================================================
// [MODIFIED BEGIN] 2026-12-14 16:52:19
// Description: Add comprehensive v0.5.5 regression tests covering all 7 fixes:
// 1) zero-byte -wal normalization & legacy v6 cacheKey compatibility + 512 cache,
// 2) parent forward-append vs rewind fork orphan recovery (sync & chunked),
// 3) findSubagentParentHint() skip on known top-level convs + 30s negative cache,
// 4) SQLite 250ms read-only busy fallback without stalling 2.5s,
// 5) fast active-only incremental sync + dir-mtime invalidation + WeakMap rollup,
// 6) net_proxy.mjs refreshAsync() + failedLookupCooldownMs + anti-flap,
// 7) HTTP E2E /api/resync-ledger chunked vs {}, VM backoff & cold-start warming,
//    I18N parity, and balanced annotation hygiene.
// ============================================================================
function pbEncodeVarint(num) {
  let v = BigInt(num);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbVarintField(fieldNo, val) {
  return Buffer.concat([pbEncodeVarint((fieldNo << 3) | 0), pbEncodeVarint(val)]);
}

function pbBytesField(fieldNo, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf-8');
  return Buffer.concat([pbEncodeVarint((fieldNo << 3) | 2), pbEncodeVarint(b.length), b]);
}

function pbTimestampMs(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1000000;
  const parts = [pbVarintField(1, sec)];
  if (nanos > 0) parts.push(pbVarintField(2, nanos));
  return Buffer.concat(parts);
}

function writeConversationStepsDb(appDataDir, cid, stepSpecs, options = {}) {
  const convsDir = join(appDataDir, 'conversations');
  mkdirSync(convsDir, { recursive: true });
  const dbPath = join(convsDir, `${cid}.db`);
  if (options.truncateFirst) {
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    if (options.walMode) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, metadata BLOB);
    `);
    const insGen = db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
    const insStep = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < stepSpecs.length; i++) {
      const s = stepSpecs[i];
      const genIdx = Number.isFinite(s.genIdx) ? s.genIdx : i;
      const stepIdx = Number.isFinite(s.stepIndex) ? s.stepIndex : i + 1;
      const originCid = s.originCascadeId || cid;
      const usageBuf = Buffer.concat([
        pbVarintField(1, s.enumId || 1532),
        pbVarintField(2, s.input || 1000),
        pbVarintField(3, s.output || 100),
        pbVarintField(5, s.cacheRead || 2000),
        pbBytesField(7, s.botId || `bot-${cid.slice(0, 8)}-${stepIdx}`),
      ]);
      const genInner = Buffer.concat([
        pbBytesField(4, usageBuf),
        pbBytesField(19, s.rawModel || 'gemini-4-neon'),
        pbBytesField(20, Buffer.concat([pbBytesField(1, 'cascade_id'), pbBytesField(2, originCid)])),
        pbBytesField(21, s.displayModel || 'Gemini 4 Neon'),
      ]);
      const genTop = Buffer.concat([pbBytesField(1, genInner), pbBytesField(2, pbEncodeVarint(stepIdx))]);
      insGen.run(genIdx, genTop, genTop.length);

      const stepField20 = Buffer.concat([
        pbVarintField(2, stepIdx),
        pbVarintField(3, genIdx),
        pbBytesField(4, originCid),
      ]);
      const metaBuf = Buffer.concat([
        pbBytesField(1, pbTimestampMs(s.createdMs)),
        pbBytesField(7, pbTimestampMs(s.createdMs + 800)),
        pbBytesField(9, usageBuf),
        pbBytesField(20, stepField20),
      ]);
      insStep.run(stepIdx, 15, 3, metaBuf);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) rejectPort(err);
        else resolvePort(port);
      });
    });
  });
}

test('v0.5.5 Fix 1: zero-byte -wal normalization, legacy v6 key compatibility, real non-zero WAL detection, and transcriptCache > 128 capacity', () => {
  clearParserCache();
  const appData = makeTempDir('agy-tm-v055-wal-');
  try {
    const convId = '11110551-0000-4000-8000-000000000001';
    const nowMs = Date.UTC(2026, 11, 14, 10, 0, 0);
    createSummariesDb(appData, [
      { conversation_id: convId, title: 'WAL Norm Conv', workspace_uris: JSON.stringify(['file:///F:/Work/wal-repo']) },
    ]);
    const dbPath = writeConversationStepsDb(appData, convId, [
      { stepIndex: 1, createdMs: nowMs, input: 2000, cacheRead: 4000, output: 200, botId: 'wal-bot-1' },
    ]);
    const walPath = `${dbPath}-wal`;
    const sumDbPath = join(appData, 'conversation_summaries.db');
    const sumWalPath = `${sumDbPath}-wal`;
    const dbInitialMtimeMs = statSync(dbPath).mtimeMs;

    const ledger = createUsageLedger(null);
    const sync1 = ledger.sync({ appDataDirs: [appData], nowMs });
    assert.equal(sync1.onDiskCount, 1);
    assert.equal(sync1.pendingRebuildCount, 0);
    assert.equal(ledger.isDirty(), true);
    ledger.markSaved();

    const paths = resolveConversationPaths(convId, [appData]);
    const parsed1 = parseTranscript(convId, paths);
    const bundle1 = readConversationSummariesBundle([appData]);
    assert.ok(parsed1?.hasDbTelemetry);
    assert.equal(bundle1.byConvId.get(convId)?.title, 'WAL Norm Conv');

    // Create 0-byte -wal files with future mtimes
    writeFileSync(walPath, Buffer.alloc(0));
    writeFileSync(sumWalPath, Buffer.alloc(0));
    const futureT1 = new Date(Date.now() + 8000);
    utimesSync(walPath, futureT1, futureT1);
    utimesSync(sumWalPath, futureT1, futureT1);

    const vBeforeZeroWal = ledger.getVersion();
    const daysRefBefore = ledger.getData().conversations[convId].days;
    const syncZeroWal = ledger.sync({ appDataDirs: [appData], nowMs: nowMs + 1000 });
    assert.equal(syncZeroWal.pendingRebuildCount, 0);
    assert.equal(ledger.isDirty(), false, '0-byte -wal must NOT mark ledger dirty');
    assert.equal(ledger.getVersion(), vBeforeZeroWal, '0-byte -wal must NOT bump version when already 0:0');
    assert.strictEqual(ledger.getData().conversations[convId].days, daysRefBefore);
    assert.equal(
      ledger.getData().conversations[convId].updatedAtMs,
      dbInitialMtimeMs,
      '0-byte -wal mtime must NOT override dbStat.mtimeMs',
    );
    assert.strictEqual(parseTranscript(convId, paths), parsed1);
    assert.strictEqual(readConversationSummariesBundle([appData]), bundle1);

    // Touching 0-byte -wal again also causes zero churn
    const futureT2 = new Date(Date.now() + 16000);
    utimesSync(walPath, futureT2, futureT2);
    utimesSync(sumWalPath, futureT2, futureT2);
    ledger.sync({ appDataDirs: [appData], nowMs: nowMs + 2000 });
    assert.equal(ledger.isDirty(), false);
    assert.equal(ledger.getVersion(), vBeforeZeroWal);

    // Legacy v6 cacheKeys with <mtime>:0 or 0:-1 segment-1 normalize in-memory without dirty rebuild
    for (const legacyWalSeg of [`${Date.now() + 5000}:0`, '0:-1']) {
      const legacySnapshot = structuredClone(ledger.getData());
      const parts = legacySnapshot.conversations[convId].cacheKey.split('|');
      assert.equal(parts.length, 4);
      parts[1] = legacyWalSeg;
      legacySnapshot.conversations[convId].cacheKey = parts.join('|');
      const legacyLedger = createUsageLedger(legacySnapshot);
      const vLeg0 = legacyLedger.getVersion();
      const legDaysRef = legacyLedger.getData().conversations[convId].days;

      legacyLedger.sync({ appDataDirs: [appData], nowMs: nowMs + 3000 });
      assert.equal(legacyLedger.isDirty(), false, `Legacy ${legacyWalSeg} must NOT trigger dirty rebuild`);
      assert.strictEqual(legacyLedger.getData().conversations[convId].days, legDaysRef);
      assert.ok(legacyLedger.getVersion() > vLeg0, 'In-memory normalization should bump version once');
      assert.equal(legacyLedger.getData().conversations[convId].cacheKey.split('|')[1], '0:0');
    }

    // Real non-zero SQLite WAL write DOES invalidate cache and rebuild ledger
    rmSync(walPath, { force: true });
    let walKeeper = new DatabaseSync(dbPath);
    try {
      walKeeper.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; SELECT count(*) FROM steps;');
      writeConversationStepsDb(
        appData,
        convId,
        [
          { stepIndex: 1, createdMs: nowMs, input: 2000, cacheRead: 4000, output: 200, botId: 'wal-bot-1' },
          { stepIndex: 2, genIdx: 1, createdMs: nowMs + 2000, input: 3000, cacheRead: 6000, output: 300, botId: 'wal-bot-2' },
        ],
        { walMode: true },
      );
      assert.ok(statSync(walPath).size > 0, 'Uncheckpointed WAL write should leave non-zero -wal file');
      const parsed2 = parseTranscript(convId, paths);
      assert.notStrictEqual(parsed2, parsed1);
      assert.equal(parsed2.steps.length, 2);

      ledger.sync({ appDataDirs: [appData], nowMs: nowMs + 4000 });
      assert.equal(ledger.isDirty(), true);
      assert.equal(ledger.getData().conversations[convId].ownStepCount, 2);
      ledger.markSaved();
    } finally {
      if (walKeeper) {
        try { walKeeper.close(); } catch {}
        walKeeper = null;
      }
    }

    // Checkpoint/truncate WAL back to 0 bytes -> subsequent 0-byte -wal touch stays clean
    const cpDb = new DatabaseSync(dbPath);
    try {
      cpDb.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
    } finally {
      cpDb.close();
    }
    ledger.sync({ appDataDirs: [appData], nowMs: nowMs + 5000 });
    ledger.markSaved();
    writeFileSync(walPath, Buffer.alloc(0));
    const futureT3 = new Date(Date.now() + 24000);
    utimesSync(walPath, futureT3, futureT3);
    ledger.sync({ appDataDirs: [appData], nowMs: nowMs + 6000 });
    assert.equal(ledger.isDirty(), false);

    // MAX_TRANSCRIPT_CACHE raised from 128 -> 512: 160 entries stay cached without evicting #0
    clearParserCache();
    const cacheIds = [];
    for (let i = 0; i < 160; i++) {
      const hex = (i + 1).toString(16).padStart(4, '0');
      const cid = `51200000-0000-4000-8000-00000000${hex}`;
      cacheIds.push(cid);
      writeTranscript(appData, cid, [
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(nowMs).toISOString(), status: 'DONE', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10 },
      ]);
    }
    const firstPaths = resolveConversationPaths(cacheIds[0], [appData]);
    const firstParsed = parseTranscript(cacheIds[0], firstPaths);
    for (let i = 1; i < cacheIds.length; i++) {
      parseTranscript(cacheIds[i], resolveConversationPaths(cacheIds[i], [appData]));
    }
    assert.strictEqual(
      parseTranscript(cacheIds[0], firstPaths),
      firstParsed,
      '160 cached transcripts must not evict entry #0 (MAX_TRANSCRIPT_CACHE = 512)',
    );
  } finally {
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v0.5.5 Fix 2: parent forward-append rebuilds ONLY parent while genuine rewind recovers orphan steps in both immediate and bounded chunked modes', () => {
  clearParserCache();
  const appData = makeTempDir('agy-tm-v055-rewind-');
  try {
    const parentId = '22220552-0000-4000-8000-000000000001';
    const fork1Id = '22220552-0000-4000-8000-000000000002';
    const fork2Id = '22220552-0000-4000-8000-000000000003';
    const baseMs = Date.UTC(2026, 11, 14, 11, 0, 0);

    const stepP1 = { stepIndex: 1, genIdx: 0, createdMs: baseMs, input: 1000, cacheRead: 2000, output: 100, botId: 'bot-p1', originCascadeId: parentId };
    const stepP2 = { stepIndex: 2, genIdx: 1, createdMs: baseMs + 1000, input: 1500, cacheRead: 3000, output: 150, botId: 'bot-p2', originCascadeId: parentId };
    const stepP3 = { stepIndex: 3, genIdx: 2, createdMs: baseMs + 2000, input: 2000, cacheRead: 4000, output: 200, botId: 'bot-p3', originCascadeId: parentId };

    const parentDbPath = writeConversationStepsDb(appData, parentId, [stepP1, stepP2], { truncateFirst: true });
    writeConversationStepsDb(
      appData,
      fork1Id,
      [
        { ...stepP1, originCascadeId: parentId },
        { ...stepP2, originCascadeId: parentId },
        { stepIndex: 3, genIdx: 2, createdMs: baseMs + 3000, input: 800, cacheRead: 1200, output: 80, botId: 'bot-f1', originCascadeId: fork1Id },
      ],
      { truncateFirst: true },
    );
    writeConversationStepsDb(
      appData,
      fork2Id,
      [
        { ...stepP1, originCascadeId: parentId },
        { ...stepP2, originCascadeId: parentId },
        { stepIndex: 3, genIdx: 2, createdMs: baseMs + 4000, input: 900, cacheRead: 1300, output: 90, botId: 'bot-f2', originCascadeId: fork2Id },
      ],
      { truncateFirst: true },
    );

    const ledger = createUsageLedger(null);
    const initSync = ledger.sync({ appDataDirs: [appData], maxRebuildBatch: 0, nowMs: baseMs + 5000 });
    assert.equal(initSync.pendingRebuildCount, 0);
    assert.equal(ledger.getData().conversations[parentId].ownStepCount, 2);
    assert.deepEqual(ledger.getData().conversations[fork1Id].parentCascadeIds, [parentId]);
    assert.equal(ledger.getData().conversations[fork1Id].orphanInheritedSteps, undefined);
    assert.equal(ledger.getData().conversations[fork2Id].orphanInheritedSteps, undefined);

    // 1. Normal forward-append on parent: ONLY parent rebuilds, 0 child forks touched!
    const parentRef1 = ledger.getData().conversations[parentId];
    const fork1Ref1 = ledger.getData().conversations[fork1Id];
    const fork2Ref1 = ledger.getData().conversations[fork2Id];
    writeConversationStepsDb(appData, parentId, [stepP1, stepP2, stepP3], { truncateFirst: true });
    const tAppend = new Date(Date.now() + 2000);
    utimesSync(parentDbPath, tAppend, tAppend);

    const appendSync = ledger.sync({ appDataDirs: [appData], maxRebuildBatch: 1, nowMs: baseMs + 6000 });
    assert.equal(appendSync.pendingRebuildCount, 0, 'Normal forward-append must NOT queue child forks');
    assert.notStrictEqual(ledger.getData().conversations[parentId], parentRef1);
    assert.equal(ledger.getData().conversations[parentId].ownStepCount, 3);
    assert.strictEqual(ledger.getData().conversations[fork1Id], fork1Ref1, 'fork1 must NOT rebuild on parent append');
    assert.strictEqual(ledger.getData().conversations[fork2Id], fork2Ref1, 'fork2 must NOT rebuild on parent append');

    // 2. Genuine parent rewind (drop bot-p2) with maxRebuildBatch = 0 -> immediate synchronous child orphan recovery
    writeConversationStepsDb(appData, parentId, [stepP1, stepP3], { truncateFirst: true });
    const tRewind1 = new Date(Date.now() + 4000);
    utimesSync(parentDbPath, tRewind1, tRewind1);

    const syncRewind = ledger.sync({ appDataDirs: [appData], maxRebuildBatch: 0, nowMs: baseMs + 7000 });
    assert.equal(syncRewind.pendingRebuildCount, 0);
    assert.notStrictEqual(ledger.getData().conversations[fork1Id], fork1Ref1);
    assert.notStrictEqual(ledger.getData().conversations[fork2Id], fork2Ref1);
    for (const fid of [fork1Id, fork2Id]) {
      const orphans = ledger.getData().conversations[fid].orphanInheritedSteps || [];
      assert.deepEqual(
        orphans.map((o) => ({ botId: o.botId, rewound: o.rewound })),
        [{ botId: 'bot-p2', rewound: true }],
      );
    }

    // 3. Genuine parent rewind (drop bot-p1) with maxRebuildBatch = 1 -> bounded queue via pendingRewindForkIds
    const parentRef2 = ledger.getData().conversations[parentId];
    const fork1Ref2 = ledger.getData().conversations[fork1Id];
    const fork2Ref2 = ledger.getData().conversations[fork2Id];
    writeConversationStepsDb(appData, parentId, [stepP3], { truncateFirst: true });
    const tRewind2 = new Date(Date.now() + 6000);
    utimesSync(parentDbPath, tRewind2, tRewind2);

    const chunk1 = ledger.sync({ appDataDirs: [appData], maxRebuildBatch: 1, nowMs: baseMs + 8000 });
    assert.notStrictEqual(ledger.getData().conversations[parentId], parentRef2);
    assert.strictEqual(ledger.getData().conversations[fork1Id], fork1Ref2, 'Batch 1 must respect maxBatch=1 and defer child forks');
    assert.strictEqual(ledger.getData().conversations[fork2Id], fork2Ref2, 'Batch 1 must respect maxBatch=1 and defer child forks');
    assert.equal(chunk1.pendingRebuildCount, 2);

    const chunk2 = ledger.sync({ appDataDirs: [appData], maxRebuildBatch: 1, nowMs: baseMs + 8100 });
    assert.equal(chunk2.pendingRebuildCount, 1);

    const chunk3 = ledger.sync({ appDataDirs: [appData], maxRebuildBatch: 1, nowMs: baseMs + 8200 });
    assert.equal(chunk3.pendingRebuildCount, 0);

    for (const fid of [fork1Id, fork2Id]) {
      const orphans = ledger.getData().conversations[fid].orphanInheritedSteps || [];
      assert.deepEqual(
        orphans.map((o) => o.botId).sort(),
        ['bot-p1', 'bot-p2'],
      );
      assert.equal(orphans.every((o) => o.rewound === true), true);
    }

    // Recovered orphan steps from deleted/rewound parent aggregate cleanly without duplication
    const summary = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 8200,
    });
    // Unique steps: p3 (2000+4000+200=6200) + f1 (800+1200+80=2080) + f2 (900+1300+90=2290) + p1 once (3100) + p2 once (4650) = 18320
    assert.equal(summary.periods.today.totalTokens, 18320);
  } finally {
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v0.5.5 Fix 3: findSubagentParentHint() skips disk scan for known top-level convs, resolves untitled subagents, and enforces 30s negative cache + brain dir mtime invalidation', () => {
  clearParserCache();
  const appData = makeTempDir('agy-tm-v055-subneg-');
  const origDateNow = Date.now;
  try {
    const nowIso = new Date().toISOString();
    const coordId = '33330553-0000-4000-8000-000000000001';
    const workerId = '33330553-0000-4000-8000-000000000002';
    const sqParentId = '33330553-0000-4000-8000-000000000003';
    const sqChildId = '33330553-0000-4000-8000-000000000004';
    const titledTopId = '33330553-0000-4000-8000-000000000005';
    const phantomId = '33330553-0000-4000-8000-000000000006';
    const realParentId = '33330553-0000-4000-8000-000000000007';
    const untitledSubId = '33330553-0000-4000-8000-000000000008';
    const orphanAId = '33330553-0000-4000-8000-000000000009';
    const lateParentAId = '33330553-0000-4000-8000-000000000010';
    const orphanBId = '33330553-0000-4000-8000-000000000011';
    const lateParentBId = '33330553-0000-4000-8000-000000000012';

    createSummariesDb(
      appData,
      [
        { conversation_id: titledTopId, title: 'Known Top-Level Summary' },
        // sqParentId intentionally has NO title, only side_questions parent link
      ],
      [{ conversation_id: sqChildId, parent_id: sqParentId }],
    );

    writeSwarmRoster(appData, coordId, {
      title: 'Top Swarm',
      members: {
        w1: { conversation_id: workerId, role: 'worker', model: 'gemini-4-neon', killed: false, phase: 'WAITING' },
      },
    });
    writeTranscript(appData, coordId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Coord' },
    ]);
    writeTranscript(appData, sqParentId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'SQ Parent' },
    ]);
    writeTranscript(appData, titledTopId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Titled Top' },
    ]);

    // Phantom disk transcript containing invoke_subagent mentioning coordId, sqParentId, titledTopId.
    // Because those 3 are known top-level conversations, skipDiskScan:true skips reading phantomId on disk.
    writeTranscript(appData, phantomId, [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: nowIso,
        content: '<USER_SETTINGS_CHANGE>Model Selection from None to Gemini 4 Carbon</USER_SETTINGS_CHANGE>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        tool_calls: [
          { name: 'invoke_subagent', args: { Name: 'phantom-a', Role: 'worker' } },
          { name: 'invoke_subagent', args: { Name: 'phantom-b', Role: 'worker' } },
          { name: 'invoke_subagent', args: { Name: 'phantom-c', Role: 'worker' } },
        ],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: nowIso,
        status: 'DONE',
        content: `Spawned subagent ${coordId} ${sqParentId} ${titledTopId}`,
      },
    ]);

    // Real untitled subagent with NO conversation_summaries.db entry
    writeTranscript(appData, realParentId, [
      {
        step_index: 1,
        type: 'USER_INPUT',
        created_at: nowIso,
        content: '<USER_SETTINGS_CHANGE>Model Selection from None to Gemini 4 Argon</USER_SETTINGS_CHANGE>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Name: 'sub-worker', Role: 'helper' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: nowIso,
        status: 'DONE',
        content: `Spawned subagent ${untitledSubId}`,
      },
    ]);
    writeTranscript(appData, untitledSubId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Untitled sub work' },
      { step_index: 2, type: 'PLANNER_RESPONSE', created_at: nowIso, status: 'DONE', input_tokens: 100, cache_read_tokens: 0, output_tokens: 20 },
    ]);

    const coordRes = analyzeConversation(coordId, { appDataDirs: [appData], prefs: DEFAULT_PREFS });
    assert.equal(coordRes.isChildSession, false);
    assert.equal(coordRes.parentConversationId, '');

    const sqParentRes = analyzeConversation(sqParentId, { appDataDirs: [appData], prefs: DEFAULT_PREFS });
    assert.equal(sqParentRes.isChildSession, false);
    assert.equal(sqParentRes.parentConversationId, '');

    const titledTopRes = analyzeConversation(titledTopId, { appDataDirs: [appData], prefs: DEFAULT_PREFS });
    assert.equal(titledTopRes.isChildSession, false);
    assert.equal(titledTopRes.parentConversationId, '');

    const subRes = analyzeConversation(untitledSubId, { appDataDirs: [appData], prefs: DEFAULT_PREFS });
    assert.equal(subRes.isChildSession, true);
    assert.equal(subRes.childKind, 'subagent');
    assert.equal(subRes.parentConversationId, realParentId);
    assert.equal(subRes.activeModel, 'gemini-4-argon');

    // Negative cache test A: brain dir mtime invalidation
    const brainDir = join(appData, 'brain');
    mkdirSync(join(brainDir, lateParentAId, '.system_generated', 'logs'), { recursive: true });
    mkdirSync(join(brainDir, lateParentBId, '.system_generated', 'logs'), { recursive: true });
    writeTranscript(appData, orphanAId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Orphan A' },
    ]);
    writeTranscript(appData, orphanBId, [
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: 'Orphan B' },
    ]);

    const baseWallNow = origDateNow();
    Date.now = () => baseWallNow;
    const fixedBrainTime = new Date(Math.floor(baseWallNow / 1000) * 1000);
    utimesSync(brainDir, fixedBrainTime, fixedBrainTime);
    const brainMtime0 = statSync(brainDir).mtimeMs;

    assert.equal(analyzeConversation(orphanAId, { appDataDirs: [appData] }).isChildSession, false);
    assert.equal(analyzeConversation(orphanBId, { appDataDirs: [appData] }).isChildSession, false);

    // Add transcripts inside pre-existing dirs & preserve brain dir mtime so brainDirsSig stays identical
    writeTranscript(appData, lateParentAId, [
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Name: 'late-a', Role: 'worker' } }] },
      { step_index: 2, type: 'GENERIC', created_at: nowIso, status: 'DONE', content: `Spawned subagent ${orphanAId}` },
    ]);
    writeTranscript(appData, lateParentBId, [
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: nowIso, status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { Name: 'late-b', Role: 'worker' } }] },
      { step_index: 2, type: 'GENERIC', created_at: nowIso, status: 'DONE', content: `Spawned subagent ${orphanBId}` },
    ]);
    if (statSync(brainDir).mtimeMs !== brainMtime0) {
      utimesSync(brainDir, fixedBrainTime, fixedBrainTime);
    }
    assert.equal(statSync(brainDir).mtimeMs, brainMtime0);

    // Within 30s & same brainDirsSig -> negative cache hits (still false)
    Date.now = () => baseWallNow + 10_000;
    assert.equal(analyzeConversation(orphanAId, { appDataDirs: [appData] }).isChildSession, false);
    assert.equal(analyzeConversation(orphanBId, { appDataDirs: [appData] }).isChildSession, false);

    // Negative cache test B: 30s TTL expiry without brain dir mtime change
    Date.now = () => baseWallNow + 31_000;
    const resolvedB = analyzeConversation(orphanBId, { appDataDirs: [appData] });
    assert.equal(resolvedB.isChildSession, true);
    assert.equal(resolvedB.parentConversationId, lateParentBId);

    // Reset wall clock inside 30s -> brain dir mtime bump invalidates negative cache for orphanAId immediately
    Date.now = () => baseWallNow + 12_000;
    const bumpedBrainTime = new Date(brainMtime0 + 5000);
    utimesSync(brainDir, bumpedBrainTime, bumpedBrainTime);
    const resolvedA = analyzeConversation(orphanAId, { appDataDirs: [appData] });
    assert.equal(resolvedA.isChildSession, true);
    assert.equal(resolvedA.parentConversationId, lateParentAId);
  } finally {
    Date.now = origDateNow;
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v0.5.5 Fix 4: SQLite 250ms read-only busy fallback returns cached parsed conversation & cached summaries bundle cleanly without throwing or stalling 2.5s', () => {
  assert.equal(SQLITE_READONLY_TIMEOUT_MS, 250);
  clearParserCache();
  const appData = makeTempDir('agy-tm-v055-busy-');
  let convWriter = null;
  let sumWriter = null;
  try {
    const convId = '44440554-0000-4000-8000-000000000001';
    const sqId = '44440554-0000-4000-8000-000000000002';
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);

    const sumDbPath = createSummariesDb(
      appData,
      [{ conversation_id: convId, title: 'Cached Title Pre-Lock', workspace_uris: JSON.stringify(['file:///F:/Work/lock-repo']) }],
      [{ conversation_id: sqId, parent_id: convId }],
    );
    const dbPath = writeConversationStepsDb(appData, convId, [
      { stepIndex: 1, createdMs: nowMs, input: 1200, cacheRead: 2400, output: 120, botId: 'lock-bot-1' },
    ]);

    const paths = resolveConversationPaths(convId, [appData]);
    const initialParsed = parseTranscript(convId, paths);
    assert.equal(initialParsed?.hasDbTelemetry, true);
    assert.equal(initialParsed.steps.length, 1);

    const initialBundle = readConversationSummariesBundle([appData]);
    assert.equal(initialBundle.byConvId.get(convId)?.title, 'Cached Title Pre-Lock');
    assert.equal(initialBundle.sideQuestionsByParent.get(convId)?.length, 1);

    // Hold exclusive write lock on conversation DB and bump mtime so stat cache misses
    convWriter = new DatabaseSync(dbPath);
    convWriter.exec("BEGIN EXCLUSIVE; INSERT INTO steps (idx, step_type, status, metadata) VALUES (99, 15, 3, X'');");
    const futureT = new Date(Date.now() + 5000);
    utimesSync(dbPath, futureT, futureT);

    const tConv0 = Date.now();
    const lockedParsed = parseTranscript(convId, paths);
    const convElapsedMs = Date.now() - tConv0;
    assert.strictEqual(lockedParsed, initialParsed, 'Locked conv DB must return cached hasDbTelemetry parsed object');
    assert.ok(convElapsedMs < 1500, `Locked conv DB fallback must not stall 2.5s (took ${convElapsedMs}ms)`);

    // Explicit dbTimeoutMs override fails fast cleanly
    const tFast0 = Date.now();
    const fastNull = parseConversationDb(convId, paths.dbPath, paths.walPath, { dbTimeoutMs: 40 });
    assert.equal(fastNull, null);
    assert.ok(Date.now() - tFast0 < 600);

    convWriter.exec('COMMIT');
    convWriter.close();
    convWriter = null;

    // Hold exclusive write lock on conversation_summaries.db and bump mtime
    sumWriter = new DatabaseSync(sumDbPath);
    sumWriter.exec(
      `BEGIN EXCLUSIVE; UPDATE conversation_summaries SET title = 'Updated Title Locked' WHERE conversation_id = '${convId}';`,
    );
    const futureSumT = new Date(Date.now() + 7000);
    utimesSync(sumDbPath, futureSumT, futureSumT);

    const tSum0 = Date.now();
    const lockedBundle = readConversationSummariesBundle([appData]);
    const sumElapsedMs = Date.now() - tSum0;
    assert.strictEqual(lockedBundle, initialBundle, 'Locked summaries DB must reuse cached bundle');
    assert.equal(lockedBundle.byConvId.get(convId)?.title, 'Cached Title Pre-Lock');
    assert.equal(lockedBundle.sideQuestionsByParent.get(convId)?.length, 1);
    assert.ok(sumElapsedMs < 1500, `Locked summaries DB fallback must not stall 2.5s (took ${sumElapsedMs}ms)`);

    // After COMMIT and mtime refresh, new title loads cleanly
    sumWriter.exec('COMMIT');
    sumWriter.close();
    sumWriter = null;
    const futureSumT2 = new Date(Date.now() + 10000);
    utimesSync(sumDbPath, futureSumT2, futureSumT2);
    const unlockedBundle = readConversationSummariesBundle([appData]);
    assert.notStrictEqual(unlockedBundle, initialBundle);
    assert.equal(unlockedBundle.byConvId.get(convId)?.title, 'Updated Title Locked');
  } finally {
    if (convWriter) {
      try { convWriter.exec('ROLLBACK'); } catch {}
      try { convWriter.close(); } catch {}
    }
    if (sumWriter) {
      try { sumWriter.exec('ROLLBACK'); } catch {}
      try { sumWriter.close(); } catch {}
    }
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v0.5.5 Fix 5: incremental active-only ledger.sync(), dir-mtime invalidation, and summarizeGlobalAndRecent WeakMap memoization', () => {
  clearParserCache();
  const appData = makeTempDir('agy-tm-v055-fast-');
  try {
    const baseMs = Date.UTC(2026, 11, 14, 13, 0, 0);
    const ids = Array.from({ length: 7 }, (_, i) => `55550555-0000-4000-8000-00000000000${i + 1}`);
    const activeId = ids[0];
    const staleOutsideTop5Id = ids[6]; // Oldest of 7 -> outside top-5 fast-check window

    for (let i = 0; i < ids.length; i++) {
      const cid = ids[i];
      const stepMs = baseMs - i * 60_000;
      const tPath = writeTranscript(appData, cid, [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(stepMs).toISOString(),
          status: 'DONE',
          model: 'gemini-4-neon',
          input_tokens: 1000,
          cache_read_tokens: 2000,
          output_tokens: 100,
        },
      ]);
      const fileTime = new Date(stepMs);
      utimesSync(tPath, fileTime, fileTime);
    }

    const ledger = createUsageLedger(null);
    const metadataStore = createMetadataStore({ disableAgentApi: true });

    // Initial full scan
    const res1 = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 1000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.equal(res1.ledgerSync.onDiskCount, 7);
    assert.equal(res1.periods.today.totalTokens, 7 * 3100);

    // Repeated call within fullScanIntervalMs skips full dir scan & hits WeakMap memoization
    const fastCheck = ledger.sync({
      appDataDirs: [appData],
      nowMs: baseMs + 2000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.equal(fastCheck.didFullScan, false);

    const resMemo = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 2000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.strictEqual(resMemo, res1, 'Unchanged rollup within fullScanIntervalMs must hit WeakMap cache');

    // Modifying an inactive conversation outside top-5 & activeConvIds does NOT trigger full scan yet
    const staleTPath = resolveConversationPaths(staleOutsideTop5Id, [appData]).transcriptPath;
    writeTranscript(appData, staleOutsideTop5Id, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(baseMs - 6 * 60_000).toISOString(),
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(baseMs + 2500).toISOString(),
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 5000,
        cache_read_tokens: 0,
        output_tokens: 500,
      },
    ]);
    const staleBump = new Date(Date.now() + 2000);
    utimesSync(staleTPath, staleBump, staleBump);

    const resSkippedStale = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 3000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.strictEqual(resSkippedStale, res1);

    // Updating an active conversation refreshes immediately on fast path
    const activeTPath = resolveConversationPaths(activeId, [appData]).transcriptPath;
    writeTranscript(appData, activeId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(baseMs).toISOString(),
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(baseMs + 3500).toISOString(),
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 2000,
        cache_read_tokens: 3000,
        output_tokens: 200,
      },
    ]);
    const activeBump = new Date(Date.now() + 4000);
    utimesSync(activeTPath, activeBump, activeBump);

    const resActiveUpdated = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 4000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.notStrictEqual(resActiveUpdated, res1);
    assert.equal(resActiveUpdated.periods.today.totalTokens, 7 * 3100 + 5200);

    // Adding a new conversation updates brain dir mtime -> immediate full refresh (picks up #8 and stale #7!)
    const brainDir = join(appData, 'brain');
    const conv8Id = '55550555-0000-4000-8000-000000000008';
    const prevBrainMtime = statSync(brainDir).mtimeMs;
    writeTranscript(appData, conv8Id, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(baseMs + 4500).toISOString(),
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 400,
        cache_read_tokens: 600,
        output_tokens: 100,
      },
    ]);
    if (statSync(brainDir).mtimeMs === prevBrainMtime) {
      const bump = new Date(prevBrainMtime + 2000);
      utimesSync(brainDir, bump, bump);
    }

    const resAdded = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 5000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.equal(resAdded.ledgerSync.onDiskCount, 8);
    assert.equal(resAdded.periods.today.totalTokens, 7 * 3100 + 5200 + 5500 + 1100);

    // Deleting a conversation refreshes immediately
    const prevBrainMtimeDel = statSync(brainDir).mtimeMs;
    rmSync(join(brainDir, conv8Id), { recursive: true, force: true });
    if (statSync(brainDir).mtimeMs === prevBrainMtimeDel) {
      const bumpDel = new Date(prevBrainMtimeDel + 2000);
      utimesSync(brainDir, bumpDel, bumpDel);
    }
    const resDeleted = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 6000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.equal(resDeleted.ledgerSync.onDiskCount, 7);

    // WeakMap memoization invalidation on prefs change & todayDate rollover
    const resCny = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: { ...DEFAULT_PREFS, currency: 'CNY' },
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 6000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.notStrictEqual(resCny, resDeleted);
    assert.ok(resCny.periods.today.costActual > resDeleted.periods.today.costActual);

    const resRouted = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: { ...DEFAULT_PREFS, modelNameMode: 'routed' },
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 6000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.notStrictEqual(resRouted, resDeleted);
    assert.notEqual(resRouted._etagPart, resDeleted._etagPart);

    const resNextDay = summarizeGlobalAndRecent({
      appDataDirs: [appData],
      prefs: DEFAULT_PREFS,
      metadataStore,
      ledger,
      runtimeCatalog: MODEL_PRICING_CATALOG,
      nowMs: baseMs + 86_400_000,
      fullScanIntervalMs: 20_000,
      activeConvIds: [activeId],
    });
    assert.notStrictEqual(resNextDay, resDeleted);
    assert.notEqual(resNextDay.todayDate, resDeleted.todayDate);
  } finally {
    clearParserCache();
    rmSync(appData, { recursive: true, force: true });
  }
});

test('v0.5.5 Fix 6: net_proxy.mjs refreshAsync() deduplication, 30s failedLookupCooldownMs, anti-flap preservation, force bypass, and default=0 compat', async () => {
  assert.equal(DEFAULT_FAILED_LOOKUP_COOLDOWN_MS, 30_000);

  // 1. resolveProxyConfigAsync works asynchronously for env & Windows registry + ETIMEDOUT classification
  const envAsyncRes = await resolveProxyConfigAsync({
    env: { HTTPS_PROXY: '127.0.0.1:7890' },
    platform: 'win32',
    execFileImpl: () => {
      throw new Error('execFileImpl must not run when env proxy is configured');
    },
  });
  assert.equal(envAsyncRes.enabled, true);
  assert.equal(envAsyncRes.httpsProxy, 'http://127.0.0.1:7890');

  const regTimedOutAsync = await resolveProxyConfigAsync({
    env: {},
    platform: 'win32',
    execFileImpl: (_file, _args, _opts, cb) => {
      const err = new Error('reg timed out');
      err.code = 'ETIMEDOUT';
      setImmediate(() => cb(err, '', ''));
    },
  });
  assert.equal(regTimedOutAsync.enabled, false);
  assert.equal(regTimedOutAsync.lookupFailed, true);

  // 2. Default failedLookupCooldownMs === 0 preserves immediate-retry behavior
  let defaultFailProbes = 0;
  const mgrDefault = createSystemProxyManager({
    env: {},
    platform: 'win32',
    execFileImpl: (_file, _args, _opts, cb) => {
      defaultFailProbes += 1;
      const err = new Error('transient timeout');
      err.code = 'ETIMEDOUT';
      setImmediate(() => cb(err, '', ''));
    },
    setGlobalProxyFn: () => () => {},
    nowFn: () => 10_000,
  });
  await mgrDefault.refreshAsync();
  await mgrDefault.refreshAsync();
  // Two HKCU registry lookups (Internet Settings + HKCU\Environment) per refreshAsync
  assert.equal(defaultFailProbes, 4, 'Default failedLookupCooldownMs=0 must not suppress retries');
  mgrDefault.dispose();

  // 3. failedLookupCooldownMs=30_000 deduplicates concurrent calls, honors 30s cooldown, allows force bypass, and preserves active proxy anti-flap
  let fakeNow = 1000;
  let mode = 'timeout'; // 'timeout' | 'proxy'
  let probeCycles = 0;
  let appliedProxies = [];

  const mockExecFile = (_file, args, _opts, cb) => {
    const key = String(args?.[1] || '');
    if (key.includes('Internet Settings')) probeCycles += 1;
    setTimeout(() => {
      if (mode === 'timeout') {
        const err = new Error('ETIMEDOUT simulated');
        err.code = 'ETIMEDOUT';
        cb(err, '', '');
        return;
      }
      if (key.includes('Internet Settings')) {
        cb(
          null,
          '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:8899\r\n',
          '',
        );
      } else {
        cb(null, '', '');
      }
    }, 15);
  };

  const mgr = createSystemProxyManager({
    env: {},
    platform: 'win32',
    execFileImpl: mockExecFile,
    setGlobalProxyFn: (cfg) => {
      appliedProxies.push(cfg.HTTPS_PROXY);
      return () => {};
    },
    nowFn: () => fakeNow,
    cacheTtlMs: 300_000,
    failedLookupCooldownMs: DEFAULT_FAILED_LOOKUP_COOLDOWN_MS,
  });

  // Concurrent calls deduplicate into a single OS probe while event loop remains non-blocking
  let eventLoopTicked = false;
  setImmediate(() => {
    eventLoopTicked = true;
  });
  const [c1, c2, c3] = await Promise.all([mgr.refreshAsync(), mgr.refreshAsync(), mgr.refreshAsync()]);
  assert.equal(eventLoopTicked, true, 'refreshAsync must not block the Node event loop');
  assert.equal(probeCycles, 1, 'Concurrent refreshAsync calls must deduplicate');
  assert.deepEqual(c1, c2);
  assert.deepEqual(c2, c3);
  assert.equal(c1.enabled, false);

  // Within 30s cooldown -> skipped!
  fakeNow = 15_000;
  await mgr.refreshAsync();
  assert.equal(probeCycles, 1, 'Non-forced refreshAsync inside 30s cooldown must skip OS probe');

  // After 30s cooldown expires -> retries naturally
  fakeNow = 32_000;
  await mgr.refreshAsync();
  assert.equal(probeCycles, 2, 'After 30s cooldown expires, refreshAsync must probe again');

  // force: true bypasses 30s cooldown immediately and recovers proxy when available
  mode = 'proxy';
  fakeNow = 35_000;
  const recovered = await mgr.refreshAsync({ force: true });
  assert.equal(probeCycles, 3);
  assert.equal(recovered.enabled, true);
  assert.equal(recovered.proxyUrl, 'http://127.0.0.1:8899');
  assert.equal(appliedProxies.length, 1);

  // Active proxy anti-flap under transient ETIMEDOUT after TTL expires + cooldown + force/rebuild
  fakeNow = 400_000;
  mode = 'timeout';
  const antiFlap = await mgr.refreshAsync();
  assert.equal(probeCycles, 4);
  assert.equal(antiFlap.enabled, true, 'Active proxy must NOT flap to direct on transient ETIMEDOUT');
  assert.equal(antiFlap.proxyUrl, 'http://127.0.0.1:8899');
  assert.equal(antiFlap.rebuildCount, 0);

  // Inside 30s cooldown after failure, non-forced refreshAsync skips probe while keeping active proxy
  fakeNow = 410_000;
  const stillCached = await mgr.refreshAsync();
  assert.equal(probeCycles, 4);
  assert.equal(stillCached.enabled, true);

  // force:true + rebuild:true bypasses cooldown AND rebuilds active proxy even if lookup times out
  const forcedAntiFlap = await mgr.refreshAsync({ force: true, rebuild: true });
  assert.equal(probeCycles, 5);
  assert.equal(forcedAntiFlap.enabled, true);
  assert.equal(forcedAntiFlap.rebuildCount, 1);

  mgr.dispose();

  // 4. dispose() while refreshAsync() is in-flight prevents applying proxy after resolution
  let lateApplyCount = 0;
  let pendingResolve = null;
  const mgrDispose = createSystemProxyManager({
    env: {},
    platform: 'win32',
    execFileImpl: (_file, _args, _opts, cb) => {
      pendingResolve = cb;
    },
    setGlobalProxyFn: () => {
      lateApplyCount += 1;
      return () => {};
    },
  });
  const inflightPromise = mgrDispose.refreshAsync();
  mgrDispose.dispose();
  if (pendingResolve) {
    pendingResolve(
      null,
      '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:9999\r\n',
      '',
    );
  }
  const afterDispose = await inflightPromise;
  assert.equal(lateApplyCount, 0, 'Disposed manager must never apply proxy after in-flight async probe finishes');
  assert.equal(afterDispose.enabled, false);
});

test('v0.5.5 Fix 7: HTTP E2E /api/resync-ledger (chunked vs {}), frontend VM poll backoff & coldStartWarming, I18N parity, and static hygiene', async () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(testDir, '..');
  const paneDir = join(repoRoot, 'sidecars', 'monitor_pane');

  // ---------------- Part A: HTTP E2E /api/resync-ledger (chunked: true vs {}) ----------------
  const root = makeTempDir('agy-tm-v055-e2e-');
  const appData = join(root, 'appData');
  const dataDir = join(appData, 'sidecar_data', 'agy-token-monitor', 'monitor_pane', 'data');
  const fakeHome = join(root, 'home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const baseMs = Date.UTC(2026, 11, 14, 14, 0, 0);
  const convCount = 12;
  for (let i = 0; i < convCount; i++) {
    const hex = (i + 1).toString(16).padStart(2, '0');
    const cid = `e2e550${hex}-0000-4000-8000-0000000000${hex}`;
    const ts = new Date(baseMs + i * 5000).toISOString();
    const tPath = writeTranscript(appData, cid, [
      { step_index: 0, type: 'USER_INPUT', created_at: ts, content: `Session ${i}` },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: ts,
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 1000,
        cache_read_tokens: 2000,
        output_tokens: 100,
      },
    ]);
    const tDate = new Date(baseMs + i * 5000);
    utimesSync(tPath, tDate, tDate);
  }

  const port = await pickFreePort();
  const mainPath = join(paneDir, 'main.mjs');
  const sdkFallback = join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs');
  const env = { ...process.env };
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  delete env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  delete env.ANTIGRAVITY_AGENTAPI_EXE;
  if (existsSync(sdkFallback)) env.SIDECAR_SDK_PATH = sdkFallback;
  env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dataDir;
  env.USERPROFILE = fakeHome;
  env.HOME = fakeHome;
  env.PRICING_SYNC_DISABLE_AUTO = '1';
  env.DISABLE_SYSTEM_PROXY_LOOKUP = '1';

  const child = spawn(process.execPath, [mainPath, '--standalone', String(port)], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolveReady, rejectReady) => {
      if (child.exitCode !== null) {
        rejectReady(new Error(`Sidecar exited early (${child.exitCode})`));
        return;
      }
      const timer = setTimeout(() => rejectReady(new Error('Sidecar startup timeout')), 6000);
      let out = '';
      const checkOut = (chunk) => {
        out += chunk.toString();
        if (out.includes(`[sidecar] listening on 127.0.0.1:${port}`)) {
          clearTimeout(timer);
          resolveReady();
        }
      };
      child.stdout.on('data', checkOut);
      child.stderr.on('data', checkOut);
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`Sidecar exited prematurely (${code}): ${out}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;

    // 1. Chunked resync returns immediately after SNAPSHOT_SYNC_BATCH=3 and drains via background pump
    const chunkedRes = await fetch(`${base}/api/resync-ledger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chunked: true }),
    });
    assert.equal(chunkedRes.status, 200);
    const chunkedBody = await chunkedRes.json();
    assert.equal(chunkedBody.ok, true);
    assert.equal(chunkedBody.syncing, true);
    assert.equal(chunkedBody.onDiskCount, convCount);
    assert.equal(chunkedBody.conversationsCount, 3);
    assert.equal(chunkedBody.pendingCount, convCount - 3);

    let snap = await (await fetch(`${base}/api/snapshot`)).json();
    for (let attempt = 0; attempt < 60 && snap.global?.ledgerSync?.syncing; attempt++) {
      await new Promise((r) => setTimeout(r, 60));
      snap = await (await fetch(`${base}/api/snapshot`)).json();
    }
    assert.equal(snap.global.ledgerSync.syncing, false);
    assert.equal(snap.global.ledgerSync.pendingCount, 0);
    assert.equal(snap.global.periods.all.conversationsCount, convCount);

    // 2. Legacy {} resync completes full yielded sync before replying
    const fullRes = await fetch(`${base}/api/resync-ledger`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(fullRes.status, 200);
    const fullBody = await fullRes.json();
    assert.equal(fullBody.ok, true);
    assert.equal(fullBody.syncing, false);
    assert.equal(fullBody.pendingCount, 0);
    assert.equal(fullBody.onDiskCount, convCount);
    assert.equal(fullBody.conversationsCount, convCount);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise((r) => {
        if (child.exitCode !== null || child.signalCode !== null) return r();
        const t = setTimeout(r, 3000);
        child.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
    rmSync(root, { recursive: true, force: true });
  }

  // ---------------- Part B: Frontend VM poll backoff, coldStartWarming, and chunked resync ----------------
  const appSource = readFileSync(join(paneDir, 'app.js'), 'utf-8');
  const receiptSource = readFileSync(join(paneDir, 'receipt.js'), 'utf-8');
  const pixelSource = readFileSync(join(paneDir, 'pixel_office.js'), 'utf-8');

  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...tokens) {
      for (const tok of tokens) for (const p of String(tok || '').trim().split(/\s+/)) if (p) this.set.add(p);
      this.el._className = [...this.set].join(' ');
    }
    remove(...tokens) {
      for (const tok of tokens) for (const p of String(tok || '').trim().split(/\s+/)) if (p) this.set.delete(p);
      this.el._className = [...this.set].join(' ');
    }
    toggle(tok, force) {
      const k = String(tok || '');
      const next = force === undefined ? !this.set.has(k) : Boolean(force);
      if (next) this.set.add(k);
      else this.set.delete(k);
      this.el._className = [...this.set].join(' ');
      return next;
    }
    contains(tok) {
      return this.set.has(String(tok || ''));
    }
    _sync(str) {
      this.set = new Set(String(str || '').trim().split(/\s+/).filter(Boolean));
    }
  }

  class FakeNode {
    constructor(tag = 'DIV') {
      this.nodeType = tag === '#TEXT' ? 3 : 1;
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.childNodes = this.children;
      this.parentElement = null;
      this._text = '';
      this._className = '';
      this.classList = new FakeClassList(this);
      this.dataset = {};
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' };
      this.value = '';
      this.disabled = false;
      this.title = '';
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollWidth = 0;
    }
    get id() { return this.attributes.get('id') || ''; }
    set id(v) { this.attributes.set('id', String(v || '')); }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); this.classList._sync(this._className); }
    get textContent() { return this.children.length > 0 ? this.children.map((c) => c.textContent).join('') : this._text; }
    set textContent(v) { this._text = String(v ?? ''); this.children.length = 0; }
    setAttribute(k, v) { if (k === 'class') this.className = v; else this.attributes.set(String(k), String(v)); }
    getAttribute(k) { return k === 'class' ? this._className : (this.attributes.get(String(k)) ?? null); }
    removeAttribute(k) { this.attributes.delete(String(k)); }
    appendChild(c) { if (c) { c.parentElement = this; this.children.push(c); } return c; }
    replaceChildren(...nodes) { this.children.length = 0; this._text = ''; for (const n of nodes) this.appendChild(typeof n === 'string' ? fakeDocument.createTextNode(n) : n); }
    remove() { this.parentElement = null; }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    dispatchEvent(type, ev = {}) {
      const event = { type, target: ev.target || this, key: ev.key || '', preventDefault() {}, stopPropagation() {} };
      for (const fn of this.listeners.get(type) || []) fn(event);
      return event;
    }
    click() { return this.dispatchEvent('click'); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
  }

  const elementsById = new Map();
  const rootBody = new FakeNode('BODY');
  const fakeDocument = {
    hidden: false,
    readyState: 'complete',
    documentElement: new FakeNode('HTML'),
    body: rootBody,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createTextNode: (txt) => { const n = new FakeNode('#TEXT'); n._text = String(txt ?? ''); return n; },
    getElementById(id) {
      const k = String(id);
      if (!elementsById.has(k)) {
        const el = new FakeNode('DIV');
        el.id = k;
        rootBody.appendChild(el);
        elementsById.set(k, el);
      }
      return elementsById.get(k);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  let timerSeq = 1;
  const pendingTimeouts = new Map();
  const scheduledPollDelays = [];
  let fetchMode = 'hang'; // 'hang' | 'network_err' | 'unchanged'
  let resyncBehavior = { ok: true, syncing: true, conversationsCount: 3, pendingCount: 9, onDiskCount: 12 };
  const postedResyncBodies = [];

  const sandbox = {
    window: null,
    globalThis: null,
    document: fakeDocument,
    Node: FakeNode,
    MutationObserver: class { observe() {} disconnect() {} },
    AbortController: globalThis.AbortController,
    URLSearchParams: globalThis.URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    JSON,
    Promise,
    Error,
    RegExp,
    Intl,
    encodeURIComponent,
    decodeURIComponent,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => timerSeq++,
    clearInterval: () => {},
    setTimeout: (fn, ms = 0) => {
      const id = timerSeq++;
      const delay = Number(ms) || 0;
      pendingTimeouts.set(id, { id, fn, ms: delay });
      if (delay !== 15000 && delay >= 350 && delay <= 5000) {
        scheduledPollDelays.push(delay);
      }
      return id;
    },
    clearTimeout: (id) => { pendingTimeouts.delete(id); },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    getComputedStyle: () => ({ color: 'rgb(15, 23, 42)', backgroundColor: 'rgb(255, 255, 255)', getPropertyValue: () => '' }),
    navigator: { clipboard: { writeText: async () => {} } },
    addEventListener() {},
    removeEventListener() {},
    innerWidth: 560,
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    fetch: async (url, init = {}) => {
      const u = String(url || '');
      if (u.includes('/api/resync-ledger')) {
        postedResyncBodies.push(JSON.parse(init.body || '{}'));
        return { ok: true, status: 200, json: async () => resyncBehavior };
      }
      if (u.includes('/api/prefs')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, prefs: { ...DEFAULT_PREFS } }) };
      }
      if (fetchMode === 'hang') {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (fetchMode === 'network_err') {
        throw new Error('ECONNREFUSED');
      }
      return { ok: true, status: 200, json: async () => ({ unchanged: true, etag: 'etag-ok' }) };
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.sidecar = { conversationId: 'conv-v055-vm', fetch: sandbox.fetch, ui: { toggleConversation() {} } };

  vm.createContext(sandbox);
  vm.runInContext(receiptSource, sandbox);
  vm.runInContext(pixelSource, sandbox);
  const controlledAppSrc = appSource
    .replace(
      /if\s*\(document\.readyState\s*===\s*'loading'\)/,
      'globalThis.__tmV055 = { state, I18N, init, pollSnapshot, getPollRetryDelayMs, handleResyncLedgerClick };\n  if (document.readyState === \'loading\')',
    )
    .replace(
      /if\s*\(document\.readyState\s*===\s*'loading'\)\s*\{[\s\S]*?\}\s*else\s*\{\s*init\(\);\s*\}/,
      '/* manual init in test */',
    );
  vm.runInContext(controlledAppSrc, sandbox);

  const vmApi = sandbox.__tmV055;
  assert.ok(vmApi && typeof vmApi.getPollRetryDelayMs === 'function');
  assert.equal(typeof sandbox.window.__TOKEN_MONITOR_TEST__?.getPollRetryDelayMs, 'function');

  // Verify getPollRetryDelayMs backoff curve directly
  assert.equal(vmApi.getPollRetryDelayMs(0, { force: true, ledgerSyncing: false }), 0);
  assert.equal(vmApi.getPollRetryDelayMs(5, { force: true, ledgerSyncing: false }), 0);
  assert.equal(vmApi.getPollRetryDelayMs(0, { ledgerSyncing: false }), 1000);
  assert.equal(vmApi.getPollRetryDelayMs(0, { ledgerSyncing: true }), 350);
  assert.equal(vmApi.getPollRetryDelayMs(1), 1000);
  assert.equal(vmApi.getPollRetryDelayMs(2), 2000);
  assert.equal(vmApi.getPollRetryDelayMs(3), 4000);
  assert.equal(vmApi.getPollRetryDelayMs(4), 5000);
  assert.equal(vmApi.getPollRetryDelayMs(8), 5000);

  // Trigger initial pollSnapshot(true) via init(), fire 15s timeout -> friendly coldStartWarming banner without fetchErrorPrefix
  vmApi.init();
  await new Promise((r) => setImmediate(r));
  const abortTimerEntry = [...pendingTimeouts.values()].find((t) => t.ms === 15000);
  assert.ok(abortTimerEntry, 'pollSnapshot must register 15s timeout');
  pendingTimeouts.delete(abortTimerEntry.id);
  abortTimerEntry.fn();
  await new Promise((r) => setImmediate(r));

  const errBanner = fakeDocument.getElementById('error-banner');
  assert.equal(vmApi.state.consecutivePollErrors, 1);
  assert.equal(errBanner.classList.contains('hidden'), false);
  assert.equal(errBanner.textContent, vmApi.I18N.zh['common.coldStartWarming']);
  assert.equal(scheduledPollDelays[scheduledPollDelays.length - 1], 1000);

  // Toggling language re-translates coldStartWarming WITHOUT adding fetchErrorPrefix
  fakeDocument.getElementById('btn-lang-toggle').click();
  assert.equal(errBanner.textContent, vmApi.I18N.en['common.coldStartWarming']);
  fakeDocument.getElementById('btn-lang-toggle').click();
  assert.equal(errBanner.textContent, vmApi.I18N.zh['common.coldStartWarming']);

  // Subsequent poll errors advance backoff 2000 -> 4000 -> 5000 -> 5000 and switch to fetchErrorPrefix
  fetchMode = 'network_err';
  for (const expectedNextDelay of [2000, 4000, 5000, 5000]) {
    const nextPoll = [...pendingTimeouts.values()].find((t) => t.ms >= 1000 && t.ms <= 5000);
    assert.ok(nextPoll, 'Expected scheduled poll timer');
    pendingTimeouts.delete(nextPoll.id);
    nextPoll.fn();
    await new Promise((r) => setImmediate(r));
    assert.equal(scheduledPollDelays[scheduledPollDelays.length - 1], expectedNextDelay);
    assert.equal(errBanner.textContent.includes('ECONNREFUSED'), true);
  }
  assert.equal(vmApi.state.consecutivePollErrors, 5);

  // Valid unchanged snapshot response resets consecutivePollErrors = 0 and hides error banner
  fetchMode = 'unchanged';
  const recoveryPoll = [...pendingTimeouts.values()].find((t) => t.ms === 5000);
  assert.ok(recoveryPoll);
  pendingTimeouts.delete(recoveryPoll.id);
  recoveryPoll.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(vmApi.state.consecutivePollErrors, 0);
  assert.equal(vmApi.state.lastError, '');
  assert.equal(errBanner.classList.contains('hidden'), true);
  assert.equal(scheduledPollDelays[scheduledPollDelays.length - 1], 1000);

  // Manual resync button sends { chunked: true } and renders settings.resyncStarted vs settings.resyncDone
  const resyncBtn = fakeDocument.getElementById('btn-resync-ledger');
  const feedbackEl = fakeDocument.getElementById('settings-feedback');
  resyncBtn.click(); // arm
  assert.equal(vmApi.state.resyncConfirmArmed, true);
  resyncBtn.click(); // confirm -> POST { chunked: true }
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(postedResyncBodies[0], { chunked: true });
  assert.equal(feedbackEl.textContent, '已开始后台重建账本（已加载 3 个，剩余 9 个排队中）');

  resyncBehavior = { ok: true, syncing: false, conversationsCount: 12, pendingCount: 0, onDiskCount: 12 };
  vmApi.state.resyncConfirmArmed = true;
  await vmApi.handleResyncLedgerClick();
  assert.deepEqual(postedResyncBodies[1], { chunked: true });
  assert.equal(feedbackEl.textContent, '已同步 12 个磁盘会话');

  // ---------------- Part C: I18N parity & v0.5.5 static hygiene ----------------
  const mainSource = readFileSync(join(paneDir, 'main.mjs'), 'utf-8');
  const netProxySource = readFileSync(join(paneDir, 'net_proxy.mjs'), 'utf-8');
  const parserSource = readFileSync(join(paneDir, 'parser.mjs'), 'utf-8');
  const pricingSyncSource = readFileSync(join(paneDir, 'pricing_sync.mjs'), 'utf-8');
  const releaseUpdaterSource = readFileSync(join(paneDir, 'release_updater.mjs'), 'utf-8');
  const selfPerfSource = readFileSync(fileURLToPath(import.meta.url), 'utf-8');

  // main.mjs v0.5.5 constants & non-blocking proxy wiring
  assert.match(mainSource, /const\s+SNAPSHOT_SYNC_BATCH\s*=\s*3\b/);
  assert.match(mainSource, /const\s+BG_LEDGER_BATCH\s*=\s*4\b/);
  assert.match(mainSource, /const\s+BG_LEDGER_INTERVAL_MS\s*=\s*180\b/);
  assert.match(mainSource, /const\s+FULL_LEDGER_SCAN_INTERVAL_MS\s*=\s*20_000\b/);
  assert.match(mainSource, /createSystemProxyManager\(\{\s*failedLookupCooldownMs:\s*30_000\s*\}\)/);
  assert.match(mainSource, /systemProxy\.refreshAsync\(\)/);
  const snapshotHandlerStart = mainSource.indexOf("'/api/snapshot'");
  const snapshotHandlerEnd = mainSource.indexOf("'/api/prefs'", snapshotHandlerStart);
  assert.ok(snapshotHandlerStart > 0 && snapshotHandlerEnd > snapshotHandlerStart);
  assert.equal(
    mainSource.slice(snapshotHandlerStart, snapshotHandlerEnd).includes('systemProxy.refresh('),
    false,
    '/api/snapshot must NOT call synchronous systemProxy.refresh()',
  );

  // I18N.zh and I18N.en 100% key and {placeholder} parity + new v0.5.5 keys
  const i18nStart = appSource.indexOf('const I18N = {');
  const i18nMatch = appSource
    .slice(i18nStart)
    .match(/zh:\s*\{([\s\S]*?)\n\s*\},\s*\n\s*en:\s*\{([\s\S]*?)\n\s*\},/);
  assert.ok(i18nMatch);
  const extractI18n = (block) =>
    new Map([...block.matchAll(/^\s*'([^']+)'\s*:\s*'((?:\\.|[^'\\])*)'/gm)].map((m) => [m[1], m[2]]));
  const zhMap = extractI18n(i18nMatch[1]);
  const enMap = extractI18n(i18nMatch[2]);
  assert.deepEqual([...zhMap.keys()].sort(), [...enMap.keys()].sort());
  for (const k of ['common.coldStartWarming', 'settings.resyncStarted']) {
    assert.equal(zhMap.has(k) && zhMap.get(k).length > 0, true, `Missing zh key ${k}`);
    assert.equal(enMap.has(k) && enMap.get(k).length > 0, true, `Missing en key ${k}`);
  }
  const placeholdersOf = (s) => [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const [k, v] of zhMap.entries()) {
    assert.deepEqual(placeholdersOf(v), placeholdersOf(enMap.get(k)), `Placeholder mismatch on ${k}`);
  }

  // Manifests & balanced [MODIFIED BEGIN/END] annotations across modified files including backend_perf.test.mjs
  const pluginJson = JSON.parse(readFileSync(join(repoRoot, 'plugin.json'), 'utf-8'));
  const packageJson = JSON.parse(readFileSync(join(paneDir, 'package.json'), 'utf-8'));
// ============================================================================
// [MODIFIED BEGIN] 2026-12-19 10:10:25
// Description: Bump manifest version assertions from 0.5.5 to 0.5.6.
// ============================================================================
  assert.equal(pluginJson.version, '0.5.6');
  assert.equal(packageJson.version, '0.5.6');
// ============================================================================
// [MODIFIED END] 2026-12-19 10:10:25
// ============================================================================

  const modBegin = '[' + 'MODIFIED BEGIN]';
  const modEnd = '[' + 'MODIFIED END]';
  const bannedTerm = '\u6c34\u4f4d';
  for (const [label, src] of [
    ['parser.mjs', parserSource],
    ['net_proxy.mjs', netProxySource],
    ['main.mjs', mainSource],
    ['pricing_sync.mjs', pricingSyncSource],
    ['release_updater.mjs', releaseUpdaterSource],
    ['app.js', appSource],
    ['tests/backend_perf.test.mjs', selfPerfSource],
  ]) {
    assert.equal(src.includes(bannedTerm), false, `${label} must not contain banned term`);
    let depth = 0;
    let minDepth = 0;
    let begins = 0;
    let ends = 0;
    for (const line of src.split(/\r?\n/)) {
      if (line.includes(modBegin)) {
        depth += 1;
        begins += 1;
      }
      if (line.includes(modEnd)) {
        depth -= 1;
        ends += 1;
        if (depth < minDepth) minDepth = depth;
      }
    }
    assert.ok(begins > 0 && begins === ends && depth === 0 && minDepth === 0, `${label} unbalanced annotations`);
  }
});
// ============================================================================
// [MODIFIED END] 2026-12-14 16:52:19
// ============================================================================
