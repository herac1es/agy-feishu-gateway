export type GatewayCommand =
  | { type: 'help' }
  | { type: 'status' }
  | { type: 'new' }
  | { type: 'stop' }
  | { type: 'cwd'; arg: string }
  | { type: 'dir'; arg: string }
  | { type: 'model'; arg: string }
  | { type: 'mode'; arg: string }
  | { type: 'sessions'; arg: string }
  | { type: 'resume'; arg: string }
  | { type: 'send'; arg: string };

export type ParsedModelCommandArgs =
  | { kind: 'list' }
  | { kind: 'set'; modelId?: string; thoughtLevel?: string };

export type ParsedDirCommandArgs =
  | { kind: 'list' }
  | { kind: 'add'; path: string }
  | { kind: 'remove'; path: string }
  | { kind: 'clear' };

const GATEWAY_COMMANDS = new Set([
  '/help',
  '/status',
  '/new',
  '/cwd',
  '/dir',
  '/model',
  '/mode',
  '/sessions',
  '/resume',
  '/stop',
  '/send',
]);
const DEFAULT_THOUGHT_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'extra', 'max']);

function unquoteArg(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Parses gateway-level slash commands. Unrecognized slash commands (e.g. `/plan`, `/compact`, `/goal`)
 * return `null` so they pass straight through to the underlying `agy` session.
 */
export function parseGatewayCommand(rawText: string, hasAttachments = false): GatewayCommand | null {
  if (hasAttachments) {
    return null;
  }
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const firstSpace = trimmed.search(/\s/);
  const head = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  if (!GATEWAY_COMMANDS.has(head)) {
    return null;
  }

  const arg = firstSpace === -1 ? '' : unquoteArg(trimmed.slice(firstSpace + 1));

  switch (head) {
    case '/help':
      return { type: 'help' };
    case '/status':
      return { type: 'status' };
    case '/new':
      return { type: 'new' };
    case '/stop':
      return { type: 'stop' };
    case '/cwd':
      return { type: 'cwd', arg };
    case '/dir':
      return { type: 'dir', arg };
    case '/model':
      return { type: 'model', arg };
    case '/mode':
      return { type: 'mode', arg };
    case '/sessions':
      return { type: 'sessions', arg };
    case '/resume':
      return { type: 'resume', arg };
    case '/send':
      return { type: 'send', arg };
    default:
      return null;
  }
}

/**
 * Parses `/dir` arguments:
 * - `` -> list
 * - `clear` -> clear all additional directories
 * - `add <path>` -> add directory
 * - `rm <path>` / `remove <path>` / `del <path>` -> remove directory
 * - `<path>` -> shorthand for `add <path>`
 */
export function parseDirCommandArgs(rawArg: string): ParsedDirCommandArgs {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    return { kind: 'list' };
  }
  const firstSpace = trimmed.search(/\s/);
  const head = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : unquoteArg(trimmed.slice(firstSpace + 1));

  if (head === 'clear' && !rest) {
    return { kind: 'clear' };
  }
  if (head === 'add' && rest) {
    return { kind: 'add', path: rest };
  }
  if ((head === 'rm' || head === 'remove' || head === 'del') && rest) {
    return { kind: 'remove', path: rest };
  }
  return { kind: 'add', path: unquoteArg(trimmed) };
}

/**
 * Parses `/model` arguments into modelId and/or thoughtLevel:
 * - `` -> list
 * - `<thoughtLevel>` -> thoughtLevel only (e.g. `medium`, `high`, `xhigh`)
 * - `<modelId>` -> modelId only
 * - `<modelId>:<thoughtLevel>` or `<modelId>@<thoughtLevel>` or `<modelId> <thoughtLevel>` -> both
 */
export function parseModelCommandArgs(
  rawArg: string,
  knownThoughtLevels: readonly string[] = [],
): ParsedModelCommandArgs {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    return { kind: 'list' };
  }

  const knownSet = new Set([
    ...DEFAULT_THOUGHT_LEVELS,
    ...knownThoughtLevels.map((t) => t.trim().toLowerCase()).filter(Boolean),
  ]);

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    return {
      kind: 'set',
      modelId: unquoteArg(tokens[0]),
      thoughtLevel: unquoteArg(tokens[1]).toLowerCase(),
    };
  }

  const single = unquoteArg(tokens[0]);
  const sepMatch = single.match(/^([^:@]+)[:@]([^:@]+)$/);
  if (sepMatch) {
    return {
      kind: 'set',
      modelId: sepMatch[1].trim(),
      thoughtLevel: sepMatch[2].trim().toLowerCase(),
    };
  }

  if (knownSet.has(single.toLowerCase())) {
    return {
      kind: 'set',
      thoughtLevel: single.toLowerCase(),
    };
  }

  return {
    kind: 'set',
    modelId: single,
  };
}

export function buildHelpText(
  defaultCwd: string,
  availableAgentCommands?: readonly { name: string; description?: string }[],
): string {
  const lines = [
    'Antigravity Feishu Gateway 指令说明：',
    '- 会话映射：群聊「1 个群 = 1 个 agy 会话」；私聊自动以「话题形式」回复，「1 个话题 = 1 个 agy 会话」',
    '- /status：查看当前绑定会话 ID、标题、工作目录、附加目录、执行模式、模型与思考强度',
    '- /new：关闭旧会话并立即创建新的 agy 会话（保留工作目录、附加目录、模式与模型设置）',
    `- /cwd <目录>：切换当前对话的主工作目录（默认 ${defaultCwd}，会重建会话）`,
    '- /dir [add <目录> | rm <目录> | clear]：查看或管理会话附加工作区目录（ACP additionalDirectories）',
    '- /mode [模式]：查看或切换执行模式（如 auto / plan / accept-edits / default）',
    '- /model [模型] [思考强度]：查看或切换模型与思考强度（支持 `/model medium`、`/model gemini-4-neon`、`/model gemini-4-neon high`、`/model gemini-4-neon:high`）',
    '- /sessions [all]：列出可恢复的本地 agy 历史会话（默认按当前工作目录过滤，加 `all` 查看全部）',
    '- /resume <会话ID或序号>：将当前对话绑定并恢复到指定历史会话（支持直接传 `/sessions` 返回的序号）',
    '- /stop：立即中止正在执行的回合（不排队）',
    '- 运行中追发消息：会弹出交互卡片，可选择「引导当前任务」（实时注入调整）、「加入排队」或「取消」',
    '- Agent 提问/确认：支持通过飞书交互卡片直接选择或填写表单回传（ACP elicitation）',
    '- /send <文件路径>：直接让网关将本机文件/图片/视频发送到当前对话',
    '- 其他斜杠命令（如 /plan、/compact、/goal、/grill-me）与普通图文/文件消息会直接转发给 agy 执行',
  ];

  if (availableAgentCommands && availableAgentCommands.length > 0) {
    const names = availableAgentCommands.slice(0, 12).map((c) => `/${c.name}`);
    const suffix = availableAgentCommands.length > 12 ? ` 等 ${availableAgentCommands.length} 项` : '';
    lines.push(`- 当前已发现的 agy 透传指令：${names.join('、')}${suffix}`);
  }

  return lines.join('\n');
}
