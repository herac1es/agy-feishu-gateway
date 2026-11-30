import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ManagedWebSocketSupervisor,
  SleepWakeMonitor,
  type ManagedWsClientLike,
  type ManagedWsState,
  type SleepWakeTimerHost,
} from '../src/feishu/ws-resilience.js';

class FakeTimerHost implements SleepWakeTimerHost {
  currentMs = 1_000_000;
  private nextId = 1;
  private intervals = new Map<number, { fn: () => void; ms: number }>();
  private timeouts = new Map<number, { fn: () => void; fireAt: number; delayMs: number }>();

  now = (): number => this.currentMs;

  setInterval = (fn: () => void, ms: number): ReturnType<typeof setInterval> => {
    const id = this.nextId++;
    this.intervals.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setInterval>;
  };

  clearInterval = (timer: ReturnType<typeof setInterval>): void => {
    this.intervals.delete(timer as unknown as number);
  };

  setTimeout = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
    const id = this.nextId++;
    this.timeouts.set(id, { fn, fireAt: this.currentMs + ms, delayMs: ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimeout = (timer: ReturnType<typeof setTimeout>): void => {
    this.timeouts.delete(timer as unknown as number);
  };

  tickIntervals(deltaMs: number): void {
    this.currentMs += deltaMs;
    for (const entry of Array.from(this.intervals.values())) {
      entry.fn();
    }
  }

  advanceTime(deltaMs: number): void {
    const target = this.currentMs + deltaMs;
    while (true) {
      let nextKey: number | null = null;
      let nextFireAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of this.timeouts.entries()) {
        if (entry.fireAt <= target && entry.fireAt < nextFireAt) {
          nextFireAt = entry.fireAt;
          nextKey = id;
        }
      }
      if (nextKey === null) {
        break;
      }
      const entry = this.timeouts.get(nextKey)!;
      this.timeouts.delete(nextKey);
      this.currentMs = entry.fireAt;
      entry.fn();
    }
    this.currentMs = target;
  }

  pendingTimeoutCount(): number {
    return this.timeouts.size;
  }

  pendingIntervalCount(): number {
    return this.intervals.size;
  }
}

interface FakeWsClient extends ManagedWsClientLike {
  id: number;
  state: ManagedWsState;
  closedForce: boolean[];
  callbacks: {
    onReady: () => void;
    onError: (err: Error) => void;
    onReconnecting: () => void;
    onReconnected: () => void;
  };
  emitReady(): void;
  emitReconnecting(): void;
  emitReconnected(): void;
  emitError(msg: string): void;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('SleepWakeMonitor', () => {
  it('detects forward wall-clock sleep jumps and ignores normal ticks and NTP backward jumps', () => {
    const timers = new FakeTimerHost();
    const wakes: number[] = [];
    const monitor = new SleepWakeMonitor({
      checkIntervalMs: 5_000,
      wakeThresholdMs: 20_000,
      onWake: (ms) => wakes.push(ms),
      timers,
    });

    monitor.start();
    timers.tickIntervals(5_000);
    timers.tickIntervals(10_000);
    // Backwards NTP adjustment must not trigger wake
    timers.tickIntervals(-30_000);
    assert.deepEqual(wakes, []);

    // Laptop slept for 10 minutes
    timers.tickIntervals(600_000);
    assert.deepEqual(wakes, [600_000]);

    monitor.stop();
    assert.equal(timers.pendingIntervalCount(), 0);
    timers.tickIntervals(600_000);
    assert.deepEqual(wakes, [600_000]);
  });
});

describe('ManagedWebSocketSupervisor', () => {
  it('rebuilds WSClient promptly after OS sleep/wake, runs follow-up probes until connected, and ignores stale client callbacks', async () => {
    const timers = new FakeTimerHost();
    const clients: FakeWsClient[] = [];
    const events: string[] = [];

    const supervisor = new ManagedWebSocketSupervisor({
      eventDispatcher: { fake: true },
      sleepCheckIntervalMs: 5_000,
      sleepWakeThresholdMs: 20_000,
      wakeRecoveryDelaysMs: [3_000, 20_000, 45_000],
      timers,
      createClient: (callbacks) => {
        const id = clients.length + 1;
        const client: FakeWsClient = {
          id,
          state: 'connecting',
          closedForce: [],
          callbacks,
          start: () => {
            events.push(`start:${id}`);
          },
          close: (params) => {
            client.closedForce.push(Boolean(params?.force));
            client.state = 'idle';
            events.push(`close:${id}`);
          },
          getConnectionStatus: () => ({ state: client.state }),
          emitReady() {
            client.state = 'connected';
            callbacks.onReady();
          },
          emitReconnecting() {
            client.state = 'reconnecting';
            callbacks.onReconnecting();
          },
          emitReconnected() {
            client.state = 'connected';
            callbacks.onReconnected();
          },
          emitError(msg: string) {
            client.state = 'failed';
            callbacks.onError(new Error(msg));
          },
        };
        clients.push(client);
        return client;
      },
      callbacks: {
        onReady: () => events.push('cb:ready'),
        onReconnecting: () => events.push('cb:reconnecting'),
        onReconnected: () => events.push('cb:reconnected'),
        onWakeDetected: (ms) => events.push(`cb:wake:${ms}`),
        onError: (err) => events.push(`cb:error:${err.message}`),
      },
    });

    await supervisor.start();
    assert.equal(clients.length, 1);
    clients[0].emitReady();
    assert.deepEqual(events, ['start:1', 'cb:ready']);

    // Simulate laptop sleep for 5 minutes and wake up
    timers.tickIntervals(300_000);
    assert.ok(events.includes('cb:wake:300000'));
    assert.equal(clients.length, 1);

    // 3s settle delay passes -> old client force-closed, fresh client #2 launched
    timers.advanceTime(3_000);
    await flushMicrotasks();
    assert.equal(clients.length, 2);
    assert.deepEqual(clients[0].closedForce, [true]);

    // Late error from discarded client #1 must be ignored
    clients[0].emitError('stale socket');
    assert.equal(events.some((e) => e.includes('stale socket')), false);

    // Suppose Wi-Fi isn't ready yet when client #2 tries (stays in 'reconnecting')
    clients[1].state = 'reconnecting';

    // 20s later, follow-up wake probe launches client #3
    timers.advanceTime(20_000);
    await flushMicrotasks();
    assert.equal(clients.length, 3);
    assert.deepEqual(clients[1].closedForce, [true]);

    // Client #3 connects -> reports onReconnected (not duplicate onReady) and clears remaining wake probes
    clients[2].emitReady();
    assert.equal(events.filter((e) => e === 'cb:ready').length, 1);
    assert.ok(events.includes('cb:reconnected'));
    assert.equal(timers.pendingTimeoutCount(), 0);

    // Advance well past 45s -> no extra client created
    timers.advanceTime(60_000);
    await flushMicrotasks();
    assert.equal(clients.length, 3);

    supervisor.stop();
    assert.deepEqual(clients[2].closedForce, [true]);
    assert.equal(timers.pendingIntervalCount(), 0);
    assert.equal(timers.pendingTimeoutCount(), 0);
  });

  it('recovers automatically with exponential backoff after terminal SDK onError and resets backoff once connected', async () => {
    const timers = new FakeTimerHost();
    const clients: FakeWsClient[] = [];
    const scheduledDelays: number[] = [];
    const errors: string[] = [];

    const supervisor = new ManagedWebSocketSupervisor({
      eventDispatcher: { fake: true },
      terminalRecoveryBaseMs: 30_000,
      terminalRecoveryMaxMs: 90_000,
      timers,
      createClient: (callbacks) => {
        const id = clients.length + 1;
        const client: FakeWsClient = {
          id,
          state: 'connecting',
          closedForce: [],
          callbacks,
          start: () => undefined,
          close: (params) => {
            client.closedForce.push(Boolean(params?.force));
            client.state = 'idle';
          },
          getConnectionStatus: () => ({ state: client.state }),
          emitReady() {
            client.state = 'connected';
            callbacks.onReady();
          },
          emitReconnecting() {
            client.state = 'reconnecting';
            callbacks.onReconnecting();
          },
          emitReconnected() {
            client.state = 'connected';
            callbacks.onReconnected();
          },
          emitError(msg: string) {
            client.state = 'failed';
            callbacks.onError(new Error(msg));
          },
        };
        clients.push(client);
        return client;
      },
      callbacks: {
        onError: (err) => errors.push(err.message),
        onRecoveryScheduled: ({ reason, delayMs }) => {
          if (reason === 'terminal_error') scheduledDelays.push(delayMs);
        },
      },
    });

    await supervisor.start();
    clients[0].emitReady();

    // Terminal failure #1 -> 30s backoff
    clients[0].emitError('reconnect exhausted');
    assert.deepEqual(scheduledDelays, [30_000]);
    timers.advanceTime(30_000);
    await flushMicrotasks();
    assert.equal(clients.length, 2);

    // Terminal failure #2 -> 60s backoff
    clients[1].emitError('still offline');
    assert.deepEqual(scheduledDelays, [30_000, 60_000]);
    timers.advanceTime(60_000);
    await flushMicrotasks();
    assert.equal(clients.length, 3);

    // Terminal failure #3 -> capped at 90s
    clients[2].emitError('still offline 2');
    assert.deepEqual(scheduledDelays, [30_000, 60_000, 90_000]);
    timers.advanceTime(90_000);
    await flushMicrotasks();
    assert.equal(clients.length, 4);

    // Recovers -> resets backoff back to 30s on future failure
    clients[3].emitReady();
    clients[3].emitError('later failure');
    assert.deepEqual(scheduledDelays, [30_000, 60_000, 90_000, 30_000]);
    assert.equal(errors.length, 4);

    supervisor.stop();
    assert.equal(timers.pendingTimeoutCount(), 0);
  });
});
