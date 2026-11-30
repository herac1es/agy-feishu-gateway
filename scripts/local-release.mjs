#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SYSTEMD_SERVICE_NAME = 'agy-feishu-gateway.service';
const LAUNCHD_LABEL = 'com.agy.feishu-gateway';
const PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
];

function isMacOS(platform = process.platform) {
  return platform === 'darwin';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function expandUserPath(rawPath, baseDir) {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  return path.resolve(baseDir ?? os.homedir(), trimmed);
}

function isEphemeralNodeBinPath(nodeBin) {
  return /(?:^|[/\\])fnm_multishells(?:[/\\]|$)/.test(nodeBin);
}

/**
 * Resolves transient node wrapper paths (such as fnm_multishells session symlinks)
 * to a persistent executable path safe for long-lived launchd/systemd services and CLI wrappers.
 */
export function resolveStableNodeBin(nodeBin = process.execPath) {
  if (!nodeBin) {
    return process.execPath;
  }
  if (!isEphemeralNodeBinPath(nodeBin)) {
    return nodeBin;
  }
  try {
    return fs.realpathSync(nodeBin);
  } catch {
    return nodeBin;
  }
}

export function resolvePackageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function resolveReleaseLayout(homeOverride) {
  const rawHome =
    homeOverride?.trim() ||
    process.env.AGY_GATEWAY_HOME?.trim() ||
    path.join(os.homedir(), '.local', 'share', 'agy-feishu-gateway');
  const homeDir = expandUserPath(rawHome, os.homedir());
  const logsDir = path.join(homeDir, 'logs');
  return {
    homeDir,
    releasesDir: path.join(homeDir, 'releases'),
    currentLink: path.join(homeDir, 'current'),
    envFile: path.join(homeDir, '.env'),
    dataDir: path.join(homeDir, 'data'),
    logsDir,
    logFile: path.join(logsDir, 'gateway.log'),
    workspaceDir: path.join(os.homedir(), '.agy-feishu-gateway-workspace'),
    lockDir: path.join(homeDir, 'locks'),
    binPath:
      process.env.AGY_GATEWAY_BIN_PATH?.trim() ||
      path.join(os.homedir(), '.local', 'bin', 'agy-feishu-gateway'),
    systemdUnitPath:
      process.env.AGY_GATEWAY_UNIT_PATH?.trim() ||
      path.join(os.homedir(), '.config', 'systemd', 'user', SYSTEMD_SERVICE_NAME),
    launchdLabel: LAUNCHD_LABEL,
    launchdPlistPath:
      process.env.AGY_GATEWAY_PLIST_PATH?.trim() ||
      path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
  };
}

export function formatReleaseId(version, now = new Date(), gitShortSha) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  const cleanSha = gitShortSha?.trim().replace(/[^a-zA-Z0-9]/g, '');
  return cleanSha ? `${version}-${stamp}-${cleanSha}` : `${version}-${stamp}`;
}

export function buildServicePath(
  currentPath = process.env.PATH || '',
  nodeBin = process.execPath,
  platform = process.platform,
) {
  const stableNodeBin = resolveStableNodeBin(nodeBin);
  const required = [
    path.join(os.homedir(), '.local', 'bin'),
    path.dirname(stableNodeBin),
    ...(isMacOS(platform) ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const merged = [];
  const seen = new Set();
  for (const entry of [...required, ...currentPath.split(':')]) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed) || isEphemeralNodeBinPath(trimmed)) continue;
    seen.add(trimmed);
    merged.push(trimmed);
  }
  return merged.join(':');
}

function escapeSystemdEnvValue(key, value) {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${key}=${escaped}"`;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildWrapperScript(layout, nodeBin = process.execPath) {
  const stableNodeBin = resolveStableNodeBin(nodeBin);
  return [
    '#!/usr/bin/env sh',
    'set -eu',
    `export AGY_GATEWAY_HOME=${JSON.stringify(layout.homeDir)}`,
    `export AGY_GATEWAY_ENV_FILE=${JSON.stringify(layout.envFile)}`,
    `export AGY_GATEWAY_DATA_DIR=${JSON.stringify(layout.dataDir)}`,
    `export AGY_GATEWAY_LOCK_DIR=${JSON.stringify(layout.lockDir)}`,
    `exec ${JSON.stringify(stableNodeBin)} ${JSON.stringify(path.join(layout.currentLink, 'dist', 'cli.js'))} "$@"`,
    '',
  ].join('\n');
}

export function buildSystemdUnit(layout, options = {}) {
  const nodeBin = resolveStableNodeBin(options.nodeBin ?? process.execPath);
  const env = options.env ?? process.env;
  const servicePath = buildServicePath(env.PATH || '', nodeBin, 'linux');

  const envLines = [
    `Environment=${escapeSystemdEnvValue('PATH', servicePath)}`,
    `Environment=${escapeSystemdEnvValue('AGY_GATEWAY_HOME', layout.homeDir)}`,
    `Environment=${escapeSystemdEnvValue('AGY_GATEWAY_ENV_FILE', layout.envFile)}`,
    `Environment=${escapeSystemdEnvValue('AGY_GATEWAY_DATA_DIR', layout.dataDir)}`,
    `Environment=${escapeSystemdEnvValue('AGY_GATEWAY_LOCK_DIR', layout.lockDir)}`,
  ];

  for (const key of PROXY_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim()) {
      envLines.push(`Environment=${escapeSystemdEnvValue(key, val.trim())}`);
    }
  }

  return [
    '[Unit]',
    'Description=Antigravity ACP Feishu Bot Gateway',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${layout.homeDir}`,
    ...envLines,
    `ExecStart=${nodeBin} ${path.join(layout.currentLink, 'dist', 'cli.js')} start`,
    'Restart=on-failure',
    'RestartSec=3',
    'TimeoutStopSec=15',
    'KillSignal=SIGTERM',
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function buildLaunchdPlist(layout, options = {}) {
  const nodeBin = resolveStableNodeBin(options.nodeBin ?? process.execPath);
  const env = options.env ?? process.env;
  const servicePath = buildServicePath(env.PATH || '', nodeBin, 'darwin');

  const envVars = [
    ['HOME', typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : os.homedir()],
    ['PATH', servicePath],
    ['AGY_GATEWAY_HOME', layout.homeDir],
    ['AGY_GATEWAY_ENV_FILE', layout.envFile],
    ['AGY_GATEWAY_DATA_DIR', layout.dataDir],
    ['AGY_GATEWAY_LOCK_DIR', layout.lockDir],
  ];

  for (const key of PROXY_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim()) {
      envVars.push([key, val.trim()]);
    }
  }

  const envEntries = envVars.flatMap(([key, val]) => [
    `    <key>${escapeXml(key)}</key>`,
    `    <string>${escapeXml(val)}</string>`,
  ]);

  const cliEntry = path.join(layout.currentLink, 'dist', 'cli.js');
  const logFile = layout.logFile || path.join(layout.homeDir, 'logs', 'gateway.log');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(layout.launchdLabel || LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${escapeXml(nodeBin)}</string>`,
    `    <string>${escapeXml(cliEntry)}</string>`,
    '    <string>start</string>',
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(layout.homeDir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...envEntries,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <dict>',
    '    <key>SuccessfulExit</key>',
    '    <false/>',
    '  </dict>',
    '  <key>ThrottleInterval</key>',
    '  <integer>3</integer>',
    '  <key>ExitTimeOut</key>',
    '  <integer>15</integer>',
    '  <key>ProcessType</key>',
    '  <string>Interactive</string>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(logFile)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function readJsonOptional(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function detectGitShortSha(devRoot) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: devRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function getCurrentReleaseId(layout) {
  if (!fs.existsSync(layout.currentLink)) {
    return null;
  }
  try {
    const real = fs.realpathSync(layout.currentLink);
    return path.basename(real);
  } catch {
    return null;
  }
}

export function listInstalledReleases(layout) {
  if (!fs.existsSync(layout.releasesDir)) {
    return [];
  }
  const activeId = getCurrentReleaseId(layout);
  const entries = fs
    .readdirSync(layout.releasesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(layout.releasesDir, entry.name);
      const stat = fs.statSync(dir);
      const meta = readJsonOptional(path.join(dir, 'release-meta.json'));
      return {
        releaseId: entry.name,
        dir,
        version: typeof meta?.version === 'string' ? meta.version : 'unknown',
        createdAt:
          typeof meta?.createdAt === 'string' ? meta.createdAt : stat.mtime.toISOString(),
        mtimeMs: stat.mtimeMs,
        isCurrent: entry.name === activeId,
      };
    });

  entries.sort((a, b) => {
    if (a.createdAt !== b.createdAt) {
      return a.createdAt > b.createdAt ? -1 : 1;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  return entries;
}

export function pruneOldReleases(layout, keepCount = 5) {
  const keep = Math.max(1, keepCount);
  const releases = listInstalledReleases(layout);
  const removed = [];
  for (let i = keep; i < releases.length; i += 1) {
    const rel = releases[i];
    if (rel.isCurrent) {
      continue;
    }
    fs.rmSync(rel.dir, { recursive: true, force: true });
    removed.push(rel.releaseId);
  }
  return removed;
}

export function swapCurrentSymlink(layout, releaseDir) {
  fs.mkdirSync(layout.homeDir, { recursive: true });
  const targetLink = layout.currentLink.replace(/\/+$/, '');
  if (fs.existsSync(targetLink)) {
    const stat = fs.lstatSync(targetLink);
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      throw new Error(`current 路径是普通目录而非符号链接，无法原子切换: ${targetLink}`);
    }
  }
  const tmpLink = path.join(layout.homeDir, `.current.next.${process.pid}.${Date.now()}`);
  try {
    fs.symlinkSync(releaseDir, tmpLink);
    // POSIX rename(2) atomically replaces an existing symlink without following it on both Linux and macOS.
    fs.renameSync(tmpLink, targetLink);
  } catch (err) {
    try {
      if (fs.lstatSync(tmpLink)) fs.unlinkSync(tmpLink);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function bootstrapRuntimeHome(devRoot, layout) {
  fs.mkdirSync(layout.releasesDir, { recursive: true });
  fs.mkdirSync(layout.dataDir, { recursive: true });
  fs.mkdirSync(layout.logsDir, { recursive: true });
  fs.mkdirSync(layout.workspaceDir, { recursive: true });
  fs.mkdirSync(layout.lockDir, { recursive: true });

  if (!fs.existsSync(layout.envFile)) {
    const devEnv = path.join(devRoot, '.env');
    if (!fs.existsSync(devEnv)) {
      throw new Error(`首次发布需要配置文件：未找到 ${layout.envFile} 或 ${devEnv}`);
    }
    fs.copyFileSync(devEnv, layout.envFile);
    fs.chmodSync(layout.envFile, 0o600);
    console.log(`[release] 首次初始化线上配置: ${layout.envFile} (mode 600)`);
  }

  // Migrate initial sessions.json once if runtime data dir has none yet
  const targetSessions = path.join(layout.dataDir, 'sessions.json');
  const devSessions = path.join(devRoot, '.data', 'sessions.json');
  if (!fs.existsSync(targetSessions) && fs.existsSync(devSessions)) {
    fs.copyFileSync(devSessions, targetSessions);
    console.log(`[release] 已迁移初始会话记录到 ${targetSessions}`);
  }
}

function installCliWrapper(layout, nodeBin = process.execPath) {
  fs.mkdirSync(path.dirname(layout.binPath), { recursive: true });
  const tmpBin = `${layout.binPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpBin, buildWrapperScript(layout, nodeBin), { mode: 0o755 });
  fs.chmodSync(tmpBin, 0o755);
  fs.renameSync(tmpBin, layout.binPath);
}

function runReleaseCheck(releaseDir, layout, nodeBin = process.execPath) {
  const stableNodeBin = resolveStableNodeBin(nodeBin);
  execFileSync(stableNodeBin, [path.join(releaseDir, 'dist', 'cli.js'), 'check'], {
    cwd: releaseDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: buildServicePath(process.env.PATH || '', stableNodeBin),
      AGY_GATEWAY_HOME: layout.homeDir,
      AGY_GATEWAY_ENV_FILE: layout.envFile,
      AGY_GATEWAY_DATA_DIR: layout.dataDir,
      AGY_GATEWAY_LOCK_DIR: layout.lockDir,
    },
  });
}

function ensureSystemdUnitInstalled(layout, nodeBin = process.execPath) {
  fs.mkdirSync(path.dirname(layout.systemdUnitPath), { recursive: true });
  const content = buildSystemdUnit(layout, { nodeBin });
  const tmpUnit = `${layout.systemdUnitPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpUnit, content, { mode: 0o644 });
  fs.renameSync(tmpUnit, layout.systemdUnitPath);
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
}

async function restartAndVerifySystemdService() {
  execFileSync('systemctl', ['--user', 'enable', SYSTEMD_SERVICE_NAME], { stdio: 'inherit' });
  execFileSync('systemctl', ['--user', 'restart', SYSTEMD_SERVICE_NAME], { stdio: 'inherit' });

  for (let i = 0; i < 20; i += 1) {
    const active = execFileSync('systemctl', ['--user', 'is-active', SYSTEMD_SERVICE_NAME], {
      encoding: 'utf8',
    }).trim();
    if (active === 'active') {
      const mainPid = execFileSync(
        'systemctl',
        ['--user', 'show', SYSTEMD_SERVICE_NAME, '--property=MainPID', '--value'],
        { encoding: 'utf8' },
      ).trim();
      console.log(`[release] systemd 服务已激活: ${SYSTEMD_SERVICE_NAME} (MainPID=${mainPid})`);
      return mainPid;
    }
    await sleep(500);
  }
  throw new Error(`${SYSTEMD_SERVICE_NAME} 重启后未能进入 active 状态，请运行 \`pnpm service:logs\` 排查`);
}

function getLaunchdDomain() {
  if (typeof process.getuid !== 'function') {
    throw new Error('当前运行环境不支持 launchctl gui/<uid> 域');
  }
  return `gui/${process.getuid()}`;
}

function getLaunchdServiceTarget(layout) {
  return `${getLaunchdDomain()}/${layout.launchdLabel || LAUNCHD_LABEL}`;
}

function readLaunchdServiceState(layout) {
  const target = getLaunchdServiceTarget(layout);
  try {
    const raw = execFileSync('launchctl', ['print', target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stateMatch = raw.match(/^\s*state\s*=\s*(\S+)/m);
    const pidMatch = raw.match(/^\s*pid\s*=\s*(\d+)/m);
    const exitMatch = raw.match(/^\s*last exit code\s*=\s*(.+)$/m);
    const state = stateMatch?.[1] ?? 'unknown';
    const pid = pidMatch ? Number(pidMatch[1]) : null;
    return {
      loaded: true,
      running: state === 'running' && pid !== null && isPidAlive(pid),
      state,
      pid: pid !== null ? String(pid) : null,
      lastExitCode: exitMatch?.[1]?.trim() ?? null,
      raw,
    };
  } catch {
    return {
      loaded: false,
      running: false,
      state: 'unloaded',
      pid: null,
      lastExitCode: null,
      raw: '',
    };
  }
}

function ensureLaunchdAgentInstalled(layout, nodeBin = process.execPath) {
  fs.mkdirSync(path.dirname(layout.launchdPlistPath), { recursive: true });
  fs.mkdirSync(layout.logsDir, { recursive: true });
  const content = buildLaunchdPlist(layout, { nodeBin });
  const tmpPlist = `${layout.launchdPlistPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPlist, content, { mode: 0o644 });
  fs.renameSync(tmpPlist, layout.launchdPlistPath);
}

async function bootoutLaunchdService(layout) {
  const prevState = readLaunchdServiceState(layout);
  const prevPid = prevState.pid ? Number(prevState.pid) : null;
  const target = getLaunchdServiceTarget(layout);

  if (prevState.loaded) {
    try {
      execFileSync('launchctl', ['bootout', target], { stdio: 'inherit' });
    } catch {
      try {
        execFileSync('launchctl', ['bootout', getLaunchdDomain(), layout.launchdPlistPath], {
          stdio: 'ignore',
        });
      } catch {
        // Already unloaded or exiting
      }
    }
  }

  for (let i = 0; i < 30; i += 1) {
    const cur = readLaunchdServiceState(layout);
    const oldAlive = prevPid !== null && isPidAlive(prevPid);
    if (!cur.loaded && !oldAlive) {
      break;
    }
    await sleep(250);
  }
}

function readLogTail(logFile, maxLines = 25) {
  if (!logFile || !fs.existsSync(logFile)) {
    return '';
  }
  try {
    const lines = fs.readFileSync(logFile, 'utf8').trimEnd().split(/\r?\n/);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

async function restartAndVerifyLaunchdService(layout) {
  if (!fs.existsSync(layout.launchdPlistPath)) {
    throw new Error(`未找到 LaunchAgent 配置: ${layout.launchdPlistPath}，请先运行 \`pnpm release\``);
  }
  fs.mkdirSync(layout.logsDir, { recursive: true });

  const domain = getLaunchdDomain();
  const target = getLaunchdServiceTarget(layout);

  await bootoutLaunchdService(layout);
  await sleep(200);

  try {
    execFileSync('launchctl', ['enable', target], { stdio: 'ignore' });
  } catch {
    // enable may fail before domain registration on some macOS setups; retried after bootstrap
  }

  let bootstrapped = false;
  let lastBootstrapErr = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      execFileSync('launchctl', ['bootstrap', domain, layout.launchdPlistPath], {
        stdio: 'inherit',
      });
      bootstrapped = true;
      break;
    } catch (err) {
      lastBootstrapErr = err;
      await sleep(400);
    }
  }
  if (!bootstrapped) {
    throw lastBootstrapErr ?? new Error(`launchctl bootstrap 失败: ${layout.launchdPlistPath}`);
  }

  try {
    execFileSync('launchctl', ['enable', target], { stdio: 'ignore' });
  } catch {
    // non-fatal if already enabled
  }

  let kicked = false;
  for (let i = 0; i < 24; i += 1) {
    const state = readLaunchdServiceState(layout);
    if (state.running && state.pid) {
      const initialPid = state.pid;
      // Confirm the process doesn't crash immediately after startup (e.g. lock conflict or bad env).
      await sleep(1500);
      const stable = readLaunchdServiceState(layout);
      if (stable.running && stable.pid === initialPid) {
        console.log(
          `[release] launchd 服务已激活: ${layout.launchdLabel} (PID=${stable.pid}, plist=${layout.launchdPlistPath})`,
        );
        return stable.pid;
      }
    } else if (i === 2 && !kicked) {
      kicked = true;
      try {
        execFileSync('launchctl', ['kickstart', target], { stdio: 'ignore' });
      } catch {
        // retry on next poll
      }
    }
    await sleep(500);
  }

  const tail = readLogTail(layout.logFile, 25);
  const detail = tail ? `\n最近日志 (${layout.logFile}):\n${tail}` : '';
  throw new Error(
    `${layout.launchdLabel} 启动后未能保持 running 状态，请运行 \`pnpm service:logs\` 排查${detail}`,
  );
}

function ensureServiceInstalled(layout, nodeBin = process.execPath) {
  if (isMacOS()) {
    ensureLaunchdAgentInstalled(layout, nodeBin);
    return;
  }
  ensureSystemdUnitInstalled(layout, nodeBin);
}

async function restartAndVerifyService(layout) {
  if (isMacOS()) {
    return restartAndVerifyLaunchdService(layout);
  }
  return restartAndVerifySystemdService();
}

function runPnpm(args, cwd) {
  execFileSync('pnpm', args, { cwd, stdio: 'inherit' });
}

export async function releaseLocal(options = {}) {
  const devRoot = path.resolve(options.devRoot ?? resolvePackageRoot());
  const layout = resolveReleaseLayout(options.gatewayHome);
  const keepCount = options.keep ?? 5;
  const nodeBin = resolveStableNodeBin(options.nodeBin ?? process.execPath);
  const skipService = Boolean(options.noService || options.noSystemd);

  const pkg = readJsonOptional(path.join(devRoot, 'package.json'));
  const version = typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.1.0';
  const gitSha = detectGitShortSha(devRoot);

  if (!options.skipTests) {
    console.log('[release] 步骤 1/6: 运行开发仓校验 (typecheck + build + test)…');
    runPnpm(['typecheck'], devRoot);
    runPnpm(['build'], devRoot);
    runPnpm(['test'], devRoot);
  } else {
    const distCli = path.join(devRoot, 'dist', 'cli.js');
    if (!fs.existsSync(distCli)) {
      console.log('[release] 未找到 dist/cli.js，先执行 pnpm build…');
      runPnpm(['build'], devRoot);
    }
  }

  bootstrapRuntimeHome(devRoot, layout);

  let releaseId = formatReleaseId(version, new Date(), gitSha);
  let releaseDir = path.join(layout.releasesDir, releaseId);
  if (fs.existsSync(releaseDir)) {
    releaseId = `${releaseId}-${process.pid}`;
    releaseDir = path.join(layout.releasesDir, releaseId);
  }

  console.log(`[release] 步骤 2/6: 创建不可变快照 ${releaseDir}`);
  fs.mkdirSync(releaseDir, { recursive: true });

  try {
    fs.copyFileSync(path.join(devRoot, 'package.json'), path.join(releaseDir, 'package.json'));
    for (const optionalFile of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'README.md']) {
      const src = path.join(devRoot, optionalFile);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(releaseDir, optionalFile));
      }
    }
    fs.cpSync(path.join(devRoot, 'dist'), path.join(releaseDir, 'dist'), { recursive: true });
    fs.chmodSync(path.join(releaseDir, 'dist', 'cli.js'), 0o755);

    const releaseMeta = {
      version,
      releaseId,
      gitSha: gitSha || null,
      sourceDir: devRoot,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(
      path.join(releaseDir, 'release-meta.json'),
      `${JSON.stringify(releaseMeta, null, 2)}\n`,
      'utf8',
    );

    console.log('[release] 步骤 3/6: 在快照内独立安装生产依赖 (pnpm install --prod --prefer-offline)…');
    const pnpmArgs = ['install', '--prod', '--prefer-offline'];
    if (fs.existsSync(path.join(releaseDir, 'pnpm-lock.yaml'))) {
      pnpmArgs.push('--frozen-lockfile');
    }
    runPnpm(pnpmArgs, releaseDir);

    if (!options.skipCheck) {
      console.log('[release] 步骤 4/6: 切换前预检新快照 (check)…');
      runReleaseCheck(releaseDir, layout, nodeBin);
    }

    if (!skipService) {
      installCliWrapper(layout, nodeBin);
      ensureServiceInstalled(layout, nodeBin);
    }

    console.log(`[release] 步骤 5/6: 原子切换 current -> ${releaseId}`);
    swapCurrentSymlink(layout, releaseDir);

    if (!skipService && !options.noRestart) {
      const svcLabel = isMacOS() ? 'launchd 用户代理' : 'systemd 用户服务';
      console.log(`[release] 步骤 6/6: 重启并核验 ${svcLabel}…`);
      await restartAndVerifyService(layout);
    } else {
      console.log('[release] 步骤 6/6: 已按参数跳过服务重启（新版本将在下次启动/重启后生效）');
    }

    const pruned = pruneOldReleases(layout, keepCount);
    if (pruned.length > 0) {
      console.log(`[release] 已清理旧快照 (${pruned.length}): ${pruned.join(', ')}`);
    }

    return { releaseId, releaseDir, layout };
  } catch (err) {
    console.error(`[release] 发布失败，清理失败快照 ${releaseDir}`);
    fs.rmSync(releaseDir, { recursive: true, force: true });
    throw err;
  }
}

export async function rollbackLocal(targetReleaseId, options = {}) {
  const layout = resolveReleaseLayout(options.gatewayHome);
  const releases = listInstalledReleases(layout);
  const currentId = getCurrentReleaseId(layout);
  const skipService = Boolean(options.noService || options.noSystemd);

  let target = targetReleaseId
    ? releases.find((r) => r.releaseId === targetReleaseId)
    : releases.find((r) => r.releaseId !== currentId);

  if (!target) {
    throw new Error(
      targetReleaseId
        ? `未找到指定历史版本: ${targetReleaseId}`
        : `没有可回滚的历史版本（当前仅存在: ${currentId ?? '无'}）`,
    );
  }

  if (!options.skipCheck) {
    console.log(`[rollback] 预检目标版本 ${target.releaseId}…`);
    runReleaseCheck(target.dir, layout, options.nodeBin ?? process.execPath);
  }

  swapCurrentSymlink(layout, target.dir);
  console.log(`[rollback] 已原子切换 current -> ${target.releaseId}`);

  if (!skipService && !options.noRestart) {
    await restartAndVerifyService(layout);
  }

  return target;
}

async function manageLaunchdService(action, layout) {
  const target = getLaunchdServiceTarget(layout);

  switch (action) {
    case 'status': {
      const state = readLaunchdServiceState(layout);
      const currentId = getCurrentReleaseId(layout);
      console.log(`服务标识 : ${layout.launchdLabel}`);
      console.log(`Plist    : ${layout.launchdPlistPath}`);
      console.log(`日志文件 : ${layout.logFile}`);
      console.log(`当前版本 : ${currentId ?? '(未发布)'}`);
      console.log(
        `运行状态 : ${state.running ? `running (PID=${state.pid})` : `${state.state}${state.lastExitCode ? ` (last exit=${state.lastExitCode})` : ''}`}`,
      );
      if (!state.loaded) {
        console.log('提示：服务当前未加载；运行 `pnpm release` 或 `pnpm service:restart` 启动。');
      }
      return;
    }
    case 'logs': {
      if (!fs.existsSync(layout.logFile)) {
        console.log(`暂无日志文件: ${layout.logFile}`);
        return;
      }
      execFileSync('tail', ['-n', '60', layout.logFile], { stdio: 'inherit' });
      return;
    }
    case 'follow': {
      fs.mkdirSync(layout.logsDir, { recursive: true });
      if (!fs.existsSync(layout.logFile)) {
        fs.writeFileSync(layout.logFile, '', 'utf8');
      }
      execFileSync('tail', ['-n', '60', '-f', layout.logFile], { stdio: 'inherit' });
      return;
    }
    case 'start': {
      const state = readLaunchdServiceState(layout);
      if (state.running) {
        console.log(`[service] ${layout.launchdLabel} 已在运行中 (PID=${state.pid})`);
        return;
      }
      await restartAndVerifyLaunchdService(layout);
      return;
    }
    case 'stop': {
      const state = readLaunchdServiceState(layout);
      if (!state.loaded) {
        console.log(`[service] ${layout.launchdLabel} 当前未运行`);
        return;
      }
      await bootoutLaunchdService(layout);
      console.log(`[service] 已停止 ${layout.launchdLabel}`);
      return;
    }
    case 'restart': {
      await restartAndVerifyLaunchdService(layout);
      return;
    }
    case 'enable':
    case 'disable': {
      execFileSync('launchctl', [action, target], { stdio: 'inherit' });
      return;
    }
    default:
      throw new Error(`未知 service 子命令: ${action}（支持: status | logs | follow | start | stop | restart）`);
  }
}

export async function manageService(action, layout = resolveReleaseLayout()) {
  if (isMacOS()) {
    await manageLaunchdService(action, layout);
    return;
  }

  switch (action) {
    case 'status':
      execFileSync('systemctl', ['--user', 'status', SYSTEMD_SERVICE_NAME, '--no-pager'], {
        stdio: 'inherit',
      });
      return;
    case 'logs':
      execFileSync('journalctl', ['--user', '-u', SYSTEMD_SERVICE_NAME, '-n', '60', '--no-pager'], {
        stdio: 'inherit',
      });
      return;
    case 'follow':
      execFileSync('journalctl', ['--user', '-u', SYSTEMD_SERVICE_NAME, '-f'], { stdio: 'inherit' });
      return;
    case 'start':
    case 'stop':
    case 'restart':
    case 'enable':
    case 'disable':
      execFileSync('systemctl', ['--user', action, SYSTEMD_SERVICE_NAME], { stdio: 'inherit' });
      return;
    default:
      throw new Error(`未知 service 子命令: ${action}（支持: status | logs | follow | start | stop | restart）`);
  }
}

export function parseCliArgs(argv) {
  const flags = {
    skipTests: false,
    skipCheck: false,
    noRestart: false,
    noSystemd: false,
    noService: false,
    keep: 5,
  };
  const positionals = [];

  for (const arg of argv) {
    if (arg === '--skip-tests') {
      flags.skipTests = true;
    } else if (arg === '--skip-check') {
      flags.skipCheck = true;
    } else if (arg === '--no-restart') {
      flags.noRestart = true;
    } else if (arg === '--no-systemd' || arg === '--no-service') {
      flags.noSystemd = true;
      flags.noService = true;
    } else if (arg.startsWith('--keep=')) {
      const parsed = Number(arg.slice('--keep='.length));
      if (Number.isInteger(parsed) && parsed >= 1) {
        flags.keep = parsed;
      }
    } else {
      positionals.push(arg);
    }
  }

  return { flags, positionals };
}

async function runCli() {
  const { flags, positionals } = parseCliArgs(process.argv.slice(2));
  const cmd = (positionals[0] || 'release').toLowerCase();
  const layout = resolveReleaseLayout();

  if (cmd === 'release') {
    const res = await releaseLocal({ ...flags });
    console.log(`\n[release] 完成：${res.releaseId}`);
    return;
  }

  if (cmd === 'list') {
    const releases = listInstalledReleases(layout);
    if (releases.length === 0) {
      console.log(`暂无已发布的本地版本（目录: ${layout.releasesDir}）`);
      return;
    }
    console.log(`本地发布目录: ${layout.releasesDir}`);
    for (const r of releases) {
      const marker = r.isCurrent ? '* ' : '  ';
      console.log(`${marker}${r.releaseId}  (version=${r.version}, created=${r.createdAt})`);
    }
    return;
  }

  if (cmd === 'rollback') {
    const target = await rollbackLocal(positionals[1], flags);
    console.log(`[rollback] 完成：已切回 ${target.releaseId}`);
    return;
  }

  if (cmd === 'service') {
    await manageService((positionals[1] || 'status').toLowerCase(), layout);
    return;
  }

  console.error(
    `未知子命令: ${cmd}\n用法:\n  node scripts/local-release.mjs release [--skip-tests] [--no-restart] [--no-service] [--keep=5]\n  node scripts/local-release.mjs list\n  node scripts/local-release.mjs rollback [releaseId]\n  node scripts/local-release.mjs service <status|logs|follow|start|stop|restart>`,
  );
  process.exit(1);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  runCli().catch((err) => {
    console.error(`[fatal] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
