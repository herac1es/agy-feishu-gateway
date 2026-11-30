export const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
export const WS_PING_TIMEOUT_SEC = 10;
export const SLEEP_CHECK_INTERVAL_MS = 5_000;
export const SLEEP_WAKE_THRESHOLD_MS = 20_000;
export const WAKE_RECOVERY_DELAYS_MS = [3_000, 20_000, 45_000] as const;
export const TERMINAL_RECOVERY_BASE_MS = 30_000;
export const TERMINAL_RECOVERY_MAX_MS = 5 * 60_000;

export interface SleepWakeTimerHost {
  now: () => number;
  setInterval: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (timer: ReturnType<typeof setInterval>) => void;
  setTimeout: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
}

const DEFAULT_TIMER_HOST: SleepWakeTimerHost = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (timer) => clearInterval(timer),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

export interface SleepWakeMonitorOptions {
  checkIntervalMs?: number;
  wakeThresholdMs?: number;
  onWake: (sleepDurationMs: number) => void;
  timers?: Pick<SleepWakeTimerHost, 'now' | 'setInterval' | 'clearInterval'>;
}

/**
 * Detects OS sleep/wake cycles by comparing wall-clock progression against a periodic timer.
 * When macOS/Linux suspends a laptop, timers pause; upon wake, Date.now() jumps forward.
 */
export class SleepWakeMonitor {
  private readonly checkIntervalMs: number;
  private readonly wakeThresholdMs: number;
  private readonly onWake: (sleepDurationMs: number) => void;
  private readonly timers: Pick<SleepWakeTimerHost, 'now' | 'setInterval' | 'clearInterval'>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickAt = 0;

  constructor(options: SleepWakeMonitorOptions) {
    this.checkIntervalMs = Math.max(50, options.checkIntervalMs ?? SLEEP_CHECK_INTERVAL_MS);
    this.wakeThresholdMs = Math.max(100, options.wakeThresholdMs ?? SLEEP_WAKE_THRESHOLD_MS);
    this.onWake = options.onWake;
    this.timers = options.timers ?? DEFAULT_TIMER_HOST;
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.lastTickAt = this.timers.now();
    const timer = this.timers.setInterval(() => {
      this.tick();
    }, this.checkIntervalMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.timer = timer;
  }

  stop(): void {
    if (!this.timer) {
      return;
    }
    this.timers.clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    const now = this.timers.now();
    const elapsed = now - this.lastTickAt;
    this.lastTickAt = now;

    // Ignore backwards NTP clock adjustments; only large forward jumps indicate sleep/suspend.
    if (elapsed >= this.checkIntervalMs + this.wakeThresholdMs) {
      this.onWake(elapsed);
    }
  }
}

export type ManagedWsState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

export interface ManagedWsStatus {
  state: ManagedWsState;
}

export interface ManagedWsClientLike {
  start(params: { eventDispatcher: unknown }): Promise<void> | void;
  close(params?: { force?: boolean }): void;
  getConnectionStatus?(): ManagedWsStatus;
}

export interface ManagedWsLifecycleCallbacks {
  onReady?: () => void;
  onError?: (err: Error) => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
  onWakeDetected?: (sleepDurationMs: number) => void;
  onRecoveryScheduled?: (info: {
    reason: 'wake' | 'terminal_error';
    delayMs: number;
    attempt: number;
  }) => void;
}

export interface ManagedWebSocketSupervisorOptions {
  eventDispatcher: unknown;
  createClient: (callbacks: {
    onReady: () => void;
    onError: (err: Error) => void;
    onReconnecting: () => void;
    onReconnected: () => void;
  }) => ManagedWsClientLike;
  callbacks?: ManagedWsLifecycleCallbacks;
  sleepCheckIntervalMs?: number;
  sleepWakeThresholdMs?: number;
  wakeRecoveryDelaysMs?: readonly number[];
  terminalRecoveryBaseMs?: number;
  terminalRecoveryMaxMs?: number;
  timers?: SleepWakeTimerHost;
}

/**
 * Supervises a Lark WSClient across laptop sleep/wake cycles and terminal SDK errors:
 * - Forces a fresh WSClient after OS wake instead of waiting for 120s ping/reconnect intervals.
 * - Runs a short bounded probe sequence after wake in case Wi-Fi takes several seconds to return.
 * - Automatically recovers with exponential backoff if the SDK ever hits a terminal `onError`.
 */
export class ManagedWebSocketSupervisor {
  private readonly eventDispatcher: unknown;
  private readonly createClient: ManagedWebSocketSupervisorOptions['createClient'];
  private readonly callbacks: ManagedWsLifecycleCallbacks;
  private readonly wakeRecoveryDelaysMs: readonly number[];
  private readonly terminalRecoveryBaseMs: number;
  private readonly terminalRecoveryMaxMs: number;
  private readonly timers: SleepWakeTimerHost;
  private readonly sleepMonitor: SleepWakeMonitor;

  private client: ManagedWsClientLike | null = null;
  private generation = 0;
  private started = false;
  private stopped = false;
  private everConnected = false;
  private isConnected = false;

  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeAttemptIndex = 0;
  private wakeSeq = 0;
  private terminalTimer: ReturnType<typeof setTimeout> | null = null;
  private terminalAttempt = 0;

  constructor(options: ManagedWebSocketSupervisorOptions) {
    this.eventDispatcher = options.eventDispatcher;
    this.createClient = options.createClient;
    this.callbacks = options.callbacks ?? {};
    this.wakeRecoveryDelaysMs =
      options.wakeRecoveryDelaysMs && options.wakeRecoveryDelaysMs.length > 0
        ? options.wakeRecoveryDelaysMs
        : WAKE_RECOVERY_DELAYS_MS;
    this.terminalRecoveryBaseMs = Math.max(
      50,
      options.terminalRecoveryBaseMs ?? TERMINAL_RECOVERY_BASE_MS,
    );
    this.terminalRecoveryMaxMs = Math.max(
      this.terminalRecoveryBaseMs,
      options.terminalRecoveryMaxMs ?? TERMINAL_RECOVERY_MAX_MS,
    );
    this.timers = options.timers ?? DEFAULT_TIMER_HOST;
    this.sleepMonitor = new SleepWakeMonitor({
      checkIntervalMs: options.sleepCheckIntervalMs,
      wakeThresholdMs: options.sleepWakeThresholdMs,
      onWake: (sleepMs) => this.handleSystemWake(sleepMs),
      timers: this.timers,
    });
  }

  async start(): Promise<void> {
    if (this.started && !this.stopped) {
      return;
    }
    this.started = true;
    this.stopped = false;
    this.sleepMonitor.start();
    await this.launchFreshClient();
  }

  stop(): void {
    if (this.stopped && !this.client) {
      return;
    }
    this.stopped = true;
    this.started = false;
    this.isConnected = false;
    this.generation += 1;
    this.sleepMonitor.stop();
    this.clearRecoveryTimers();
    this.disposeCurrentClient();
  }

  private clearWakeTimer(): void {
    if (this.wakeTimer) {
      this.timers.clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  private clearTerminalTimer(): void {
    if (this.terminalTimer) {
      this.timers.clearTimeout(this.terminalTimer);
      this.terminalTimer = null;
    }
  }

  private clearRecoveryTimers(): void {
    this.clearWakeTimer();
    this.clearTerminalTimer();
  }

  private disposeCurrentClient(): void {
    const existing = this.client;
    this.client = null;
    if (!existing) {
      return;
    }
    try {
      existing.close({ force: true });
    } catch {
      // Best-effort cleanup of old socket
    }
  }

  private isClientConnected(client: ManagedWsClientLike | null): boolean {
    if (!client) {
      return false;
    }
    if (typeof client.getConnectionStatus === 'function') {
      return client.getConnectionStatus().state === 'connected';
    }
    return this.isConnected;
  }

  private async launchFreshClient(): Promise<void> {
    if (this.stopped) {
      return;
    }

    const gen = ++this.generation;
    this.isConnected = false;
    this.disposeCurrentClient();

    const nextClient = this.createClient({
      onReady: () => {
        if (this.stopped || gen !== this.generation) return;
        this.isConnected = true;
        this.terminalAttempt = 0;
        this.clearRecoveryTimers();
        if (this.everConnected) {
          this.callbacks.onReconnected?.();
        } else {
          this.everConnected = true;
          this.callbacks.onReady?.();
        }
      },
      onReconnecting: () => {
        if (this.stopped || gen !== this.generation) return;
        this.isConnected = false;
        this.callbacks.onReconnecting?.();
      },
      onReconnected: () => {
        if (this.stopped || gen !== this.generation) return;
        this.isConnected = true;
        this.everConnected = true;
        this.terminalAttempt = 0;
        this.clearRecoveryTimers();
        this.callbacks.onReconnected?.();
      },
      onError: (err) => {
        if (this.stopped || gen !== this.generation) return;
        this.isConnected = false;
        this.callbacks.onError?.(err);
        this.scheduleTerminalRecovery();
      },
    });

    this.client = nextClient;
    try {
      await nextClient.start({ eventDispatcher: this.eventDispatcher });
    } catch (err) {
      if (this.stopped || gen !== this.generation) {
        try {
          nextClient.close({ force: true });
        } catch {
          // ignore
        }
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this.callbacks.onError?.(error);
      this.scheduleTerminalRecovery();
      return;
    }

    // If stop() or a newer launch happened while start() was awaiting, discard the stale client.
    if (this.stopped || gen !== this.generation) {
      try {
        nextClient.close({ force: true });
      } catch {
        // ignore
      }
    }
  }

  private handleSystemWake(sleepDurationMs: number): void {
    if (this.stopped) {
      return;
    }
    this.callbacks.onWakeDetected?.(sleepDurationMs);
    this.clearRecoveryTimers();
    this.wakeSeq += 1;
    this.wakeAttemptIndex = 0;
    this.scheduleNextWakeAttempt(true, this.wakeSeq);
  }

  private scheduleNextWakeAttempt(forceRestart: boolean, seq: number): void {
    if (
      this.stopped ||
      seq !== this.wakeSeq ||
      this.wakeAttemptIndex >= this.wakeRecoveryDelaysMs.length
    ) {
      return;
    }
    const attemptIdx = this.wakeAttemptIndex;
    const delayMs = this.wakeRecoveryDelaysMs[attemptIdx];
    this.wakeAttemptIndex += 1;

    this.callbacks.onRecoveryScheduled?.({
      reason: 'wake',
      delayMs,
      attempt: attemptIdx + 1,
    });

    this.clearWakeTimer();
    const timer = this.timers.setTimeout(() => {
      this.wakeTimer = null;
      if (this.stopped || seq !== this.wakeSeq) {
        return;
      }
      // On follow-up wake probes, skip if the connection already recovered cleanly.
      if (!forceRestart && this.isClientConnected(this.client)) {
        return;
      }
      if (this.everConnected) {
        this.callbacks.onReconnecting?.();
      }
      void this.launchFreshClient().then(() => {
        if (!this.stopped && seq === this.wakeSeq && !this.isClientConnected(this.client)) {
          this.scheduleNextWakeAttempt(false, seq);
        }
      });
    }, delayMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.wakeTimer = timer;
  }

  private scheduleTerminalRecovery(): void {
    if (this.stopped || this.terminalTimer) {
      return;
    }
    const attempt = this.terminalAttempt + 1;
    this.terminalAttempt = attempt;
    const delayMs = Math.min(
      this.terminalRecoveryMaxMs,
      this.terminalRecoveryBaseMs * 2 ** (attempt - 1),
    );

    this.callbacks.onRecoveryScheduled?.({
      reason: 'terminal_error',
      delayMs,
      attempt,
    });

    const timer = this.timers.setTimeout(() => {
      this.terminalTimer = null;
      if (this.stopped) {
        return;
      }
      if (this.everConnected) {
        this.callbacks.onReconnecting?.();
      }
      void this.launchFreshClient();
    }, delayMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    this.terminalTimer = timer;
  }
}
