#!/usr/bin/env node
// Reproducible release builder for Orca Agent Web Bridge (AWB).
// The repository root is a directly installable Orca plugin; this script also builds a
// clean, standalone release package at dist/orca-agent-web-bridge/ without tests or dev files.
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcRoot = join(repoRoot, 'src')
const outDir = join(repoRoot, 'dist', 'orca-agent-web-bridge')

const EXCLUDED_SRC_PATTERNS = [
  /\.test\.tsx?$/i,
  /\.check\.ts$/i,
  /^panel\.tsx$/i // legacy test-only component panel; live UI is workbench.html/ts
]

async function copyFilteredSrc(srcDir, destDir) {
  await mkdir(destDir, { recursive: true })
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      await copyFilteredSrc(srcPath, destPath)
    } else {
      if (EXCLUDED_SRC_PATTERNS.some((re) => re.test(entry.name))) continue
      await cp(srcPath, destPath)
    }
  }
}

async function listAllFiles(dir, base = dir) {
  const results = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await listAllFiles(full, base)))
    } else {
      const st = await stat(full)
      results.push({ path: relative(base, full).replace(/\\/g, '/'), bytes: st.size })
    }
  }
  return results.sort((a, b) => a.path.localeCompare(b.path))
}

async function auditReleaseDir(dir) {
  const files = await listAllFiles(dir)
  const findings = []
  for (const f of files) {
    if (!/\.(ts|tsx|mjs|js|json|html|css|md)$/i.test(f.path)) continue
    const text = await readFile(join(dir, f.path), 'utf8')
    if (/(?:[A-Z]:\\Users\\[^\\\s"']+|\/Users\/[^/\s"']+\/)/i.test(text)) {
      findings.push(`Hardcoded home path in ${f.path}`)
    }
    if (/sk-(?:proj|ant)-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) {
      findings.push(`Potential secret in ${f.path}`)
    }
  }
  return { files, findings }
}

async function requireFiles(dir, paths) {
  const missing = []
  for (const p of paths) {
    try {
      await stat(join(dir, p))
    } catch {
      missing.push(p)
    }
  }
  if (missing.length > 0) {
    throw new Error(`Missing required release files: ${missing.join(', ')}`)
  }
}

async function main() {
  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  // 1. Core plugin manifest & tsconfig
  await cp(join(repoRoot, 'orca-plugin.json'), join(outDir, 'orca-plugin.json'))
  await cp(join(repoRoot, 'tsconfig.json'), join(outDir, 'tsconfig.json'))

  // 2. Filtered production source files (no *.test.ts, no *.check.ts, no legacy panel.tsx)
  await copyFilteredSrc(srcRoot, join(outDir, 'src'))

  // 3. Single-source-of-truth Skill
  await mkdir(join(outDir, 'skills', 'agent-web-bridge'), { recursive: true })
  await cp(
    join(repoRoot, 'skills', 'agent-web-bridge', 'SKILL.md'),
    join(outDir, 'skills', 'agent-web-bridge', 'SKILL.md')
  )

  // 4. Product icon, brand assets & clean product screenshots
  await cp(join(repoRoot, 'assets', 'icon'), join(outDir, 'assets', 'icon'), { recursive: true })
  await cp(join(repoRoot, 'assets', 'brand'), join(outDir, 'assets', 'brand'), { recursive: true })
  await cp(join(repoRoot, 'assets', 'screenshots'), join(outDir, 'assets', 'screenshots'), { recursive: true })

  // 5. Bilingual docs, license, changelog, security & gitignore
  for (const file of ['README.md', 'README.en.md', 'CHANGELOG.md', 'LICENSE', 'SECURITY.md', 'AWB-chatgpt-instructions.md', '.gitignore']) {
    await cp(join(repoRoot, file), join(outDir, file))
  }
  await cp(join(repoRoot, 'docs'), join(outDir, 'docs'), { recursive: true })

  // Sanity check: required distribution files exist
  await requireFiles(outDir, [
    'orca-plugin.json',
    'LICENSE',
    'SECURITY.md',
    'README.md',
    'README.en.md',
    'CHANGELOG.md',
    'skills/agent-web-bridge/SKILL.md',
    'AWB-chatgpt-instructions.md',
    'assets/icon/agent-web-bridge.svg',
    'assets/icon/agent-web-bridge-dark.svg',
    'assets/brand/social-preview.png',
    'assets/brand/social-preview.en.png'
  ])

  // 6. Audit release package
  const { files, findings } = await auditReleaseDir(outDir)
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0)
  await writeFile(
    join(repoRoot, 'dist', 'release-manifest.json'),
    JSON.stringify({ builtAt: new Date().toISOString(), fileCount: files.length, totalBytes, findings, files }, null, 2),
    'utf8'
  )

  console.log(`Built release package: ${outDir}`)
  console.log(`Files: ${files.length}, Total size: ${(totalBytes / 1024).toFixed(1)} KiB`)
  if (findings.length > 0) {
    console.error('AUDIT FINDINGS:', findings)
    process.exit(1)
  }
  console.log('Release audit: 0 findings (clean!)')
}

await main()
