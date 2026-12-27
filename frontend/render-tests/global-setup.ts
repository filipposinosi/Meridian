import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export default async function globalSetup() {
  const py = process.env.RENDER_PYTHON || 'python3';
  try {
    execFileSync(py, ['-c', 'import numpy, nibabel'], { stdio: 'pipe' });
  } catch {
    throw new Error(
      `render-tests need ${py} with numpy + nibabel to generate synthetic fixtures ` +
      '(set RENDER_PYTHON to another interpreter). Skipping is not silent: install them and retry.',
    );
  }
  execFileSync(py, [path.join(here, 'make_render_fixture.py'), path.join(here, '.fixtures')], { stdio: 'inherit' });
}
