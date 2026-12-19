import { createTransformFromDefinition } from '../crs/worker.js';
import type { CrsTransform } from '../crs/worker.js';
import { toWire } from '../errors/index.js';
import { encodeNode } from './index.js';
import type { FromWorker, ToWorker } from './protocol.js';

/**
 * The Worker realm's message handler, without the platform wiring.
 *
 * A browser Worker receives through `self.onmessage` and a
 * `node:worker_threads` one through `parentPort.on('message')`. Hardcoding
 * either would make the other untestable, and testing against a real Worker
 * is the only way structured clone and transferable handoff get checked at
 * all. So the platform-specific wiring — receiving a message and posting a
 * reply — lives in a bootstrap (`tests/worker-entry-node.ts` for
 * `node:worker_threads`) and this file holds everything that does not.
 */
export function createWorkerHandler(
  post: (message: FromWorker, transfer: readonly ArrayBuffer[]) => void,
): (message: ToWorker) => Promise<void> {
  // The transform from the latest `init`, which every chunk after it projects
  // through. A Worker is sent `init` again when the pool moves it to a file
  // on another coordinate system (`WorkerSet` in pool.ts), and never while
  // it is busy; a chunk already being encoded took its transform as an
  // argument when it started, so a later `init` cannot reach it.
  //
  // Building it here is also what proves the definition is usable in this
  // realm before any tile depends on it: `createTransformFromDefinition`
  // refuses a `+nadgrids` table or a `proj4.defs` alias, neither of which a
  // Worker can resolve. Cleared before each attempt and assigned only when
  // that succeeds, so a failed init leaves this `undefined` and the guard
  // below refuses every later encode — rather than running it on the system
  // the Worker was being moved away from. The invariant is held by this
  // variable rather than by a second throw deeper in the pipeline.
  let transform: CrsTransform | undefined;

  return async (message) => {
    if (message.kind === 'init') {
      transform = undefined;
      try {
        transform = createTransformFromDefinition(
          message.definition,
          message.geoidHeight,
          message.metresPerVerticalUnit,
        );
        post({ kind: 'ready', id: message.id }, []);
      } catch (thrown) {
        post({ kind: 'failed', id: message.id, error: toWire(thrown) }, []);
      }
      return;
    }

    if (transform === undefined) {
      post(
        {
          kind: 'failed',
          id: message.id,
          error: toWire(new Error('this Worker was asked to encode before it was initialised')),
        },
        [],
      );
      return;
    }

    try {
      const pnts = await encodeNode({
        compressed: new Uint8Array(message.compressed),
        header: message.header,
        pointCount: message.pointCount,
        transform,
      });
      post({ kind: 'done', id: message.id, pnts }, [pnts]);
    } catch (thrown) {
      post({ kind: 'failed', id: message.id, error: toWire(thrown) }, []);
    }
  };
}
