// Unit tests for P03 ChatGPT capability declarations and runtime status reporting.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker.ts'
import { MAX_TOTAL_UPLOAD_BYTES, MAX_UPLOAD_BYTES } from './lib/files.ts'
import { MAX_ATTACHMENTS } from './lib/instances.ts'
import type { CapabilitiesResult } from './protocol.ts'

test('bridge.capabilities.get reports three-dimensional capability status, reuses upload constants and separates verified formats', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'agent:read', 'storage:own'],
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const res = (await worker.request('bridge.capabilities.get', {})) as CapabilitiesResult
    assert.equal(res.ok, true)
    assert.equal(res.schemaVersion, 1)
    assert.equal(res.platforms.length, 1)

    const gpt = res.platforms[0]!
    assert.equal(gpt.platform, 'chatgpt')
    assert.equal(gpt.protocolVersion, 'AWP/1')

    // Reuses exact constants from files.ts & instances.ts
    assert.equal(gpt.uploadLimits.pluginMaxFileBytes, MAX_UPLOAD_BYTES)
    assert.equal(gpt.uploadLimits.pluginMaxTotalBytes, MAX_TOTAL_UPLOAD_BYTES)
    assert.equal(gpt.uploadLimits.pluginMaxAttachments, MAX_ATTACHMENTS)
    assert.equal(gpt.uploadLimits.workspaceBoundaryOnly, true)
    assert.ok(gpt.uploadLimits.supportedExtensions.length > gpt.uploadLimits.verifiedExtensions.length)
    assert.ok(gpt.uploadLimits.platformLimitsNote.includes('平台'))

    // Verify 3-dimensional distinction across verified, unverified, and unsupported capabilities
    const byId = new Map(gpt.capabilities.map((c) => [c.id, c]))
    assert.equal(byId.get('text_reasoning')?.platformSupport, 'supported')
    assert.equal(byId.get('text_reasoning')?.pluginVerified, 'verified')
    assert.equal(byId.get('text_reasoning')?.sessionAvailable, 'unknown')

    assert.equal(byId.get('image_analysis')?.platformSupport, 'supported')
    assert.equal(byId.get('image_analysis')?.pluginVerified, 'unverified')
    assert.equal(byId.get('web_research')?.platformSupport, 'supported')
    assert.equal(byId.get('web_research')?.pluginVerified, 'unverified')

    assert.equal(byId.get('local_project_access')?.platformSupport, 'unsupported')
    assert.equal(byId.get('local_project_access')?.pluginVerified, 'unsupported')
    assert.equal(byId.get('local_project_access')?.sessionAvailable, 'unavailable')

    assert.equal(gpt.runtime.workspaceBound, false)
  } finally {
    await worker.deactivate()
  }
})
