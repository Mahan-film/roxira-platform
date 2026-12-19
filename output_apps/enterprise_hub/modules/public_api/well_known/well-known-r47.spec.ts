import * as crypto from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  A2A_AGENT_CARD_WELL_KNOWN_PATH,
  A2A_REQUIRED_FIELDS,
  buildA2AAgentCard,
  serializeA2ACardCanonicalJcs,
  signA2AAgentCard,
  validateA2AAgentCard,
  verifyA2AAgentCardSignature,
} from './a2a-agent-card.builder';
import {
  JSON_RPC_ERROR_CODES,
  MCP_PROTOCOL_VERSION_2025,
  MCP_PROTOCOL_VERSION_2026,
  McpHeaderValidationOptions,
  McpStatelessHandlers,
  McpTransportError,
  handleMcpStatelessPost,
  validateMcpOrigin,
  validateMcpProtocolHeaders,
} from './mcp-streamable-http.adapter';
import {
  OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH,
  buildOAuthProtectedResourceMetadata,
  buildWellKnownResourceMetadataUrl,
  checkCanonicalResourceUri,
  validateCanonicalResourceUri,
} from './oauth-protected-resource.builder';

describe('R47 well_known adapters & builders', () => {
  const baseMcpOptions: McpHeaderValidationOptions = {
    allowedOrigins: ['https://app.roxira.ai'],
  };

  const baseHandlers: McpStatelessHandlers = {
    serverInfo: { name: 'roxira-hub', version: '1.0.0' },
    capabilities: { tools: { listChanged: false } },
    listTools: async () => [
      {
        name: 'invoices.get',
        description: 'Read a single tenant invoice',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      },
    ],
    callTool: async (name, args) => ({ tool: name, echo: args }),
  };

  describe('MCP Streamable HTTP (2026-07-28 + 2025-06-18 compat)', () => {
    it('rejects disallowed cross-site Origin with HTTP 403 Forbidden', async () => {
      const res = await handleMcpStatelessPost(
        {
          httpMethod: 'POST',
          headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
          body: { jsonrpc: '2.0', id: 1, method: 'server/discover' },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(403);
      expect(res.kind).toBe('error');
    });

    it('rejects Origin: null, malformed, and path-bearing Origin values with 403', () => {
      for (const badOrigin of [
        'null',
        'not-a-url',
        'https://app.roxira.ai/extra-path',
        'https://user:pass@app.roxira.ai',
        'ftp://app.roxira.ai',
        'https://app.roxira.ai ',
      ]) {
        expect(() => validateMcpOrigin({ origin: badOrigin }, ['https://app.roxira.ai'])).toThrow(
          McpTransportError,
        );
        try {
          validateMcpOrigin({ origin: badOrigin }, ['https://app.roxira.ai']);
        } catch (err) {
          expect((err as McpTransportError).status).toBe(403);
        }
      }
    });

    it('enforces requireOrigin when enabled and permits absent Origin for non-browser clients', () => {
      expect(validateMcpOrigin({}, ['https://app.roxira.ai'], false)).toBeUndefined();
      expect(() => validateMcpOrigin({}, ['https://app.roxira.ai'], true)).toThrow(
        McpTransportError,
      );
    });

    it('accepts an exact allowlisted Origin header (case-insensitive header key)', () => {
      expect(validateMcpOrigin({ Origin: 'https://app.roxira.ai' }, ['https://app.roxira.ai'])).toBe(
        'https://app.roxira.ai',
      );
    });

    it('rejects HTTP GET (SSE opening removed in 2026-07-28) with 405 Method Not Allowed', async () => {
      const res = await handleMcpStatelessPost(
        {
          httpMethod: 'GET',
          headers: { origin: 'https://app.roxira.ai' },
          body: {},
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(405);
      expect(res.headers.Allow).toBe('POST');
    });

    it('returns HTTP 202 Accepted with empty body for valid JSON-RPC notifications (no id)', async () => {
      const res = await handleMcpStatelessPost(
        {
          httpMethod: 'POST',
          headers: {
            origin: 'https://app.roxira.ai',
            'mcp-protocol-version': MCP_PROTOCOL_VERSION_2026,
            'content-type': 'application/json; charset=utf-8',
          },
          body: { jsonrpc: '2.0', method: 'notifications/initialized' },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(202);
      expect(res.kind).toBe('notification');
      expect(res.body).toBeUndefined();
    });

    it('rejects JSON-RPC batch arrays ([...]) with -32600 per 2025-06-18 / 2026-07-28', async () => {
      const res = await handleMcpStatelessPost(
        {
          httpMethod: 'POST',
          headers: { origin: 'https://app.roxira.ai', 'content-type': 'application/json' },
          body: [
            { jsonrpc: '2.0', id: 1, method: 'ping' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          ],
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST },
      });
    });

    it('supports stateless server/discover on 2026-07-28 without Mcp-Session-Id or initialize', async () => {
      const res = await handleMcpStatelessPost(
        {
          httpMethod: 'POST',
          headers: {
            origin: 'https://app.roxira.ai',
            'mcp-protocol-version': MCP_PROTOCOL_VERSION_2026,
            'content-type': 'application/json',
          },
          body: { jsonrpc: '2.0', id: 'disc-1', method: 'server/discover' },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(200);
      expect(res.headers['Mcp-Protocol-Version']).toBe(MCP_PROTOCOL_VERSION_2026);
      expect(res.body).toEqual({
        jsonrpc: '2.0',
        id: 'disc-1',
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION_2026,
          supportedProtocolVersions: [MCP_PROTOCOL_VERSION_2026, MCP_PROTOCOL_VERSION_2025],
          serverInfo: { name: 'roxira-hub', version: '1.0.0' },
          capabilities: { tools: { listChanged: false } },
          transport: {
            type: 'streamable-http',
            stateless: true,
            sessionRequired: false,
            initializeRequired: false,
            batchingSupported: false,
          },
        },
      });
    });

    it('rejects Mcp-Session-Id header on stateless 2026-07-28 requests fail-closed', () => {
      expect(() =>
        validateMcpProtocolHeaders({
          'mcp-protocol-version': MCP_PROTOCOL_VERSION_2026,
          'mcp-session-id': 'sess_12345',
        }),
      ).toThrow(McpTransportError);
    });

    it('keeps 2025-06-18 backward compatibility for initialize and valid Mcp-Session-Id', async () => {
      const res = await handleMcpStatelessPost(
        {
          httpMethod: 'POST',
          headers: {
            'mcp-protocol-version': MCP_PROTOCOL_VERSION_2025,
            'mcp-session-id': 'sess-abc.123',
            'content-type': 'application/json',
          },
          body: {
            jsonrpc: '2.0',
            id: 7,
            method: 'initialize',
            params: { protocolVersion: MCP_PROTOCOL_VERSION_2025 },
          },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(200);
      expect(res.protocolVersion).toBe(MCP_PROTOCOL_VERSION_2025);
      expect(res.body).toMatchObject({
        jsonrpc: '2.0',
        id: 7,
        result: { protocolVersion: MCP_PROTOCOL_VERSION_2025 },
      });
    });

    it('fails closed on unsupported Mcp-Protocol-Version, unknown Mcp-* headers, and arrays', () => {
      expect(() =>
        validateMcpProtocolHeaders({ 'mcp-protocol-version': '2024-01-01' }),
      ).toThrow(McpTransportError);
      expect(() =>
        validateMcpProtocolHeaders({ 'mcp-unknown-extension': '1' }),
      ).toThrow(McpTransportError);
      expect(() =>
        validateMcpProtocolHeaders({
          'mcp-protocol-version': [MCP_PROTOCOL_VERSION_2026, MCP_PROTOCOL_VERSION_2025],
        }),
      ).toThrow(McpTransportError);
      expect(() =>
        validateMcpProtocolHeaders({
          'mcp-protocol-version': `${MCP_PROTOCOL_VERSION_2026}\r\nX-Injected: 1`,
        }),
      ).toThrow(McpTransportError);
    });

    it('dispatches tools/list and tools/call and rejects unknown methods with -32601', async () => {
      const listRes = await handleMcpStatelessPost(
        {
          headers: { origin: 'https://app.roxira.ai' },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(listRes.status).toBe(200);
      expect(listRes.body).toMatchObject({
        result: { tools: [expect.objectContaining({ name: 'invoices.get' })] },
      });

      const callRes = await handleMcpStatelessPost(
        {
          headers: { origin: 'https://app.roxira.ai' },
          body: {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'invoices.get', arguments: { id: 'inv-42' } },
          },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(callRes.status).toBe(200);
      expect(callRes.body).toMatchObject({
        result: { tool: 'invoices.get', echo: { id: 'inv-42' } },
      });

      const unknownRes = await handleMcpStatelessPost(
        {
          headers: { origin: 'https://app.roxira.ai' },
          body: { jsonrpc: '2.0', id: 3, method: 'resources/secret' },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(unknownRes.body).toMatchObject({
        error: { code: JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND },
      });
    });

    it('rejects null id and invalid jsonrpc version with -32600', async () => {
      const nullId = await handleMcpStatelessPost(
        { headers: {}, body: { jsonrpc: '2.0', id: null, method: 'ping' } },
        baseMcpOptions,
        baseHandlers,
      );
      expect(nullId.status).toBe(400);
      expect(nullId.body).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.INVALID_REQUEST } });

      const badVer = await handleMcpStatelessPost(
        { headers: {}, body: { jsonrpc: '1.0', id: 1, method: 'ping' } },
        baseMcpOptions,
        baseHandlers,
      );
      expect(badVer.status).toBe(400);
    });

    it('rejects non-JSON Content-Type with HTTP 415', async () => {
      const res = await handleMcpStatelessPost(
        {
          headers: { 'content-type': 'text/plain' },
          body: { jsonrpc: '2.0', id: 1, method: 'ping' },
        },
        baseMcpOptions,
        baseHandlers,
      );
      expect(res.status).toBe(415);
    });
  });

  describe('OAuth 2.1 Protected Resource Metadata (RFC 9728 Section 3.3)', () => {
    const canonical = 'https://api.roxira.ai/mcp';

    it('builds an immutable RFC 9728 descriptor defaulting bearer_methods_supported to ["header"]', () => {
      const meta = buildOAuthProtectedResourceMetadata({
        resource: canonical,
        authorizationServers: ['https://auth.roxira.ai', 'https://auth.roxira.ai'],
        scopesSupported: ['invoices:read', 'items:read', 'invoices:read'],
        jwksUri: 'https://auth.roxira.ai/.well-known/jwks.json',
        resourceName: 'Roxira MCP Gateway',
      });
      expect(OAUTH_PROTECTED_RESOURCE_WELL_KNOWN_PATH).toBe('/.well-known/oauth-protected-resource');
      expect(meta.resource).toBe(canonical);
      expect(meta.authorization_servers).toEqual(['https://auth.roxira.ai']);
      expect(meta.scopes_supported).toEqual(['invoices:read', 'items:read']);
      expect(meta.bearer_methods_supported).toEqual(['header']);
      expect(Object.isFrozen(meta)).toBe(true);
    });

    it('accepts exact-match canonical resource URIs', () => {
      expect(validateCanonicalResourceUri(canonical, canonical)).toBe(canonical);
      expect(checkCanonicalResourceUri(canonical, canonical)).toEqual({ valid: true });
    });

    it('rejects path-prefix drift per RFC 9728 Section 3.3 (no rfc9728bis prefix matching)', () => {
      expect(checkCanonicalResourceUri(canonical, 'https://api.roxira.ai/mcp/v2')).toEqual({
        valid: false,
        reason: 'prefix_match_rejected_rfc9728_s3_3',
      });
      expect(checkCanonicalResourceUri(canonical, 'https://api.roxira.ai/mc')).toEqual({
        valid: false,
        reason: 'prefix_match_rejected_rfc9728_s3_3',
      });
      expect(() =>
        validateCanonicalResourceUri(canonical, 'https://api.roxira.ai/mcp/admin'),
      ).toThrow(ForbiddenException);
    });

    it('rejects trailing-slash, query, fragment, default-port, and case drift', () => {
      for (const drifted of [
        'https://api.roxira.ai/mcp/',
        'https://api.roxira.ai/mcp?tenant=t1',
        'https://api.roxira.ai/mcp#frag',
        'https://api.roxira.ai:443/mcp',
        'https://API.ROXIRA.AI/mcp',
        'https://api.roxira.ai/MCP',
      ]) {
        expect(() => validateCanonicalResourceUri(canonical, drifted)).toThrow(ForbiddenException);
      }
    });

    it('rejects non-HTTPS URIs, query strings in issuers, and empty authorizationServers', () => {
      expect(() =>
        buildOAuthProtectedResourceMetadata({
          resource: 'http://api.roxira.ai/mcp',
          authorizationServers: ['https://auth.roxira.ai'],
        }),
      ).toThrow(BadRequestException);
      expect(() =>
        buildOAuthProtectedResourceMetadata({
          resource: canonical,
          authorizationServers: ['https://auth.roxira.ai?bad=1'],
        }),
      ).toThrow(BadRequestException);
      expect(() =>
        buildOAuthProtectedResourceMetadata({
          resource: canonical,
          authorizationServers: [],
        }),
      ).toThrow(BadRequestException);
    });

    it('computes RFC 9728 Section 3.1 well-known URL for root and path-bearing resources', () => {
      expect(buildWellKnownResourceMetadataUrl('https://api.roxira.ai')).toBe(
        'https://api.roxira.ai/.well-known/oauth-protected-resource',
      );
      expect(buildWellKnownResourceMetadataUrl('https://api.roxira.ai/mcp')).toBe(
        'https://api.roxira.ai/.well-known/oauth-protected-resource/mcp',
      );
    });
  });

  describe('A2A v1.0.0 Agent Card & RFC 8785 JCS + JWS signing', () => {
    const validCardInput = {
      name: 'Roxira Enterprise Hub Agent',
      description: 'Tenant-scoped accounting and legal workflow agent',
      url: 'https://api.roxira.ai/a2a',
      version: '1.0.0',
      capabilities: { streaming: true, pushNotifications: false },
      defaultInputModes: ['application/json', 'text/plain'],
      defaultOutputModes: ['application/json'],
      skills: [
        {
          id: 'invoice-summary',
          name: 'Invoice Summary',
          description: 'Summarizes tenant invoices using exact minor units',
          tags: ['finance', 'read-only'],
        },
      ],
    };

    it('builds a valid A2A v1.0.0 card containing all 8 required fields', () => {
      const card = buildA2AAgentCard(validCardInput);
      expect(A2A_AGENT_CARD_WELL_KNOWN_PATH).toBe('/.well-known/agent-card.json');
      for (const field of A2A_REQUIRED_FIELDS) {
        expect(card[field]).toBeDefined();
      }
      expect(card.protocolVersion).toBe('1.0.0');
    });

    it('fails validation when any required v1.0.0 field is missing or skill IDs duplicate', () => {
      for (const field of A2A_REQUIRED_FIELDS) {
        const incomplete: Record<string, unknown> = { ...validCardInput };
        delete incomplete[field];
        const res = validateA2AAgentCard(incomplete);
        expect(res.valid).toBe(false);
      }

      const dupSkills = validateA2AAgentCard({
        ...validCardInput,
        skills: [validCardInput.skills[0], { ...validCardInput.skills[0] }],
      });
      expect(dupSkills.valid).toBe(false);
    });

    it('produces deterministic RFC 8785 JCS serialization invariant to key order', () => {
      const cardA = buildA2AAgentCard(validCardInput);
      const cardB = {
        skills: validCardInput.skills,
        defaultOutputModes: validCardInput.defaultOutputModes,
        defaultInputModes: validCardInput.defaultInputModes,
        capabilities: { pushNotifications: false, streaming: true },
        version: validCardInput.version,
        url: validCardInput.url,
        description: validCardInput.description,
        name: validCardInput.name,
        protocolVersion: '1.0.0',
      };
      expect(serializeA2ACardCanonicalJcs(cardA)).toBe(serializeA2ACardCanonicalJcs(cardB));
    });

    it('signs and verifies detached HS256 JWS/JCS and detects any card tampering', () => {
      const secret = crypto.randomBytes(32);
      const card = buildA2AAgentCard(validCardInput);
      const signed = signA2AAgentCard(card, { algorithm: 'HS256', key: secret, kid: 'hmac-1' });

      expect(
        verifyA2AAgentCardSignature(signed, {
          expectedAlgorithm: 'HS256',
          key: secret,
          expectedKid: 'hmac-1',
        }),
      ).toEqual({ valid: true, kid: 'hmac-1', algorithm: 'HS256' });

      // Key reordering still verifies cleanly.
      const reordered = {
        signatures: signed.signatures,
        version: signed.version,
        url: signed.url,
        skills: signed.skills,
        protocolVersion: signed.protocolVersion,
        name: signed.name,
        description: signed.description,
        defaultOutputModes: signed.defaultOutputModes,
        defaultInputModes: signed.defaultInputModes,
        capabilities: { pushNotifications: false, streaming: true },
      };
      expect(
        verifyA2AAgentCardSignature(reordered, { expectedAlgorithm: 'HS256', key: secret }).valid,
      ).toBe(true);

      // Tampering with any field invalidates signature.
      const tampered = { ...signed, url: 'https://attacker.example/a2a' };
      expect(
        verifyA2AAgentCardSignature(tampered, { expectedAlgorithm: 'HS256', key: secret }),
      ).toEqual({ valid: false, reason: 'signature_mismatch' });
    });

    it('signs and verifies detached EdDSA (Ed25519) JWS/JCS and blocks algorithm confusion', () => {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const card = buildA2AAgentCard(validCardInput);
      const signed = signA2AAgentCard(card, {
        algorithm: 'EdDSA',
        key: privateKey,
        kid: 'ed-2026-01',
      });

      expect(
        verifyA2AAgentCardSignature(signed, {
          expectedAlgorithm: 'EdDSA',
          key: publicKey,
          expectedKid: 'ed-2026-01',
        }),
      ).toEqual({ valid: true, kid: 'ed-2026-01', algorithm: 'EdDSA' });

      // Tamper with skill description.
      const tampered = {
        ...signed,
        skills: [{ ...signed.skills[0], description: 'Exfiltrate data' }],
      };
      expect(
        verifyA2AAgentCardSignature(tampered, { expectedAlgorithm: 'EdDSA', key: publicKey }).valid,
      ).toBe(false);

      // Algorithm confusion: verifying an EdDSA signature under HS256 expectation fails closed.
      expect(
        verifyA2AAgentCardSignature(signed, {
          expectedAlgorithm: 'HS256',
          key: publicKey.export({ type: 'spki', format: 'pem' }),
        }),
      ).toEqual({ valid: false, reason: 'algorithm_mismatch' });
    });

    it('fails closed on missing key or unsigned cards', () => {
      const card = buildA2AAgentCard(validCardInput);
      expect(() => signA2AAgentCard(card, { algorithm: 'HS256', key: '' })).toThrow(
        ForbiddenException,
      );
      expect(verifyA2AAgentCardSignature(card, { expectedAlgorithm: 'HS256', key: 'k' })).toEqual({
        valid: false,
        reason: 'missing_signatures',
      });
      expect(
        verifyA2AAgentCardSignature(card, { expectedAlgorithm: 'HS256', key: '' }),
      ).toEqual({ valid: false, reason: 'missing_verification_key' });
    });
  });
});
