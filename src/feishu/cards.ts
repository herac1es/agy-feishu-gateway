import * as acp from '@agentclientprotocol/sdk/unstable';
import type {
  AcpNoticeEvent,
  AcpPlanState,
  AcpSubagentState,
  AcpToolEvent,
  AcpUsageSummary,
} from '../acp/client.js';

export const CARD_ELEMENT_IDS = {
  cotPanel: 'cot_panel',
  cotMarkdown: 'cot_md',
  replyMarkdown: 'reply_md',
  metaMarkdown: 'meta_md',
} as const;

export const SAFE_CARD_JSON_BYTES = 26_000;
export const RUNNING_COT_MAX_BYTES = 6_000;
export const RUNNING_REPLY_MAX_BYTES = 9_000;
export const FINAL_COT_MAX_BYTES = 9_000;

export interface FeishuCardBuildRunningParams {
  statusText: string;
  thoughtText?: string;
  thoughtElapsedMs?: number;
  toolLines: string[];
  toolCount?: number;
  planLines?: string[];
  subagentLines?: string[];
  partialText: string;
  cwd: string;
  modelId?: string;
  thoughtLevel?: string;
  streamingMode?: boolean;
}

export interface FeishuCardBuildFinalParams {
  status: 'completed' | 'cancelled' | 'error';
  headerTitle?: string;
  text: string;
  thoughtText?: string;
  thoughtElapsedMs?: number;
  elapsedMs: number;
  cwd: string;
  modelId?: string;
  thoughtLevel?: string;
  usage?: AcpUsageSummary;
  toolEvents?: AcpToolEvent[];
  notices?: AcpNoticeEvent[];
  attachmentNotes?: string[];
  errorText?: string;
  partLabel?: string;
  forCardKit?: boolean;
  omitCotPanel?: boolean;
}

function formatModelDisplay(modelId?: string, thoughtLevel?: string): string | null {
  if (!modelId && !thoughtLevel) {
    return null;
  }
  if (modelId && thoughtLevel) {
    return `${modelId} (${thoughtLevel})`;
  }
  return modelId ?? `思考强度:${thoughtLevel}`;
}

function balanceCodeFences(markdown: string): string {
  let openFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      openFence = !openFence;
    }
  }
  return openFence ? `${markdown}\n\`\`\`` : markdown;
}

function sliceUtf8Start(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return maxBytes <= 0 ? '' : text;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid cutting inside a UTF-16 surrogate pair.
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return text.slice(0, lo);
}

function sliceUtf8End(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return maxBytes <= 0 ? '' : text;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  // Avoid starting on a low surrogate.
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo);
    if (code >= 0xdc00 && code <= 0xdfff) {
      lo += 1;
    }
  }
  return text.slice(lo);
}

export function truncateUtf8Tail(text: string, maxBytes: number): string {
  const trimmed = text.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') <= maxBytes) {
    return trimmed;
  }
  const prefix = '…（已省略前文）\n\n';
  const budget = Math.max(120, maxBytes - Buffer.byteLength(prefix, 'utf8'));
  const tail = balanceCodeFences(sliceUtf8End(trimmed, budget).trimStart());
  return `${prefix}${tail}`;
}

export function truncateUtf8Head(text: string, maxBytes: number): string {
  const trimmed = text.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') <= maxBytes) {
    return trimmed;
  }
  const suffix = '\n\n…（思考过程过长，已截断）';
  const budget = Math.max(120, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  const head = balanceCodeFences(sliceUtf8Start(trimmed, budget).trimEnd());
  return `${head}${suffix}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.max(0, Math.round(ms))}ms`;
  }
  const sec = ms / 1000;
  if (sec < 60) {
    return `${sec.toFixed(1)}s`;
  }
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${min}m${rem}s`;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1)}K`;
  }
  return String(n);
}

function formatUsageLine(usage?: AcpUsageSummary): string | null {
  if (!usage) return null;
  const parts: string[] = [];
  if (typeof usage.inputTokens === 'number') {
    parts.push(`in ${usage.inputTokens}`);
  }
  if (typeof usage.outputTokens === 'number') {
    parts.push(`out ${usage.outputTokens}`);
  }
  if (typeof usage.thoughtTokens === 'number' && usage.thoughtTokens > 0) {
    parts.push(`thought ${usage.thoughtTokens}`);
  }
  if (typeof usage.cachedReadTokens === 'number' && usage.cachedReadTokens > 0) {
    parts.push(`cache ${usage.cachedReadTokens}`);
  }
  if (typeof usage.totalTokens === 'number') {
    parts.push(`total ${usage.totalTokens}`);
  }
  const segments: string[] = [];
  if (parts.length > 0) {
    segments.push(`Tokens: ${parts.join(' / ')}`);
  }
  if (
    typeof usage.contextUsed === 'number' &&
    typeof usage.contextSize === 'number' &&
    usage.contextSize > 0
  ) {
    const pct = Math.min(100, Math.round((usage.contextUsed / usage.contextSize) * 100));
    segments.push(
      `上下文: ${formatCompactCount(usage.contextUsed)}/${formatCompactCount(usage.contextSize)} (${pct}%)`,
    );
  }
  return segments.length > 0 ? segments.join(' | ') : null;
}

function toolIcon(status: string): string {
  if (status === 'completed') return '✅';
  if (status === 'failed') return '❌';
  if (status === 'pending') return '⏳';
  return '⚙️';
}

export function formatToolLines(events: AcpToolEvent[], limit = 6): string[] {
  if (events.length === 0) return [];
  const slice = limit > 0 ? events.slice(-limit) : events;
  return slice.map((ev) => `${toolIcon(ev.status)} ${ev.label}`);
}

export function formatPlanLines(plans?: readonly AcpPlanState[], limit = 8): string[] {
  if (!plans || plans.length === 0) return [];
  const lines: string[] = [];
  for (const plan of plans) {
    if (plan.kind === 'items' && plan.entries) {
      for (const entry of plan.entries) {
        const icon =
          entry.status === 'completed' || entry.status === 'done'
            ? '✅'
            : entry.status === 'in_progress'
              ? '🔄'
              : '⬜';
        lines.push(`${icon} ${entry.content}`);
      }
    } else if (plan.kind === 'markdown' && plan.markdown?.trim()) {
      const firstLine = plan.markdown
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      if (firstLine) {
        lines.push(`📋 ${firstLine.slice(0, 80)}`);
      }
    }
  }
  return limit > 0 ? lines.slice(0, limit) : lines;
}

export function formatSubagentLines(subagents?: readonly AcpSubagentState[], limit = 6): string[] {
  if (!subagents || subagents.length === 0) return [];
  const slice = limit > 0 ? subagents.slice(-limit) : subagents;
  return slice.map((sub) => {
    const name = sub.title?.trim() || sub.description?.trim() || sub.sessionId.slice(0, 8);
    if (sub.state === 'running') return `🤖 ${name}（运行中）`;
    if (sub.state === 'requires_action') return `⏳ ${name}（等待确认）`;
    if (sub.state === 'idle') {
      if (sub.stopReason === 'error') {
        return `❌ ${name}（失败${sub.errorMessage ? `: ${sub.errorMessage.slice(0, 40)}` : ''}）`;
      }
      if (sub.stopReason === 'cancelled') return `⏹️ ${name}（已取消）`;
      return `✅ ${name}（已完成）`;
    }
    return `🤖 ${name}`;
  });
}

export function formatCotHeaderTitle(params: {
  running: boolean;
  hasReply: boolean;
  statusText?: string;
  thoughtElapsedMs?: number;
  hasThought: boolean;
  toolCount: number;
}): string {
  if (params.running && !params.hasReply) {
    const status = params.statusText?.trim() || '思考中…';
    return `🧠 **思考过程** · ${status}`;
  }

  const details: string[] = [];
  if (typeof params.thoughtElapsedMs === 'number' && params.thoughtElapsedMs > 0) {
    details.push(`用时 ${formatDuration(params.thoughtElapsedMs)}`);
  }
  if (params.toolCount > 0) {
    details.push(`${params.toolCount} 次工具调用`);
  }

  if (!params.hasThought && params.toolCount > 0) {
    return `⚙️ **执行过程**（${details.join(' · ')} · 点击展开）`;
  }

  if (details.length > 0) {
    return `🧠 **思考过程**（${details.join(' · ')} · 点击展开）`;
  }
  return '🧠 **思考过程**（点击展开）';
}

export function buildCotPanelHeader(titleContent: string): Record<string, unknown> {
  return {
    title: {
      tag: 'markdown',
      content: titleContent,
    },
    background_color: 'grey-50',
    vertical_align: 'center',
    padding: '4px 8px 4px 8px',
    icon: {
      tag: 'standard_icon',
      token: 'down_outlined',
      color: 'grey',
    },
    icon_position: 'right',
    icon_expanded_angle: -180,
  };
}

export function formatCotBody(params: {
  thoughtText?: string;
  toolLines?: string[];
  planLines?: string[];
  subagentLines?: string[];
  statusText?: string;
  maxBytes: number;
  truncateMode: 'tail' | 'head';
}): string {
  const sections: string[] = [];
  const plans = params.planLines ?? [];
  const subagents = params.subagentLines ?? [];
  const tools = params.toolLines ?? [];

  const planSection =
    plans.length > 0 ? `**执行计划**\n${plans.map((line) => `- ${line}`).join('\n')}` : '';
  const subagentSection =
    subagents.length > 0 ? `**子代理**\n${subagents.map((line) => `- ${line}`).join('\n')}` : '';
  const toolSection =
    tools.length > 0 ? `**工具调用**\n${tools.map((line) => `- ${line}`).join('\n')}` : '';

  const extraBytes =
    (planSection ? Buffer.byteLength(planSection, 'utf8') + 16 : 0) +
    (subagentSection ? Buffer.byteLength(subagentSection, 'utf8') + 16 : 0) +
    (toolSection ? Buffer.byteLength(toolSection, 'utf8') + 16 : 0);
  const thoughtBudget = Math.max(240, params.maxBytes - extraBytes);

  const rawThought = params.thoughtText?.trim() ?? '';
  if (rawThought) {
    const truncated =
      params.truncateMode === 'tail'
        ? truncateUtf8Tail(rawThought, thoughtBudget)
        : truncateUtf8Head(rawThought, thoughtBudget);
    sections.push(truncated);
  }

  if (planSection) {
    sections.push(planSection);
  }
  if (subagentSection) {
    sections.push(subagentSection);
  }
  if (toolSection) {
    sections.push(toolSection);
  }

  if (sections.length === 0) {
    const fallback = params.statusText?.trim() || '正在思考…';
    sections.push(`_${fallback}_`);
  }

  return sections.join('\n\n');
}

function buildCotPanel(params: {
  titleContent: string;
  bodyContent: string;
  expanded: boolean;
}): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    element_id: CARD_ELEMENT_IDS.cotPanel,
    expanded: params.expanded,
    background_color: 'grey-50',
    border: {
      color: 'grey-200',
      corner_radius: '6px',
    },
    padding: '8px 10px 8px 10px',
    vertical_spacing: '6px',
    header: buildCotPanelHeader(params.titleContent),
    elements: [
      {
        tag: 'markdown',
        element_id: CARD_ELEMENT_IDS.cotMarkdown,
        content: params.bodyContent,
        text_size: 'notation',
      },
    ],
  };
}

function buildFooterMarkdown(content: string): Record<string, unknown> {
  return {
    tag: 'markdown',
    element_id: CARD_ELEMENT_IDS.metaMarkdown,
    content: `<font color='grey'>${content}</font>`,
    text_size: 'notation',
  };
}

function buildSummaryText(raw: string, fallback: string): string {
  const oneLine = raw
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/[#>*`_\[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) {
    return fallback;
  }
  return oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine;
}

export function buildRunningCard(params: FeishuCardBuildRunningParams): Record<string, unknown> {
  const hasReply = params.partialText.trim().length > 0;
  const hasThought = Boolean(params.thoughtText?.trim());
  const toolCount = params.toolCount ?? params.toolLines.length;

  const cotTitle = formatCotHeaderTitle({
    running: true,
    hasReply,
    statusText: params.statusText,
    thoughtElapsedMs: params.thoughtElapsedMs,
    hasThought,
    toolCount,
  });

  const cotBody = formatCotBody({
    thoughtText: params.thoughtText,
    toolLines: params.toolLines,
    planLines: params.planLines,
    subagentLines: params.subagentLines,
    statusText: params.statusText,
    maxBytes: RUNNING_COT_MAX_BYTES,
    truncateMode: 'tail',
  });

  const elements: Record<string, unknown>[] = [
    buildCotPanel({
      titleContent: cotTitle,
      bodyContent: cotBody,
      expanded: !hasReply,
    }),
  ];

  const replyPreview = truncateUtf8Tail(params.partialText, RUNNING_REPLY_MAX_BYTES);
  if (replyPreview || params.streamingMode) {
    elements.push({
      tag: 'markdown',
      element_id: CARD_ELEMENT_IDS.replyMarkdown,
      content: replyPreview || ' ',
    });
  }

  const metaParts = [`工作目录：\`${params.cwd}\``];
  const modelDisplay = formatModelDisplay(params.modelId, params.thoughtLevel);
  if (modelDisplay) {
    metaParts.push(`模型：\`${modelDisplay}\``);
  }
  metaParts.push('发送 `/stop` 可随时中止');
  elements.push(buildFooterMarkdown(metaParts.join(' · ')));

  const config: Record<string, unknown> = {
    update_multi: true,
    width_mode: 'fill',
    summary: {
      content: params.streamingMode ? 'Antigravity 正在思考…' : `Antigravity · ${params.statusText}`,
    },
  };

  if (params.streamingMode) {
    config.streaming_mode = true;
    config.streaming_config = {
      print_frequency_ms: { default: 50 },
      print_step: { default: 4 },
      print_strategy: 'fast',
    };
  }

  return {
    schema: '2.0',
    config,
    header: {
      template: 'blue',
      title: {
        tag: 'plain_text',
        content: hasReply ? 'Antigravity · 回复中' : 'Antigravity · 思考中',
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '8px',
      elements,
    },
  };
}

function assembleFinalCard(
  params: FeishuCardBuildFinalParams,
  cotMaxBytes: number,
  includeCotPanel: boolean,
): Record<string, unknown> {
  let template: 'green' | 'orange' | 'red' = 'green';
  let titleText = params.headerTitle?.trim() || 'Antigravity';
  if (params.status === 'cancelled') {
    template = 'orange';
    titleText = 'Antigravity · 已中止';
  } else if (params.status === 'error') {
    template = 'red';
    titleText = 'Antigravity · 执行失败';
  }
  if (params.partLabel) {
    titleText = `${titleText} (${params.partLabel})`;
  }

  const elements: Record<string, unknown>[] = [];
  const hasThought = Boolean(params.thoughtText?.trim());
  const toolEvents = params.toolEvents ?? [];
  const toolLines = formatToolLines(toolEvents, 12);

  if (includeCotPanel && (hasThought || toolLines.length > 0)) {
    const cotTitle = formatCotHeaderTitle({
      running: false,
      hasReply: true,
      thoughtElapsedMs: params.thoughtElapsedMs,
      hasThought,
      toolCount: toolEvents.length,
    });
    const cotBody = formatCotBody({
      thoughtText: params.thoughtText,
      toolLines,
      maxBytes: cotMaxBytes,
      truncateMode: 'head',
    });
    elements.push(
      buildCotPanel({
        titleContent: cotTitle,
        bodyContent: cotBody,
        expanded: false,
      }),
    );
  }

  const sections: string[] = [];
  if (params.errorText) {
    sections.push(`**错误详情**\n\`\`\`\n${params.errorText.slice(0, 2000)}\n\`\`\``);
  }

  const body = params.text.trim();
  if (body) {
    sections.push(body);
  } else if (params.status === 'cancelled') {
    sections.push('_本次回合已根据你的 `/stop` 指令中止。_');
  } else if (!params.errorText) {
    sections.push('_（本次执行未返回可见文本）_');
  }

  if (params.attachmentNotes && params.attachmentNotes.length > 0) {
    sections.push(`**附件投递**\n${params.attachmentNotes.map((n) => `- ${n}`).join('\n')}`);
  }

  const importantNotices = (params.notices ?? []).filter(
    (n) => n.severity === 'warning' || n.severity === 'error',
  );
  if (importantNotices.length > 0) {
    const noticeLines = importantNotices.map((n) => {
      const icon = n.severity === 'error' ? '❗' : '⚠️';
      return `- ${icon} **${n.title}**${n.description ? `：${n.description}` : ''}`;
    });
    sections.push(`**提示信息**\n${noticeLines.join('\n')}`);
  }

  elements.push({
    tag: 'markdown',
    element_id: CARD_ELEMENT_IDS.replyMarkdown,
    content: sections.join('\n\n'),
  });

  const footerParts: string[] = [
    `目录: ${params.cwd}`,
    `耗时: ${formatDuration(params.elapsedMs)}`,
  ];
  const modelDisplay = formatModelDisplay(params.modelId, params.thoughtLevel);
  if (modelDisplay) {
    footerParts.push(`模型: ${modelDisplay}`);
  }
  if (toolEvents.length > 0) {
    footerParts.push(`工具调用: ${toolEvents.length}次`);
  }
  const usageStr = formatUsageLine(params.usage);
  if (usageStr) {
    footerParts.push(usageStr);
  }

  elements.push({ tag: 'hr' });
  elements.push(buildFooterMarkdown(footerParts.join(' | ')));

  const config: Record<string, unknown> = {
    update_multi: true,
    width_mode: 'fill',
    summary: {
      content: buildSummaryText(body || params.errorText || '', titleText),
    },
  };
  if (params.forCardKit) {
    config.streaming_mode = false;
  }

  return {
    schema: '2.0',
    config,
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: titleText,
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '8px',
      elements,
    },
  };
}

export function buildFinalCard(params: FeishuCardBuildFinalParams): Record<string, unknown> {
  const hasCot =
    !params.omitCotPanel &&
    (Boolean(params.thoughtText?.trim()) || Boolean(params.toolEvents?.length));
  let card = assembleFinalCard(params, FINAL_COT_MAX_BYTES, hasCot);
  if (!hasCot) {
    return card;
  }

  // Keep total serialized Card JSON safely under Feishu's 30KB payload limit.
  const budgets = [4_000, 1_500, 400];
  for (const budget of budgets) {
    if (Buffer.byteLength(JSON.stringify(card), 'utf8') <= SAFE_CARD_JSON_BYTES) {
      return card;
    }
    card = assembleFinalCard(params, budget, true);
  }

  if (Buffer.byteLength(JSON.stringify(card), 'utf8') > SAFE_CARD_JSON_BYTES) {
    return assembleFinalCard(params, 0, false);
  }
  return card;
}

export const INBOUND_MODE_CHOICE_ACTION = 'inbound_mode_choice' as const;

export type InboundModeChoice = 'steer' | 'queue' | 'cancel';

export interface FeishuTurnModeChoiceCardParams {
  choiceId: string;
  messagePreview: string;
  attachmentSummary?: string;
  queuedCount?: number;
}

export interface FeishuTurnModeResolvedCardParams {
  outcome: 'steered' | 'queued' | 'auto_queued' | 'cancelled';
  messagePreview: string;
  attachmentSummary?: string;
  detail?: string;
}

function formatMessagePreviewBlock(messagePreview: string, attachmentSummary?: string): string {
  const preview = messagePreview.trim() || '（仅包含附件）';
  const safePreview = preview.replace(/\r?\n+/g, ' ').trim();
  const clipped = safePreview.length > 160 ? `${safePreview.slice(0, 159)}…` : safePreview;
  const lines = [`**收到新消息**\n> ${clipped}`];
  if (attachmentSummary?.trim()) {
    lines.push(`<font color='grey'>附件：${attachmentSummary.trim()}</font>`);
  }
  return lines.join('\n');
}

export function buildTurnModeChoiceCard(
  params: FeishuTurnModeChoiceCardParams,
): Record<string, unknown> {
  const hintLines = [
    '- ⚡ **引导当前任务**：立即注入当前执行中的任务，调整后续步骤',
    '- 📥 **加入排队**：等待当前任务完成后按顺序执行',
  ];
  if (typeof params.queuedCount === 'number' && params.queuedCount > 0) {
    hintLines.push(`- 当前已有 **${params.queuedCount}** 条消息在排队`);
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: '任务进行中 · 请选择引导当前任务或加入排队',
      },
    },
    header: {
      template: 'wathet',
      title: {
        tag: 'plain_text',
        content: '任务进行中 · 选择新消息处理方式',
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '8px',
      elements: [
        {
          tag: 'markdown',
          content: formatMessagePreviewBlock(params.messagePreview, params.attachmentSummary),
        },
        {
          tag: 'markdown',
          content: hintLines.join('\n'),
          text_size: 'notation',
        },
        {
          tag: 'column_set',
          flex_mode: 'flow',
          horizontal_spacing: '8px',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  type: 'primary',
                  size: 'medium',
                  text: {
                    tag: 'plain_text',
                    content: '⚡ 引导当前任务',
                  },
                  behaviors: [
                    {
                      type: 'callback',
                      value: {
                        kind: INBOUND_MODE_CHOICE_ACTION,
                        choiceId: params.choiceId,
                        mode: 'steer',
                      },
                    },
                  ],
                },
              ],
            },
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  type: 'default',
                  size: 'medium',
                  text: {
                    tag: 'plain_text',
                    content: '📥 加入排队',
                  },
                  behaviors: [
                    {
                      type: 'callback',
                      value: {
                        kind: INBOUND_MODE_CHOICE_ACTION,
                        choiceId: params.choiceId,
                        mode: 'queue',
                      },
                    },
                  ],
                },
              ],
            },
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'button',
                  type: 'danger_text',
                  size: 'medium',
                  text: {
                    tag: 'plain_text',
                    content: '取消',
                  },
                  behaviors: [
                    {
                      type: 'callback',
                      value: {
                        kind: INBOUND_MODE_CHOICE_ACTION,
                        choiceId: params.choiceId,
                        mode: 'cancel',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
        buildFooterMarkdown('若原任务先完成，未选择的消息将自动按排队执行 · 发送 `/stop` 可中止当前任务'),
      ],
    },
  };
}

export function buildTurnModeResolvedCard(
  params: FeishuTurnModeResolvedCardParams,
): Record<string, unknown> {
  let template: 'indigo' | 'turquoise' | 'green' | 'grey' = 'green';
  let titleText = '已处理新消息';
  let defaultDetail = '';

  switch (params.outcome) {
    case 'steered':
      template = 'indigo';
      titleText = '⚡ 已切入引导当前任务';
      defaultDetail = '已将这条消息注入当前执行中的任务，模型将在当前步骤后按新指令调整。';
      break;
    case 'queued':
      template = 'turquoise';
      titleText = '📥 已加入任务排队';
      defaultDetail = '将等待当前任务完成后按顺序执行。';
      break;
    case 'auto_queued':
      template = 'green';
      titleText = '✅ 原任务已结束 · 已自动开始执行';
      defaultDetail = '原任务已完成，这条消息已自动转入执行。';
      break;
    case 'cancelled':
      template = 'grey';
      titleText = '已取消该消息';
      defaultDetail = '已放弃提交这条消息，不影响当前任务。';
      break;
  }

  const detail = params.detail?.trim() || defaultDetail;

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: titleText,
      },
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: titleText,
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '8px',
      elements: [
        {
          tag: 'markdown',
          content: formatMessagePreviewBlock(params.messagePreview, params.attachmentSummary),
        },
        {
          tag: 'markdown',
          content: `<font color='grey'>${detail}</font>`,
          text_size: 'notation',
        },
      ],
    },
  };
}

export const ACP_ELICITATION_ACTION = 'acp_elicitation' as const;

export type ElicitationCallbackMode = 'quick_select' | 'form_submit' | 'accept_url' | 'decline';

export interface ParsedElicitationChoice {
  value: string;
  label: string;
}

export interface ParsedElicitationField {
  name: string;
  formName: string;
  title: string;
  description?: string;
  required: boolean;
  kind: 'select' | 'multi_select' | 'boolean' | 'number' | 'integer' | 'text';
  options?: ParsedElicitationChoice[];
  defaultValue?: string | number | boolean | string[];
}

function toSafeFeishuFormFieldName(key: string, idx: number, used: Set<string>): string {
  const candidate = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? key : `field_${idx + 1}`;
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  const fallback = `field_${idx + 1}_${used.size}`;
  used.add(fallback);
  return fallback;
}

export function extractElicitationFields(schema: acp.ElicitationSchema): ParsedElicitationField[] {
  const properties = schema.properties ?? {};
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const usedNames = new Set<string>();
  const fields: ParsedElicitationField[] = [];

  const entries = Object.entries(properties);
  for (let i = 0; i < entries.length; i += 1) {
    const [key, prop] = entries[i];
    const formName = toSafeFeishuFormFieldName(key, i, usedNames);
    const required = requiredSet.has(key);

    if (acp.ElicitationPropertySchema.isString(prop)) {
      const title = prop.title?.trim() || key;
      const description = prop.description?.trim() || undefined;
      let options: ParsedElicitationChoice[] | undefined;
      if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
        options = prop.oneOf.map((o) => ({
          value: o.const,
          label: o.title?.trim() || o.const,
        }));
      } else if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        options = prop.enum.map((v) => ({ value: v, label: v }));
      }
      fields.push({
        name: key,
        formName,
        title,
        description,
        required,
        kind: options ? 'select' : 'text',
        options,
        defaultValue: typeof prop.default === 'string' ? prop.default : undefined,
      });
      continue;
    }

    if (acp.ElicitationPropertySchema.isArray(prop)) {
      const title = prop.title?.trim() || key;
      const description = prop.description?.trim() || undefined;
      let options: ParsedElicitationChoice[] | undefined;
      if (acp.MultiSelectItems.isTitled(prop.items)) {
        options = prop.items.anyOf.map((o) => ({
          value: o.const,
          label: o.title?.trim() || o.const,
        }));
      } else if (acp.MultiSelectItems.isString(prop.items)) {
        options = prop.items.enum.map((v) => ({ value: v, label: v }));
      }
      fields.push({
        name: key,
        formName,
        title,
        description,
        required,
        kind: options && options.length > 0 ? 'multi_select' : 'text',
        options,
        defaultValue: Array.isArray(prop.default) ? prop.default : undefined,
      });
      continue;
    }

    if (acp.ElicitationPropertySchema.isBoolean(prop)) {
      fields.push({
        name: key,
        formName,
        title: prop.title?.trim() || key,
        description: prop.description?.trim() || undefined,
        required,
        kind: 'boolean',
        options: [
          { value: 'true', label: '是 (true)' },
          { value: 'false', label: '否 (false)' },
        ],
        defaultValue: typeof prop.default === 'boolean' ? prop.default : undefined,
      });
      continue;
    }

    if (acp.ElicitationPropertySchema.isInteger(prop)) {
      fields.push({
        name: key,
        formName,
        title: prop.title?.trim() || key,
        description: prop.description?.trim() || undefined,
        required,
        kind: 'integer',
        defaultValue: typeof prop.default === 'number' ? prop.default : undefined,
      });
      continue;
    }

    if (acp.ElicitationPropertySchema.isNumber(prop)) {
      fields.push({
        name: key,
        formName,
        title: prop.title?.trim() || key,
        description: prop.description?.trim() || undefined,
        required,
        kind: 'number',
        defaultValue: typeof prop.default === 'number' ? prop.default : undefined,
      });
      continue;
    }

    const fallbackObj = prop as { title?: unknown; description?: unknown };
    fields.push({
      name: key,
      formName,
      title: typeof fallbackObj.title === 'string' && fallbackObj.title.trim() ? fallbackObj.title.trim() : key,
      description:
        typeof fallbackObj.description === 'string' && fallbackObj.description.trim()
          ? fallbackObj.description.trim()
          : undefined,
      required,
      kind: 'text',
    });
  }

  return fields;
}

export function coerceElicitationFormValues(
  schema: acp.ElicitationSchema,
  rawFormValues: Record<string, unknown>,
): {
  content: Record<string, acp.ElicitationContentValue>;
  summaryLines: string[];
  missingRequired: string[];
} {
  const fields = extractElicitationFields(schema);
  const content: Record<string, acp.ElicitationContentValue> = {};
  const summaryLines: string[] = [];
  const missingRequired: string[] = [];

  for (const field of fields) {
    const raw = rawFormValues[field.formName] ?? rawFormValues[field.name];
    if (raw === undefined || raw === null) {
      if (field.required) {
        missingRequired.push(field.title);
      }
      continue;
    }

    if (field.kind === 'multi_select') {
      const arr = Array.isArray(raw)
        ? raw.map((v) => String(v).trim()).filter(Boolean)
        : typeof raw === 'string' && raw.trim()
          ? [raw.trim()]
          : [];
      if (arr.length === 0) {
        if (field.required) {
          missingRequired.push(field.title);
        }
        continue;
      }
      content[field.name] = arr;
      const labels = arr.map(
        (v) => field.options?.find((o) => o.value === v)?.label ?? v,
      );
      summaryLines.push(`- **${field.title}**：${labels.join('、')}`);
      continue;
    }

    if (field.kind === 'boolean') {
      if (typeof raw === 'boolean') {
        content[field.name] = raw;
        summaryLines.push(`- **${field.title}**：${raw ? '是' : '否'}`);
      } else {
        const s = String(raw).trim().toLowerCase();
        if (s === 'true' || s === '1' || s === 'yes') {
          content[field.name] = true;
          summaryLines.push(`- **${field.title}**：是`);
        } else if (s === 'false' || s === '0' || s === 'no') {
          content[field.name] = false;
          summaryLines.push(`- **${field.title}**：否`);
        } else if (field.required) {
          missingRequired.push(field.title);
        }
      }
      continue;
    }

    if (field.kind === 'number' || field.kind === 'integer') {
      const trimmed = String(raw).trim();
      if (!trimmed) {
        if (field.required) {
          missingRequired.push(field.title);
        }
        continue;
      }
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        const normalized = field.kind === 'integer' ? Math.trunc(num) : num;
        content[field.name] = normalized;
        summaryLines.push(`- **${field.title}**：${normalized}`);
      } else if (field.required) {
        missingRequired.push(field.title);
      }
      continue;
    }

    const textVal = String(raw).trim();
    if (!textVal) {
      if (field.required) {
        missingRequired.push(field.title);
      }
      continue;
    }
    content[field.name] = textVal;
    const label =
      field.kind === 'select'
        ? (field.options?.find((o) => o.value === textVal)?.label ?? textVal)
        : textVal;
    summaryLines.push(`- **${field.title}**：${label}`);
  }

  return { content, summaryLines, missingRequired };
}

function buildFieldFormElements(field: ParsedElicitationField): Record<string, unknown>[] {
  const labelLines = [`**${field.title}**${field.required ? ' *' : ''}`];
  if (field.description) {
    labelLines.push(`<font color='grey'>${field.description}</font>`);
  }
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: labelLines.join('\n'),
    },
  ];

  if ((field.kind === 'select' || field.kind === 'boolean') && field.options && field.options.length > 0) {
    const selectEl: Record<string, unknown> = {
      tag: 'select_static',
      name: field.formName,
      required: field.required,
      width: 'fill',
      placeholder: {
        tag: 'plain_text',
        content: `请选择${field.title.slice(0, 20)}`,
      },
      options: field.options.map((o) => ({
        text: { tag: 'plain_text', content: o.label.slice(0, 80) },
        value: o.value,
      })),
    };
    if (typeof field.defaultValue === 'string') {
      selectEl.initial_option = field.defaultValue;
    } else if (typeof field.defaultValue === 'boolean') {
      selectEl.initial_option = String(field.defaultValue);
    }
    elements.push(selectEl);
    return elements;
  }

  if (field.kind === 'multi_select' && field.options && field.options.length > 0) {
    const multiEl: Record<string, unknown> = {
      tag: 'multi_select_static',
      name: field.formName,
      required: field.required,
      width: 'fill',
      placeholder: {
        tag: 'plain_text',
        content: `可多选：${field.title.slice(0, 20)}`,
      },
      options: field.options.map((o) => ({
        text: { tag: 'plain_text', content: o.label.slice(0, 80) },
        value: o.value,
      })),
    };
    if (Array.isArray(field.defaultValue) && field.defaultValue.length > 0) {
      multiEl.selected_values = field.defaultValue;
    }
    elements.push(multiEl);
    return elements;
  }

  const inputEl: Record<string, unknown> = {
    tag: 'input',
    name: field.formName,
    required: field.required,
    width: 'fill',
    placeholder: {
      tag: 'plain_text',
      content:
        field.kind === 'integer' || field.kind === 'number'
          ? '请输入数字'
          : field.description?.slice(0, 40) || `请输入${field.title.slice(0, 20)}`,
    },
  };
  if (typeof field.defaultValue === 'string' || typeof field.defaultValue === 'number') {
    inputEl.default_value = String(field.defaultValue);
  }
  elements.push(inputEl);
  return elements;
}

export function buildElicitationCard(params: {
  requestId: string;
  request: acp.CreateElicitationRequest;
}): Record<string, unknown> {
  const { requestId, request } = params;
  const message = request.message?.trim() || 'Antigravity 需要你的确认或输入。';
  const elements: Record<string, unknown>[] = [];

  if (acp.CreateElicitationRequest.isForm(request)) {
    const fields = extractElicitationFields(request.requestedSchema);
    const selectFields = fields.filter((f) => f.kind === 'select');
    const optionalTextFields = fields.filter((f) => f.kind === 'text' && !f.required);
    const isQuickSingleChoice =
      selectFields.length === 1 &&
      fields.length <= 2 &&
      fields.length === selectFields.length + optionalTextFields.length &&
      (selectFields[0].options?.length ?? 0) >= 1 &&
      (selectFields[0].options?.length ?? 0) <= 6;

    if (isQuickSingleChoice) {
      const qField = selectFields[0];
      const otherField = optionalTextFields[0];
      const headerMd = [
        message !== qField.title ? `**${message}**` : '',
        `**${qField.title}**`,
        qField.description ? `<font color='grey'>${qField.description}</font>` : '',
      ]
        .filter(Boolean)
        .join('\n');
      elements.push({ tag: 'markdown', content: headerMd });

      elements.push({
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: '8px',
        columns: (qField.options ?? []).map((opt, idx) => ({
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: idx === 0 ? 'primary' : 'default',
              size: 'medium',
              text: {
                tag: 'plain_text',
                content: opt.label.slice(0, 60),
              },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    kind: ACP_ELICITATION_ACTION,
                    requestId,
                    action: 'quick_select' satisfies ElicitationCallbackMode,
                    fieldName: qField.name,
                    optionValue: opt.value,
                    optionLabel: opt.label,
                  },
                },
              ],
            },
          ],
        })),
      });

      if (otherField) {
        elements.push({
          tag: 'form',
          element_id: 'elicitation_form',
          name: 'elicitation_form',
          direction: 'vertical',
          vertical_spacing: '8px',
          elements: [
            {
              tag: 'input',
              name: otherField.formName,
              required: true,
              width: 'fill',
              placeholder: {
                tag: 'plain_text',
                content: '或输入其他自定义回答…',
              },
            },
            {
              tag: 'button',
              name: 'elicitation_submit',
              type: 'default',
              size: 'medium',
              form_action_type: 'submit',
              text: {
                tag: 'plain_text',
                content: '提交自定义回答',
              },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    kind: ACP_ELICITATION_ACTION,
                    requestId,
                    action: 'form_submit' satisfies ElicitationCallbackMode,
                  },
                },
              ],
            },
          ],
        });
      }
    } else if (fields.length > 0) {
      elements.push({ tag: 'markdown', content: `**${message}**` });
      const formElements: Record<string, unknown>[] = [];
      for (const field of fields) {
        formElements.push(...buildFieldFormElements(field));
      }
      formElements.push({
        tag: 'button',
        name: 'elicitation_submit',
        type: 'primary',
        size: 'medium',
        form_action_type: 'submit',
        text: {
          tag: 'plain_text',
          content: '提交回答',
        },
        behaviors: [
          {
            type: 'callback',
            value: {
              kind: ACP_ELICITATION_ACTION,
              requestId,
              action: 'form_submit' satisfies ElicitationCallbackMode,
            },
          },
        ],
      });
      elements.push({
        tag: 'form',
        element_id: 'elicitation_form',
        name: 'elicitation_form',
        direction: 'vertical',
        vertical_spacing: '8px',
        elements: formElements,
      });
    } else {
      elements.push({ tag: 'markdown', content: `**${message}**` });
      elements.push({
        tag: 'button',
        type: 'primary',
        size: 'medium',
        text: { tag: 'plain_text', content: '确认' },
        behaviors: [
          {
            type: 'callback',
            value: {
              kind: ACP_ELICITATION_ACTION,
              requestId,
              action: 'accept_url' satisfies ElicitationCallbackMode,
            },
          },
        ],
      });
    }

    elements.push({
      tag: 'button',
      type: 'danger_text',
      size: 'small',
      text: {
        tag: 'plain_text',
        content: '跳过 / 拒绝',
      },
      behaviors: [
        {
          type: 'callback',
          value: {
            kind: ACP_ELICITATION_ACTION,
            requestId,
            action: 'decline' satisfies ElicitationCallbackMode,
          },
        },
      ],
    });
  } else if (acp.CreateElicitationRequest.isUrl(request)) {
    elements.push({
      tag: 'markdown',
      content: `**${message}**\n链接：${request.url}`,
    });
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'primary',
              size: 'medium',
              text: { tag: 'plain_text', content: '打开链接' },
              behaviors: [
                {
                  type: 'open_url',
                  default_url: request.url,
                  pc_url: '',
                  ios_url: '',
                  android_url: '',
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'default',
              size: 'medium',
              text: { tag: 'plain_text', content: '已完成' },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    kind: ACP_ELICITATION_ACTION,
                    requestId,
                    action: 'accept_url' satisfies ElicitationCallbackMode,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'danger_text',
              size: 'medium',
              text: { tag: 'plain_text', content: '拒绝' },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    kind: ACP_ELICITATION_ACTION,
                    requestId,
                    action: 'decline' satisfies ElicitationCallbackMode,
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  } else {
    elements.push({ tag: 'markdown', content: `**${message}**` });
    elements.push({
      tag: 'column_set',
      flex_mode: 'flow',
      horizontal_spacing: '8px',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'primary',
              size: 'medium',
              text: { tag: 'plain_text', content: '确认' },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    kind: ACP_ELICITATION_ACTION,
                    requestId,
                    action: 'accept_url' satisfies ElicitationCallbackMode,
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'danger_text',
              size: 'medium',
              text: { tag: 'plain_text', content: '拒绝' },
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    kind: ACP_ELICITATION_ACTION,
                    requestId,
                    action: 'decline' satisfies ElicitationCallbackMode,
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  }

  elements.push(buildFooterMarkdown('Antigravity 正在等待你的回答以继续执行 · 发送 `/stop` 可中止任务'));

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: `Antigravity 提问：${message.slice(0, 50)}`,
      },
    },
    header: {
      template: 'wathet',
      title: {
        tag: 'plain_text',
        content: 'Antigravity · 等待你的回答',
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '8px',
      elements,
    },
  };
}

export function buildElicitationResolvedCard(params: {
  outcome: 'accepted' | 'declined' | 'cancelled' | 'completed';
  message: string;
  summaryLines?: string[];
  detail?: string;
}): Record<string, unknown> {
  let template: 'green' | 'grey' | 'orange' = 'green';
  let titleText = '✅ 已提交回答';
  let defaultDetail = '已将你的回答回传给 Antigravity，正在继续执行。';

  if (params.outcome === 'declined') {
    template = 'grey';
    titleText = '已跳过 / 拒绝提问';
    defaultDetail = '已通知 Antigravity 跳过此次提问。';
  } else if (params.outcome === 'cancelled') {
    template = 'orange';
    titleText = '已取消提问';
    defaultDetail = '当前任务已中止或连接关闭，该提问已自动取消。';
  } else if (params.outcome === 'completed') {
    template = 'green';
    titleText = '✅ 授权 / 确认已完成';
    defaultDetail = '服务端已确认完成，Antigravity 正在继续执行。';
  }

  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: `**${params.message.trim() || 'Antigravity 提问'}**`,
    },
  ];

  if (params.summaryLines && params.summaryLines.length > 0) {
    elements.push({
      tag: 'markdown',
      content: params.summaryLines.join('\n'),
    });
  }

  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>${params.detail?.trim() || defaultDetail}</font>`,
    text_size: 'notation',
  });

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: titleText,
      },
    },
    header: {
      template,
      title: {
        tag: 'plain_text',
        content: titleText,
      },
    },
    body: {
      direction: 'vertical',
      vertical_spacing: '8px',
      elements,
    },
  };
}
