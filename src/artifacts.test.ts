// Unit tests for P01 artifact management: normalization, security guards, dedupe, persistence, suppress/rediscover & download safety.
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.ts'
import {
  buildChatGptCandidates,
  isAllowedChatGptAssetUrl,
  normalizeChatGptSessionUrl
} from './lib/artifacts/adapters/chatgpt.ts'
import {
  allocateUniqueSavePath,
  fetchDirectWithValidation,
  isCookieGatedAssetUrl,
  isImageDataUrl,
  isUnexpectedContentType,
  parseAndValidateImageDataUrl,
  resolveBaseDownloadRoot,
  sanitizeFileName,
  validateCustomDownloadDir
} from './lib/artifacts/downloader.ts'
import {
  clearDownloadTaskState,
  enqueueDownloadJob,
  getDownloadQueueSnapshot,
  resetDownloadQueueForTest,
  withSessionPageLock
} from './lib/artifacts/download-queue.ts'
import { isHighRiskLocalFile, openLocalDirectory, openLocalFile, revealLocalFileInFolder, SAFE_OPEN_EXTENSIONS } from './lib/artifacts/local-fs.ts'
import { chatGptArtifactAdapter } from './lib/artifacts/adapters/chatgpt.ts'
import {
  deleteArtifactRecordsFromStore,
  listArtifactGroups,
  mergeDiscoveredArtifacts,
  resetArtifactStoreQueueForTest,
  updateArtifactRecord
} from './lib/artifacts/store.ts'
import { redactSignedUrl, sanitizeUserErrorMessage, stripVolatileUrlParams } from './lib/artifacts/types.ts'
import type { ArtifactDeleteResult, ArtifactListResult } from './protocol.ts'

function createMemoryOrca(backing: Record<string, unknown> = {}): OrcaWorkerApi {
  return {
    log: () => undefined,
    storage: {
      async get(key: string) {
        return (key in backing ? backing[key] : null) as never
      },
      async set(key: string, value: unknown) {
        backing[key] = JSON.parse(JSON.stringify(value))
      },
      async delete(key: string) {
        delete backing[key]
      },
      async keys() {
        return Object.keys(backing)
      }
    }
  } as unknown as OrcaWorkerApi
}

test('ChatGPT URL normalization, asset host allowlist and signed URL redaction', () => {
  const std = normalizeChatGptSessionUrl('https://chatgpt.com/c/6b224abe-2e00-83e9-baa7-76866bec60b7/?ref=abc#top')
  assert.equal(std?.sessionUrl, 'https://chatgpt.com/c/6b224abe-2e00-83e9-baa7-76866bec60b7')
  assert.equal(std?.conversationId, '6b224abe-2e00-83e9-baa7-76866bec60b7')

  const proj = normalizeChatGptSessionUrl('https://chatgpt.com/g/g-p-123-orca/c/6b223846-7588-83e9-b6fb-c54e056a781c?foo=1')
  assert.equal(proj?.sessionUrl, 'https://chatgpt.com/g/g-p-123-orca/c/6b223846-7588-83e9-b6fb-c54e056a781c')
  assert.equal(normalizeChatGptSessionUrl('https://chatgpt.com/'), null)
  assert.equal(normalizeChatGptSessionUrl('https://chat.deepseek.com/a/chat/s/12345678'), null)

  assert.equal(isAllowedChatGptAssetUrl('https://files.oaiusercontent.com/file-abc?se=2026&sig=secret').ok, true)
  assert.equal(isAllowedChatGptAssetUrl('https://chatgpt.com/backend-api/estuary/content?id=file_1').ok, true)
  assert.equal(isAllowedChatGptAssetUrl('http://files.oaiusercontent.com/file-abc').ok, false)
  assert.equal(isAllowedChatGptAssetUrl('https://127.0.0.1/secret').ok, false)
  assert.equal(isAllowedChatGptAssetUrl('https://evil.example.com/payload.png').ok, false)

  assert.equal(
    redactSignedUrl('https://files.oaiusercontent.com/file-abc?se=2026&sig=TOPSECRET'),
    'https://files.oaiusercontent.com/file-abc?<redacted>'
  )
  assert.equal(
    stripVolatileUrlParams('https://files.oaiusercontent.com/file-abc?id=f1&se=2026&sig=AAA'),
    stripVolatileUrlParams('https://files.oaiusercontent.com/file-abc?id=f1&se=2027&sig=BBB')
  )
})

test('image quality honesty: marks low-res images as preview_only instead of original', () => {
  const candidates = buildChatGptCandidates([
    {
      kind: 'image',
      name: '已生成图像 1',
      src: 'blob:https://chatgpt.com/aaa',
      isBlob: true,
      width: 1254,
      height: 1254,
      alt: '已生成图像 1',
      turnKey: 'turn-1',
      elementRole: 'image',
      occurrenceIndex: 0
    },
    {
      kind: 'image',
      name: '小缩略图',
      src: 'https://files.oaiusercontent.com/thumb.png?sig=1',
      isBlob: false,
      width: 256,
      height: 256,
      alt: '小缩略图',
      turnKey: 'turn-2',
      elementRole: 'image',
      occurrenceIndex: 0
    }
  ])
  assert.equal(candidates[0]?.imageQuality, 'original')
  assert.equal(candidates[1]?.imageQuality, 'preview_only')
  assert.ok(candidates[1]?.imageQualityNote?.includes('预览图'))
})

test('dedupe across repeated scans, session grouping, delete without removing local file, auto-scan suppression & manual rediscovery', async () => {
  resetArtifactStoreQueueForTest()
  const storageBacking: Record<string, unknown> = {}
  const orca = createMemoryOrca(storageBacking)

  const sessionA = 'https://chatgpt.com/c/session-aaa'
  const sessionB = 'https://chatgpt.com/c/session-bbb'

  const candA = buildChatGptCandidates([
    {
      kind: 'image',
      name: '已生成图像 1',
      src: 'blob:https://chatgpt.com/uuid-1',
      isBlob: true,
      width: 1024,
      height: 1024,
      alt: '已生成图像 1',
      turnKey: 'turn-a1',
      elementRole: 'image',
      occurrenceIndex: 0
    },
    {
      kind: 'file',
      name: 'p01_sample.csv',
      href: null,
      turnKey: 'turn-a1',
      elementRole: 'button',
      label: 'p01_sample.csv',
      occurrenceIndex: 0,
      hasDownloadButton: true
    }
  ])
  const candB = buildChatGptCandidates([
    {
      kind: 'image',
      name: '图表输出',
      src: 'https://files.oaiusercontent.com/chart.png?id=c1&sig=old',
      isBlob: false,
      width: 1024,
      height: 768,
      alt: '图表输出',
      turnKey: 'turn-b1',
      elementRole: 'image',
      occurrenceIndex: 0
    }
  ])

  const first = await mergeDiscoveredArtifacts(orca, {
    platform: 'chatgpt',
    sessionUrl: sessionA,
    sessionTitle: '会话 A',
    conversationId: 'session-aaa',
    mode: 'auto',
    candidates: candA
  })
  assert.equal(first.added, 2)
  assert.equal(first.totalInSession, 2)

  // Repeat scan with a different blob UUID must deduplicate via stable turnKey+alt+occurrenceIndex
  const candAReloaded = buildChatGptCandidates([
    {
      kind: 'image',
      name: '已生成图像 1',
      src: 'blob:https://chatgpt.com/uuid-2-after-reload',
      isBlob: true,
      width: 1024,
      height: 1024,
      alt: '已生成图像 1',
      turnKey: 'turn-a1',
      elementRole: 'image',
      occurrenceIndex: 0
    },
    {
      kind: 'file',
      name: 'p01_sample.csv',
      href: null,
      turnKey: 'turn-a1',
      elementRole: 'button',
      label: 'p01_sample.csv',
      occurrenceIndex: 0,
      hasDownloadButton: true
    }
  ])
  const second = await mergeDiscoveredArtifacts(orca, {
    platform: 'chatgpt',
    sessionUrl: sessionA,
    sessionTitle: '会话 A',
    conversationId: 'session-aaa',
    mode: 'auto',
    candidates: candAReloaded
  })
  assert.equal(second.added, 0)
  assert.equal(second.updated, 2)
  assert.equal(second.totalInSession, 2)

  await mergeDiscoveredArtifacts(orca, {
    platform: 'chatgpt',
    sessionUrl: sessionB,
    sessionTitle: '会话 B',
    conversationId: 'session-bbb',
    mode: 'auto',
    candidates: candB
  })

  const allGroups = await listArtifactGroups(orca)
  assert.equal(allGroups.length, 2)

  // Simulate a downloaded local file on disk and delete the record: local file MUST remain untouched
  const tempDir = await mkdtemp(join(tmpdir(), 'p01-art-test-'))
  try {
    const localFile = join(tempDir, 'p01_sample.csv')
    await writeFile(localFile, 'id,name\n1,ok\n', 'utf8')
    const csvRecord = first.artifacts.find((a) => a.name === 'p01_sample.csv')!
    await updateArtifactRecord(orca, csvRecord.id, (prev) => ({ ...prev, lastSavedPath: localFile, lastDownloadedAt: Date.now() }))

    const del = await deleteArtifactRecordsFromStore(orca, [csvRecord.id])
    assert.equal(del.deletedCount, 1)
    assert.equal((await stat(localFile)).isFile(), true)

    // Auto-scan MUST NOT restore the deleted record
    const autoAfterDel = await mergeDiscoveredArtifacts(orca, {
      platform: 'chatgpt',
      sessionUrl: sessionA,
      sessionTitle: '会话 A',
      conversationId: 'session-aaa',
      mode: 'auto',
      candidates: candAReloaded
    })
    assert.equal(autoAfterDel.added, 0)
    assert.equal(autoAfterDel.restored, 0)
    assert.equal(autoAfterDel.skippedSuppressed, 1)
    assert.equal(autoAfterDel.totalInSession, 1)

    // Manual rediscovery MUST restore the deleted record
    const manualAfterDel = await mergeDiscoveredArtifacts(orca, {
      platform: 'chatgpt',
      sessionUrl: sessionA,
      sessionTitle: '会话 A',
      conversationId: 'session-aaa',
      mode: 'manual',
      candidates: candAReloaded
    })
    assert.equal(manualAfterDel.restored, 1)
    assert.equal(manualAfterDel.totalInSession, 2)
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('worker persistence across restart via bridge.artifact.list and bridge.artifact.delete', async () => {
  const backing: Record<string, JsonValue> = {}
  const orcaSeed = createMemoryOrca(backing)
  const cand = buildChatGptCandidates([
    {
      kind: 'file',
      name: 'report.csv',
      href: 'https://files.oaiusercontent.com/report.csv?id=r1&sig=abc',
      turnKey: 'turn-1',
      elementRole: 'link',
      label: 'report.csv',
      occurrenceIndex: 0
    }
  ])
  await mergeDiscoveredArtifacts(orcaSeed, {
    platform: 'chatgpt',
    sessionUrl: 'https://chatgpt.com/c/restart-test',
    sessionTitle: '重启恢复测试',
    conversationId: 'restart-test',
    mode: 'manual',
    candidates: cand
  })

  // Mount a brand-new worker instance with the persisted storage backing (simulates plugin restart)
  const host = mockHost({ storage: backing })
  const worker = await mountWorker(main, { host })
  try {
    const listed = (await worker.request('bridge.artifact.list', { scope: 'all' })) as ArtifactListResult
    assert.equal(listed.ok, true)
    assert.equal(listed.totalArtifacts, 1)
    assert.equal(listed.groups[0]?.sessionTitle, '重启恢复测试')

    const id = listed.groups[0]!.artifacts[0]!.id
    const deleted = (await worker.request('bridge.artifact.delete', { artifactIds: [id] })) as ArtifactDeleteResult
    assert.equal(deleted.ok, true)
    assert.equal(deleted.deletedCount, 1)

    const listedAfter = (await worker.request('bridge.artifact.list', { scope: 'all' })) as ArtifactListResult
    assert.equal(listedAfter.totalArtifacts, 0)
  } finally {
    await worker.deactivate()
  }
})

test('download path safety, duplicate filename numbering and content-type validation', async () => {
  assert.equal(sanitizeFileName('../../evil/CON.txt'), 'artifact')
  assert.equal(sanitizeFileName('image', 'image/png'), 'image.png')
  assert.equal(validateCustomDownloadDir('relative/path').ok, false)
  assert.equal(isUnexpectedContentType('image', 'text/html; charset=utf-8', 'pic.png'), true)
  assert.equal(isUnexpectedContentType('image', 'image/png', 'pic.png'), false)
  assert.equal(isUnexpectedContentType('file', 'text/html', 'data.csv'), true)
  assert.equal(isUnexpectedContentType('file', 'text/csv', 'data.csv'), false)

  const defaultNoWs = resolveBaseDownloadRoot(null, null)
  assert.ok(defaultNoWs.toLowerCase().includes('agent-web-bridge-artifacts'))

  const tempDir = await mkdtemp(join(tmpdir(), 'p01-dl-alloc-'))
  try {
    const first = await allocateUniqueSavePath(tempDir, 'conv-123', 'sample.csv')
    assert.equal(first.ok, true)
    if (first.ok) {
      await writeFile(first.filePath, 'a,b\n1,2\n', 'utf8')
      const second = await allocateUniqueSavePath(tempDir, 'conv-123', 'sample.csv')
      assert.equal(second.ok, true)
      if (second.ok) {
        assert.ok(second.filePath.endsWith('sample (1).csv'))
      }
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('expired signed URL detection (403) and disallowed redirect blocking', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch
    const expired = await fetchDirectWithValidation(
      'https://files.oaiusercontent.com/expired.png?sig=OLD',
      chatGptArtifactAdapter,
      'image',
      'expired.png'
    )
    assert.equal(expired.ok, false)
    assert.equal(expired.expired, true)
    assert.equal(expired.errorCode, 'url_expired')

    globalThis.fetch = (async () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example.com/steal.png' } })) as typeof fetch
    const blockedRedirect = await fetchDirectWithValidation(
      'https://files.oaiusercontent.com/redirect.png?sig=OK',
      chatGptArtifactAdapter,
      'image',
      'redirect.png'
    )
    assert.equal(blockedRedirect.ok, false)
    assert.equal(blockedRedirect.errorCode, 'url_not_allowed')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('multi-image in single session, multi-session URL grouping and expired URL refresh status transition', async () => {
  resetArtifactStoreQueueForTest()
  const backing: Record<string, JsonValue> = {}
  const orca = createMemoryOrca(backing)

  const multiImages = buildChatGptCandidates([
    {
      kind: 'image',
      name: '已生成图像 1',
      src: 'blob:https://chatgpt.com/img-1',
      isBlob: true,
      width: 1024,
      height: 1024,
      alt: '已生成图像 1',
      turnKey: 'turn-multi',
      elementRole: 'image',
      occurrenceIndex: 0
    },
    {
      kind: 'image',
      name: '已生成图像 2',
      src: 'blob:https://chatgpt.com/img-2',
      isBlob: true,
      width: 1024,
      height: 1024,
      alt: '已生成图像 2',
      turnKey: 'turn-multi',
      elementRole: 'image',
      occurrenceIndex: 1
    }
  ])
  const otherSession = buildChatGptCandidates([
    {
      kind: 'file',
      name: 'summary.json',
      href: 'https://files.oaiusercontent.com/summary.json?id=s1&sig=old',
      turnKey: 'turn-other',
      elementRole: 'link',
      label: 'summary.json',
      occurrenceIndex: 0
    }
  ])

  const r1 = await mergeDiscoveredArtifacts(orca, {
    platform: 'chatgpt',
    sessionUrl: 'https://chatgpt.com/c/multi-img-sess',
    sessionTitle: '多图会话',
    conversationId: 'multi-img-sess',
    mode: 'manual',
    candidates: multiImages
  })
  assert.equal(r1.added, 2)
  assert.equal(r1.totalInSession, 2)

  const r2 = await mergeDiscoveredArtifacts(orca, {
    platform: 'chatgpt',
    sessionUrl: 'https://chatgpt.com/c/other-sess',
    sessionTitle: '另一会话',
    conversationId: 'other-sess',
    mode: 'manual',
    candidates: otherSession
  })
  assert.equal(r2.added, 1)

  const groups = await listArtifactGroups(orca)
  assert.equal(groups.length, 2)
  const multiGrp = groups.find((g) => g.conversationId === 'multi-img-sess')!
  assert.equal(multiGrp.imageCount, 2)

  // Simulate expiring signed URL then refreshing with a new signature
  const fileRec = r2.artifacts[0]!
  const expired = await updateArtifactRecord(orca, fileRec.id, (prev) => ({ ...prev, urlStatus: 'expired' }))
  assert.equal(expired?.urlStatus, 'expired')
  const refreshed = await updateArtifactRecord(orca, fileRec.id, (prev) => ({
    ...prev,
    downloadUrl: 'https://files.oaiusercontent.com/summary.json?id=s1&sig=new',
    urlStatus: 'direct',
    urlObservedAt: Date.now()
  }))
  assert.equal(refreshed?.urlStatus, 'direct')
})

test('P07.2A download queue enforces direct concurrency, per-session page serialization, dedup and failure isolation', async () => {
  resetDownloadQueueForTest()
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  // 1. Direct lane: up to 3 concurrent downloads, duplicate artifactId shares same promise
  let activeDirect = 0
  let maxDirect = 0
  const makeDirectJob = (id: string, fail = false) =>
    enqueueDownloadJob({
      artifactId: id,
      name: `${id}.png`,
      sessionUrl: 'https://chatgpt.com/c/s1',
      lane: 'direct',
      execute: async () => {
        activeDirect++
        maxDirect = Math.max(maxDirect, activeDirect)
        await sleep(35)
        activeDirect--
        if (fail) return { artifactId: id, name: `${id}.png`, ok: false, errorCode: 'http_500', message: 'boom' }
        return { artifactId: id, name: `${id}.png`, ok: true, savedPath: `C:\\tmp\\${id}.png`, message: '下载成功' }
      }
    })

  const d1 = makeDirectJob('d1')
  const d1Dup = makeDirectJob('d1')
  assert.equal(d1.accepted, true)
  assert.equal(d1Dup.accepted, false)
  assert.equal(d1Dup.alreadyActive, true)
  assert.equal(d1.promise, d1Dup.promise)

  const d2 = makeDirectJob('d2', true) // fails without affecting d1/d3/d4
  const d3 = makeDirectJob('d3')
  const d4 = makeDirectJob('d4')

  const [r1, r2, r3, r4] = await Promise.all([d1.promise, d2.promise, d3.promise, d4.promise])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, false)
  assert.equal(r3.ok, true)
  assert.equal(r4.ok, true)
  assert.ok(maxDirect >= 2 && maxDirect <= 3, `expected direct concurrency 2..3, got ${maxDirect}`)

  // 2. Page lane: serializes same sessionUrl, parallelizes distinct sessionUrls
  const sameSessionOrder: string[] = []
  let sameSessionActive = 0
  let maxSameSessionActive = 0
  let crossSessionActive = 0
  let maxCrossSessionActive = 0

  const p1 = enqueueDownloadJob({
    artifactId: 'p1',
    name: 'a.csv',
    sessionUrl: 'https://chatgpt.com/c/same',
    lane: 'page',
    execute: async () => {
      sameSessionActive++
      crossSessionActive++
      maxSameSessionActive = Math.max(maxSameSessionActive, sameSessionActive)
      maxCrossSessionActive = Math.max(maxCrossSessionActive, crossSessionActive)
      sameSessionOrder.push('p1:start')
      await sleep(40)
      sameSessionOrder.push('p1:end')
      sameSessionActive--
      crossSessionActive--
      return { artifactId: 'p1', name: 'a.csv', ok: true, message: '下载成功' }
    }
  })
  const p2 = enqueueDownloadJob({
    artifactId: 'p2',
    name: 'b.csv',
    sessionUrl: 'https://chatgpt.com/c/same',
    lane: 'page',
    execute: async () => {
      sameSessionActive++
      maxSameSessionActive = Math.max(maxSameSessionActive, sameSessionActive)
      sameSessionOrder.push('p2:start')
      await sleep(20)
      sameSessionOrder.push('p2:end')
      sameSessionActive--
      return { artifactId: 'p2', name: 'b.csv', ok: true, message: '下载成功' }
    }
  })
  const pOther = enqueueDownloadJob({
    artifactId: 'pOther',
    name: 'c.csv',
    sessionUrl: 'https://chatgpt.com/c/other',
    lane: 'page',
    execute: async () => {
      crossSessionActive++
      maxCrossSessionActive = Math.max(maxCrossSessionActive, crossSessionActive)
      await sleep(40)
      crossSessionActive--
      return { artifactId: 'pOther', name: 'c.csv', ok: true, message: '下载成功' }
    }
  })

  await Promise.all([p1.promise, p2.promise, pOther.promise])
  assert.equal(maxSameSessionActive, 1)
  assert.deepEqual(sameSessionOrder, ['p1:start', 'p1:end', 'p2:start', 'p2:end'])
  assert.equal(maxCrossSessionActive, 2)
  assert.equal(getDownloadQueueSnapshot().activeCount, 0)
})

test('P07.2A cookie-gated URL classification, high-risk local file block & missing file handling', async () => {
  assert.equal(isCookieGatedAssetUrl('https://chatgpt.com/backend-api/estuary/content?id=abc'), true)
  assert.equal(isCookieGatedAssetUrl('https://chat.openai.com/backend-api/files/123'), true)
  assert.equal(isCookieGatedAssetUrl('https://files.oaiusercontent.com/file-123.png?sig=xyz'), false)
  assert.equal(isCookieGatedAssetUrl('https://oai.blob.core.windows.net/a/b.png'), false)

  assert.equal(isHighRiskLocalFile('C:\\tmp\\evil.ps1').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\run.bat').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\app.exe').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\script.js').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\design.png').blocked, false)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\report.md').blocked, false)

  const tempDir = await mkdtemp(join(tmpdir(), 'p072a-localfs-'))
  try {
    const ps1Path = join(tempDir, 'danger.ps1')
    await writeFile(ps1Path, 'Write-Host "nope"', 'utf8')
    const blocked = await openLocalFile(ps1Path)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.blocked, true)
    assert.equal(blocked.errorCode, 'high_risk_file_blocked')

    const missingPath = join(tempDir, 'deleted.png')
    const missingOpen = await openLocalFile(missingPath)
    assert.equal(missingOpen.ok, false)
    assert.equal(missingOpen.missing, true)
    assert.equal(missingOpen.errorCode, 'file_missing')

    const missingReveal = await revealLocalFileInFolder(missingPath)
    assert.equal(missingReveal.ok, false)
    assert.equal(missingReveal.missing, true)
    assert.equal(missingReveal.errorCode, 'file_missing')
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('P07.2A.1 Data URL image validation, Base64 error sanitization & missing download dir prompt', async () => {
  // 1x1 valid PNG Data URL
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
  ])
  const validPngUrl = `data:image/png;base64,${pngBytes.toString('base64')}`
  assert.equal(isImageDataUrl(validPngUrl), true)
  const decoded = parseAndValidateImageDataUrl(validPngUrl)
  assert.equal(decoded.ok, true)
  assert.equal(decoded.mimeType, 'image/png')
  assert.equal(decoded.sizeBytes, pngBytes.byteLength)

  // Rejects forged PNG magic bytes (plain text disguised as image/png)
  const forged = parseAndValidateImageDataUrl(`data:image/png;base64,${Buffer.from('not-a-png-file-at-all').toString('base64')}`)
  assert.equal(forged.ok, false)
  assert.equal(forged.errorCode, 'invalid_image_format')

  // Rejects SVG/HTML data URLs
  assert.equal(isImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), false)
  const svgRes = parseAndValidateImageDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')
  assert.equal(svgRes.ok, false)
  assert.equal(svgRes.errorCode, 'unsupported_image_mime')

  // Redacts Data URLs and strips oversized Base64 from error messages
  const hugeBase64 = 'UklGR' + 'A'.repeat(2000)
  const hugeDataUrl = `data:image/webp;base64,${hugeBase64}`
  const redacted = redactSignedUrl(hugeDataUrl)
  assert.equal(redacted, 'data:image/webp;base64,<redacted>')
  assert.equal(redacted.includes('AAAA'), false)

  const sanitized = sanitizeUserErrorMessage(`下载失败：仅允许 HTTPS 资源地址（收到 data:） (nullimage/webp;base64,${hugeBase64})`, 100)
  assert.equal(sanitized.includes('AAAA'), false)
  assert.ok(sanitized.length <= 100)

  // Missing default dir prompts to create; missing custom dir fails clearly without prompt
  const nonExistent = join(tmpdir(), `p072a1-nonexistent-${Date.now()}`)
  const defMissing = await openLocalDirectory(nonExistent, { createIfMissing: false, allowCreatePrompt: true })
  assert.equal(defMissing.ok, false)
  assert.equal(defMissing.missing, true)
  assert.equal(defMissing.canCreate, true)

  const customMissing = await openLocalDirectory(nonExistent, { createIfMissing: false, allowCreatePrompt: false })
  assert.equal(customMissing.ok, false)
  assert.equal(customMissing.missing, true)
  assert.equal(customMissing.canCreate, false)
})

test('P07.2B download queue scope isolation, page fallback lock, delete-during-download guard & safe-open allowlist', async () => {
  resetDownloadQueueForTest()
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

  // 1. Different dedupScope (different workspace / destDir) must NOT reuse the same in-flight promise
  const a1 = enqueueDownloadJob({
    artifactId: 'art_same',
    name: 'pic.png',
    sessionUrl: 'https://chatgpt.com/c/s1',
    lane: 'direct',
    dedupScope: 'ws-a|E:\\dir-a',
    execute: async () => {
      await sleep(30)
      return { artifactId: 'art_same', name: 'pic.png', ok: true, savedPath: 'E:\\dir-a\\pic.png', message: '下载成功' }
    }
  })
  const a2 = enqueueDownloadJob({
    artifactId: 'art_same',
    name: 'pic.png',
    sessionUrl: 'https://chatgpt.com/c/s1',
    lane: 'direct',
    dedupScope: 'ws-b|E:\\dir-b',
    execute: async () => {
      await sleep(30)
      return { artifactId: 'art_same', name: 'pic.png', ok: true, savedPath: 'E:\\dir-b\\pic.png', message: '下载成功' }
    }
  })
  assert.equal(a1.accepted, true)
  assert.equal(a2.accepted, true)
  assert.notEqual(a1.promise, a2.promise)
  const [ra1, ra2] = await Promise.all([a1.promise, a2.promise])
  assert.equal(ra1.savedPath, 'E:\\dir-a\\pic.png')
  assert.equal(ra2.savedPath, 'E:\\dir-b\\pic.png')

  // 2. withSessionPageLock strictly serializes fallback page operations for the same sessionUrl
  const trace: string[] = []
  await Promise.all([
    withSessionPageLock('https://chatgpt.com/c/lock-test', async () => {
      trace.push('1:in')
      await sleep(35)
      trace.push('1:out')
    }),
    withSessionPageLock('https://chatgpt.com/c/lock-test', async () => {
      trace.push('2:in')
      await sleep(10)
      trace.push('2:out')
    })
  ])
  assert.deepEqual(trace, ['1:in', '1:out', '2:in', '2:out'])

  // 3. Deleting an artifact record mid-download must not restore stale task state
  const midDel = enqueueDownloadJob({
    artifactId: 'art_del_mid',
    name: 'temp.png',
    sessionUrl: 'https://chatgpt.com/c/s2',
    lane: 'direct',
    execute: async () => {
      await sleep(35)
      return { artifactId: 'art_del_mid', name: 'temp.png', ok: true, savedPath: 'E:\\tmp\\temp.png', message: '下载成功' }
    }
  })
  clearDownloadTaskState('art_del_mid')
  await midDel.promise
  assert.equal(getDownloadQueueSnapshot().tasks.some((t) => t.artifactId === 'art_del_mid'), false)

  // 4. Safe-open allowlist blocks unknown & active extensions (.svg, .html, .xyz, .ps1, .exe) while allowing safe docs/images
  assert.equal(SAFE_OPEN_EXTENSIONS.has('.png'), true)
  assert.equal(SAFE_OPEN_EXTENSIONS.has('.pdf'), true)
  assert.equal(SAFE_OPEN_EXTENSIONS.has('.svg'), false)
  assert.equal(SAFE_OPEN_EXTENSIONS.has('.html'), false)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\vector.svg').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\page.html').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\unknown.xyz').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\noext').blocked, true)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\report.pdf').blocked, false)
  assert.equal(isHighRiskLocalFile('C:\\tmp\\photo.webp').blocked, false)
})
