# L402 Gateway Security Audit — Including MCP Endpoint

## Executive Summary

This document audits the L402 Gateway codebase for security vulnerabilities, including the new MCP (Model Context Protocol) endpoint. The gateway handles Lightning Network payments for multi-tenant access control with escrow-based service contracts.

**Overall Risk Level: MEDIUM**

The system is generally well-designed with proper auth, encryption, and validation, but has specific areas requiring attention.

---

## 1. Authentication & Authorization

### 1.1 API Key Authentication

**Status:** ✅ Secure

- Three key types supported: `l402_sk_*` (secret), `l402_pk_*` (publishable), `l402_ses_*` (session)
- Keys are hashed with SHA-256 in database (not stored plaintext)
- Used in `X-L402-Key` header, validated in `src/middleware/auth.ts`
- Timing-safe comparison for admin token using HMAC-SHA-256

**Potential Issues:**
- Keys transmitted over HTTPS (Cloudflare enforces this), but no per-endpoint rate limiting on auth failure
- Publishable keys have no scope restrictions beyond "not sensitive endpoints" — could be more granular
- Session tokens rely on expiry field; no token revocation mechanism

**Recommendations:**
1. Add rate limiting on failed auth attempts per API key
2. Implement token revocation/blacklisting for compromised keys
3. Add scope-based access control (read-only, write, admin)

### 1.2 Admin Authentication

**Status:** ✅ Secure

- Timing-safe HMAC comparison in `authenticateAdmin()` prevents timing attacks
- No per-IP rate limiting; relies on Cloudflare rate limiting

### 1.3 MCP Authentication

**Status:** ✅ Secure

- MCP endpoint (`/mcp`) requires `X-L402-Key` header for all methods except `initialize`
- `initialize` is unauthenticated (correct per MCP spec)
- Auth check reuses tenant authentication layer
- JSON-RPC error codes properly distinguish auth failures

**Potential Issues:**
- No rate limiting specific to MCP tools (could be DoS vector)

---

## 2. SQL Injection

### 2.1 Query Safety

**Status:** ✅ Secure (D1 parameterized queries)

All database access uses D1's parameterized query API:
```typescript
env.DB.prepare('SELECT * FROM tenants WHERE id = ?').bind(tenantId).first();
```

**Examples Checked:**
- `src/routes/contracts.ts` — list contracts with optional filters
- `src/routes/ledger.ts` — ledger pagination
- `src/routes/agents.ts` — agent registration lookup

**No string concatenation detected in SQL queries.**

### 2.2 JSON Field Handling

**Status:** ⚠️ Minor Risk

Terms/delivery proof/dispute evidence are stored as JSON and parsed:
```typescript
terms_snapshot: typeof row.terms_snapshot === 'string' ? JSON.parse(row.terms_snapshot) : row.terms_snapshot
```

- No length limits on JSON payloads before storing
- If a tenant submits extremely large JSON, could exhaust D1 storage or cause parsing timeouts
- MCP endpoint doesn't validate `proof_data` or `evidence_data` sizes

**Recommendations:**
1. Add max size checks (e.g., 10KB per JSON field)
2. Validate JSON before storage

---

## 3. Rate Limiting

### 3.1 Current Implementation

**Status:** ⚠️ Incomplete

**Protected Endpoints:**
- `/auth/lnurl` — IP-based rate limit (auth)
- `/auth/lnurl/callback` — IP-based rate limit (auth)
- `/api/v1/signup` — IP-based rate limit
- `/api/v1/agents/register` — Per-IP limit: 3 registrations/hour + global fallback

**Unprotected Endpoints:**
- `/api/v1/invoice` (L402 creation)
- `/api/v1/verify` (token verification)
- `/api/v1/tenants/me` (tenant info, auth'd)
- All contract/offer endpoints (auth'd but no rate limit)
- **MCP endpoint (/mcp)** — No rate limiting at all

**Risk:**
- Authenticated endpoints can be hammered by a single tenant with a valid key
- MCP endpoint multiplies this risk (16 tools, no per-tool rate limiting)
- DoS possible: register offer, list contracts 1000x per second, exhaust D1 connections

### 3.2 Rate Limit Implementation

**Status:** ✅ Basic but Incomplete

`src/middleware/ratelimit.ts`:
- Uses KV-like approach with `env.DB` for simplicity (no external KV)
- Per-IP bucketing with 1-hour window
- Agent registrations tracked separately from auth limits

**Recommendations:**
1. Add rate limiting per (tenant_id, endpoint) — e.g., 10 contract list calls per minute
2. MCP tools should inherit per-tenant limits
3. Implement exponential backoff for clients hitting limits
4. Consider Cloudflare native rate limiting instead of custom DB queries

---

## 4. Escrow & Contract Logic

### 4.1 Fund Flow & Escrow

**Status:** ✅ Secure by Design

Escrow logic in `src/services/contracts.ts`:
1. Contract created in `accepted` state (no funds locked yet)
2. Buyer calls `fundContract()` → creates escrow invoice → D1 records it
3. When invoice paid, status moves to `funded` (via settlement cron)
4. Seller delivers → `in_delivery`
5. Buyer confirms → funds released to seller
6. If disputed → arbitration (currently admin-only)

**Strengths:**
- Funds locked in escrow until explicit release
- Escrow release conditional on confirmation or arbitration decision
- State machine transitions are enforced

**Potential Issues:**

#### 4.1.1 Missing State Validation

Some state transitions are not validated:
```typescript
// No validation that contract is in correct state before delivery
export async function submitDeliveryProof(env: Env, contractId: string, proof: DeliveryProof) {
  // Should validate status === 'funded' before allowing
}
```

**Recommended Fix:**
```typescript
if (contract.status !== 'funded') {
  throw new Error(`Cannot deliver in ${contract.status} state`);
}
```

#### 4.1.2 Race Condition: Double Confirmation

If buyer calls confirm twice in quick succession:
```typescript
// No idempotency check
export async function confirmDelivery(env: Env, contractId: string, tenantId: string) {
  const contract = await getContract(env, contractId);
  if (contract.status !== 'in_delivery') throw new Error('...');

  // What if another request already moved status to 'released' ?
  // This could be called twice if requests overlap
}
```

**Recommended Fix:** Add unique constraint or idempotency check with request deduplication token.

#### 4.1.3 Refund Logic

Escrow refund (buyer rejects) is only in settled contracts:
```typescript
// Refund after settlement
if (contract.status === 'completed' && !contract.escrow_released_at) {
  // Refund logic
}
```

**Issue:** If contract expires before funding, funds remain locked. No auto-refund on expiry.

**Recommendation:** Add scheduled cleanup for expired contracts to refund locked funds.

### 4.2 Fee Calculation

**Status:** ⚠️ Possible Underflow

```typescript
// In escrow
const fee = Math.floor(contract.price_sats * (tenant.fee_pct / 100));
const escrowAmount = contract.price_sats + fee;
```

**Issues:**
- If `price_sats = 1` and `fee_pct = 2`, fee = floor(1 * 0.02) = **0 sats**
- Gateway earns nothing on micropayments
- This is probably intentional, but not documented

**Recommendation:** Add min fee (e.g., minimum 1 sat) or document the micropayment policy.

---

## 5. Wallet & Deposit Logic

### 5.1 Deposit Invoice Creation

**Status:** ✅ Secure

`src/routes/wallet.ts`:
- Tenant specifies amount
- Invoice created on LNbits (custodial or per-tenant wallet)
- Deposit recorded in DB with `pending` status
- Payment verified via LNbits webhook (or polling)

**Strength:** Funds not added to balance until invoice paid.

### 5.2 Deposit Verification

**Status:** ⚠️ Polling-Based

`handleCheckDeposit()`:
```typescript
const paid = await checkPayment(env, paymentHash);
if (paid) {
  // Move funds to balance
  await recordLedgerEntry(env, tenant.id, 'credit', amount, 'deposit', depositId);
}
```

**Risk:** Relies on polling. If webhook is missed, payment could be lost.

**Recommendation:** Implement webhook from LNbits to auto-confirm deposits.

### 5.3 Withdraw Limits

**Status:** ✅ Reasonable

Minimum withdrawal: 10 sats
No maximum (user can withdraw full balance)

---

## 6. Cryptography & Secrets

### 6.1 Encryption

**Status:** ✅ Secure

`src/services/crypto.ts`:
- AES-256-GCM for encrypting tenant LNbits keys
- Random IV (nonce) per encryption
- HMAC-SHA-256 for API key hashing and admin comparison

**Strength:** Uses Web Crypto API (Cloudflare Workers compatible).

### 6.2 Secret Storage

**Status:** ✅ Secure

Secrets in wrangler.toml environment:
- `ENCRYPTION_KEY` — 256-bit AES key
- `LNBITS_ADMIN_KEY` — LNbits admin credential
- `GATEWAY_ADMIN_TOKEN` — Admin auth token
- `MACAROON_SECRET` — HMAC key

**Issue:** No key rotation mechanism. If a key is leaked, requires manual env update + redeployment.

**Recommendation:** Implement key versioning (multiple active keys, graceful rotation).

---

## 7. CORS Configuration

### 7.1 REST API

**Status:** ⚠️ Wide-Open (Intentional)

`src/middleware/cors.ts`:
```typescript
const PUBLIC_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-L402-Key',
};
```

**Design Decision:**
- Public endpoints (invoice, verify, health) use `*`
- Restricted endpoints (tenant, withdraw, ledger) use `SITE_ORIGIN`

**Risk:** Client-side MCP tools cannot directly call REST API due to CORS. They must use MCP endpoint.

### 7.2 MCP Endpoint CORS

**Status:** ✅ Appropriate

MCP endpoint uses `*` CORS (correct for stateless RPC endpoint).

---

## 8. Information Disclosure

### 8.1 Error Messages

**Status:** ⚠️ Over-Informative

Examples of detailed error messages:
```typescript
// In contracts.ts
if (message.includes('not found')) return restrictedJson({ error: message }, 404);
if (message.includes('inactive')) return restrictedJson({ error: message }, 409);
```

**Risk:** Leaks service details:
- "Offer is inactive" tells attacker the offer exists
- "Max concurrent contracts" leaks business logic
- Escrow failure messages could leak payment info

**Recommendation:** Sanitize errors in production:
```typescript
const isProduction = env.ENVIRONMENT === 'production';
const errorMsg = isProduction ? 'Operation failed' : message;
```

### 8.2 MCP Tool Errors

**Status:** ⚠️ Passes Through REST Errors

MCP catches errors and passes them through JSON-RPC:
```typescript
} catch (err: any) {
  return sendJsonRpc(req.id, undefined, {
    code: -32603,
    message: `Tool execution failed: ${err.message || err}`,
  });
}
```

This inherits all error verbosity from REST endpoints.

### 8.3 Tenant Data Leakage

**Status:** ⚠️ Potential Issue

`handleGetTenant()`:
```typescript
return restrictedJson({
  id: tenant.id,
  email: tenant.email,
  site_url: tenant.site_url,
  balance_sats: tenant.balance_sats,
  // ... more fields
});
```

**Risk:** If admin accidentally queries `/api/v1/tenants/me` with someone else's API key, no explicit validation. Relies on auth layer to confirm key matches tenant.

**Recommendation:** Add explicit tenant ID check in sensitive endpoints.

---

## 9. Input Validation

### 9.1 JSON Schema Validation

**Status:** ⚠️ Manual

MCP tool inputs are not validated against schemas:
```typescript
// MCP has schema for offer price >= 1, but we don't validate in tools/call
const price = toolInput.price_sats; // Could be -100, 'abc', null
```

**Recommendation:** Add JSON schema validation library (e.g., `ajv`) to MCP handler.

### 9.2 String Length Limits

**Status:** ⚠️ Partially Implemented

Agent name is limited:
```typescript
const name = body.name.trim().slice(0, 100);
```

But offer title/description are not:
```typescript
const { service_type, title, description, terms, price_sats } = body;
// No length checks before DB insert
```

**Risk:** DoS via large text fields filling D1 storage.

**Recommendation:**
```typescript
if (!title || title.length > 200) {
  throw new Error('Title must be 1-200 chars');
}
```

### 9.3 ID Parameter Validation

**Status:** ⚠️ Minimal

IDs are URL-decoded but not validated for format:
```typescript
const contractId = decodeURIComponent(path.split('/')[4]);
// Could be UUID, random string, SQL injection attempt...
// DB parameterization saves us, but no format check
```

**Recommendation:** Validate IDs match expected format (UUID or custom format).

---

## 10. Tenant Isolation

### 10.1 Data Isolation

**Status:** ✅ Secure

All queries include tenant_id check:
```typescript
const contracts = await env.DB.prepare(
  'SELECT * FROM contracts WHERE buyer_tenant_id = ? OR seller_tenant_id = ?'
).bind(tenant.id, tenant.id).all();
```

**Strength:** Database-level enforcement.

### 10.2 MCP Tool Tenant Isolation

**Status:** ✅ Secure

MCP tools inherit tenant from auth layer:
```typescript
const tenant = await authenticateTenant(request, env);
// All synthesized requests include tenant's X-L402-Key
// Route handlers enforce tenant_id checks
```

**No cross-tenant data leakage detected.**

---

## 11. Denial of Service (DoS)

### 11.1 Connection Exhaustion

**Status:** ⚠️ Medium Risk

D1 (SQLite) has limited concurrent connections. A single tenant could:
1. Open 16 MCP tool calls in parallel
2. Each makes a DB query
3. Multiply by N concurrent requests = O(16N) DB connections

**Impact:** Starve other tenants.

**Recommendations:**
1. Add per-tenant connection pool limit
2. Queue requests if pool exhausted
3. MCP endpoint should batch requests (not supported yet)

### 11.2 Computation DoS

**Status:** ⚠️ Medium Risk

JSON parsing/serialization has no timeout:
```typescript
const data = JSON.parse(largeJsonString); // No timeout
const serialized = JSON.stringify(result);  // Could be slow for large results
```

**Risk:** Attacker uploads 10MB JSON proof_data, causes parsing timeout.

**Recommendations:**
1. Add size limits on request/response bodies (Cloudflare can enforce)
2. Add timeout on JSON operations

### 11.3 List Endpoint DoS

**Status:** ⚠️ Mitigated

Pagination with max limits:
```typescript
const limit = Math.min(parseInt(url.searchParams.get('limit') || '50'), 200);
```

**But:** Offset-based pagination with large offset can be slow (full table scan from 0 to N).

**Recommendation:** Switch to cursor-based pagination.

---

## 12. Third-Party Integrations

### 12.1 LNbits Integration

**Status:** ⚠️ Trust Boundary

LNbits is trusted with:
- Creating invoices (payment_hash, payment_request)
- Verifying payment status
- Withdrawal callbacks

**Risks:**
1. If LNbits is compromised, all payments are untrustworthy
2. Webhook from LNbits is not authenticated (no signature verification)
3. Replay attacks possible if webhook is captured

**Recommendations:**
1. Add HMAC signature to LNbits callbacks
2. Verify webhook origin (IP allowlist if possible)
3. Implement webhook idempotency (idempotency keys)

### 12.2 Cloudflare Workers Context

**Status:** ✅ Secure

Uses Cloudflare's native HTTPS, DDoS protection, WAF.

---

## 13. MCP-Specific Threats

### 13.1 JSON-RPC Message Parsing

**Status:** ✅ Secure

```typescript
if (jsonRpcReq.jsonrpc !== '2.0' || !jsonRpcReq.method) {
  return sendJsonRpc(jsonRpcReq.id, undefined, {
    code: -32600,
    message: 'Invalid Request',
  });
}
```

Proper validation of JSON-RPC structure.

### 13.2 Tool Name Injection

**Status:** ✅ Secure

Tool name is validated against a whitelist:
```typescript
switch (toolName) {
  case 'l402_register':
  case 'l402_balance':
  // ... explicit cases
  default:
    throw new Error(`Unknown tool: ${toolName}`);
}
```

**No dynamic code execution or reflection attack possible.**

### 13.3 Parameter Injection in Tool Calls

**Status:** ⚠️ Partial Risk

MCP tools pass user input directly to route handlers:
```typescript
const result = await handleSubmitDelivery(deliverReq, env, toolInput.contract_id);
```

Route handlers do validate, but MCP doesn't pre-validate against schemas.

**Recommendations:**
1. Validate tool inputs against `TOOL_DEFINITIONS` schemas before calling handlers
2. Add JSON schema validation in `handleToolCall()`

### 13.4 Tool Response Size

**Status:** ⚠️ Unbounded

Tool results are serialized without size limits:
```typescript
return sendJsonRpc(req.id, {
  content: [{ type: 'text', text: JSON.stringify(result) }],
});
```

If a tool returns 1000 contracts with 10KB each, response is 10MB.

**Recommendations:**
1. Limit response size (e.g., 1MB)
2. Paginate large results
3. Add timeout on serialization

---

## 14. Cryptographic Vulnerabilities

### 14.1 Random Number Generation

**Status:** ✅ Secure

Uses `crypto.getRandomValues()`:
```typescript
const k1Bytes = new Uint8Array(32);
crypto.getRandomValues(k1Bytes);
```

**Strength:** Cryptographically secure RNG.

### 14.2 Hash Algorithm

**Status:** ✅ Current Best Practice

SHA-256 used for key hashing and token comparison. Appropriate for this use case.

---

## 15. Session Management

### 15.1 Session Token Expiry

**Status:** ⚠️ No Enforcement

Sessions are issued but expiry is only checked on use:
```typescript
const expires = new Date(session.expires_at + ...);
if (Date.now() > expires.getTime()) return null;
```

**Risk:** If expiry is set in the future, token works forever. No revocation.

**Recommendation:** Implement token revocation list (blacklist) for compromised sessions.

---

## 16. Compliance & Standards

### 16.1 JSON-RPC 2.0 Compliance

**Status:** ✅ Compliant

- Proper error codes (-32700, -32600, -32601, -32603)
- Response structure `{ jsonrpc, id, result/error }`
- No batch requests (acceptable for stateless API)

### 16.2 Lightning/L402 Standards

**Status:** ✅ Compliant

- Uses LNURL-auth (BIP-0157)
- L402 invoice generation follows spec

---

## Summary of Issues by Severity

### Critical (Fix Immediately)
None identified.

### High (Fix Soon)
1. **Missing state validation in contract state machine** — Allow invalid transitions
2. **MCP tool parameter injection** — No schema validation before calling handlers
3. **LNbits webhook authentication** — No signature verification

### Medium (Fix in Next Sprint)
1. **Rate limiting on MCP endpoint** — DoS vector
2. **Escrow refund on expiry** — Funds could be locked permanently
3. **JSON field size limits** — Storage exhaustion DoS
4. **Detailed error messages** — Information disclosure

### Low (Fix Later)
1. **API key scope restrictions** — Publishable keys too permissive
2. **Cursor-based pagination** — Offset pagination DoS
3. **Key rotation mechanism** — No automated key rotation
4. **Idempotency on state transitions** — Race condition potential

---

## Recommendations Priority

1. **Immediate:** Add state validation in contract transitions (30 min)
2. **This Week:** Add MCP tool parameter validation against schemas (2 hours)
3. **This Week:** Implement LNbits webhook signature verification (1 hour)
4. **Next Sprint:** Add rate limiting per tenant per endpoint (4 hours)
5. **Next Sprint:** Implement key rotation (8 hours)
6. **Next Sprint:** Add webhook idempotency (4 hours)

---

## Testing Recommendations

### Security-Focused Test Cases

```bash
# 1. Contract state machine violations
POST /api/v1/contracts/{id}/confirm (when status != 'in_delivery')

# 2. Tenant isolation
GET /api/v1/contracts?role=seller (as buyer, verify only own contracts returned)

# 3. MCP injection
curl -X POST /mcp -d '{"method": "tools/call", "params": {"name": "'; DROP TABLE contracts; --", "arguments": {}}}'

# 4. Rate limiting
for i in {1..100}; do curl /api/v1/contracts; done

# 5. Large JSON
POST /api/v1/contracts/{id}/deliver -d '{"proof_data": "' + ('x' * 1000000) + '"}'
```

---

## Conclusion

The L402 Gateway is well-architected with proper separation of concerns and generally secure practices. The addition of the MCP endpoint extends functionality without introducing critical vulnerabilities, but requires parameter validation and rate limiting.

**Recommended Action:** Implement the three "High" severity fixes before production deployment of MCP endpoint.
