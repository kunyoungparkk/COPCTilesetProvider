import { describe, expect, it } from 'vitest';
import { createBudget } from '../src/budget/index.js';
import { toWire } from '../src/errors/index.js';
import { createWorkerPool, createWorkerSet } from '../src/worker/pool.js';
import type { WorkerPool, WorkerSet } from '../src/worker/pool.js';
import type { ToWorker } from '../src/worker/protocol.js';
import { settleWith } from './settled.js';
import {
  DEFINITION,
  HEADER,
  encodeMessages,
  fakeSpawner,
  readyAll,
  request,
} from './worker-pool-fixtures.js';
import type { FakePort } from './worker-pool-fixtures.js';

/**
 * Several pools drawing on one `WorkerSet`: what every provider on a page
 * that uses the bundled Worker does. Each pool keeps its own budget and its
 * own queue; the Workers, and the coordinate system each one was last sent,
 * belong to the set.
 */

// A second coordinate system. The pool never parses a definition, so any
// string that differs from `DEFINITION` is a different one.
const OTHER = '+proj=utm +zone=10 +datum=WGS84 +units=m +no_defs';

function poolOn(workers: WorkerSet, definition: string, size: number): WorkerPool {
  return createWorkerPool({ workers, definition, budget: createBudget({ decodeJobs: size * 2 }), size });
}

/** A request whose point count says which test pool sent it. */
function requestFrom(pointCount: number) {
  return { compressed: new ArrayBuffer(4), header: HEADER, pointCount };
}

function inits(port: FakePort): Extract<ToWorker, { kind: 'init' }>[] {
  return port.posted.filter((message): message is Extract<ToWorker, { kind: 'init' }> => message.kind === 'init');
}

function only(ports: readonly FakePort[]): FakePort {
  expect(ports).toHaveLength(1);
  const port = ports[0];
  if (port === undefined) throw new Error('unreachable: length checked above');
  return port;
}

/** Replies `done` to the newest encode a port was sent. */
function finishLatest(port: FakePort): void {
  const task = encodeMessages(port).at(-1);
  if (task === undefined) throw new Error('expected an encode message to answer');
  port.reply({ kind: 'done', id: task.id, pnts: new ArrayBuffer(8) });
}

/** Replies `ready` to the newest init a port was sent. */
function readyLatest(port: FakePort): void {
  const init = inits(port).at(-1);
  if (init === undefined) throw new Error('expected an init message to answer');
  port.reply({ kind: 'ready', id: init.id });
}

describe('pools sharing one WorkerSet', () => {
  it('run no more Workers between them than one of them asks for', () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 2);
    const two = poolOn(workers, DEFINITION, 2);

    for (let task = 0; task < 4; task++) {
      one.encode(request());
      two.encode(request());
    }
    readyAll(ports);

    // Two pools of two, each with more work than Workers: separate pools
    // would be running four.
    expect(ports).toHaveLength(2);
  });

  it('size the set by the largest pool drawing on it', () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const small = poolOn(workers, DEFINITION, 1);
    const large = poolOn(workers, DEFINITION, 3);

    for (let task = 0; task < 6; task++) {
      small.encode(request());
      large.encode(request());
    }

    expect(ports).toHaveLength(3);
  });

  it('take turns, so one pool with a long queue does not hold the Worker', () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, DEFINITION, 1);

    one.encode(requestFrom(1));
    one.encode(requestFrom(1));
    two.encode(requestFrom(2));
    two.encode(requestFrom(2));
    const port = only(ports);
    readyLatest(port);
    for (let task = 0; task < 3; task++) finishLatest(port);

    expect(encodeMessages(port).map((message) => message.pointCount)).toEqual([1, 2, 1, 2]);
  });

  it('send a free Worker init for another coordinate system, and its task only once it is ready', () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, OTHER, 1);
    one.encode(request());
    const port = only(ports);
    readyLatest(port);
    finishLatest(port);

    two.encode(request());

    expect(port.posted.map((message) => message.kind)).toEqual(['init', 'encode', 'init']);
    expect(inits(port).at(-1)?.definition).toBe(OTHER);
    readyLatest(port);
    expect(port.posted.map((message) => message.kind)).toEqual(['init', 'encode', 'init', 'encode']);
    expect(ports).toHaveLength(1);
  });

  // Same definition, different heights: still a different transform, so
  // each of the two numbers on its own has to move the Worker.
  it.each([{ geoidHeight: -23.333 }, { metresPerVerticalUnit: 0.3048006096012192 }])(
    'send that later init for a pool whose heights differ: %o',
    (heights) => {
      const { spawn, ports } = fakeSpawner();
      const workers = createWorkerSet(spawn);
      const one = poolOn(workers, DEFINITION, 1);
      const two = createWorkerPool({
        workers,
        definition: DEFINITION,
        ...heights,
        budget: createBudget({ decodeJobs: 2 }),
        size: 1,
      });
      one.encode(request());
      const port = only(ports);
      readyLatest(port);
      finishLatest(port);

      two.encode(request());

      expect(inits(port)).toHaveLength(2);
      expect(inits(port).at(-1)).toMatchObject({ definition: DEFINITION, ...heights });
    },
  );

  it('hand a task to a free Worker already on its coordinate system before re-initialising another', () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 2);
    const two = poolOn(workers, OTHER, 2);
    one.encode(request());
    two.encode(request());
    readyAll(ports);
    // Whichever Worker took the second pool's task was moved to its system.
    for (const port of ports) {
      if (inits(port).at(-1)?.definition === OTHER) readyLatest(port);
    }
    for (const port of ports) finishLatest(port);
    const onOther = ports.filter((port) => inits(port).at(-1)?.definition === OTHER);
    expect(onOther).toHaveLength(1);
    const before = ports.map((port) => port.posted.length);

    two.encode(request());

    const after = ports.map((port) => port.posted.length);
    const sentTo = ports.filter((_, index) => after[index] !== before[index]);
    expect(sentTo).toEqual(onOther);
    expect(sentTo[0]?.posted.at(-1)?.kind).toBe('encode');
  });

  it('leave the Workers to the other pools when one is destroyed', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, DEFINITION, 1);
    const first = one.encodeWhenAdmitted(request());
    const port = only(ports);
    readyLatest(port);
    const second = two.encodeWhenAdmitted(request());

    one.destroy();

    expect(await settleWith(first)).toMatchObject({ state: 'rejected' });
    expect(port.terminated).toBe(false);
    // The Worker is still busy with the destroyed pool's chunk; its reply is
    // dropped and the Worker goes on to the other pool's.
    finishLatest(port);
    expect(encodeMessages(port)).toHaveLength(2);
    finishLatest(port);
    expect(await settleWith(second)).toMatchObject({ state: 'fulfilled' });
  });

  it('fail only the destroyed pool\'s chunks among those the Workers are encoding', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 2);
    const two = poolOn(workers, DEFINITION, 2);
    const mine = one.encodeWhenAdmitted(request());
    const theirs = two.encodeWhenAdmitted(request());
    readyAll(ports);
    expect(ports.map((port) => encodeMessages(port).length)).toEqual([1, 1]);

    one.destroy();

    expect(await settleWith(mine)).toMatchObject({ state: 'rejected' });
    expect(await settleWith(theirs)).toEqual({ state: 'pending' });
    for (const port of ports) finishLatest(port);
    expect(await settleWith(theirs)).toMatchObject({ state: 'fulfilled' });
  });

  it('end every Worker when the last pool is destroyed, and start afresh for the next', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, DEFINITION, 1);
    const posted = one.encodeWhenAdmitted(request());
    readyAll(ports);

    one.destroy();
    expect(await settleWith(posted)).toMatchObject({ state: 'rejected' });
    expect(ports.map((port) => port.terminated)).toEqual([false]);
    two.destroy();
    expect(ports.map((port) => port.terminated)).toEqual([true]);

    poolOn(workers, DEFINITION, 1).encode(request());
    expect(ports).toHaveLength(2);
    expect(ports[1]?.posted.map((message) => message.kind)).toEqual(['init']);
  });

  it('fail only the tasks on the coordinate system whose init failed', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, OTHER, 1);
    one.encode(request());
    const port = only(ports);
    readyLatest(port);
    finishLatest(port);
    const moved = two.encodeWhenAdmitted(request());
    const queued = two.encodeWhenAdmitted(request());
    const unrelated = one.encodeWhenAdmitted(request());
    const init = inits(port).at(-1);
    if (init?.definition !== OTHER) throw new Error('expected the Worker to be moved to the second system');

    port.reply({ kind: 'failed', id: init.id, error: toWire(new Error('no such projection here')) });

    expect(await settleWith(moved)).toMatchObject({ state: 'rejected' });
    expect(await settleWith(queued)).toMatchObject({ state: 'rejected' });
    expect(await settleWith(unrelated)).toEqual({ state: 'pending' });
    expect(port.terminated).toBe(true);
    // The first pool's task is served by a fresh Worker on its own system.
    expect(ports).toHaveLength(2);
    expect(inits(ports[1] as FakePort).map((message) => message.definition)).toEqual([DEFINITION]);
  });

  it('start no Worker for the coordinate system whose init failed', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, OTHER, 1);
    one.encode(request());
    const port = only(ports);
    readyLatest(port);
    finishLatest(port);
    const moved = two.encodeWhenAdmitted(request());
    const queued = two.encodeWhenAdmitted(request());
    const init = inits(port).at(-1);
    if (init?.definition !== OTHER) throw new Error('expected the Worker to be moved to the second system');

    port.reply({ kind: 'failed', id: init.id, error: toWire(new Error('no such projection here')) });

    expect(await settleWith(moved)).toMatchObject({ state: 'rejected' });
    expect(await settleWith(queued)).toMatchObject({ state: 'rejected' });
    // It would fail the same way: a later encode may try again, a reply may not.
    expect(ports).toHaveLength(1);
  });

  it('fail every pool waiting on a Worker that never started once none is left', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, OTHER, 1);
    const first = one.encodeWhenAdmitted(request());
    const second = two.encodeWhenAdmitted(request());

    only(ports).raiseError(new Error('the Worker failed to start'));

    expect(await settleWith(first)).toMatchObject({ state: 'rejected' });
    expect(await settleWith(second)).toMatchObject({ state: 'rejected' });
  });

  it('free a Worker whose task was cancelled while it changed coordinate system', async () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const one = poolOn(workers, DEFINITION, 1);
    const two = poolOn(workers, OTHER, 1);
    one.encode(request());
    const port = only(ports);
    readyLatest(port);
    finishLatest(port);
    const controller = new AbortController();
    const cancelled = two.encodeWhenAdmitted(request(), controller.signal);

    controller.abort(new Error('tile no longer wanted'));
    readyLatest(port);

    expect(await settleWith(cancelled)).toMatchObject({ state: 'rejected' });
    expect(encodeMessages(port)).toHaveLength(1);
    two.encode(request());
    expect(encodeMessages(port)).toHaveLength(2);
  });

  it('adopt a Worker handed to warm() while the set has none, and end one handed over after', () => {
    const { spawn, ports } = fakeSpawner();
    const workers = createWorkerSet(spawn);
    const handed = fakeSpawner();

    expect(workers.hasWorkers()).toBe(false);
    poolOn(workers, DEFINITION, 1).warm(handed.spawn());
    expect(workers.hasWorkers()).toBe(true);
    poolOn(workers, OTHER, 1).warm(handed.spawn());

    expect(ports).toHaveLength(0);
    expect(handed.ports.map((port) => port.posted.map((message) => message.kind))).toEqual([['init'], []]);
    expect(handed.ports.map((port) => port.terminated)).toEqual([false, true]);
  });
});
