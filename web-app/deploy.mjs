import { execFileSync } from 'node:child_process';
import path from 'node:path';

const appDir = import.meta.dirname;
execFileSync('node', [path.join(appDir, 'build.mjs')], { cwd: appDir, stdio: 'inherit' });
execFileSync('cloudflare.cmd', ['deploy', '--prebuilt'], { cwd: appDir, stdio: 'inherit', shell: true });
