// Launch the browser-backed development build (`pnpm web`).
//
// On WSL the GPU stack is frequently unavailable: Mesa probes a Vulkan
// (Zink) device that cannot exist and prints libEGL/MESA-LOADER errors while
// silently falling back to software rendering. The application works either
// way, so the only problem is the misleading noise. On WSL we therefore ask
// for software GL up front (unless the caller already chose a setting);
// native Linux/Windows/macOS keep their real driver untouched.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const isWsl = (() => {
  try {
    return /microsoft/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
})();

const env = { ...process.env };
if (isWsl && env.LIBGL_ALWAYS_SOFTWARE === undefined) {
  env.LIBGL_ALWAYS_SOFTWARE = '1';
}

const run = (command) =>
  spawnSync(command, { shell: true, stdio: 'inherit', env }).status ?? 1;

if (run('pnpm build') !== 0) process.exit(1);
process.exit(run('cargo run --manifest-path src-tauri/Cargo.toml -- --web'));
