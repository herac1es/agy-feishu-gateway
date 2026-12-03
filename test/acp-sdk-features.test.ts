import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as acp from '@agentclientprotocol/sdk/unstable';
import {
  AgyAcpClient,
  type AcpCompactionEvent,
  type AcpElicitationContext,
  type AcpElicitationHandler,
  type AcpNoticeEvent,
  type AcpPlanState,
  type AcpPromptHandlers,
  type AcpPromptResult,
  type AcpSubagentState,
} from '../src/acp/client.js';
import { parseDirCommandArgs, parseGatewayCommand } from '../src/commands.js';
import type { GatewayConfig } from '../src/config.js';
import {
  ACP_ELICITATION_ACTION,
  buildElicitationCard,
  buildElicitationResolvedCard,
  buildFinalCard,
  coerceElicitationFormValues,
  formatPlanLines,
  formatSubagentLines,
} from '../src/feishu/cards.js';
import type {
  FeishuCardActionTriggerEvent,
  FeishuCardCallbackResponse,
  FeishuGatewayClient,
  FeishuRawMessageReceiveEvent,
  FeishuSendTarget,
} from '../src/feishu/client.js';
import { FeishuAcpGateway } from '../src/gateway.js';
import { SessionStore } from '../src/store.js';

function makeConfig(dataDir: string): GatewayConfig {
  return {
    rootDir: dataDir,
    envFile: path.join(dataDir, '.env'),
    feishuAppId: 'cli_test',
    feishuAppSecret: 'secret_test',
    feishuDomain: 'feishu',
    groupRequireMention: false,
    defaultCwd: dataDir,
    agyBin: 'agy',
    dataDir,
    lockDir: path.join(dataDir, 'locks'),
    cardUpdateIntervalMs: 400,
    version: '0.1.0',
    releaseId: 'test',
  };
}

function makeGroupEvent(messageId: string, text: string): FeishuRawMessageReceiveEvent {
  return {
    event_id: `ev_${messageId}`,
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: messageId,
      create_time: String(Date.now()),
      chat_id: 'oc_grp_sdk',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ACP SDK 2.12 protocol updates and client capabilities', () => {
  it('handles plan_update, plan_removed, subagent_update, compaction, notices, session_info, mode, and child isolation', async () => {
    const client = new AgyAcpClient({ agyBin: 'agy', defaultCwd: '/tmp' });
    const internal = client as unknown as {
      connection: unknown;
      initPromise: Promise<unknown>;
      initResponse: unknown;
      handleSessionUpdate: (n: acp.SessionNotification) => void;
    };

    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const sessionInfoEvents: Array<{ sessionId: string; title?: string | null }> = [];
    const modeEvents: Array<{ sessionId: string; modeId: string }> = [];
    client.setSessionInfoHandler((sid, info) => sessionInfoEvents.push({ sessionId: sid, title: info.title }));
    client.setModeChangeHandler((sid, modeId) => modeEvents.push({ sessionId: sid, modeId }));

    internal.connection = {
      agent: {
        request: async (method: string, params: Record<string, unknown>) => {
          requests.push({ method, params });
          if (method === 'session/new') {
            return {
              sessionId: 'sess_root',
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'default', name: 'Default' },
                  { id: 'auto', name: 'Auto' },
                  { id: 'plan', name: 'Plan' },
                ],
              },
              configOptions: [
                {
                  id: 'model',
                  name: 'Model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
                },
                {
                  id: 'mode',
                  name: 'Mode',
                  category: 'mode',
                  type: 'select',
                  currentValue: 'default',
                  options: [
                    { value: 'default', name: 'Default' },
                    { value: 'auto', name: 'Auto' },
                    { value: 'plan', name: 'Plan' },
                  ],
                },
              ],
            };
          }
          if (method === 'session/set_mode') {
            return {};
          }
          if (method === 'session/list') {
            return {
              sessions: [
                {
                  sessionId: 'sess_root',
                  cwd: '/tmp/main',
                  additionalDirectories: ['/tmp/extra'],
                  title: 'Test Session',
                  updatedAt: '2026-12-03T10:00:00Z',
                },
              ],
            };
          }
          if (method === 'session/prompt') {
            // 1. Session info, mode, and available commands
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: { sessionUpdate: 'session_info_update', title: 'SDK 2.12 Feature Test' },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'plan', description: 'Plan carefully' }],
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
            });

            // 2. Plan updates (items + markdown + removal)
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'plan_update',
                plan: {
                  type: 'items',
                  planId: 'p1',
                  entries: [
                    { content: 'Upgrade SDK', priority: 'high', status: 'completed' },
                    { content: 'Verify tests', priority: 'medium', status: 'in_progress' },
                  ],
                },
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'plan_update',
                plan: {
                  type: 'markdown',
                  planId: 'p2',
                  content: '# Draft Plan\nDetails here',
                  path: '/tmp/plan.md',
                },
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: { sessionUpdate: 'plan_removed', planId: 'p2' },
            });
            // Removing unknown planId must be ignored cleanly
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: { sessionUpdate: 'plan_removed', planId: 'unknown_plan' },
            });

            // 3. Subagent announcement + child traffic isolation
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'subagent_update',
                sessionId: 'sess_child_1',
                title: 'Codebase Researcher',
                description: 'Inspects files',
                state: { state: 'running' },
              },
            });
            // Child session emits text — MUST NOT leak into parent's final reply!
            internal.handleSessionUpdate({
              sessionId: 'sess_child_1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'CHILD_INTERNAL_TEXT_DO_NOT_LEAK' },
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'subagent_update',
                sessionId: 'sess_child_1',
                state: { state: 'idle', stopReason: 'end_turn' },
              },
            });

            // 4. Tool call with session reference content
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc_sub',
                title: 'Run subagent',
                status: 'completed',
                content: [{ type: 'session', sessionId: 'sess_child_1' }],
              },
            });

            // 5. Compaction & notice
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'compaction_update',
                compactionId: 'cmp_1',
                status: 'in_progress',
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'compaction_summary_chunk',
                compactionId: 'cmp_1',
                content: { type: 'text', text: 'Compacted earlier turns.' },
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'compaction_update',
                compactionId: 'cmp_1',
                status: 'completed',
              },
            });
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'notice',
                severity: 'warning',
                title: 'Context near limit',
                description: 'Auto-compaction ran.',
              },
            });

            // 6. Parent final reply
            internal.handleSessionUpdate({
              sessionId: 'sess_root',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'PARENT_FINAL_ANSWER' },
              },
            });

            return {
              stopReason: 'end_turn',
              usage: {
                inputTokens: 1200,
                outputTokens: 300,
                thoughtTokens: 80,
                cachedReadTokens: 600,
                totalTokens: 1580,
              },
            };
          }
          if (method === 'session/close') return {};
          throw new Error(`Unexpected method: ${method}`);
        },
        notify: async () => undefined,
      },
      close: () => undefined,
    };

    const initResp = {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          resume: {},
          list: {},
          close: {},
          additionalDirectories: {},
          systemPrompt: {},
        },
      },
    };
    internal.initResponse = initResp;
    internal.initPromise = Promise.resolve(initResp);

    const ensured = await client.ensureSession({
      cwd: '/tmp/main',
      additionalDirectories: ['/tmp/extra'],
    });
    assert.equal(ensured.sessionId, 'sess_root');
    assert.deepEqual(ensured.additionalDirectories, ['/tmp/extra']);

    // Verify standard ACP systemPrompt & additionalDirectories were sent when advertised
    const newReq = requests.find((r) => r.method === 'session/new');
    assert.ok(newReq);
    assert.deepEqual(newReq.params.additionalDirectories, ['/tmp/extra']);
    assert.equal((newReq.params.systemPrompt as { mode?: string })?.mode, 'append');
    assert.equal(newReq.params._meta, undefined);

    let lastPlans: AcpPlanState[] = [];
    let lastSubagents: AcpSubagentState[] = [];
    const compactions: AcpCompactionEvent[] = [];
    const notices: AcpNoticeEvent[] = [];

    const result = await client.prompt(
      ensured.sessionId,
      [{ type: 'text', text: 'run test' }],
      {
        onPlanUpdate: (p) => {
          lastPlans = p;
        },
        onSubagentUpdate: (_sub, all) => {
          lastSubagents = all;
        },
        onCompactionUpdate: (c) => compactions.push(c),
        onNotice: (n) => notices.push(n),
      },
    );

    assert.equal(result.text, 'PARENT_FINAL_ANSWER');
    assert.doesNotMatch(result.text, /CHILD_INTERNAL_TEXT_DO_NOT_LEAK/);
    assert.equal(client.resolveRootSessionId('sess_child_1'), 'sess_root');

    assert.equal(lastPlans.length, 1);
    assert.equal(lastPlans[0].planId, 'p1');
    assert.equal(formatPlanLines(lastPlans).length, 2);

    assert.equal(lastSubagents.length, 1);
    assert.equal(lastSubagents[0].title, 'Codebase Researcher');
    assert.equal(lastSubagents[0].state, 'idle');
    assert.match(formatSubagentLines(lastSubagents)[0], /已完成/);

    assert.equal(result.toolEvents[0].resultText, 'subagent session: sess_child_1');
    assert.equal(compactions.at(-1)?.status, 'completed');
    assert.equal(compactions.at(-1)?.summary, 'Compacted earlier turns.');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].title, 'Context near limit');

    assert.equal(result.usage.inputTokens, 1200);
    assert.equal(result.usage.cachedReadTokens, 600);
    assert.equal(result.usage.totalTokens, 1580);

    assert.equal(sessionInfoEvents.at(-1)?.title, 'SDK 2.12 Feature Test');
    assert.equal(modeEvents.at(-1)?.modeId, 'plan');
    assert.equal(client.getAvailableCommands(ensured.sessionId)[0]?.name, 'plan');

    const listed = await client.listSessions({ cwd: '/tmp/main' });
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0].title, 'Test Session');

    // Final card renders cached tokens, context %, and warning notices
    const finalCard = buildFinalCard({
      status: 'completed',
      text: result.text,
      elapsedMs: 1200,
      cwd: '/tmp/main',
      usage: { ...result.usage, contextUsed: 12000, contextSize: 1_000_000 },
      notices: result.notices,
    });
    const serialized = JSON.stringify(finalCard);
    assert.match(serialized, /cache 600/);
    assert.match(serialized, /上下文: 12\.0K\/1\.0M \(1%\)/);
    assert.match(serialized, /Context near limit/);
  });

  it('preserves PromptResponse.usage and handles elicitation/create over an in-process SDK 2.12 connection', async () => {
    const agentApp = acp
      .agent({ name: 'test-agent' })
      .onRequest(acp.methods.agent.initialize, () => ({
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: 'InProcessAgent', version: '2.12.0-test' },
      }))
      .onRequest(acp.methods.agent.session.new, () => ({
        sessionId: 'inproc_sess_1',
      }))
      .onRequest(acp.methods.agent.session.prompt, async ({ client, params }) => {
        const answer = await client.request(acp.methods.client.elicitation.create, {
          sessionId: params.sessionId,
          mode: 'form',
          message: 'Pick one',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Framework',
                oneOf: [
                  { const: '1', title: 'React' },
                  { const: '2', title: 'Vue' },
                ],
              },
            },
          },
        });
        assert.equal(answer.action, 'accept');
        await client.notify(acp.methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Chosen=${JSON.stringify((answer as { content?: unknown }).content)}` },
          },
        });
        return {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 500,
            outputTokens: 42,
            thoughtTokens: 15,
            cachedReadTokens: 200,
            totalTokens: 557,
          },
        };
      });

    const clientApp = acp
      .client({ name: 'test-client' })
      .onRequest(acp.methods.client.elicitation.create, () => ({
        action: 'accept',
        content: { q1: '1' },
      }))
      .onNotification(acp.methods.client.session.update, () => undefined);

    const conn = clientApp.connect(agentApp);
    try {
      const init = await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: { elicitation: { form: {} }, plan: {}, subagents: {} },
      });
      assert.equal(init.agentInfo?.name, 'InProcessAgent');

      const created = await conn.agent.request(acp.methods.agent.session.new, {
        cwd: '/tmp',
        mcpServers: [],
      });
      const promptRes = await conn.agent.request(acp.methods.agent.session.prompt, {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      });

      assert.equal(promptRes.stopReason, 'end_turn');
      assert.equal(promptRes.usage?.totalTokens, 557);
      assert.equal(promptRes.usage?.cachedReadTokens, 200);
      assert.equal(promptRes.usage?.thoughtTokens, 15);
    } finally {
      conn.close();
    }
  });
});

describe('Feishu Card 2.0 ACP Elicitation cards & gateway callback orchestration', () => {
  it('builds quick-select card for single-choice ask_question and full form card for multi-question/multi-select', () => {
    const singleReq: acp.CreateElicitationRequest = {
      sessionId: 's1',
      mode: 'form',
      message: 'The agent has a question.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: 'Deploy target?',
            oneOf: [
              { const: '1', title: 'Staging' },
              { const: '2', title: 'Production' },
            ],
          },
          q1_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional custom answer',
          },
        },
      },
    };
    const quickCard = buildElicitationCard({ requestId: 'req_1', request: singleReq });
    assert.equal(quickCard.schema, '2.0');
    const quickSerialized = JSON.stringify(quickCard);
    assert.match(quickSerialized, /quick_select/);
    assert.match(quickSerialized, /Staging/);
    assert.match(quickSerialized, /Production/);
    assert.match(quickSerialized, /q1_other/);

    const multiSchema: acp.ElicitationSchema = {
      type: 'object',
      required: ['q1', 'count'],
      properties: {
        q1: {
          type: 'string',
          title: 'Environment',
          oneOf: [
            { const: '1', title: 'Dev' },
            { const: '2', title: 'Prod' },
          ],
        },
        q2: {
          type: 'array',
          title: 'Checks',
          items: {
            anyOf: [
              { const: '1', title: 'Lint' },
              { const: '2', title: 'Test' },
            ],
          },
        },
        confirm: {
          type: 'boolean',
          title: 'Auto restart?',
        },
        count: {
          type: 'integer',
          title: 'Retries',
        },
      },
    };
    const multiReq: acp.CreateElicitationRequest = {
      sessionId: 's1',
      mode: 'form',
      message: 'The agent has 2 questions.',
      requestedSchema: multiSchema,
    };
    const formCard = buildElicitationCard({ requestId: 'req_2', request: multiReq });
    const formSerialized = JSON.stringify(formCard);
    assert.match(formSerialized, /"tag":"form"/);
    assert.match(formSerialized, /"tag":"select_static"/);
    assert.match(formSerialized, /"tag":"multi_select_static"/);
    assert.match(formSerialized, /"form_action_type":"submit"/);

    const coerced = coerceElicitationFormValues(multiSchema, {
      q1: '2',
      q2: ['1', '2'],
      confirm: 'true',
      count: '3',
    });
    assert.deepEqual(coerced.missingRequired, []);
    assert.deepEqual(coerced.content, {
      q1: '2',
      q2: ['1', '2'],
      confirm: true,
      count: 3,
    });
    assert.equal(coerced.summaryLines.length, 4);

    const urlCard = buildElicitationCard({
      requestId: 'req_3',
      request: {
        sessionId: 's1',
        mode: 'url',
        elicitationId: 'el_oauth_1',
        url: 'https://example.com/auth',
        message: 'Complete OAuth login',
      },
    });
    assert.match(JSON.stringify(urlCard), /"type":"open_url"/);
    assert.match(JSON.stringify(urlCard), /https:\/\/example\.com\/auth/);

    const resolved = buildElicitationResolvedCard({
      outcome: 'accepted',
      message: 'Deploy target?',
      summaryLines: ['- 已选择：**Staging**'],
    });
    assert.equal(resolved.schema, '2.0');
    assert.doesNotMatch(JSON.stringify(resolved), /"tag":"button"/);
  });

  it('routes elicitation card callbacks (quick select, form_value fallback, URL complete) and /mode, /dir, /sessions, /resume commands', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gw-sdk212-'));
    const extraDir = path.join(tmpDir, 'extra-repo');
    fs.mkdirSync(extraDir, { recursive: true });

    try {
      const sentTexts: string[] = [];
      const sentCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];
      const patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = [];

      let onMessage!: (ev: FeishuRawMessageReceiveEvent) => Promise<void>;
      let onCardAction!: (ev: FeishuCardActionTriggerEvent) => Promise<FeishuCardCallbackResponse | void>;
      let elicitationHandler: AcpElicitationHandler | null = null;
      let elicitationCompleteHandler:
        | ((n: acp.CompleteElicitationNotification) => void | Promise<void>)
        | null = null;

      let activeMode = 'auto';
      const ensureHistory: Array<Record<string, unknown>> = [];

      const fakeFeishu = {
        getBotInfo: async () => ({ openId: 'ou_bot', appName: 'TestBot' }),
        startWebSocket: async (
          handler: (ev: FeishuRawMessageReceiveEvent) => Promise<void>,
          callbacks?: {
            onCardAction?: (
              ev: FeishuCardActionTriggerEvent,
            ) => Promise<FeishuCardCallbackResponse | void>;
          },
        ) => {
          onMessage = handler;
          onCardAction = callbacks!.onCardAction!;
        },
        stopWebSocket: () => undefined,
        getMessage: async () => null,
        downloadMessageResource: async () => '',
        createMessageCot: async () => ({ cotId: 'cot_1', messageId: 'om_cot_1' }),
        writeMessageCotEvents: async () => undefined,
        completeMessageCot: async () => undefined,
        sendCard: async (_target: FeishuSendTarget, card: Record<string, unknown>) => {
          const messageId = `om_card_${sentCards.length + 1}`;
          sentCards.push({ messageId, card });
          return messageId;
        },
        patchCard: async (messageId: string, card: Record<string, unknown>) => {
          patchedCards.push({ messageId, card });
        },
        sendText: async (_target: FeishuSendTarget, text: string) => {
          sentTexts.push(text);
          return `om_txt_${sentTexts.length}`;
        },
      } as unknown as FeishuGatewayClient;

      const promptDeferred = makeDeferred<AcpPromptResult>();

      const fakeAcp = {
        initialize: async () => ({ protocolVersion: 1, agentInfo: { name: 'agy', version: '1.5.22' } }),
        shutdown: async () => undefined,
        getAgentInfo: () => ({ name: 'Antigravity ACP Server', version: '1.5.22' }),
        getCachedModes: () => [
          { id: 'auto', name: 'Auto', description: 'Auto approve safe commands' },
          { id: 'plan', name: 'Plan', description: 'Plan before acting' },
        ],
        getAvailableCommands: () => [{ name: 'plan', description: 'Plan task' }],
        setAsyncTurnHandler: () => undefined,
        setElicitationHandler: (h: AcpElicitationHandler | null) => {
          elicitationHandler = h;
        },
        setElicitationCompleteHandler: (
          h: ((n: acp.CompleteElicitationNotification) => void | Promise<void>) | null,
        ) => {
          elicitationCompleteHandler = h;
        },
        setSessionInfoHandler: () => undefined,
        setModeChangeHandler: () => undefined,
        takePendingAsyncTurn: () => null,
        closeSession: async () => undefined,
        ensureSession: async (params: Record<string, unknown>) => {
          ensureHistory.push(params);
          const sid = (params.sessionId as string | undefined) ?? 'sess_gw_1';
          const loaded = Boolean(params.sessionId && params.sessionId !== 'missing-sess-id');
          return {
            sessionId: loaded ? sid : 'sess_gw_new',
            loaded,
            currentModelId: 'gemini-4-neon',
            currentThoughtLevel: 'high',
            currentModeId: (params.modeId as string | undefined) ?? activeMode,
            availableModels: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
            availableThoughtLevels: [{ id: 'high', name: 'High' }],
            availableModes: [
              { id: 'auto', name: 'Auto', description: 'Auto mode' },
              { id: 'plan', name: 'Plan', description: 'Plan mode' },
            ],
            additionalDirectories: (params.additionalDirectories as string[] | undefined) ?? [],
            sessionTitle: sid === 'sess_hist_1' ? 'Restored History' : undefined,
          };
        },
        setMode: async (_sid: string, modeId: string) => {
          activeMode = modeId;
          return modeId;
        },
        listSessions: async () => ({
          sessions: [
            {
              sessionId: 'sess_hist_1',
              cwd: tmpDir,
              title: 'Restored History',
              updatedAt: '2026-12-03T12:00:00Z',
            },
          ],
        }),
        prompt: async (_sid: string, _blocks: unknown, _handlers?: AcpPromptHandlers) =>
          promptDeferred.promise,
      } as unknown as AgyAcpClient;

      const gateway = new FeishuAcpGateway(makeConfig(tmpDir), fakeFeishu, fakeAcp);
      await gateway.start();

      // 1. /dir add + /dir list
      await onMessage(makeGroupEvent('om_1', `/dir add ${extraDir}`));
      assert.match(sentTexts.at(-1) ?? '', /已添加附加工作区目录/);
      assert.deepEqual(
        new SessionStore(tmpDir).get('group:oc_grp_sdk')?.additionalDirectories,
        [extraDir],
      );

      // 2. /mode plan
      await onMessage(makeGroupEvent('om_2', '/mode plan'));
      assert.match(sentTexts.at(-1) ?? '', /已切换会话执行模式为：plan/);
      assert.equal(new SessionStore(tmpDir).get('group:oc_grp_sdk')?.modeId, 'plan');

      // 3. /sessions + /resume 1
      await onMessage(makeGroupEvent('om_3', '/sessions'));
      assert.match(sentTexts.at(-1) ?? '', /Restored History/);
      await onMessage(makeGroupEvent('om_4', '/resume 1'));
      assert.match(sentTexts.at(-1) ?? '', /已绑定并恢复历史会话：sess_hist_1/);
      assert.equal(new SessionStore(tmpDir).get('group:oc_grp_sdk')?.sessionId, 'sess_hist_1');

      // 4. Start a turn so sessionRoutes is populated for elicitation
      const turnDone = onMessage(makeGroupEvent('om_5', 'ask me something'));
      await new Promise((r) => setTimeout(r, 20));
      const triggerElicitation = elicitationHandler as AcpElicitationHandler | null;
      const triggerElicitationComplete = elicitationCompleteHandler as
        | ((n: acp.CompleteElicitationNotification) => void | Promise<void>)
        | null;
      assert.ok(triggerElicitation);
      assert.ok(triggerElicitationComplete);

      // 4a. Quick-select elicitation
      const ac1 = new AbortController();
      const elicit1Promise = triggerElicitation({
        sessionId: 'sess_hist_1',
        rootSessionId: 'sess_hist_1',
        signal: ac1.signal,
        request: {
          sessionId: 'sess_hist_1',
          mode: 'form',
          message: 'Pick option',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'string',
                title: 'Choice',
                oneOf: [
                  { const: '1', title: 'Alpha' },
                  { const: '2', title: 'Beta' },
                ],
              },
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      const card1 = sentCards.at(-1)!;
      const reqIdMatch = JSON.stringify(card1.card).match(/"requestId":"([^"]+)"/);
      assert.ok(reqIdMatch);
      const cb1 = await onCardAction({
        action: {
          tag: 'button',
          value: {
            kind: ACP_ELICITATION_ACTION,
            requestId: reqIdMatch[1],
            action: 'quick_select',
            fieldName: 'q1',
            optionValue: '2',
            optionLabel: 'Beta',
          },
        },
      });
      assert.equal(cb1?.toast?.type, 'success');
      const elicit1Res = await elicit1Promise;
      assert.deepEqual(elicit1Res, { action: 'accept', content: { q1: '2' } });

      // 4b. Multi-select form submission using open_message_id fallback (no action.value)
      const ac2 = new AbortController();
      const elicit2Promise = triggerElicitation({
        sessionId: 'sess_hist_1',
        rootSessionId: 'sess_hist_1',
        signal: ac2.signal,
        request: {
          sessionId: 'sess_hist_1',
          mode: 'form',
          message: 'Multi question',
          requestedSchema: {
            type: 'object',
            properties: {
              q1: {
                type: 'array',
                title: 'Features',
                items: {
                  anyOf: [
                    { const: '1', title: 'A' },
                    { const: '2', title: 'B' },
                  ],
                },
              },
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      const card2 = sentCards.at(-1)!;
      const cb2 = await onCardAction({
        action: {
          tag: 'button',
          name: 'elicitation_submit',
          form_value: { q1: ['1', '2'] },
        },
        context: { open_message_id: card2.messageId },
      });
      assert.equal(cb2?.toast?.type, 'success');
      assert.deepEqual(await elicit2Promise, { action: 'accept', content: { q1: ['1', '2'] } });

      // 4c. URL elicitation auto-completed via elicitation/complete notification
      const ac3 = new AbortController();
      const elicit3Promise = triggerElicitation({
        sessionId: 'sess_hist_1',
        rootSessionId: 'sess_hist_1',
        signal: ac3.signal,
        request: {
          sessionId: 'sess_hist_1',
          mode: 'url',
          elicitationId: 'url_el_99',
          url: 'https://example.com/verify',
          message: 'Verify login',
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      await triggerElicitationComplete({ elicitationId: 'url_el_99' });
      assert.deepEqual(await elicit3Promise, { action: 'accept' });
      assert.ok(patchedCards.some((p) => JSON.stringify(p.card).includes('授权 / 确认已完成')));

      // Finish turn
      promptDeferred.resolve({
        stopReason: 'end_turn',
        text: 'All done',
        thoughtText: '',
        toolEvents: [],
        usage: { totalTokens: 50 },
      });
      await turnDone;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses new gateway commands (/mode, /dir, /sessions, /resume) and dir subcommands', () => {
    assert.deepEqual(parseGatewayCommand('/mode plan'), { type: 'mode', arg: 'plan' });
    assert.deepEqual(parseGatewayCommand('/dir add /tmp/repo'), { type: 'dir', arg: 'add /tmp/repo' });
    assert.deepEqual(parseGatewayCommand('/sessions all'), { type: 'sessions', arg: 'all' });
    assert.deepEqual(parseGatewayCommand('/resume 1'), { type: 'resume', arg: '1' });

    assert.deepEqual(parseDirCommandArgs(''), { kind: 'list' });
    assert.deepEqual(parseDirCommandArgs('clear'), { kind: 'clear' });
    assert.deepEqual(parseDirCommandArgs('add "/tmp/my dir"'), { kind: 'add', path: '/tmp/my dir' });
    assert.deepEqual(parseDirCommandArgs('rm /tmp/old'), { kind: 'remove', path: '/tmp/old' });
    assert.deepEqual(parseDirCommandArgs('/tmp/shorthand'), { kind: 'add', path: '/tmp/shorthand' });
  });
});
