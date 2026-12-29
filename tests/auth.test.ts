import test from 'node:test'
import assert from 'node:assert/strict'
import { authorize, permittedRedirect } from '../src/auth.ts'

for (const uri of [
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://client.example/login/callback',
  'http://localhost:6274/oauth/callback',
  'http://127.0.0.1:52831/oauth/callback',
  'http://[::1]:9090/callback'
]) test('allow registered redirect ' + uri, () => assert.ok(permittedRedirect(uri)))

for (const uri of [
  'http://client.example/cb',
  'http://localhost.example/cb',
  'http://192.168.0.2/cb',
  'https://user@client.example/cb',
  'https://client.example/cb#fragment',
  'file:///tmp/cb',
  'javascript:alert(1)',
  'invalid'
]) test('reject redirect ' + uri, () => assert.ok(!permittedRedirect(uri)))

test('consent identifies configured root access and validates registered callback', async () => {
  const origin = 'https://worker.example'
  const uri = 'http://127.0.0.1:52831/oauth/callback'
  const params = new URLSearchParams({
    redirect_uri: uri, client_id: 'test', code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256', scope: 'files:manage'
  })
  const env = { ORIGIN: origin, NUTSTORE_ROOT: '/notes/', OAUTH_PROVIDER: {
    parseAuthRequest: async () => ({ scope: ['files:manage'], clientId: 'test' }),
    lookupClient: async () => ({ clientName: '<script>', redirectUris: [uri] })
  } } as any
  const run = () => authorize(new Request(origin + '/authorize?' + params), env)
  const response = await run()
  assert.equal(response.status, 200)
  const html = await response.text()
  assert.ok(html.includes(uri))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(html.includes('/notes/'))
  assert.ok(!html.includes('.agent'))

  params.set('redirect_uri', 'https://different.example/cb')
  assert.equal((await run()).status, 403)
  params.append('redirect_uri', uri)
  assert.equal((await run()).status, 403)
})

test('authorization requires files:manage', async () => {
  const origin = 'https://worker.example'
  const uri = 'http://127.0.0.1:52831/oauth/callback'
  const params = new URLSearchParams({
    redirect_uri: uri, client_id: 'test', code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256', scope: 'files:read'
  })
  const env = { ORIGIN: origin, OAUTH_PROVIDER: {
    parseAuthRequest: async () => ({ scope: ['files:read'], clientId: 'test' }),
    lookupClient: async () => ({ redirectUris: [uri] })
  } } as any
  assert.equal((await authorize(new Request(origin + '/authorize?' + params), env)).status, 403)
})

test('callback without OAuth state is rejected before external requests', async () => {
  const origin = 'https://worker.example'
  assert.equal((await authorize(new Request(origin + '/callback?code=foo'), {
    ORIGIN: origin
  } as any)).status, 403)
})
