import { GcaExtensions } from '../extensions';
import { createSimulatedDirectory } from '../service/directory';

/** The simulator supplied as an adopter module: a live plugin fulfils on its checks. */
export function extensionsWithDirectory(): GcaExtensions {
  const extensions = new GcaExtensions();
  extensions.set(
    'directory',
    'directory provider',
    createSimulatedDirectory({
      eligibilityCode: 'SIM0001',
      status: 'ACTIVE',
    }),
  );
  return extensions;
}
