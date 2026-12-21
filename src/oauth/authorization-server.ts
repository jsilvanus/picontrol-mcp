import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import type { AuthStore } from '../storage/interface.js';
import type { UserRecord, UserStore } from '../users/store.js';
import { burnVerification, needsRehash, verifyPassword } from '../users/passwords.js';
import type { LoginLimiter } from '../rate-limit.js';
import type { AuditLog } from '../audit.js';
import { fetchCimdMetadata, isCimdClientId, type CimdMetadata } from './cimd.js';
import { randomToken, verifyS256 } from './pkce.js';
import { issueAccessToken } from './jwt.js';
import { contentSecurityPolicy, redirectSource } from '../csp.js';

export type { CimdMetadata };

export interface AuthorizationServerOptions {
  /** Resolves a CIMD client_id to its metadata. Replaceable in tests. */
  fetchClientMetadata?: (clientId: string) => Promise<CimdMetadata>;
  limiter?: LoginLimiter;
  audit?: AuditLog;
  tunnusIssuer?: string | undefined;
}

const LOGIN_TICKET_TTL = '10m';

function escapeHtml(value: string): string {
  return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;");
}

function page(title: string, body: string): string {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escapeHtml(title) +
    '</title><style>body{font-family:system-ui,sans-serif;background:#f6f7f9;margin:0;padding:4rem 1rem}main{max-width:420px;margin:0 auto;background:#fff;padding:2rem;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.08)}h1{margin-top:0}label{display:block;margin:.9rem 0 .35rem}input{display:block;width:100%;box-sizing:border-box;padding:.7rem;border:1px solid #ccc;border-radius:7px}button{margin-top:1rem;padding:.7rem 1.1rem;border:0;border-radius:7px;cursor:pointer}.secondary{margin-left:.5rem;background:#eee}.error{color:#b00020}</style></head><body><main>' +
    body +
    '</main></body></html>';
}

function loginPage(oauth: string, error?: string): string {
  return page('MCP sign in',
    '<h1>Sign in</h1><p>Sign in to let this MCP client control the Pi system.</p>' +
    (error ? '<p class="error">' + escapeHtml(error) + '</p>' : '') +
    '<form method="post" action="/oauth/authorize">' +
    '<input type="hidden" name="oauth" value="' + escapeHtml(oauth) + '">' +
    '<label for="username">User name</label><input id="username" name="username" type="text" autocomplete="username" required autofocus>' +
    '<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>' +
    '<button type="submit">Sign in</button></form>');
}

function consentPage(oauth: string, ticket: string, userName: string, role: string, clientName: string): string {
  return page('Authorize MCP client',
    '<h1>Authorize MCP client</h1><p><strong>' + escapeHtml(clientName) +
    '</strong> wants to control the Pi system as <strong>' + escapeHtml(userName) +
    '</strong> (role: ' + escapeHtml(role) + ').</p><form method="post" action="/oauth/authorize">' +
    '<input type="hidden" name="oauth" value="' + escapeHtml(oauth) + '">' +
    '<input type="hidden" name="ticket" value="' + escapeHtml(ticket) + '">' +
    '<button type="submit" name="action" value="approve">Approve</button>' +
    '<button class="secondary" type="submit" name="action" value="deny">Deny</button></form>');
}

function encodeOAuth(query: Record<string,string|undefined>): string {
  return Buffer.from(new URLSearchParams(Object.entries(query).filter((entry): entry is [string,string] => typeof entry[1] === 'string')).toString()).toString('base64url');
}

function decodeOAuth(value: string): Record<string,string|undefined> {
  return Object.fromEntries(new URLSearchParams(Buffer.from(value,'base64url').toString('utf8')));
}

function sendHtml(reply: FastifyReply, html: string, formAction: string[] = [], status = 200) {
  return reply.code(status).header('Content-Security-Policy', contentSecurityPolicy(formAction)).header('Cache-Control', 'no-store').type('text/html').send(html);
}

const oauthHash = (oauth: string) => createHash('sha256').update(oauth).digest('base64url');

export async function mountAuthorizationServer(
  app: FastifyInstance,
  issuer: string,
  resource: string,
  secret: Uint8Array,
  authStore: AuthStore,
  users: UserStore,
  options: AuthorizationServerOptions = {},
): Promise<void> {
  const fetchClientMetadata = options.fetchClientMetadata ?? fetchCimdMetadata;
  const ticketAudience = issuer + '/oauth/authorize';

  async function validateRequest(query: Record<string,string|undefined>) {
    if (query.response_type !== 'code' || !query.client_id || !query.redirect_uri || !query.code_challenge || query.code_challenge_method !== 'S256') {
      throw new Error('Invalid OAuth request');
    }
    if (!isCimdClientId(query.client_id)) throw new Error('Invalid client_id');
    const metadata = await fetchClientMetadata(query.client_id);
    if (!metadata.redirect_uris.includes(query.redirect_uri)) throw new Error('Invalid redirect_uri');
    return metadata;
  }

  /** Signed, short-lived proof that the user signed in for this authorization request. */
  function issueLoginTicket(user: UserRecord, oauth: string): Promise<string> {
    return new SignJWT({ typ: 'login', oauth: oauthHash(oauth) })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.id)
      .setIssuer(issuer)
      .setAudience(ticketAudience)
      .setIssuedAt()
      .setExpirationTime(LOGIN_TICKET_TTL)
      .sign(secret);
  }

  async function verifyLoginTicket(ticket: string, oauth: string): Promise<UserRecord | undefined> {
    try {
      const { payload } = await jwtVerify(ticket, secret, { algorithms: ['HS256'], issuer, audience: ticketAudience });
      if (payload.typ !== 'login' || payload.oauth !== oauthHash(oauth) || typeof payload.sub !== 'string') return undefined;
      const user = users.getById(payload.sub);
      return user && !user.disabled ? user : undefined;
    } catch {
      return undefined;
    }
  }

  async function showConsent(reply: FastifyReply, oauth: string, q: Record<string,string|undefined>, metadata: CimdMetadata, user: UserRecord) {
    const ticket = await issueLoginTicket(user, oauth);
    // Approve/deny redirect to the client: form-action must allow its redirect_uri, or browsers block the redirect.
    return sendHtml(reply, consentPage(oauth, ticket, user.displayName, user.role, metadata.client_name ?? q.client_id!), [redirectSource(q.redirect_uri!)]);
  }

  app.get('/oauth/authorize', async (request, reply) => {
    const q = request.query as Record<string,string|undefined>;
    if (options.tunnusIssuer) {
      const tunnusAuth = new URL(options.tunnusIssuer.replace(/\/+$/, '') + '/auth');
      for (const [k, v] of Object.entries(q)) {
        if (typeof v === 'string') tunnusAuth.searchParams.set(k, v);
      }
      return reply.redirect(tunnusAuth.toString());
    }
    try {
      await validateRequest(q);
      return sendHtml(reply, loginPage(encodeOAuth(q)));
    } catch {
      return sendHtml(reply, page('Invalid request','<h1>Invalid authorization request</h1>'), [], 400);
    }
  });

  app.post('/oauth/authorize', async (request, reply) => {
    const body = request.body as Record<string,string|undefined>;
    if (!body.oauth) {
      return sendHtml(reply, page('Invalid request','<h1>Invalid authorization request</h1>'), [], 400);
    }
    const oauth = body.oauth;

    let q: Record<string,string|undefined>;
    let metadata: CimdMetadata;
    try {
      q = decodeOAuth(oauth);
      metadata = await validateRequest(q);
    } catch {
      return sendHtml(reply, page('Invalid request','<h1>Invalid authorization request</h1>'), [], 400);
    }

    // With Tunnus configured, every sign-in goes through Tunnus (GET /oauth/authorize redirects there).
    // A local username and password is not accepted in that case.
    if (options.tunnusIssuer && body.action === undefined) {
      return sendHtml(reply, page('Sign in with Tunnus', '<h1>Sign in with Tunnus</h1><p>Local sign-in is turned off. Start again from your MCP client.</p>'), [], 403);
    }

    // Step 1: sign in, then show consent with a login ticket
    if (body.action === undefined) {
      if (!body.username || !body.password) {
        return sendHtml(reply, loginPage(oauth, 'Enter your user name and password.'), [], 400);
      }
      const limitKey = request.ip + '|' + body.username.trim().toLowerCase();
      const wait = options.limiter?.retryAfter(limitKey) ?? 0;
      if (wait > 0) {
        options.audit?.write({ event: 'login.locked', user: body.username, ip: request.ip });
        return sendHtml(reply, loginPage(oauth, 'Too many failed attempts. Try again in ' + Math.ceil(wait / 1000) + ' seconds.'), [], 429);
      }
      const user = users.getByName(body.username);
      const valid = user && !user.disabled ? await verifyPassword(user.passwordHash, body.password) : (await burnVerification(body.password), false);
      if (!user || !valid) {
        options.limiter?.fail(limitKey);
        options.audit?.write({ event: 'login.failed', user: body.username, ip: request.ip });
        return sendHtml(reply, loginPage(oauth, 'Invalid user name or password.'), [], 401);
      }
      options.limiter?.succeed(limitKey);
      options.audit?.write({ event: 'login.ok', user: user.name, ip: request.ip });
      if (needsRehash(user.passwordHash)) void users.update(user.name, { password: body.password }).catch(() => undefined);
      return showConsent(reply, oauth, q, metadata, user);
    }

    // Step 2: consent decision, authenticated by the login ticket from step 1
    const user = body.ticket ? await verifyLoginTicket(body.ticket, oauth) : undefined;
    if (!user) {
      return sendHtml(reply, loginPage(oauth, 'Your sign-in has expired. Please sign in again.'), [], 401);
    }

    if (body.action !== 'approve') {
      const target = new URL(q.redirect_uri!);
      target.searchParams.set('error','access_denied');
      target.searchParams.set('iss',issuer);
      if (q.state) target.searchParams.set('state',q.state);
      return reply.redirect(target.toString());
    }

    const code = randomToken();
    authStore.saveAuthorizationCode({
      code,
      clientId: q.client_id!,
      redirectUri: q.redirect_uri!,
      challenge: q.code_challenge!,
      subject: user.id,
      scope: q.scope ?? 'mcp',
      expires: Date.now() + 60_000,
    });

    const target = new URL(q.redirect_uri!);
    target.searchParams.set('code',code);
    target.searchParams.set('iss',issuer);
    if (q.state) target.searchParams.set('state',q.state);
    return reply.redirect(target.toString());
  });

  app.post('/oauth/token', async (request, reply) => {
    const b = request.body as Record<string,string|undefined>;
    reply.header('Cache-Control', 'no-store'); // RFC 6749 §5.1

    if (b.grant_type === 'authorization_code') {
      const code = b.code ? authStore.consumeAuthorizationCode(b.code) : undefined;
      if (!code || b.client_id !== code.clientId || b.redirect_uri !== code.redirectUri || !b.code_verifier || !verifyS256(b.code_verifier,code.challenge)) {
        return reply.code(400).send({error:'invalid_grant'});
      }
      const access = await issueAccessToken(secret,issuer,resource,code.subject,code.clientId,code.scope);
      const refreshToken = randomToken();
      authStore.saveRefreshToken({token:refreshToken,clientId:code.clientId,subject:code.subject,scope:code.scope,expires:Date.now()+30*86_400_000});
      return {access_token:access,token_type:'Bearer',expires_in:3600,refresh_token:refreshToken,scope:code.scope};
    }

    if (b.grant_type === 'refresh_token') {
      const refreshToken = b.refresh_token ? authStore.getRefreshToken(b.refresh_token) : undefined;
      if (!refreshToken || b.client_id !== refreshToken.clientId) return reply.code(400).send({error:'invalid_grant'});
      // A deleted or disabled user keeps no access through old refresh tokens
      const owner = users.getById(refreshToken.subject);
      if (!owner || owner.disabled) return reply.code(400).send({error:'invalid_grant'});
      const access = await issueAccessToken(secret,issuer,resource,refreshToken.subject,refreshToken.clientId,refreshToken.scope);
      return {access_token:access,token_type:'Bearer',expires_in:3600,scope:refreshToken.scope};
    }

    return reply.code(400).send({error:'unsupported_grant_type'});
  });
}
