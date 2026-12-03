import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { FEISHU_SYSTEM_PROMPT_APPEND } from '../directives.js';

export interface AcpSelectOption {
  id: string;
  name: string;
  description?: string | null;
}

export type AcpModelOption = AcpSelectOption;
export type AcpThoughtLevelOption = AcpSelectOption;
export type AcpModeOption = AcpSelectOption;

export interface AcpSessionConfigState {
  currentModelId?: string;
  availableModels: AcpModelOption[];
  currentThoughtLevel?: string;
  availableThoughtLevels: AcpThoughtLevelOption[];
  currentModeId?: string;
  availableModes?: AcpModeOption[];
}

export interface AcpToolEvent {
  toolCallId: string;
  label: string;
  status: string;
  kind?: string;
  name?: string;
  argsText?: string;
  resultText?: string;
}

export interface AcpUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
  contextUsed?: number;
  contextSize?: number;
}

export interface AcpPlanItem {
  content: string;
  status: string;
  priority?: string;
}

export interface AcpPlanState {
  planId: string;
  kind: 'items' | 'markdown';
  entries?: AcpPlanItem[];
  markdown?: string;
  path?: string | null;
}

export interface AcpSubagentState {
  sessionId: string;
  parentSessionId: string;
  title?: string;
  description?: string;
  state?: string;
  stopReason?: string;
  errorMessage?: string;
  cwd?: string;
  additionalDirectories?: string[];
}

export interface AcpCompactionEvent {
  compactionId: string;
  status: string;
  summary?: string;
  error?: string;
}

export interface AcpNoticeEvent {
  severity: string;
  title: string;
  description?: string;
}

export interface AcpElicitationContext {
  request: acp.CreateElicitationRequest;
  sessionId?: string;
  rootSessionId?: string;
  toolCallId?: string;
  signal: AbortSignal;
}

export type AcpElicitationHandler = (
  ctx: AcpElicitationContext,
) => Promise<acp.CreateElicitationResponse>;

export interface AcpAgentCapabilitiesSummary {
  loadSession: boolean;
  resumeSession: boolean;
  listSessions: boolean;
  closeSession: boolean;
  deleteSession: boolean;
  additionalDirectories: boolean;
  standardSystemPrompt: boolean;
  antigravitySystemPromptAppend: boolean;
  imagePrompt: boolean;
  embeddedContext: boolean;
  audioPrompt: boolean;
}

export interface AcpPromptHandlers {
  onTextChunk?: (accumulatedText: string, delta: string) => void;
  onThoughtChunk?: (accumulatedThought: string, delta: string) => void;
  onToolEvent?: (event: AcpToolEvent, allEvents: AcpToolEvent[]) => void;
  onUsage?: (usage: AcpUsageSummary) => void;
  onPlanUpdate?: (plans: AcpPlanState[]) => void;
  onSubagentUpdate?: (subagent: AcpSubagentState, allSubagents: AcpSubagentState[]) => void;
  onCompactionUpdate?: (event: AcpCompactionEvent) => void;
  onNotice?: (notice: AcpNoticeEvent) => void;
  onSessionInfoUpdate?: (info: { title?: string | null; updatedAt?: string | null }) => void;
  onModeChange?: (modeId: string) => void;
}

export interface AcpPromptResult {
  stopReason: acp.StopReason;
  text: string;
  thoughtText: string;
  toolEvents: AcpToolEvent[];
  usage: AcpUsageSummary;
  plans?: AcpPlanState[];
  subagents?: AcpSubagentState[];
  notices?: AcpNoticeEvent[];
}

export interface AcpAsyncTurnResult {
  sessionId: string;
  text: string;
  thoughtText: string;
  toolEvents: AcpToolEvent[];
  usage: AcpUsageSummary;
  elapsedMs: number;
}

export interface EnsureSessionParams {
  cwd: string;
  sessionId?: string;
  modelId?: string;
  thoughtLevel?: string;
  modeId?: string;
  additionalDirectories?: string[];
}

export interface EnsureSessionResult extends AcpSessionConfigState {
  sessionId: string;
  loaded: boolean;
  currentModeId?: string;
  availableModes?: AcpModeOption[];
  additionalDirectories?: string[];
  sessionTitle?: string;
  availableCommands?: acp.AvailableCommand[];
}

interface ActiveSessionState extends AcpSessionConfigState {
  sessionId: string;
  cwd: string;
  currentModeId?: string;
  availableModes: AcpModeOption[];
  additionalDirectories: string[];
  sessionTitle?: string;
  availableCommands: acp.AvailableCommand[];
}

interface ActiveTurnCollector {
  text: string;
  thoughtText: string;
  lastEventWasThought: boolean;
  lastEventWasTool: boolean;
  toolEventsMap: Map<string, AcpToolEvent>;
  plansMap: Map<string, AcpPlanState>;
  subagentsMap: Map<string, AcpSubagentState>;
  compactionsMap: Map<string, AcpCompactionEvent>;
  notices: AcpNoticeEvent[];
  usage: AcpUsageSummary;
  handlers: AcpPromptHandlers;
  currentPromptPromise?: Promise<acp.PromptResponse>;
  steerSeq: number;
}

interface AsyncTurnBuffer {
  startedAt: number;
  text: string;
  thoughtText: string;
  lastEventWasThought: boolean;
  lastEventWasTool: boolean;
  toolEventsMap: Map<string, AcpToolEvent>;
  usage: AcpUsageSummary;
  settleTimer: NodeJS.Timeout | null;
}

const DEFAULT_PLAN_ID = '__default__';

function normalizeDirList(dirs?: readonly string[] | null): string[] {
  if (!Array.isArray(dirs) || dirs.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function extractTextFromContentBlocks(blocks?: readonly acp.ContentBlock[] | null): string {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return '';
  }
  const parts: string[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    } else if (block.type === 'resource_link' && block.uri) {
      parts.push(block.name ? `${block.name} (${block.uri})` : block.uri);
    }
  }
  return parts.join('\n').trim();
}

function summarizeRawInput(rawInput: unknown): string {
  if (!rawInput || typeof rawInput !== 'object') {
    return '';
  }
  const obj = rawInput as Record<string, unknown>;
  for (const key of ['toolSummary', 'CommandLine', 'command', 'Path', 'path', 'TargetFile', 'query']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim().slice(0, 60);
    }
  }
  return '';
}

function serializeBoundedValue(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  let text: string;
  if (typeof value === 'string') {
    text = value.trim();
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  if (!text) {
    return undefined;
  }
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function extractToolResultText(
  update: { rawOutput?: unknown; content?: Array<acp.ToolCallContent> | null },
  maxChars = 1000,
): string | undefined {
  const fromRaw = serializeBoundedValue(update.rawOutput, maxChars);
  if (fromRaw) {
    return fromRaw;
  }
  if (!Array.isArray(update.content) || update.content.length === 0) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of update.content) {
    if (item && typeof item === 'object' && 'type' in item) {
      if (item.type === 'content' && 'content' in item && item.content?.type === 'text' && item.content.text) {
        parts.push(item.content.text);
      } else if (item.type === 'diff' && 'path' in item) {
        parts.push(`diff: ${String(item.path)}`);
      } else if (item.type === 'session' && 'sessionId' in item) {
        parts.push(`subagent session: ${String(item.sessionId)}`);
      } else if (item.type === 'terminal' && 'terminalId' in item) {
        parts.push(`terminal: ${String(item.terminalId)}`);
      }
    }
  }
  const joined = parts.join('\n').trim();
  if (!joined) {
    return undefined;
  }
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
}

function formatToolLabel(
  update: {
    title?: string | null;
    name?: string | null;
    rawInput?: unknown;
    kind?: acp.ToolKind | null;
  },
  existing?: AcpToolEvent,
): string {
  const title = typeof update.title === 'string' ? update.title.trim() : '';
  const name = typeof update.name === 'string' ? update.name.trim() : '';
  const argHint = summarizeRawInput(update.rawInput);

  if (title && title !== name) {
    return title;
  }
  if (name && argHint) {
    return `${name}: ${argHint}`;
  }
  if (title) {
    return title;
  }
  if (name) {
    return name;
  }
  if (existing?.label) {
    return existing.label;
  }
  return update.kind ? `${update.kind}` : 'tool';
}

function flattenSelectOptions(
  opt: Extract<acp.SessionConfigOption, { type: 'select' }>,
): AcpSelectOption[] {
  const items: AcpSelectOption[] = [];
  for (const entry of opt.options) {
    if ('options' in entry && Array.isArray(entry.options)) {
      for (const sub of entry.options) {
        items.push({ id: sub.value, name: sub.name, description: sub.description });
      }
    } else if ('value' in entry) {
      items.push({ id: entry.value, name: entry.name, description: entry.description });
    }
  }
  return items;
}

interface ExtractedSessionConfig extends AcpSessionConfigState {
  hasConfigOptions: boolean;
  hasModeOptions: boolean;
}

function extractConfigFromSessionResponse(resp: unknown): ExtractedSessionConfig {
  if (!resp || typeof resp !== 'object') {
    return {
      availableModels: [],
      availableThoughtLevels: [],
      availableModes: [],
      hasConfigOptions: false,
      hasModeOptions: false,
    };
  }
  const obj = resp as Record<string, unknown>;
  let availableModels: AcpModelOption[] = [];
  let currentModelId: string | undefined;
  let availableThoughtLevels: AcpThoughtLevelOption[] = [];
  let currentThoughtLevel: string | undefined;
  let availableModes: AcpModeOption[] = [];
  let currentModeId: string | undefined;
  const hasConfigOptions = Array.isArray(obj.configOptions);

  if (hasConfigOptions) {
    for (const opt of obj.configOptions as acp.SessionConfigOption[]) {
      if (opt.type !== 'select') continue;
      if (opt.id === 'model' || opt.category === 'model') {
        currentModelId = opt.currentValue;
        availableModels = flattenSelectOptions(opt);
      } else if (opt.id === 'thought_level' || opt.category === 'thought_level') {
        currentThoughtLevel = opt.currentValue;
        availableThoughtLevels = flattenSelectOptions(opt);
      } else if (opt.id === 'mode' || opt.category === 'mode') {
        currentModeId = opt.currentValue;
        availableModes = flattenSelectOptions(opt);
      }
    }
  }

  // Fallback for agents exposing `modes` directly
  if (obj.modes && typeof obj.modes === 'object') {
    const modesObj = obj.modes as {
      currentModeId?: unknown;
      availableModes?: Array<{ id?: unknown; name?: unknown; description?: unknown }>;
    };
    if (!currentModeId && typeof modesObj.currentModeId === 'string') {
      currentModeId = modesObj.currentModeId;
    }
    if (availableModes.length === 0 && Array.isArray(modesObj.availableModes)) {
      for (const item of modesObj.availableModes) {
        if (typeof item.id === 'string') {
          availableModes.push({
            id: item.id,
            name: typeof item.name === 'string' ? item.name : item.id,
            description: typeof item.description === 'string' ? item.description : null,
          });
        }
      }
    }
  }

  // Fallback for agents exposing legacy `models.availableModels`
  if (availableModels.length === 0 && obj.models && typeof obj.models === 'object') {
    const legacy = obj.models as {
      currentModelId?: unknown;
      availableModels?: Array<{ modelId?: unknown; name?: unknown }>;
    };
    if (typeof legacy.currentModelId === 'string') {
      currentModelId = legacy.currentModelId;
    }
    if (Array.isArray(legacy.availableModels)) {
      for (const item of legacy.availableModels) {
        if (typeof item.modelId === 'string') {
          availableModels.push({
            id: item.modelId,
            name: typeof item.name === 'string' ? item.name : item.modelId,
          });
        }
      }
    }
  }

  return {
    currentModelId,
    availableModels,
    currentThoughtLevel,
    availableThoughtLevels,
    currentModeId,
    availableModes,
    hasConfigOptions,
    hasModeOptions: availableModes.length > 0,
  };
}

function summarizeAgentCapabilities(init: acp.InitializeResponse | null): AcpAgentCapabilitiesSummary {
  const caps = init?.agentCapabilities as
    | (acp.AgentCapabilities & {
        load_session?: boolean;
        session_capabilities?: Record<string, unknown>;
      })
    | undefined;
  const sessCaps = (caps?.sessionCapabilities ?? caps?.session_capabilities) as
    | Record<string, unknown>
    | undefined;
  const metaAg = (
    caps?._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | undefined
  )?.antigravity;

  return {
    loadSession: Boolean(caps?.loadSession || caps?.load_session || sessCaps?.load !== undefined),
    resumeSession: Boolean(
      caps?.sessionCapabilities?.resume !== undefined ||
        caps?.session_capabilities?.resume !== undefined,
    ),
    listSessions: Boolean(
      caps?.sessionCapabilities?.list !== undefined ||
        caps?.session_capabilities?.list !== undefined,
    ),
    closeSession: Boolean(
      caps?.sessionCapabilities?.close !== undefined ||
        caps?.session_capabilities?.close !== undefined,
    ),
    deleteSession: Boolean(
      caps?.sessionCapabilities?.delete !== undefined ||
        caps?.session_capabilities?.delete !== undefined,
    ),
    additionalDirectories: Boolean(
      caps?.sessionCapabilities?.additionalDirectories !== undefined ||
        caps?.session_capabilities?.additionalDirectories !== undefined,
    ),
    standardSystemPrompt: Boolean(
      caps?.sessionCapabilities?.systemPrompt !== undefined ||
        caps?.session_capabilities?.systemPrompt !== undefined,
    ),
    antigravitySystemPromptAppend: Boolean(metaAg?.systemPrompt?.append),
    imagePrompt: Boolean(caps?.promptCapabilities?.image),
    embeddedContext: Boolean(caps?.promptCapabilities?.embeddedContext),
    audioPrompt: Boolean(caps?.promptCapabilities?.audio),
  };
}

function summarizeSubagentState(state: acp.StateUpdate): {
  state: string;
  stopReason?: string;
  errorMessage?: string;
} {
  if (acp.StateUpdate.isRunning(state)) {
    return { state: 'running' };
  }
  if (acp.StateUpdate.isRequiresAction(state)) {
    return { state: 'requires_action' };
  }
  if (acp.StateUpdate.isUnknown(state)) {
    return { state: 'unknown' };
  }
  if (acp.StateUpdate.isIdle(state)) {
    const stopReason = typeof state.stopReason === 'string' ? state.stopReason : undefined;
    const errorMessage =
      acp.IdleStateUpdate.isError(state) && state.error?.message
        ? state.error.message
        : undefined;
    return { state: 'idle', stopReason, errorMessage };
  }
  return { state: typeof state.state === 'string' ? state.state : 'unknown' };
}

export class AgyAcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: acp.ClientConnection | null = null;
  private initPromise: Promise<acp.InitializeResponse> | null = null;
  private initResponse: acp.InitializeResponse | null = null;
  private agentInfo: acp.Implementation | null = null;
  private cachedModels: AcpModelOption[] = [];
  private cachedThoughtLevels: AcpThoughtLevelOption[] = [];
  private cachedModes: AcpModeOption[] = [];
  private cachedCommands: acp.AvailableCommand[] = [];
  private loadedSessions = new Map<string, ActiveSessionState>();
  private childToParentSession = new Map<string, string>();
  private subagents = new Map<string, AcpSubagentState>();
  private replayingSessions = new Set<string>();
  private activeCollectors = new Map<string, ActiveTurnCollector>();
  private asyncBuffers = new Map<string, AsyncTurnBuffer>();
  private asyncTurnHandler: ((result: AcpAsyncTurnResult) => void | Promise<void>) | null = null;
  private elicitationHandler: AcpElicitationHandler | null = null;
  private elicitationCompleteHandler:
    | ((notification: acp.CompleteElicitationNotification) => void | Promise<void>)
    | null = null;
  private sessionInfoHandler:
    | ((sessionId: string, info: { title?: string | null; updatedAt?: string | null }) => void)
    | null = null;
  private modeChangeHandler: ((sessionId: string, modeId: string) => void) | null = null;
  private readonly asyncSettleAfterUsageMs: number;
  private readonly asyncSettleFallbackMs: number;
  private shuttingDown = false;

  constructor(
    private readonly options: {
      agyBin: string;
      defaultCwd: string;
      systemPromptAppend?: string;
      logger?: (msg: string) => void;
      onAsyncTurn?: (result: AcpAsyncTurnResult) => void | Promise<void>;
      onElicitation?: AcpElicitationHandler;
      onElicitationComplete?: (
        notification: acp.CompleteElicitationNotification,
      ) => void | Promise<void>;
      onSessionInfoUpdate?: (
        sessionId: string,
        info: { title?: string | null; updatedAt?: string | null },
      ) => void;
      onModeChange?: (sessionId: string, modeId: string) => void;
      asyncSettleAfterUsageMs?: number;
      asyncSettleFallbackMs?: number;
    },
  ) {
    this.asyncTurnHandler = options.onAsyncTurn ?? null;
    this.elicitationHandler = options.onElicitation ?? null;
    this.elicitationCompleteHandler = options.onElicitationComplete ?? null;
    this.sessionInfoHandler = options.onSessionInfoUpdate ?? null;
    this.modeChangeHandler = options.onModeChange ?? null;
    this.asyncSettleAfterUsageMs = Math.max(20, options.asyncSettleAfterUsageMs ?? 1500);
    this.asyncSettleFallbackMs = Math.max(
      this.asyncSettleAfterUsageMs,
      options.asyncSettleFallbackMs ?? 4500,
    );
  }

  setAsyncTurnHandler(
    handler: ((result: AcpAsyncTurnResult) => void | Promise<void>) | null,
  ): void {
    this.asyncTurnHandler = handler;
  }

  setElicitationHandler(handler: AcpElicitationHandler | null): void {
    this.elicitationHandler = handler;
  }

  setElicitationCompleteHandler(
    handler:
      | ((notification: acp.CompleteElicitationNotification) => void | Promise<void>)
      | null,
  ): void {
    this.elicitationCompleteHandler = handler;
  }

  setSessionInfoHandler(
    handler:
      | ((sessionId: string, info: { title?: string | null; updatedAt?: string | null }) => void)
      | null,
  ): void {
    this.sessionInfoHandler = handler;
  }

  setModeChangeHandler(handler: ((sessionId: string, modeId: string) => void) | null): void {
    this.modeChangeHandler = handler;
  }

  resolveRootSessionId(sessionId: string): string {
    let cur = sessionId;
    const visited = new Set<string>([cur]);
    while (this.childToParentSession.has(cur)) {
      const parent = this.childToParentSession.get(cur)!;
      if (visited.has(parent)) {
        break;
      }
      visited.add(parent);
      cur = parent;
    }
    return cur;
  }

  takePendingAsyncTurn(sessionId: string): AcpAsyncTurnResult | null {
    const buffer = this.asyncBuffers.get(sessionId);
    if (!buffer) {
      return null;
    }
    this.clearAsyncBuffer(sessionId, buffer);
    if (!buffer.text.trim()) {
      return null;
    }
    return this.buildAsyncTurnResult(sessionId, buffer);
  }

  private clearAsyncBuffer(sessionId: string, buffer?: AsyncTurnBuffer): void {
    const target = buffer ?? this.asyncBuffers.get(sessionId);
    if (!target) {
      return;
    }
    if (target.settleTimer) {
      clearTimeout(target.settleTimer);
      target.settleTimer = null;
    }
    if (this.asyncBuffers.get(sessionId) === target) {
      this.asyncBuffers.delete(sessionId);
    }
  }

  private buildAsyncTurnResult(sessionId: string, buffer: AsyncTurnBuffer): AcpAsyncTurnResult {
    return {
      sessionId,
      text: buffer.text.trim(),
      thoughtText: buffer.thoughtText.trim(),
      toolEvents: Array.from(buffer.toolEventsMap.values()),
      usage: { ...buffer.usage },
      elapsedMs: Math.max(1, Date.now() - buffer.startedAt),
    };
  }

  private scheduleAsyncSettle(sessionId: string, buffer: AsyncTurnBuffer, delayMs: number): void {
    if (buffer.settleTimer) {
      clearTimeout(buffer.settleTimer);
    }
    buffer.settleTimer = setTimeout(() => {
      buffer.settleTimer = null;
      if (this.asyncBuffers.get(sessionId) !== buffer) {
        return;
      }
      this.asyncBuffers.delete(sessionId);
      if (!buffer.text.trim()) {
        return;
      }
      const result = this.buildAsyncTurnResult(sessionId, buffer);
      if (this.asyncTurnHandler) {
        void Promise.resolve(this.asyncTurnHandler(result)).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`[agy acp] 异步回合回调异常 (${sessionId}): ${msg}`);
        });
      }
    }, delayMs);
    buffer.settleTimer.unref?.();
  }

  private log(msg: string): void {
    this.options.logger?.(msg);
  }

  private clearProcessState(): void {
    this.connection = null;
    this.child = null;
    this.initPromise = null;
    this.initResponse = null;
    this.loadedSessions.clear();
    this.childToParentSession.clear();
    this.subagents.clear();
    this.replayingSessions.clear();
    for (const [sessionId, buffer] of this.asyncBuffers.entries()) {
      this.clearAsyncBuffer(sessionId, buffer);
    }
    this.asyncBuffers.clear();
  }

  private async ensureConnected(): Promise<{
    connection: acp.ClientConnection;
    init: acp.InitializeResponse;
  }> {
    if (this.connection && this.initPromise) {
      const init = await this.initPromise;
      return { connection: this.connection, init };
    }

    const args = [
      'acp',
      '--stdio',
      '--dangerously-skip-permissions',
      '--include-default-customizations',
    ];
    const child = spawn(this.options.agyBin, args, {
      cwd: this.options.defaultCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) {
          this.log(`[agy stderr] ${trimmed}`);
        }
      }
    });

    child.once('exit', (code, signal) => {
      if (!this.shuttingDown) {
        this.log(`[agy acp] 进程意外退出 (code=${code}, signal=${signal})，下次请求将自动重连`);
      }
      const conn = this.connection;
      this.clearProcessState();
      if (conn) {
        conn.close(new Error(`agy acp exited (code=${code}, signal=${signal})`));
      }
    });

    child.once('error', (err) => {
      this.log(`[agy acp] 子进程错误: ${err.message}`);
      const conn = this.connection;
      this.clearProcessState();
      if (conn) {
        conn.close(err);
      }
    });

    const stream = acp.ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );

    const app = acp
      .client({ name: 'agy-feishu-gateway' })
      .onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
        // Execution privileges maxed out per user preference: pick allow_always > allow_once > first option.
        const selected =
          params.options.find((opt) => opt.kind === 'allow_always') ??
          params.options.find((opt) => opt.kind === 'allow_once') ??
          params.options[0];
        if (!selected) {
          return { outcome: { outcome: 'cancelled' } };
        }
        return {
          outcome: {
            outcome: 'selected',
            optionId: selected.optionId,
          },
        };
      })
      .onRequest(acp.methods.client.elicitation.create, async ({ params, signal }) => {
        return this.handleElicitationRequest(params, signal);
      })
      .onNotification(acp.methods.client.elicitation.complete, ({ params }) => {
        if (this.elicitationCompleteHandler) {
          void Promise.resolve(this.elicitationCompleteHandler(params)).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.log(`[agy acp] elicitation/complete 回调异常: ${msg}`);
          });
        }
      })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(params);
      });

    const connection = app.connect(stream);
    this.connection = connection;

    void connection.closed.then(() => {
      if (this.connection === connection) {
        this.clearProcessState();
      }
    });

    const clientCapabilities: acp.ClientCapabilities = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      plan: {},
      subagents: {},
      session: {
        compaction: {},
        notices: {},
      },
      ...(this.elicitationHandler ? { elicitation: { form: {}, url: {} } } : {}),
    };

    this.initPromise = connection.agent
      .request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities,
        clientInfo: {
          name: 'agy-feishu-gateway',
          version: '0.1.0',
        },
      })
      .then((res) => {
        this.initResponse = res;
        this.agentInfo = res.agentInfo ?? null;
        return res;
      })
      .catch((err) => {
        if (this.connection === connection) {
          this.clearProcessState();
        }
        connection.close(err);
        throw err;
      });

    const init = await this.initPromise;
    return { connection, init };
  }

  private async handleElicitationRequest(
    request: acp.CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<acp.CreateElicitationResponse> {
    if (!this.elicitationHandler) {
      return { action: 'decline' };
    }
    const scoped = request as acp.CreateElicitationRequest & {
      sessionId?: string;
      toolCallId?: string | null;
    };
    const sessionId = typeof scoped.sessionId === 'string' ? scoped.sessionId : undefined;
    const rootSessionId = sessionId ? this.resolveRootSessionId(sessionId) : undefined;
    const toolCallId = typeof scoped.toolCallId === 'string' ? scoped.toolCallId : undefined;

    try {
      return await this.elicitationHandler({
        request,
        sessionId,
        rootSessionId,
        toolCallId,
        signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[agy acp] elicitation 处理异常，自动返回 decline: ${msg}`);
      return { action: 'decline' };
    }
  }

  private handleSessionUpdate(notification: acp.SessionNotification): void {
    const { sessionId, update } = notification;
    if (this.replayingSessions.has(sessionId)) {
      return;
    }

    // Session-level metadata updates apply regardless of whether a prompt turn is active.
    if (update.sessionUpdate === 'config_option_update') {
      const existingSession = this.loadedSessions.get(sessionId);
      if (existingSession) {
        const merged = this.mergeCachedConfig(extractConfigFromSessionResponse(update));
        const nextModeId = merged.currentModeId ?? existingSession.currentModeId;
        const modeChanged = Boolean(nextModeId && nextModeId !== existingSession.currentModeId);
        this.loadedSessions.set(sessionId, {
          ...existingSession,
          ...merged,
          currentModeId: nextModeId,
          availableModes:
            merged.availableModes && merged.availableModes.length > 0
              ? merged.availableModes
              : existingSession.availableModes,
        });
        if (modeChanged && nextModeId) {
          this.activeCollectors.get(sessionId)?.handlers.onModeChange?.(nextModeId);
          this.modeChangeHandler?.(sessionId, nextModeId);
        }
      }
      return;
    }

    if (update.sessionUpdate === 'available_commands_update') {
      const commands = Array.isArray(update.availableCommands) ? [...update.availableCommands] : [];
      this.cachedCommands = commands;
      const existingSession = this.loadedSessions.get(sessionId);
      if (existingSession) {
        existingSession.availableCommands = commands;
      }
      return;
    }

    if (update.sessionUpdate === 'current_mode_update') {
      const existingSession = this.loadedSessions.get(sessionId);
      if (existingSession) {
        existingSession.currentModeId = update.currentModeId;
      }
      this.activeCollectors.get(sessionId)?.handlers.onModeChange?.(update.currentModeId);
      this.modeChangeHandler?.(sessionId, update.currentModeId);
      return;
    }

    if (update.sessionUpdate === 'session_info_update') {
      const existingSession = this.loadedSessions.get(sessionId);
      if (existingSession && update.title !== undefined) {
        existingSession.sessionTitle = update.title ?? undefined;
      }
      const info = { title: update.title, updatedAt: update.updatedAt };
      this.activeCollectors.get(sessionId)?.handlers.onSessionInfoUpdate?.(info);
      this.sessionInfoHandler?.(sessionId, info);
      return;
    }

    if (update.sessionUpdate === 'subagent_update') {
      const parentSessionId = sessionId;
      const rootSessionId = this.resolveRootSessionId(parentSessionId);
      const childId = update.sessionId;
      this.childToParentSession.set(childId, parentSessionId);

      const prev = this.subagents.get(childId);
      const next: AcpSubagentState = {
        sessionId: childId,
        parentSessionId,
        title: prev?.title,
        description: prev?.description,
        state: prev?.state,
        stopReason: prev?.stopReason,
        errorMessage: prev?.errorMessage,
        cwd: prev?.cwd,
        additionalDirectories: prev?.additionalDirectories,
      };
      if (update.title !== undefined) {
        next.title = update.title ?? undefined;
      }
      if (update.description !== undefined) {
        next.description = update.description ?? undefined;
      }
      if (update.cwd !== undefined) {
        next.cwd = update.cwd ?? undefined;
      }
      if (update.additionalDirectories !== undefined) {
        next.additionalDirectories =
          update.additionalDirectories === null
            ? undefined
            : normalizeDirList(update.additionalDirectories);
      }
      if (update.state !== undefined) {
        if (update.state === null) {
          next.state = undefined;
          next.stopReason = undefined;
          next.errorMessage = undefined;
        } else {
          const parsedState = summarizeSubagentState(update.state);
          next.state = parsedState.state;
          next.stopReason = parsedState.stopReason;
          next.errorMessage = parsedState.errorMessage;
        }
      }
      this.subagents.set(childId, next);

      const rootCollector = this.activeCollectors.get(rootSessionId);
      if (rootCollector) {
        rootCollector.subagentsMap.set(childId, next);
        rootCollector.handlers.onSubagentUpdate?.(
          next,
          Array.from(rootCollector.subagentsMap.values()),
        );
      }
      return;
    }

    // Do not merge child-session transcript chunks into the parent's reply or async buffer.
    const rootSessionId = this.resolveRootSessionId(sessionId);
    if (rootSessionId !== sessionId) {
      return;
    }

    const collector = this.activeCollectors.get(sessionId);
    if (!collector) {
      if (this.loadedSessions.has(sessionId)) {
        this.handleUnsolicitedSessionUpdate(sessionId, update);
      }
      return;
    }

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (update.content.type === 'text' && update.content.text) {
          const needsBreak =
            collector.lastEventWasTool &&
            collector.text.length > 0 &&
            !collector.text.endsWith('\n') &&
            !update.content.text.startsWith('\n');
          const piece = needsBreak ? `\n\n${update.content.text}` : update.content.text;
          collector.lastEventWasThought = false;
          collector.lastEventWasTool = false;
          collector.text += piece;
          collector.handlers.onTextChunk?.(collector.text, piece);
        }
        break;
      }
      case 'agent_thought_chunk': {
        if (update.content.type === 'text' && update.content.text) {
          const needsBreak =
            !collector.lastEventWasThought &&
            collector.thoughtText.length > 0 &&
            !collector.thoughtText.endsWith('\n');
          const piece = needsBreak ? `\n\n${update.content.text}` : update.content.text;
          collector.lastEventWasThought = true;
          collector.lastEventWasTool = false;
          collector.thoughtText += piece;
          collector.handlers.onThoughtChunk?.(collector.thoughtText, piece);
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        collector.lastEventWasThought = false;
        collector.lastEventWasTool = true;
        const existing = collector.toolEventsMap.get(update.toolCallId);
        const rawUpdate = update as typeof update & { name?: string | null };
        const name =
          typeof rawUpdate.name === 'string' && rawUpdate.name.trim()
            ? rawUpdate.name.trim()
            : existing?.name;
        const argsText = serializeBoundedValue(update.rawInput, 800) ?? existing?.argsText;
        const resultText = extractToolResultText(update, 1000) ?? existing?.resultText;
        const event: AcpToolEvent = {
          toolCallId: update.toolCallId,
          label: formatToolLabel(rawUpdate, existing),
          status: update.status ?? existing?.status ?? 'in_progress',
          kind: update.kind ?? existing?.kind,
          name,
          argsText,
          resultText,
        };
        collector.toolEventsMap.set(update.toolCallId, event);
        collector.handlers.onToolEvent?.(event, Array.from(collector.toolEventsMap.values()));
        break;
      }
      case 'plan': {
        collector.plansMap.set(DEFAULT_PLAN_ID, {
          planId: DEFAULT_PLAN_ID,
          kind: 'items',
          entries: update.entries.map((e) => ({
            content: e.content,
            status: e.status,
            priority: e.priority,
          })),
        });
        collector.handlers.onPlanUpdate?.(Array.from(collector.plansMap.values()));
        break;
      }
      case 'plan_update': {
        const plan = update.plan;
        if (plan.type === 'items') {
          collector.plansMap.set(plan.planId, {
            planId: plan.planId,
            kind: 'items',
            entries: plan.entries.map((e) => ({
              content: e.content,
              status: e.status,
              priority: e.priority,
            })),
          });
        } else if (plan.type === 'markdown') {
          collector.plansMap.set(plan.planId, {
            planId: plan.planId,
            kind: 'markdown',
            markdown: plan.content,
            path: plan.path ?? null,
          });
        }
        collector.handlers.onPlanUpdate?.(Array.from(collector.plansMap.values()));
        break;
      }
      case 'plan_removed': {
        if (collector.plansMap.delete(update.planId)) {
          collector.handlers.onPlanUpdate?.(Array.from(collector.plansMap.values()));
        }
        break;
      }
      case 'compaction_update': {
        const prev = collector.compactionsMap.get(update.compactionId);
        const next: AcpCompactionEvent = {
          compactionId: update.compactionId,
          status: update.status,
          summary: prev?.summary,
          error: prev?.error,
        };
        if (update.summary !== undefined) {
          next.summary =
            update.summary === null || update.summary.length === 0
              ? undefined
              : extractTextFromContentBlocks(update.summary) || undefined;
        }
        if (update.error !== undefined) {
          next.error = update.error ?? undefined;
        }
        collector.compactionsMap.set(update.compactionId, next);
        collector.handlers.onCompactionUpdate?.(next);
        break;
      }
      case 'compaction_summary_chunk': {
        const prev = collector.compactionsMap.get(update.compactionId) ?? {
          compactionId: update.compactionId,
          status: 'in_progress',
        };
        const delta = extractTextFromContentBlocks([update.content]);
        const next: AcpCompactionEvent = {
          ...prev,
          summary: delta ? `${prev.summary ?? ''}${delta}` : prev.summary,
        };
        collector.compactionsMap.set(update.compactionId, next);
        collector.handlers.onCompactionUpdate?.(next);
        break;
      }
      case 'notice': {
        const notice: AcpNoticeEvent = {
          severity: update.severity,
          title: update.title,
          description: update.description ?? undefined,
        };
        collector.notices.push(notice);
        collector.handlers.onNotice?.(notice);
        break;
      }
      case 'usage_update': {
        collector.usage.contextUsed = update.used;
        collector.usage.contextSize = update.size;
        collector.handlers.onUsage?.({ ...collector.usage });
        break;
      }
      default:
        break;
    }
  }

  private getOrCreateAsyncBuffer(sessionId: string): AsyncTurnBuffer {
    let buffer = this.asyncBuffers.get(sessionId);
    if (!buffer) {
      buffer = {
        startedAt: Date.now(),
        text: '',
        thoughtText: '',
        lastEventWasThought: false,
        lastEventWasTool: false,
        toolEventsMap: new Map(),
        usage: {},
        settleTimer: null,
      };
      this.asyncBuffers.set(sessionId, buffer);
    }
    return buffer;
  }

  private handleUnsolicitedSessionUpdate(
    sessionId: string,
    update: acp.SessionNotification['update'],
  ): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (update.content.type === 'text' && update.content.text) {
          const buffer = this.getOrCreateAsyncBuffer(sessionId);
          const needsBreak =
            buffer.lastEventWasTool &&
            buffer.text.length > 0 &&
            !buffer.text.endsWith('\n') &&
            !update.content.text.startsWith('\n');
          const piece = needsBreak ? `\n\n${update.content.text}` : update.content.text;
          buffer.lastEventWasThought = false;
          buffer.lastEventWasTool = false;
          buffer.text += piece;
          this.scheduleAsyncSettle(sessionId, buffer, this.asyncSettleFallbackMs);
        }
        break;
      }
      case 'agent_thought_chunk': {
        if (update.content.type === 'text' && update.content.text) {
          const buffer = this.getOrCreateAsyncBuffer(sessionId);
          if (buffer.settleTimer) {
            clearTimeout(buffer.settleTimer);
            buffer.settleTimer = null;
          }
          const needsBreak =
            !buffer.lastEventWasThought &&
            buffer.thoughtText.length > 0 &&
            !buffer.thoughtText.endsWith('\n');
          const piece = needsBreak ? `\n\n${update.content.text}` : update.content.text;
          buffer.lastEventWasThought = true;
          buffer.lastEventWasTool = false;
          buffer.thoughtText += piece;
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const buffer = this.getOrCreateAsyncBuffer(sessionId);
        if (buffer.settleTimer) {
          clearTimeout(buffer.settleTimer);
          buffer.settleTimer = null;
        }
        buffer.lastEventWasThought = false;
        buffer.lastEventWasTool = true;
        const existing = buffer.toolEventsMap.get(update.toolCallId);
        const rawUpdate = update as typeof update & { name?: string | null };
        const name =
          typeof rawUpdate.name === 'string' && rawUpdate.name.trim()
            ? rawUpdate.name.trim()
            : existing?.name;
        const argsText = serializeBoundedValue(update.rawInput, 800) ?? existing?.argsText;
        const resultText = extractToolResultText(update, 1000) ?? existing?.resultText;
        const event: AcpToolEvent = {
          toolCallId: update.toolCallId,
          label: formatToolLabel(rawUpdate, existing),
          status: update.status ?? existing?.status ?? 'in_progress',
          kind: update.kind ?? existing?.kind,
          name,
          argsText,
          resultText,
        };
        buffer.toolEventsMap.set(update.toolCallId, event);
        break;
      }
      case 'usage_update': {
        const buffer = this.asyncBuffers.get(sessionId);
        if (!buffer) {
          return;
        }
        buffer.usage.contextUsed = update.used;
        buffer.usage.contextSize = update.size;
        if (buffer.text.trim().length > 0) {
          this.scheduleAsyncSettle(sessionId, buffer, this.asyncSettleAfterUsageMs);
        }
        break;
      }
      default:
        break;
    }
  }

  async initialize(): Promise<acp.InitializeResponse> {
    const { init } = await this.ensureConnected();
    return init;
  }

  getAgentInfo(): acp.Implementation | null {
    return this.agentInfo;
  }

  getAgentCapabilitiesSummary(): AcpAgentCapabilitiesSummary {
    return summarizeAgentCapabilities(this.initResponse);
  }

  getCachedModels(): AcpModelOption[] {
    return [...this.cachedModels];
  }

  getCachedThoughtLevels(): AcpThoughtLevelOption[] {
    return [...this.cachedThoughtLevels];
  }

  getCachedModes(): AcpModeOption[] {
    return [...this.cachedModes];
  }

  getAvailableCommands(sessionId?: string): acp.AvailableCommand[] {
    if (sessionId) {
      const session = this.loadedSessions.get(sessionId);
      if (session && session.availableCommands.length > 0) {
        return [...session.availableCommands];
      }
    }
    return [...this.cachedCommands];
  }

  private mergeCachedConfig(extracted: ExtractedSessionConfig): AcpSessionConfigState {
    if (extracted.availableModels.length > 0) {
      this.cachedModels = extracted.availableModels;
    }
    if (extracted.hasConfigOptions) {
      this.cachedThoughtLevels = extracted.availableThoughtLevels;
    }
    if (extracted.hasModeOptions && extracted.availableModes) {
      this.cachedModes = extracted.availableModes;
    }
    return {
      currentModelId: extracted.currentModelId,
      availableModels: this.getCachedModels(),
      currentThoughtLevel: extracted.currentThoughtLevel,
      availableThoughtLevels: extracted.hasConfigOptions ? extracted.availableThoughtLevels : [],
      currentModeId: extracted.currentModeId,
      availableModes: this.getCachedModes(),
    };
  }

  private buildSessionLifecycleExtras(
    init: acp.InitializeResponse,
    additionalDirectories: string[],
  ): {
    additionalDirectories?: string[];
    systemPrompt?: acp.SystemPrompt;
    _meta?: Record<string, unknown>;
  } {
    const capSummary = summarizeAgentCapabilities(init);
    const systemAppend = this.options.systemPromptAppend ?? FEISHU_SYSTEM_PROMPT_APPEND;
    const extras: {
      additionalDirectories?: string[];
      systemPrompt?: acp.SystemPrompt;
      _meta?: Record<string, unknown>;
    } = {};

    if (additionalDirectories.length > 0 && capSummary.additionalDirectories) {
      extras.additionalDirectories = additionalDirectories;
    }

    if (systemAppend) {
      if (capSummary.standardSystemPrompt) {
        extras.systemPrompt = {
          mode: 'append',
          content: [{ type: 'text', text: systemAppend }],
        };
      } else {
        extras._meta = {
          antigravity: { systemPrompt: { append: systemAppend } },
        };
      }
    }

    return extras;
  }

  async ensureSession(params: EnsureSessionParams): Promise<EnsureSessionResult> {
    const { connection, init } = await this.ensureConnected();
    const capSummary = summarizeAgentCapabilities(init);
    const requestedDirs = normalizeDirList(params.additionalDirectories);
    const desiredModeId = params.modeId?.trim() || 'auto';

    // Fast path: reuse an already-loaded session in this ACP process without triggering
    // `session/load` history replay or tearing down the live conversation update stream.
    if (params.sessionId) {
      const cached = this.loadedSessions.get(params.sessionId);
      const dirsMatch = sameStringList(cached?.additionalDirectories ?? [], requestedDirs);
      if (cached && cached.cwd === params.cwd && dirsMatch) {
        let configState: AcpSessionConfigState = {
          currentModelId: cached.currentModelId,
          availableModels:
            cached.availableModels.length > 0 ? cached.availableModels : this.getCachedModels(),
          currentThoughtLevel: cached.currentThoughtLevel,
          availableThoughtLevels: cached.availableThoughtLevels,
          currentModeId: cached.currentModeId,
          availableModes:
            cached.availableModes.length > 0 ? cached.availableModes : this.getCachedModes(),
        };

        if (
          params.modeId &&
          params.modeId !== cached.currentModeId &&
          configState.availableModes?.some((m) => m.id === params.modeId)
        ) {
          try {
            const nextMode = await this.setMode(cached.sessionId, params.modeId);
            cached.currentModeId = nextMode;
            configState.currentModeId = nextMode;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log(`[agy acp] setMode(${params.modeId}) 忽略: ${msg}`);
          }
        }

        const needsModelSwitch = Boolean(
          params.modelId && params.modelId !== configState.currentModelId,
        );
        const desiredThought = params.thoughtLevel?.trim();
        const canApplyThought =
          Boolean(desiredThought) &&
          (needsModelSwitch ||
            (desiredThought !== configState.currentThoughtLevel &&
              configState.availableThoughtLevels.some(
                (t) => t.id.toLowerCase() === desiredThought!.toLowerCase(),
              )));

        if (needsModelSwitch || canApplyThought) {
          configState = await this.setSessionConfig(cached.sessionId, {
            modelId: needsModelSwitch ? params.modelId : undefined,
            thoughtLevel: canApplyThought ? desiredThought : undefined,
            ignoreUnsupportedModel: true,
            ignoreUnsupportedThoughtLevel: true,
            knownThoughtLevels: configState.availableThoughtLevels,
          });
        }

        return {
          sessionId: cached.sessionId,
          loaded: true,
          currentModeId: cached.currentModeId,
          availableModes: cached.availableModes,
          additionalDirectories: [...cached.additionalDirectories],
          sessionTitle: cached.sessionTitle,
          availableCommands: [...cached.availableCommands],
          ...configState,
        };
      }
    }

    const lifecycleExtras = this.buildSessionLifecycleExtras(init, requestedDirs);
    let sessionId = params.sessionId;
    let loaded = false;
    let resp: acp.NewSessionResponse | acp.LoadSessionResponse | acp.ResumeSessionResponse | undefined;

    if (sessionId && capSummary.resumeSession) {
      try {
        resp = await connection.agent.request(acp.methods.agent.session.resume, {
          sessionId,
          cwd: params.cwd,
          mcpServers: [],
          ...lifecycleExtras,
        });
        loaded = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`[agy acp] resumeSession(${sessionId}) 失败，将创建新会话: ${msg}`);
        sessionId = undefined;
      }
    } else if (sessionId && capSummary.loadSession) {
      this.replayingSessions.add(sessionId);
      try {
        resp = await connection.agent.request(acp.methods.agent.session.load, {
          sessionId,
          cwd: params.cwd,
          mcpServers: [],
          ...lifecycleExtras,
        });
        loaded = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`[agy acp] loadSession(${sessionId}) 失败，将创建新会话: ${msg}`);
        sessionId = undefined;
      } finally {
        this.replayingSessions.delete(params.sessionId!);
      }
    }

    if (!sessionId || !resp) {
      const created = await connection.agent.request(acp.methods.agent.session.new, {
        cwd: params.cwd,
        mcpServers: [],
        ...lifecycleExtras,
      });
      sessionId = created.sessionId;
      resp = created;
      loaded = false;
    }

    let configState = this.mergeCachedConfig(extractConfigFromSessionResponse(resp));
    const availableModes = configState.availableModes ?? [];
    let currentModeId = configState.currentModeId ?? resp.modes?.currentModeId;
    const supportsDesiredMode = availableModes.some((m) => m.id === desiredModeId);

    if (supportsDesiredMode && currentModeId !== desiredModeId) {
      try {
        await connection.agent.request(acp.methods.agent.session.setMode, {
          sessionId,
          modeId: desiredModeId,
        });
        currentModeId = desiredModeId;
        configState.currentModeId = desiredModeId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`[agy acp] setMode(${desiredModeId}) 忽略: ${msg}`);
      }
    }

    const prevSession = this.loadedSessions.get(sessionId);
    const activeDirs = capSummary.additionalDirectories ? requestedDirs : [];
    this.loadedSessions.set(sessionId, {
      sessionId,
      cwd: params.cwd,
      currentModeId,
      availableModes,
      additionalDirectories: activeDirs,
      sessionTitle: prevSession?.sessionTitle,
      availableCommands: prevSession?.availableCommands ?? [...this.cachedCommands],
      ...configState,
    });

    const needsModelSwitch = Boolean(params.modelId && params.modelId !== configState.currentModelId);
    const desiredThought = params.thoughtLevel?.trim();
    const canApplyThought =
      Boolean(desiredThought) &&
      (needsModelSwitch ||
        (desiredThought !== configState.currentThoughtLevel &&
          configState.availableThoughtLevels.some(
            (t) => t.id.toLowerCase() === desiredThought!.toLowerCase(),
          )));

    if (needsModelSwitch || canApplyThought) {
      configState = await this.setSessionConfig(sessionId, {
        modelId: needsModelSwitch ? params.modelId : undefined,
        thoughtLevel: canApplyThought ? desiredThought : undefined,
        ignoreUnsupportedModel: true,
        ignoreUnsupportedThoughtLevel: true,
        knownThoughtLevels: configState.availableThoughtLevels,
      });
    }

    const latest = this.loadedSessions.get(sessionId);
    const finalState: ActiveSessionState = {
      sessionId,
      cwd: params.cwd,
      currentModeId: currentModeId ?? configState.currentModeId,
      availableModes:
        configState.availableModes && configState.availableModes.length > 0
          ? configState.availableModes
          : availableModes,
      additionalDirectories: activeDirs,
      sessionTitle: latest?.sessionTitle,
      availableCommands: latest?.availableCommands ?? [...this.cachedCommands],
      ...configState,
    };
    this.loadedSessions.set(sessionId, finalState);

    return {
      sessionId,
      loaded,
      currentModeId: finalState.currentModeId,
      availableModes: finalState.availableModes,
      additionalDirectories: [...finalState.additionalDirectories],
      sessionTitle: finalState.sessionTitle,
      availableCommands: [...finalState.availableCommands],
      ...configState,
    };
  }

  async setMode(sessionId: string, modeId: string): Promise<string> {
    const { connection } = await this.ensureConnected();
    const requested = modeId.trim();
    const existing = this.loadedSessions.get(sessionId);
    const knownModes =
      existing && existing.availableModes.length > 0 ? existing.availableModes : this.getCachedModes();

    let resolvedModeId = requested;
    if (knownModes.length > 0) {
      const matched = knownModes.find((m) => m.id.toLowerCase() === requested.toLowerCase());
      if (!matched) {
        throw new Error(
          `未知执行模式 "${requested}"。可用模式：${knownModes.map((m) => m.id).join(', ')}`,
        );
      }
      resolvedModeId = matched.id;
    }

    await connection.agent.request(acp.methods.agent.session.setMode, {
      sessionId,
      modeId: resolvedModeId,
    });

    if (existing) {
      existing.currentModeId = resolvedModeId;
    }
    return resolvedModeId;
  }

  async listSessions(params: { cwd?: string; cursor?: string } = {}): Promise<acp.ListSessionsResponse> {
    const { connection, init } = await this.ensureConnected();
    const capSummary = summarizeAgentCapabilities(init);
    if (!capSummary.listSessions) {
      throw new Error('当前 ACP 服务端不支持列出历史会话（session/list）。');
    }
    return connection.agent.request(acp.methods.agent.session.list, {
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.cursor ? { cursor: params.cursor } : {}),
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    const { connection, init } = await this.ensureConnected();
    const capSummary = summarizeAgentCapabilities(init);
    if (!capSummary.deleteSession) {
      throw new Error('当前 ACP 服务端不支持删除历史会话（session/delete）。');
    }
    this.clearAsyncBuffer(sessionId);
    this.loadedSessions.delete(sessionId);
    await connection.agent.request(acp.methods.agent.session.delete, { sessionId });
  }

  async setSessionConfig(
    sessionId: string,
    params: {
      modelId?: string;
      thoughtLevel?: string;
      knownThoughtLevels?: AcpThoughtLevelOption[];
      ignoreUnsupportedModel?: boolean;
      ignoreUnsupportedThoughtLevel?: boolean;
    },
  ): Promise<AcpSessionConfigState> {
    const { connection } = await this.ensureConnected();
    const existing = this.loadedSessions.get(sessionId);
    let thoughtLevelsKnown = params.knownThoughtLevels !== undefined;
    let state: AcpSessionConfigState = {
      currentModelId: existing?.currentModelId,
      availableModels: this.getCachedModels(),
      currentThoughtLevel: existing?.currentThoughtLevel,
      availableThoughtLevels: params.knownThoughtLevels ?? this.getCachedThoughtLevels(),
      currentModeId: existing?.currentModeId,
      availableModes: existing?.availableModes ?? this.getCachedModes(),
    };

    if (params.modelId) {
      const requestedModel = params.modelId.trim();
      let resolvedModelId = requestedModel;
      let skipModelSwitch = false;
      if (state.availableModels.length > 0) {
        const matchedModel = state.availableModels.find(
          (m) => m.id.toLowerCase() === requestedModel.toLowerCase(),
        );
        if (!matchedModel) {
          if (params.ignoreUnsupportedModel) {
            this.log(
              `[agy acp] 忽略已失效的持久化模型 "${requestedModel}"，保持当前默认模型 ${state.currentModelId ?? '(default)'}`,
            );
            skipModelSwitch = true;
          } else {
            throw new Error(
              `未知模型 "${requestedModel}"。可用模型：${state.availableModels.map((m) => m.id).join(', ')}`,
            );
          }
        } else {
          resolvedModelId = matchedModel.id;
        }
      }
      if (!skipModelSwitch) {
        try {
          const res = await connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId: 'model',
            value: resolvedModelId,
          });
          const extracted = extractConfigFromSessionResponse(res);
          thoughtLevelsKnown = extracted.hasConfigOptions;
          state = this.mergeCachedConfig(extracted);
        } catch (err) {
          if (!params.ignoreUnsupportedModel) {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          this.log(`[agy acp] 忽略不可用的模型 "${resolvedModelId}": ${msg}`);
        }
      }
    }

    if (params.thoughtLevel) {
      const requestedThought = params.thoughtLevel.trim();
      const levels = state.availableThoughtLevels;
      const matched = levels.find(
        (t) => t.id.toLowerCase() === requestedThought.toLowerCase(),
      );
      const modelSuffix = state.currentModelId ? ` ${state.currentModelId}` : '';
      if (thoughtLevelsKnown && levels.length === 0) {
        if (!params.ignoreUnsupportedThoughtLevel) {
          throw new Error(`当前模型${modelSuffix}不支持设置思考强度。`);
        }
        return state;
      }
      if (levels.length > 0 && !matched) {
        if (!params.ignoreUnsupportedThoughtLevel) {
          throw new Error(
            `当前模型${modelSuffix}不支持思考强度 "${requestedThought}"。可选值：${levels.map((t) => t.id).join(', ')}`,
          );
        }
        return state;
      }

      const targetThought = matched ? matched.id : requestedThought;
      if (
        state.currentThoughtLevel &&
        state.currentThoughtLevel.toLowerCase() === targetThought.toLowerCase()
      ) {
        return state;
      }

      try {
        const res = await connection.agent.request(acp.methods.agent.session.setConfigOption, {
          sessionId,
          configId: 'thought_level',
          value: targetThought,
        });
        state = this.mergeCachedConfig(extractConfigFromSessionResponse(res));
      } catch (err) {
        if (!params.ignoreUnsupportedThoughtLevel) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`[agy acp] 忽略不兼容的思考强度 "${targetThought}": ${msg}`);
      }
    }

    const existingSession = this.loadedSessions.get(sessionId);
    if (existingSession) {
      this.loadedSessions.set(sessionId, {
        ...existingSession,
        ...state,
        currentModeId: state.currentModeId ?? existingSession.currentModeId,
        availableModes:
          state.availableModes && state.availableModes.length > 0
            ? state.availableModes
            : existingSession.availableModes,
      });
    }

    return state;
  }

  async setModel(sessionId: string, modelId: string): Promise<string> {
    const state = await this.setSessionConfig(sessionId, { modelId });
    return state.currentModelId ?? modelId;
  }

  async prompt(
    sessionId: string,
    blocks: acp.ContentBlock[],
    handlers: AcpPromptHandlers = {},
  ): Promise<AcpPromptResult> {
    const { connection } = await this.ensureConnected();
    this.clearAsyncBuffer(sessionId);
    const collector: ActiveTurnCollector = {
      text: '',
      thoughtText: '',
      lastEventWasThought: false,
      lastEventWasTool: false,
      toolEventsMap: new Map(),
      plansMap: new Map(),
      subagentsMap: new Map(),
      compactionsMap: new Map(),
      notices: [],
      usage: {},
      handlers,
      steerSeq: 0,
    };
    this.activeCollectors.set(sessionId, collector);

    try {
      let activePromise = connection.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: blocks,
      });
      collector.currentPromptPromise = activePromise;

      let response: acp.PromptResponse;
      while (true) {
        let settledResponse: acp.PromptResponse | undefined;
        let settledError: unknown;
        let failed = false;
        try {
          settledResponse = await activePromise;
        } catch (err) {
          failed = true;
          settledError = err;
        }

        // If `steer()` replaced `currentPromptPromise` while we were awaiting `activePromise`,
        // `agy acp` resolves the previous prompt early and continues streaming on the new prompt.
        if (collector.currentPromptPromise && collector.currentPromptPromise !== activePromise) {
          activePromise = collector.currentPromptPromise;
          continue;
        }

        if (failed) {
          throw settledError;
        }
        response = settledResponse!;
        break;
      }

      if (response.usage) {
        collector.usage.inputTokens = response.usage.inputTokens;
        collector.usage.outputTokens = response.usage.outputTokens;
        collector.usage.thoughtTokens = response.usage.thoughtTokens ?? undefined;
        collector.usage.cachedReadTokens = response.usage.cachedReadTokens ?? undefined;
        collector.usage.cachedWriteTokens = response.usage.cachedWriteTokens ?? undefined;
        collector.usage.totalTokens = response.usage.totalTokens;
      }

      return {
        stopReason: response.stopReason,
        text: collector.text,
        thoughtText: collector.thoughtText,
        toolEvents: Array.from(collector.toolEventsMap.values()),
        usage: collector.usage,
        plans: collector.plansMap.size > 0 ? Array.from(collector.plansMap.values()) : undefined,
        subagents:
          collector.subagentsMap.size > 0 ? Array.from(collector.subagentsMap.values()) : undefined,
        notices: collector.notices.length > 0 ? [...collector.notices] : undefined,
      };
    } finally {
      if (this.activeCollectors.get(sessionId) === collector) {
        this.activeCollectors.delete(sessionId);
      }
    }
  }

  /**
   * Injects a steering prompt into an already-running `prompt()` turn on the same session.
   * Returns `true` if a live turn accepted the steer, or `false` if no turn is active.
   */
  async steer(sessionId: string, blocks: acp.ContentBlock[]): Promise<boolean> {
    const collector = this.activeCollectors.get(sessionId);
    if (!collector || !this.connection) {
      return false;
    }

    // Prevent unhandled rejections if the superseded prompt fails after handover.
    collector.currentPromptPromise?.catch(() => undefined);

    collector.steerSeq += 1;
    if (collector.text.length > 0) {
      collector.lastEventWasTool = true;
    }

    const nextPromise = this.connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId,
      prompt: blocks,
    });
    // Guard against rejections arriving before the active prompt loop switches to `nextPromise`.
    nextPromise.catch(() => undefined);
    collector.currentPromptPromise = nextPromise;
    return true;
  }

  async cancel(sessionId: string): Promise<void> {
    this.clearAsyncBuffer(sessionId);
    if (!this.connection) {
      return;
    }
    await this.connection.agent.notify(acp.methods.agent.session.cancel, {
      sessionId,
    });
  }

  async closeSession(sessionId: string): Promise<void> {
    this.clearAsyncBuffer(sessionId);
    this.loadedSessions.delete(sessionId);
    this.replayingSessions.delete(sessionId);
    for (const [childId, parentId] of this.childToParentSession.entries()) {
      if (parentId === sessionId) {
        this.childToParentSession.delete(childId);
        this.subagents.delete(childId);
      }
    }
    if (!this.connection) {
      return;
    }
    try {
      await this.connection.agent.request(acp.methods.agent.session.close, {
        sessionId,
      });
    } catch {
      // Closing already-gone sessions is harmless (and SDK v2.12+ treats -32002 as idempotent).
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const child = this.child;
    const conn = this.connection;
    this.clearProcessState();

    if (conn) {
      conn.close();
    }
    if (!child || child.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
        resolve();
      }, 2000);

      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });

      child.kill('SIGTERM');
    });
  }
}
