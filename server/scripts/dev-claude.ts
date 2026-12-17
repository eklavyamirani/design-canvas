import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Local development only: the collab server with Claude's connector on, and a
// stand-in Pocket ID that signs one token for the user "dev" (the user the
// editor's dev proxy signs everyone in as, vite.config.ts), so the boards
// that user starts in `npm run dev:collab` are the ones Claude lists.
//
//   npm run dev:claude
//   claude mcp add --transport http canvas-dev http://localhost:8787/mcp \
//     --header "Authorization: Bearer <the token it prints>"
//
// Nothing here runs in the platform image (server/Dockerfile copies src/ only).

const PORT = 8787;
const APP_URL = 'http://localhost:5173';
const RESOURCE = `http://localhost:${PORT}/mcp`;

const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'dev', alg: 'RS256', use: 'sig' };
const idp = createServer((req, res) => {
  const json = (v: unknown) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(v));
  };
  if (req.url === '/.well-known/openid-configuration') {
    return json({ issuer, jwks_uri: `${issuer}/jwks`, userinfo_endpoint: `${issuer}/userinfo` });
  }
  if (req.url === '/jwks') return json({ keys: [jwk] });
  if (req.url === '/userinfo') return json({ sub: 'dev', groups: ['platform-admins'] });
  res.writeHead(404).end();
});
await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

const token = await new SignJWT({})
  .setProtectedHeader({ alg: 'RS256', kid: 'dev' })
  .setIssuer(issuer)
  .setSubject('dev')
  .setAudience(RESOURCE)
  .setIssuedAt()
  .setExpirationTime('12h')
  .sign(privateKey);

const server = spawn(process.execPath, ['--watch', 'src/index.ts'], {
  cwd: new URL('..', import.meta.url),
  // The resource is the server's own URL here, not the editor's: Claude Code
  // talks to :8787 directly. Board links point at the editor.
  env: { ...process.env, PORT: String(PORT), APP_URL, OIDC_ISSUER: issuer, MCP_ALLOWED_GROUPS: 'platform-admins', MCP_EXTRA_AUDIENCES: RESOURCE },
  stdio: 'inherit',
});
console.log(`\nClaude's connector: ${RESOURCE}\nBearer token (12 h):\n${token}\n`);
const stop = () => {
  server.kill('SIGTERM');
  idp.close();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => process.exit(code ?? 0));
