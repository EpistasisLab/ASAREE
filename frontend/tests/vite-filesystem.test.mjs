// @vitest-environment node
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfigFromFile } from 'vite'
import { expect, it, vi } from 'vitest'

it('loads the container config with read-only retained dependencies and writes cache elsewhere', async () => {
  const frontend = fileURLToPath(new URL('../', import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'asaree-vite-permissions-'))
  const modules = join(root, 'node_modules')
  const bundledConfig = join(modules, '.vite-temp')
  const runtimeCache = join(root, 'runtime-cache')
  try {
    await mkdir(bundledConfig, { recursive: true })
    for (const name of await readdir(join(frontend, 'node_modules'))) {
      if (!name.startsWith('.')) await symlink(join(frontend, 'node_modules', name), join(modules, name))
    }
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await writeFile(join(root, 'vite.config.ts'), await readFile(join(frontend, 'vite.config.ts')))
    await chmod(bundledConfig, 0o500)
    await chmod(modules, 0o500)
    vi.stubEnv('ASAREE_VITE_CACHE_DIR', runtimeCache)
    const dockerfile = await readFile(join(frontend, 'Dockerfile'), 'utf8')
    const command = JSON.parse(dockerfile.match(/^CMD (.+)$/m)[1])
    const loaderIndex = command.indexOf('--configLoader')
    const loader = loaderIndex < 0 ? 'bundle' : command[loaderIndex + 1]
    const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' },
      join(root, 'vite.config.ts'), root, 'silent', undefined, loader)
    expect(loaded.config.cacheDir).toBe(runtimeCache)
    await mkdir(loaded.config.cacheDir, { recursive: true })
    await writeFile(join(loaded.config.cacheDir, 'cache-probe'), 'writable')
    expect(await readdir(bundledConfig)).toEqual([])
    expect(await readdir(runtimeCache)).toEqual(['cache-probe'])
  } finally {
    vi.unstubAllEnvs()
    await chmod(modules, 0o700).catch(() => {})
    await chmod(bundledConfig, 0o700).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})
