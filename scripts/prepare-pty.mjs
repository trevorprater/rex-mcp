// node-pty 1.1's macOS prebuilds can lose the executable bit in npm packages.
import { chmodSync, lstatSync } from 'node:fs';

if (process.platform === 'darwin') {
  const helper = new URL(
    `../node_modules/node-pty/prebuilds/darwin-${process.arch}/spawn-helper`,
    import.meta.url,
  );
  const stat = lstatSync(helper, { throwIfNoEntry: false });
  // A build from source supplies its own executable under build/Release.
  if (stat?.isFile() && !(stat.mode & 0o100)) chmodSync(helper, stat.mode | 0o100);
}
