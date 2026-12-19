import type { Budget, Lease, RejectionReason } from '../budget/index.js';
import { DecodeJobNotAdmittedError, fromWire } from '../errors/index.js';
import type { DecodeHeader } from './index.js';
import type { FromWorker, WorkerPort } from './protocol.js';

// Re-exported, not redeclared: `WorkerPort` is the two-realm message
// protocol's own type (protocol.ts), and callers of this module construct
// one to pass as `WorkerPoolOptions.spawn`'s result.
export type { WorkerPort } from './protocol.js';

export interface EncodeRequest {
  /**
   * The compressed chunk bytes. `WorkerPool.encode` transfers this buffer to
   * a Worker (OVERVIEW §3 Decision 3) rather than cloning it, which detaches
   * it (`byteLength` 0) as soon as a port actually posts it — not
   * necessarily within the `encode()` call itself, since a request admitted
   * while every port is busy is only posted later, once one frees up. A
   * `deferred` verdict never reaches a port, so the same request is safe to
   * resubmit unchanged; an `admitted` one is not — resubmitting the same
   * `EncodeRequest` after its first submission was admitted risks handing a
   * second `post()` a buffer already detached by the first.
   */
  readonly compressed: ArrayBuffer;
  readonly header: DecodeHeader;
  readonly pointCount: number;
}

/**
 * `verdict` and `RejectionReason` are the budget's own, not a second
 * vocabulary for the same three outcomes — this verdict *is*
 * `Budget.acquireDecodeJob`'s verdict with a promise attached on the
 * `admitted` branch.
 */
export type EncodeVerdict =
  | { readonly verdict: 'admitted'; readonly pnts: Promise<ArrayBuffer> }
  | { readonly verdict: 'deferred' }
  | { readonly verdict: 'rejected'; readonly reason: RejectionReason };

/**
 * `createWorkerPool`'s constructor options. `definition`, `geoidHeight` and
 * `metresPerVerticalUnit` are fixed for the pool's whole lifetime: together
 * they are what `init` tells a Worker before it encodes this pool's chunks.
 *
 * The Workers come either from `spawn`, in a set of the pool's own, or from
 * `workers`, a set other pools draw on too (`createWorkerSet`).
 */
export type WorkerPoolOptions = {
  readonly definition: string;
  readonly geoidHeight?: number;
  readonly metresPerVerticalUnit?: number;
  readonly budget: Budget;
  /**
   * The most Workers this pool wants running. A shared set runs as many as
   * the largest `size` among the pools drawing on it.
   */
  readonly size?: number;
} & ({ readonly spawn: () => WorkerPort } | { readonly workers: WorkerSet });

/** Admits decode work against a `Budget` and posts it to a small pool of `WorkerPort`s, settling each task's promise exactly once regardless of which terminal path gets there (OVERVIEW §3 Decision 5). */
export interface WorkerPool {
  /**
   * Admits `request` against the budget and, once a port is free and ready,
   * posts it for decoding.
   *
   * `signal`, aborted before or after this call, cancels the task: its
   * lease is released immediately either way (OVERVIEW §3 Decision 5). A
   * task not yet posted is simply forgotten. A task already posted keeps its
   * port occupied until the Worker's real reply arrives — there is no
   * `cancel` message (see `protocol.ts`) — so only the lease, not the port,
   * is freed right away.
   *
   * `request.compressed` is transferred, not cloned, the moment a port
   * actually posts it (see `EncodeRequest.compressed`) — which for an
   * `admitted` verdict may happen synchronously within this call, or later,
   * once a busy port frees up.
   */
  encode(request: EncodeRequest, signal?: AbortSignal): EncodeVerdict;
  /**
   * Like `encode`, but waits out a `deferred` verdict instead of returning
   * it, retrying once a decode-job lease is released, until either admitted
   * or permanently `rejected`.
   *
   * `Budget.acquireRangeRequest`'s `deferred` has somewhere to go:
   * `ScheduledRangeResource.fetchArrayBuffer` returns `undefined`, and
   * Cesium's own contract re-asks the tile next frame
   * (`Cesium3DTile.js:1300-1330`). A decode job's caller,
   * `Cesium3DTile.makeContent`'s codec branch, has no equivalent channel — it
   * awaits `codec.createContent(...)` as a `Promise<Cesium3DTileContent>`,
   * and a rejection there sends the tile straight to
   * `Cesium3DTileContentState.FAILED`. FAILED is terminal: a tile only ever
   * re-enters `Cesium3DTilesetCache` (and so only ever becomes eligible for
   * `unloadTile`, the one path back to UNLOADED) from `process()`, gated on
   * `this._content.ready` — a FAILED tile has no `_content` and never reaches
   * that gate. So there is no retry left for a caller to make; this method
   * is the retry.
   *
   * Resubmitting the same `request` on each attempt is sound by
   * `EncodeRequest.compressed`'s own contract: "a `deferred` verdict never
   * reaches a port, so the same request is safe to resubmit unchanged."
   *
   * `signal`, aborted while still waiting for a lease, rejects immediately
   * without ever touching the budget — the same "never posted, never even
   * waiting" treatment `encode` gives an abort that lands before its own
   * task is queued.
   */
  encodeWhenAdmitted(request: EncodeRequest, signal?: AbortSignal): Promise<ArrayBuffer>;
  /**
   * Starts one port now if the set has none, so its start-up — a Worker
   * thread, the bundle's evaluation, `init` — overlaps whatever the caller
   * does before the first `encode` instead of delaying that task.
   *
   * `port`, when given, is that port: one the caller started even earlier.
   * The set takes it only while it has none of its own, and otherwise
   * terminates it, since nothing else holds it.
   *
   * It admits nothing and waits on nothing. A port that cannot be made, or
   * that never starts, is dropped like any other, and the first `encode`
   * spawns again.
   */
  warm(port?: WorkerPort): void;
  /**
   * Fails every outstanding task, releases every lease, and rejects further
   * admission. Each task is settled exactly once regardless of whether
   * `destroy()` or its own reply gets there first. Also settles every
   * `encodeWhenAdmitted` call still waiting for a lease — left unsettled, one
   * would outlive the pool and its tile would never reach `tilesLoaded`.
   *
   * The ports are terminated when this was the last pool drawing on the set.
   * Otherwise they stay with the others, and a port still busy with one of
   * this pool's chunks drops the reply and takes their next task.
   */
  destroy(): void;
}

/**
 * Workers that several pools draw on: what every provider on a page that
 * uses the bundled Worker shares (OVERVIEW §7, Worker pool size).
 *
 * Each pool keeps its own budget and queue (Decision 5). The set holds the
 * ports and the coordinate system each was last sent in `init`, and hands a
 * free port the next task, taking the pools' queues in turn. A port moves to
 * another coordinate system by being sent `init` again while it is idle,
 * and gets its task once it answers `ready`.
 *
 * Every method other than `hasWorkers` and `spawn` is `createWorkerPool`'s.
 */
export interface WorkerSet {
  /** Makes one port. `fromUrl` starts its early Worker with this. */
  readonly spawn: () => WorkerPort;
  /** True while a port is running or starting: `fromUrl` then starts no early Worker. */
  hasWorkers(): boolean;
  attach(client: Client): void;
  /** Ends every port once no pool is left, so the next one starts afresh. */
  detach(client: Client): void;
  dispatch(): void;
  warm(client: Client, port: WorkerPort | undefined): void;
  /** Fails `client`'s tasks still on a port; the port stays busy until it replies. */
  abandonPosted(client: Client, error: Error): void;
  /** Ids for `init` and `encode` alike, unique on every port of the set. */
  nextId(): number;
}

// OVERVIEW §7: worker pool size 4. `Budget`'s own `decodeJobs` limit (§7:
// pool size × 2) bounds how much work `encode` can *admit*; `size` here
// bounds how much of that admitted work `dispatch` can have posted to a
// port at once. This constant is only the default port count.
export const DEFAULT_POOL_SIZE = 4;

/**
 * One admitted `encode` call, from the moment its lease is granted to the
 * moment its promise settles.
 *
 * `abandoned` is set by `finish`, the one place a task's lease is released —
 * so it is true from that point on regardless of which terminal path got
 * there (success, a `failed` reply, abort, a port error, or `destroy()`). A
 * stale reply for a posted-then-aborted task, or a signal that fires after
 * the task already settled some other way, both read this flag to discard
 * themselves instead of settling or releasing a second time.
 *
 * `detachAbortListener` undoes `encode`'s own `signal.addEventListener` —
 * `{ once: true }` alone only stops a *second* invocation, it does not
 * remove a listener that never fired, so a task that settles some other way
 * while its signal never aborts would otherwise sit on that signal forever.
 * `finish` calls it alongside the lease release, so it is torn down on
 * every terminal path, not only the abort one. `undefined` for a task built
 * without a `signal`.
 */
interface Task {
  readonly id: number;
  readonly request: EncodeRequest;
  readonly lease: Lease;
  readonly settle: (result: ArrayBuffer) => void;
  readonly fail: (error: Error) => void;
  /** The pool that admitted it, whose lease it holds. */
  readonly client: Client;
  abandoned: boolean;
  detachAbortListener: (() => void) | undefined;
}

/**
 * What `init` carries. Two pools' chunks can follow each other on a port
 * without a second `init` only when all three match, which `key` compares
 * at once.
 */
interface Bundle {
  readonly key: string;
  readonly definition: string;
  readonly geoidHeight: number | undefined;
  readonly metresPerVerticalUnit: number | undefined;
}

/** One pool, as its `WorkerSet` sees it. */
interface Client {
  readonly bundle: Bundle;
  readonly size: number;
  /**
   * Tasks holding a lease, waiting for a free ready port. Never holds a
   * `deferred` or `rejected` request — those are returned to the caller and
   * forgotten here (see the "defers when the budget defers, posts nothing,
   * and remembers nothing" test).
   */
  readonly waiting: Task[];
  /** Releases `task`'s lease and lets the pool's own waiters in. */
  finish(task: Task): void;
}

/**
 * One spawned port and what it is doing right now.
 *
 * `bundle` and `initId` are those of the last `init` it was sent. `ready`
 * is false from each `init` until its answer; `started` stays true once the
 * first one was answered. `busy` is also set while a port is being moved to
 * another coordinate system, to the task it is being moved for.
 */
interface Slot {
  readonly port: WorkerPort;
  bundle: Bundle;
  initId: number;
  ready: boolean;
  started: boolean;
  busy: Task | undefined;
}

/**
 * One `encodeWhenAdmitted` call still waiting for a decode-job lease.
 *
 * Distinct from `Task`: a `Waiter` has never touched the budget, so there is
 * no lease to release and no port to occupy — only `request`, and enough to
 * settle its promise or detach its own abort listener once it either gets a
 * turn or is cancelled first.
 */
interface Waiter {
  readonly request: EncodeRequest;
  readonly resolve: (pnts: ArrayBuffer) => void;
  readonly reject: (error: Error) => void;
  readonly signal: AbortSignal | undefined;
  detachAbortListener: (() => void) | undefined;
}

/**
 * Normalizes any thrown or `AbortSignal.reason` value into an `Error`.
 * Neither is guaranteed to already be one — a thrown value can be anything,
 * and `reason` is typed `any` because a caller may pass any value to
 * `controller.abort(reason)`.
 */
function toError(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(String(thrown));
}

/** Fails `task` with `error` and finishes it. Shared by every path that fails a task outright: abort, a port error, a failed `init`, and `destroy()`. */
function abandon(task: Task, error: Error): void {
  task.fail(error);
  task.client.finish(task);
}

/**
 * Builds a set of lazily spawned `WorkerPort`s for pools to draw on — see
 * `WorkerSet`. A pool built with `spawn` gets a set of its own.
 */
export function createWorkerSet(spawn: () => WorkerPort): WorkerSet {
  const slots: Slot[] = [];
  // The pools drawing on this set, in the order they came. `turn` is the
  // index of the one whose task goes next when a port frees up.
  const clients: Client[] = [];
  let turn = 0;
  let nextId = 0;

  /** As many ports as the largest pool asks for. */
  function capacity(): number {
    return clients.reduce((most, client) => Math.max(most, client.size), 0);
  }

  function waitingCount(): number {
    return clients.reduce((sum, client) => sum + client.waiting.length, 0);
  }

  /** The next pool in turn with a task waiting, without taking its turn. */
  function nextClient(): Client | undefined {
    for (let step = 0; step < clients.length; step++) {
      const client = clients[(turn + step) % clients.length];
      if (client !== undefined && client.waiting.length > 0) return client;
    }
    return undefined;
  }

  function failWaiting(doomed: readonly Task[], error: Error): void {
    for (const task of doomed) {
      abandon(task, error);
    }
  }

  /**
   * `spawn` cannot make a Worker, the port it just made cannot even accept
   * the `init` message, or the Worker errored before it ever answered `init`
   * — either way this attempt never produced a usable slot. Unlike
   * `handleMessage`'s `failed`-init branch, which fails only the tasks on
   * that slot's coordinate system, none of these is decided by a definition,
   * so none says anything certain about any *other* slot: a sibling spawned
   * earlier can be perfectly healthy and busy on its own task right now,
   * and one still starting answers for itself by becoming ready or failing
   * the same way. So the waiting backlog — every pool's — is only failed
   * when this was the set's last hope of ever draining it —
   * `slots.length === 0` — and otherwise left alone, for a healthy sibling
   * (or a later `encode()`) to serve.
   */
  function failIfHopeless(error: Error): void {
    if (slots.length > 0) return;
    const doomed = clients.flatMap((client) => client.waiting.splice(0, client.waiting.length));
    failWaiting(doomed, error);
  }

  /**
   * Sends `slot` the `init` for `bundle`. A port that throws on it never
   * reached the Worker, the same outcome as a `failed` init reply, just
   * discovered synchronously instead of over a message: the slot is dropped
   * and the error returned for the caller to settle what was counting on it.
   */
  function sendInit(slot: Slot, bundle: Bundle): Error | undefined {
    slot.bundle = bundle;
    slot.initId = nextId++;
    slot.ready = false;
    try {
      slot.port.post(
        {
          kind: 'init',
          id: slot.initId,
          definition: bundle.definition,
          ...(bundle.geoidHeight !== undefined && { geoidHeight: bundle.geoidHeight }),
          ...(bundle.metresPerVerticalUnit !== undefined && {
            metresPerVerticalUnit: bundle.metresPerVerticalUnit,
          }),
        },
        [],
      );
      return undefined;
    } catch (thrown) {
      removeSlot(slot);
      return toError(thrown);
    }
  }

  /** Starts a port on `bundle`: `given` if there is one, else a new one from `spawn`. */
  function spawnSlot(bundle: Bundle, given?: WorkerPort): void {
    let port: WorkerPort;
    if (given !== undefined) {
      port = given;
    } else {
      try {
        port = spawn();
      } catch (thrown) {
        failIfHopeless(toError(thrown));
        return;
      }
    }
    const slot: Slot = { port, bundle, initId: -1, ready: false, started: false, busy: undefined };
    slots.push(slot);
    port.onMessage((message) => handleMessage(slot, message));
    port.onError((error) => handlePortError(slot, error));
    const error = sendInit(slot, bundle);
    if (error !== undefined) failIfHopeless(error);
  }

  /**
   * Drops a dead port from the set and terminates it. `dispatch` treats a
   * shrunken `slots` as room to spawn a replacement. Terminating here (not
   * only once the last pool is gone) matters because a `failed` init or an
   * `onError` leaves the underlying Worker thread itself alive — it merely
   * reported a problem — so leaving `slots` as the only reference to it
   * would leak that thread and its laz-perf WASM instance.
   */
  function removeSlot(slot: Slot): void {
    const index = slots.indexOf(slot);
    if (index !== -1) slots.splice(index, 1);
    slot.port.terminate();
  }

  function postEncode(slot: Slot, task: Task): void {
    slot.busy = task;
    try {
      slot.port.post(
        {
          kind: 'encode',
          id: task.id,
          compressed: task.request.compressed,
          header: task.request.header,
          pointCount: task.request.pointCount,
        },
        [task.request.compressed],
      );
    } catch (thrown) {
      // The port accepted `init` but not this `encode` — a non-cloneable
      // payload (a detached buffer, an unusable header) or a port that
      // broke between the two. Either way this task never reached the
      // Worker, so it is failed the same way a crashed port's task is
      // (`handlePortError`): the slot is dropped, not left busy forever,
      // and only this one task is doomed — a sibling waiting task may
      // still succeed on a different port.
      slot.busy = undefined;
      removeSlot(slot);
      // `post` itself can run caller code that settles `task` first — a
      // `WorkerPort` is a public option, so a third-party one could abort
      // `task`'s own signal from inside `post` before throwing. `finish`
      // already ran in that case, so abandoning it again would release its
      // lease a second time. `handlePortError` and `destroy()` guard the
      // same way for the same reason.
      if (!task.abandoned) {
        abandon(task, toError(thrown));
      }
    }
  }

  /**
   * Assigns as many waiting tasks as there are free, ready ports right now,
   * one pool's task at a time in turn, so a pool with a long queue does not
   * keep the others waiting.
   *
   * A task goes to a free port already on its pool's coordinate system when
   * there is one. Otherwise any free port is sent `init` for it first and
   * holds the task until it answers — far cheaper than starting another
   * Worker, which is why that comes before spawning.
   */
  function dispatch(): void {
    for (;;) {
      const client = nextClient();
      if (client === undefined) return;
      const free = slots.filter((candidate) => candidate.ready && candidate.busy === undefined);
      const slot = free.find((candidate) => candidate.bundle.key === client.bundle.key) ?? free[0];
      if (slot === undefined) {
        // No free, ready port exists right now. Growing the set is not the
        // only other way one can become available: a busy slot frees itself
        // and calls dispatch() again, and so does a not-yet-ready slot, via
        // handleMessage's `ready` branch. `unassigned` counts every slot not
        // currently busy, ready or not — each one is capacity already paid
        // for (a laz-perf WASM instance mid-startup) and arriving on its
        // own, so spawning is only worth it when there is more waiting work
        // than that already covers.
        const unassigned = slots.filter((candidate) => candidate.busy === undefined).length;
        if (slots.length < capacity() && waitingCount() > unassigned) spawnSlot(client.bundle);
        return;
      }
      const task = client.waiting.shift();
      if (task === undefined) return; // unreachable: nextClient just checked this
      turn = (clients.indexOf(client) + 1) % clients.length;
      if (slot.bundle.key === client.bundle.key) {
        postEncode(slot, task);
        continue;
      }
      slot.busy = task;
      const error = sendInit(slot, client.bundle);
      if (error !== undefined) {
        slot.busy = undefined;
        if (!task.abandoned) abandon(task, error);
      }
    }
  }

  function handlePortError(slot: Slot, error: Error): void {
    removeSlot(slot);
    const task = slot.busy;
    slot.busy = undefined;
    // A crash between tasks (nothing assigned) or after this task was
    // already abandoned needs no settling — either way, there is nothing
    // left to fail.
    if (task !== undefined && !task.abandoned) {
      abandon(task, error);
    }
    if (!slot.started) {
      // The Worker never started — a browser that refuses its script (a
      // `worker-src` CSP that forbids `blob:`) fires exactly this. Nothing
      // was posted to it, but the waiting tasks were counting on it.
      // Spawning a replacement would ask the browser the same question, and
      // when every Worker is refused that is a loop, so this is
      // `failIfHopeless`'s case: a sibling still starting may yet serve the
      // waiting tasks, and once none is left they fail with this error
      // instead of holding their leases forever.
      failIfHopeless(error);
    }
  }

  function handleMessage(slot: Slot, message: FromWorker): void {
    if (message.kind === 'ready') {
      // A reply for a different init than this slot's latest — one sent to
      // another slot, or an earlier one of its own — must not mark this
      // slot ready, the same way `done`/`failed` below only resolve the
      // task whose id matches what this slot was actually given.
      if (message.id !== slot.initId) return;
      slot.ready = true;
      slot.started = true;
      const task = slot.busy;
      if (task !== undefined) {
        // The task this port was moved to another coordinate system for.
        // Cancelled meanwhile, it frees the port instead.
        if (task.abandoned) {
          slot.busy = undefined;
        } else {
          postEncode(slot, task);
        }
      }
      dispatch();
      return;
    }

    if (message.kind === 'failed' && message.id === slot.initId) {
      // The Worker never became usable on this coordinate system. `init`
      // fails only when `createTransformFromDefinition` throws, a pure
      // function of what `init` carries, so it fails the exact same way on
      // a replacement — respawning immediately would ask the same question
      // and expect a different answer, the same reasoning OVERVIEW §3
      // Decision 4 already applies to a 4xx (a request that is wrong stays
      // wrong). Every task still waiting on this system fails now, with
      // this reply's own error, rather than holding its lease forever on a
      // retry that cannot succeed either. Nothing here spawns for them: a
      // later `encode()` may still try again on a fresh port, so attempts
      // stay bounded by demand rather than by replies.
      //
      // This also fails tasks a sibling port might have been about to take,
      // which sounds harsh until you look at what can raise it: a sibling
      // sent the same `init` will fail identically when it answers. There
      // is no healthy sibling for this system. Pools on another system are
      // untouched.
      //
      // Their queues are emptied before anything is failed: failing a task
      // dispatches again, and must not find these still waiting.
      removeSlot(slot);
      const error = fromWire(message.error);
      const doomed = clients
        .filter((client) => client.bundle.key === slot.bundle.key)
        .flatMap((client) => client.waiting.splice(0, client.waiting.length));
      const task = slot.busy;
      slot.busy = undefined;
      if (task !== undefined && !task.abandoned) abandon(task, error);
      failWaiting(doomed, error);
      return;
    }

    const task = slot.busy;
    // A `done`/`failed` for a slot with nothing assigned, or for an id that
    // does not match what is assigned, is not this set's to resolve.
    if (task === undefined || task.id !== message.id) return;

    slot.busy = undefined;
    if (task.abandoned) {
      // This task already finished — aborted while posted, or failed by
      // its pool's `destroy()` while still posted; either way `slot.busy`
      // was deliberately left pointing at it until this real reply arrived.
      // Its lease was already released and its promise already settled.
      // This reply only means the Worker finally finished the work nobody
      // wants anymore — the slot is what was still occupied, and it is free
      // now.
      dispatch();
      return;
    }

    if (message.kind === 'done') {
      task.settle(message.pnts);
    } else {
      task.fail(fromWire(message.error));
    }
    task.client.finish(task);
  }

  return {
    spawn,
    hasWorkers: () => slots.length > 0,

    attach(client: Client): void {
      clients.push(client);
    },

    detach(client: Client): void {
      const index = clients.indexOf(client);
      if (index === -1) return;
      clients.splice(index, 1);
      if (index < turn) turn--;
      turn = clients.length === 0 ? 0 : turn % clients.length;
      if (clients.length > 0) return;
      // Posted tasks' ports are terminated regardless: the last pool has
      // already failed whatever it still had on them.
      for (const slot of slots.splice(0, slots.length)) {
        slot.port.terminate();
      }
    },

    dispatch,

    warm(client: Client, port: WorkerPort | undefined): void {
      if (slots.length > 0) {
        port?.terminate();
        return;
      }
      spawnSlot(client.bundle, port);
    },

    abandonPosted(client: Client, error: Error): void {
      for (const slot of slots) {
        const task = slot.busy;
        if (task !== undefined && task.client === client && !task.abandoned) {
          abandon(task, error);
        }
      }
    },

    nextId: () => nextId++,
  };
}

/**
 * Builds a pool that admits decode work against `options.budget` and posts it
 * to the ports of its `WorkerSet`.
 *
 * The budget is the queue: OVERVIEW §3 Decision 5's three-way admission
 * (admitted/deferred/rejected) is this pool's only queueing for `encode`.
 * `encode` holds only the tasks a `Budget.acquireDecodeJob` lease has already
 * been granted for, and holds them only until a port is free — it never
 * queues a `deferred` request, because a `deferred` verdict means the
 * caller's own next call is the retry. `encodeWhenAdmitted` is the one
 * caller that makes that next call itself, via its own `deferredWaiters`
 * queue (see its own doc on `WorkerPool`).
 */
export function createWorkerPool(options: WorkerPoolOptions): WorkerPool {
  const { definition, geoidHeight, metresPerVerticalUnit, budget } = options;
  const workers = 'workers' in options ? options.workers : createWorkerSet(options.spawn);

  // Requests waiting on `encodeWhenAdmitted` for a decode-job lease, in the
  // order they arrived. Drained one at a time in `finish`, the one place a
  // lease is released — precisely one unit of capacity just freed, so only
  // the head is worth retrying; anything behind it is still exactly as
  // unadmitted as it was.
  const deferredWaiters: Waiter[] = [];
  let destroyed = false;

  const client: Client = {
    bundle: {
      key: JSON.stringify([definition, geoidHeight ?? null, metresPerVerticalUnit ?? null]),
      definition,
      geoidHeight,
      metresPerVerticalUnit,
    },
    size: options.size ?? DEFAULT_POOL_SIZE,
    waiting: [],
    finish,
  };
  workers.attach(client);
  const waiting = client.waiting;

  /**
   * The one place a task's lease is released — every terminal path routes
   * here. Also where `abandoned` becomes true, so a late reply or a
   * late-firing abort signal can tell this task is already settled.
   */
  function finish(task: Task): void {
    task.abandoned = true;
    task.detachAbortListener?.();
    task.lease.release();
    admitWaiters();
    workers.dispatch();
  }

  /**
   * Retries the head of `deferredWaiters` now that a decode-job lease was
   * just released. Stops the moment a retry itself comes back `deferred` —
   * exactly one lease was freed by this call, so a second `deferred` means
   * someone else already took it (or nothing changed), and every waiter
   * behind the head is untouched either way.
   *
   * The head is removed from the queue with `shift()` BEFORE `admitRequest`
   * runs, not after — `admitRequest` can re-enter this very function
   * synchronously (`dispatch()` -> `port.post()` throws, or a third-party
   * port aborts its own task from inside `post()`, either way ->
   * `abandon` -> `finish` -> `admitWaiters`), and at that point the released
   * lease is real room this same waiter would otherwise still be sitting at
   * index 0 to claim a second time — one lease, two admissions, the exact
   * thing `EncodeRequest.compressed`'s own contract rules out for an already-
   * admitted request. Doing the removal after `admitRequest` returns is worse
   * than double-admitting the head: the positional `shift()` then discards
   * whatever waiter the re-entrant call left at index 0, which is not the one
   * this call started with — a different, unrelated waiter, evicted from the
   * queue without ever being settled, invisible even to `destroy()` once it
   * is off the array. Removing first and only putting it back on the one
   * outcome that never re-enters (`deferred`) is what keeps each waiter's
   * removal and its own single settlement paired.
   */
  function admitWaiters(): void {
    while (deferredWaiters.length > 0) {
      const waiter = deferredWaiters.shift();
      if (waiter === undefined) return; // unreachable: the loop guard just checked this
      const verdict = admitRequest(waiter.request, waiter.signal);
      if (verdict.verdict === 'deferred') {
        // Still no room. `admitRequest` cannot have re-entered this function
        // on this branch — it returns before ever touching `dispatch()` or a
        // port — so putting the same waiter back at the front is exactly
        // undoing the `shift()` above, not a race with anything else that
        // may have run meanwhile.
        deferredWaiters.unshift(waiter);
        return;
      }
      waiter.detachAbortListener?.();
      if (verdict.verdict === 'admitted') {
        verdict.pnts.then(waiter.resolve, waiter.reject);
      } else {
        waiter.reject(new DecodeJobNotAdmittedError(verdict.reason));
      }
    }
  }


  /**
   * Cancels a task the caller no longer wants. If it is still waiting, it is
   * dropped and never posted. If it was already posted, its slot is left
   * untouched — the Worker's slot, not the budget's capacity, is what is
   * still occupied (OVERVIEW §3 Decision 5) — so only the lease comes back
   * now; the slot frees itself when the stale reply lands (`handleMessage`'s
   * `abandoned` check).
   */
  function abortTask(task: Task, reason: unknown): void {
    if (task.abandoned) return; // already settled some other way
    const waitIndex = waiting.indexOf(task);
    if (waitIndex !== -1) waiting.splice(waitIndex, 1);
    abandon(task, toError(reason));
  }



  /**
   * `encode`'s actual body, named so `admitWaiters` can call it again for a
   * queued request — `WorkerPool.encode`'s own public signature is just this
   * function assigned below.
   */
  function admitRequest(request: EncodeRequest, signal?: AbortSignal): EncodeVerdict {
    if (destroyed) {
      return { verdict: 'rejected', reason: 'destroyed' };
    }

    const admission = budget.acquireDecodeJob();
    if (admission.verdict !== 'admitted') {
      return admission;
    }

    const id = workers.nextId();
    // `resolve`/`reject` are only captured here — the executor does no
    // work of its own. `dispatch()` can spawn a Worker and start a WASM
    // instance (`spawnSlot`), which is real work with no business running
    // inside a `new Promise` executor, and Cesium calls `encode()` on the
    // render path.
    let settle!: (result: ArrayBuffer) => void;
    let fail!: (error: Error) => void;
    const pnts = new Promise<ArrayBuffer>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const task: Task = {
      id,
      request,
      lease: admission.lease,
      settle,
      fail,
      client,
      abandoned: false,
      detachAbortListener: undefined,
    };

    if (signal?.aborted) {
      // Aborted before this call ever queued it: never posted, never even
      // waiting.
      abandon(task, toError(signal.reason));
      return { verdict: 'admitted', pnts };
    }
    if (signal !== undefined) {
      const onAbort = (): void => abortTask(task, signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      task.detachAbortListener = () => signal.removeEventListener('abort', onAbort);
    }

    waiting.push(task);
    workers.dispatch();
    return { verdict: 'admitted', pnts };
  }

  /**
   * `WorkerPool.encodeWhenAdmitted`'s actual body — see that interface's own
   * doc for why it waits instead of returning a `deferred` verdict.
   */
  function encodeWhenAdmitted(request: EncodeRequest, signal?: AbortSignal): Promise<ArrayBuffer> {
    const verdict = admitRequest(request, signal);
    if (verdict.verdict === 'admitted') {
      return verdict.pnts;
    }
    if (verdict.verdict === 'rejected') {
      return Promise.reject(new DecodeJobNotAdmittedError(verdict.reason));
    }

    return new Promise<ArrayBuffer>((resolve, reject) => {
      if (signal?.aborted) {
        // Aborted before this call ever queued it: never touched the budget,
        // never even waiting — the same treatment `admitRequest` gives this
        // case for a task that already has a lease.
        reject(toError(signal.reason));
        return;
      }

      const waiter: Waiter = { request, resolve, reject, signal, detachAbortListener: undefined };
      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = deferredWaiters.indexOf(waiter);
          if (index !== -1) deferredWaiters.splice(index, 1);
          reject(toError(signal.reason));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.detachAbortListener = () => signal.removeEventListener('abort', onAbort);
      }
      deferredWaiters.push(waiter);
    });
  }


  return {
    encode: admitRequest,
    encodeWhenAdmitted,

    warm(port?: WorkerPort): void {
      if (destroyed) {
        port?.terminate();
        return;
      }
      workers.warm(client, port);
    },

    destroy(): void {
      // Flips the one flag `admitRequest` checks, so no further work is
      // admitted from here on. `dispatch()` needs no flag of its own: the
      // very next step below empties `waiting`, and nothing can refill it
      // once `destroyed` is true, so `dispatch()` never finds this pool's
      // work again.
      destroyed = true;

      // `encodeWhenAdmitted` callers still waiting for a lease never touched
      // the budget either — settling them is exactly as simple, and just as
      // necessary: left pending, one would outlive this pool entirely. Drained
      // BEFORE `waiting` below on purpose: abandoning an admitted task's own
      // lease calls `finish()`, which calls `admitWaiters()` — if any
      // `deferredWaiters` were still queued at that point, that cascade would
      // drain them itself (through `admitRequest`, now returning `destroyed`)
      // before this loop ever ran, settling them with `DecodeJobNotAdmittedError`
      // instead of this plain one — correct either way, but which one a given
      // waiter gets would then depend on how many unrelated tasks happened to
      // be in `waiting` at the same moment. Draining this queue first removes
      // that dependency entirely: by the time any cascade could reach
      // `admitWaiters()`, there is nothing left in it to drain.
      const stillDeferred = deferredWaiters.splice(0, deferredWaiters.length);
      for (const waiter of stillDeferred) {
        waiter.detachAbortListener?.();
        waiter.reject(new Error('WorkerPool destroyed'));
      }

      // Waiting tasks were never posted, so failing them is the whole story.
      const stillWaiting = waiting.splice(0, waiting.length);
      for (const task of stillWaiting) {
        abandon(task, new Error('WorkerPool destroyed'));
      }

      // A task already abandoned by an earlier abort was already failed and
      // its lease already released, so only a still-live one needs settling
      // here. Its port is either terminated just below, with the set, or
      // left to finish the chunk for a pool still using the set.
      workers.abandonPosted(client, new Error('WorkerPool destroyed'));
      workers.detach(client);
    },
  };
}
