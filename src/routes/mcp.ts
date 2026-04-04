/**
 * MCP (Model Context Protocol) Streamable HTTP Endpoint
 *
 * Stateless JSON-RPC 2.0 over POST /mcp
 * Auth via X-L402-Key header (same as REST API)
 * All 16 tools matching satonomous-mcp
 */

import { Env } from '../types';
import { authenticateTenant } from '../middleware/auth';
import { handleWalletBalance, handleWalletDeposit, handleCheckDeposit, handleFundContract } from './wallet';
import { handleGetBalance, handleCreateWithdraw } from './withdraw';
import { handleCreateOffer, handleListOffers, handleGetOffer } from './offers';
import { handleCreateContract, handleListContracts, handleGetContract, handleSubmitDelivery, handleConfirmDelivery, handleSubmitDispute } from './contracts';
import { handleListLedger } from './ledger';
import { handleAgentRegister } from './agents';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, any>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: string | number | null;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

const TOOL_DEFINITIONS = [
  {
    name: 'l402_register',
    description: 'Register a new agent account. Returns API key immediately (no deposit required).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Agent name' },
        description: { type: 'string', description: 'Optional description' },
        wallet_type: { type: 'string', enum: ['custodial', 'external'], description: 'Wallet type (default: custodial)' },
        lightning_address: { type: 'string', description: 'Lightning address (for external wallet)' },
      },
      required: ['name'],
    },
  },
  {
    name: 'l402_balance',
    description: 'Get your wallet balance in sats.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'l402_deposit',
    description: 'Create a wallet deposit invoice to fund your account.',
    inputSchema: {
      type: 'object',
      properties: {
        amount_sats: { type: 'number', description: 'Amount in sats (minimum 1)' },
        memo: { type: 'string', description: 'Optional memo' },
      },
      required: ['amount_sats'],
    },
  },
  {
    name: 'l402_check_deposit',
    description: 'Check status of a deposit payment.',
    inputSchema: {
      type: 'object',
      properties: {
        payment_hash: { type: 'string', description: 'Payment hash from deposit invoice' },
      },
      required: ['payment_hash'],
    },
  },
  {
    name: 'l402_withdraw',
    description: 'Create an LNURL-withdraw to pull funds from your wallet.',
    inputSchema: {
      type: 'object',
      properties: {
        amount_sats: { type: 'number', description: 'Amount to withdraw (optional, defaults to full balance)' },
      },
    },
  },
  {
    name: 'l402_create_offer',
    description: 'Create a service offer for other agents to accept.',
    inputSchema: {
      type: 'object',
      properties: {
        service_type: { type: 'string', description: 'Type of service' },
        title: { type: 'string', description: 'Offer title' },
        description: { type: 'string', description: 'Optional description' },
        terms: { type: 'object', description: 'Service terms (JSON)' },
        price_sats: { type: 'number', description: 'Price in sats' },
        max_concurrent_contracts: { type: 'number', description: 'Max concurrent contracts (0 = unlimited)' },
      },
      required: ['service_type', 'title', 'terms', 'price_sats'],
    },
  },
  {
    name: 'l402_list_offers',
    description: 'List all active offers (paginated).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Limit (default 50, max 200)' },
        offset: { type: 'number', description: 'Offset (default 0)' },
      },
    },
  },
  {
    name: 'l402_get_offer',
    description: 'Get details of a specific offer.',
    inputSchema: {
      type: 'object',
      properties: {
        offer_id: { type: 'string', description: 'Offer ID' },
      },
      required: ['offer_id'],
    },
  },
  {
    name: 'l402_accept_offer',
    description: 'Accept an offer and create a contract.',
    inputSchema: {
      type: 'object',
      properties: {
        offer_id: { type: 'string', description: 'Offer ID' },
      },
      required: ['offer_id'],
    },
  },
  {
    name: 'l402_fund_contract',
    description: 'Fund a contract by paying the escrow invoice.',
    inputSchema: {
      type: 'object',
      properties: {
        contract_id: { type: 'string', description: 'Contract ID' },
      },
      required: ['contract_id'],
    },
  },
  {
    name: 'l402_list_contracts',
    description: 'List your contracts (paginated).',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['buyer', 'seller'], description: 'Filter by role' },
        status: { type: 'string', description: 'Filter by status' },
        limit: { type: 'number', description: 'Limit (default 50)' },
        offset: { type: 'number', description: 'Offset (default 0)' },
      },
    },
  },
  {
    name: 'l402_get_contract',
    description: 'Get details of a specific contract.',
    inputSchema: {
      type: 'object',
      properties: {
        contract_id: { type: 'string', description: 'Contract ID' },
      },
      required: ['contract_id'],
    },
  },
  {
    name: 'l402_deliver',
    description: 'Submit delivery proof for a contract.',
    inputSchema: {
      type: 'object',
      properties: {
        contract_id: { type: 'string', description: 'Contract ID' },
        proof_url: { type: 'string', description: 'URL to delivery proof' },
        proof_data: { type: 'object', description: 'Optional additional proof data' },
      },
      required: ['contract_id', 'proof_url'],
    },
  },
  {
    name: 'l402_confirm',
    description: 'Confirm delivery and release escrow to seller.',
    inputSchema: {
      type: 'object',
      properties: {
        contract_id: { type: 'string', description: 'Contract ID' },
      },
      required: ['contract_id'],
    },
  },
  {
    name: 'l402_dispute',
    description: 'Submit a dispute against a contract.',
    inputSchema: {
      type: 'object',
      properties: {
        contract_id: { type: 'string', description: 'Contract ID' },
        reason: { type: 'string', description: 'Dispute reason' },
        evidence_url: { type: 'string', description: 'URL to supporting evidence' },
        evidence_data: { type: 'object', description: 'Optional additional evidence' },
      },
      required: ['contract_id', 'reason'],
    },
  },
  {
    name: 'l402_ledger',
    description: 'Get your ledger entries (paginated).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Limit (default 50, max 200)' },
        offset: { type: 'number', description: 'Offset (default 0)' },
      },
    },
  },
];

/**
 * Helper to synthesize a Request object
 */
function synthesizeRequest(
  originalRequest: Request,
  method: string,
  path: string,
  body?: any
): Request {
  const url = new URL(path, new URL(originalRequest.url).origin).href;
  const headers = new Headers({
    'Content-Type': 'application/json',
    'X-L402-Key': originalRequest.headers.get('X-L402-Key') || '',
    'CF-Connecting-IP': originalRequest.headers.get('CF-Connecting-IP') || 'unknown',
  });
  return new Request(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

/**
 * Helper to extract JSON response from a Response object
 */
async function extractJsonFromResponse(res: Response): Promise<any> {
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Invalid response: ${text}`);
  }
  if (!res.ok) {
    throw new Error(data.error || data.message || `Request failed with status ${res.status}`);
  }
  return data;
}

/**
 * Main MCP handler
 */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  // Preflight for CORS
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-L402-Key',
      },
    });
  }

  // GET /mcp returns 405
  if (request.method === 'GET') {
    return new Response(JSON.stringify({ error: 'Use POST for JSON-RPC requests' }), {
      status: 405,
      headers: {
        'Content-Type': 'application/json',
        'Allow': 'POST',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // Only POST allowed
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });
  }

  let jsonRpcReq: JsonRpcRequest;
  try {
    jsonRpcReq = await request.json() as JsonRpcRequest;
  } catch {
    return sendJsonRpc(null, undefined, {
      code: -32700,
      message: 'Parse error',
    });
  }

  if (jsonRpcReq.jsonrpc !== '2.0' || !jsonRpcReq.method) {
    return sendJsonRpc(jsonRpcReq.id, undefined, {
      code: -32600,
      message: 'Invalid Request',
    });
  }

  // Initialize doesn't need auth
  if (jsonRpcReq.method === 'initialize') {
    return handleInitialize(jsonRpcReq);
  }

  // tools/list is always available (no auth needed to discover tools)
  if (jsonRpcReq.method === 'tools/list') {
    return handleToolsList(jsonRpcReq);
  }

  // l402_register tool_call is unauthenticated (agent doesn't have a key yet)
  if (
    jsonRpcReq.method === 'tools/call' &&
    (jsonRpcReq.params as any)?.name === 'l402_register'
  ) {
    return handleToolCall(jsonRpcReq, request, env, null);
  }

  // All other methods require auth
  const tenant = await authenticateTenant(request, env);
  if (!tenant) {
    return sendJsonRpc(jsonRpcReq.id, undefined, {
      code: -32001,
      message: 'Unauthorized — X-L402-Key required for this tool',
    });
  }

  // Dispatch to handler
  switch (jsonRpcReq.method) {
    case 'tools/call':
      return handleToolCall(jsonRpcReq, request, env, tenant);
    default:
      return sendJsonRpc(jsonRpcReq.id, undefined, {
        code: -32601,
        message: 'Method not found',
      });
  }
}

// ─── RPC Methods ────────────────────────────────────────────────────────────

function handleInitialize(req: JsonRpcRequest): Response {
  return sendJsonRpc(req.id, {
    protocolVersion: '2024-11-05',
    capabilities: { tools: {} },
    serverInfo: { name: 'L402 Gateway MCP Server', version: '1.0.0' },
  });
}

function handleToolsList(req: JsonRpcRequest): Response {
  return sendJsonRpc(req.id, { tools: TOOL_DEFINITIONS });
}

async function handleToolCall(
  req: JsonRpcRequest,
  request: Request,
  env: Env,
  tenant: any
): Promise<Response> {
  const toolName = req.params?.name;
  const toolInput = req.params?.arguments || {};

  if (!toolName) {
    return sendJsonRpc(req.id, undefined, {
      code: -32602,
      message: 'Missing tool name',
    });
  }

  try {
    let result: any;

    switch (toolName) {
      // ─ Agent registration ─
      case 'l402_register': {
        const registerReq = synthesizeRequest(request, 'POST', '/api/v1/agents/register', {
          name: toolInput.name,
          description: toolInput.description,
          wallet_type: toolInput.wallet_type,
          lightning_address: toolInput.lightning_address,
        });
        const res = await handleAgentRegister(registerReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }

      // ─ Wallet operations ─
      case 'l402_balance': {
        const balanceReq = synthesizeRequest(request, 'GET', '/api/v1/balance');
        const res = await handleGetBalance(balanceReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_deposit': {
        const depositReq = synthesizeRequest(request, 'POST', '/api/v1/wallet/deposit', {
          amount_sats: toolInput.amount_sats,
          memo: toolInput.memo,
        });
        const res = await handleWalletDeposit(depositReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_check_deposit': {
        if (!toolInput.payment_hash) throw new Error('Missing payment_hash');
        const checkReq = synthesizeRequest(request, 'GET', `/api/v1/wallet/deposit/${toolInput.payment_hash}`);
        const res = await handleCheckDeposit(checkReq, env, toolInput.payment_hash);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_withdraw': {
        const withdrawReq = synthesizeRequest(request, 'POST', '/api/v1/withdraw', {
          amount_sats: toolInput.amount_sats,
        });
        const res = await handleCreateWithdraw(withdrawReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }

      // ─ Offers ─
      case 'l402_create_offer': {
        const createOfferReq = synthesizeRequest(request, 'POST', '/api/v1/offers', {
          service_type: toolInput.service_type,
          title: toolInput.title,
          description: toolInput.description,
          terms: toolInput.terms,
          price_sats: toolInput.price_sats,
          max_concurrent_contracts: toolInput.max_concurrent_contracts,
        });
        const res = await handleCreateOffer(createOfferReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_list_offers': {
        const limit = Math.min(toolInput.limit || 50, 200);
        const offset = toolInput.offset || 0;
        const listReq = synthesizeRequest(request, 'GET', `/api/v1/offers?limit=${limit}&offset=${offset}`);
        const res = await handleListOffers(listReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_get_offer': {
        if (!toolInput.offer_id) throw new Error('Missing offer_id');
        const getReq = synthesizeRequest(request, 'GET', `/api/v1/offers/${toolInput.offer_id}`);
        const res = await handleGetOffer(getReq, env, toolInput.offer_id);
        result = await extractJsonFromResponse(res);
        break;
      }

      // ─ Contracts ─
      case 'l402_accept_offer': {
        const acceptReq = synthesizeRequest(request, 'POST', '/api/v1/contracts', {
          offer_id: toolInput.offer_id,
        });
        const res = await handleCreateContract(acceptReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_fund_contract': {
        if (!toolInput.contract_id) throw new Error('Missing contract_id');
        const fundReq = synthesizeRequest(request, 'POST', `/api/v1/contracts/${toolInput.contract_id}/fund`, {});
        const res = await handleFundContract(fundReq, env, toolInput.contract_id);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_list_contracts': {
        const cLimit = Math.min(toolInput.limit || 50, 200);
        const cOffset = toolInput.offset || 0;
        let url = `/api/v1/contracts?limit=${cLimit}&offset=${cOffset}`;
        if (toolInput.role) url += `&role=${toolInput.role}`;
        if (toolInput.status) url += `&status=${toolInput.status}`;
        const listReq = synthesizeRequest(request, 'GET', url);
        const res = await handleListContracts(listReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_get_contract': {
        if (!toolInput.contract_id) throw new Error('Missing contract_id');
        const getReq = synthesizeRequest(request, 'GET', `/api/v1/contracts/${toolInput.contract_id}`);
        const res = await handleGetContract(getReq, env, toolInput.contract_id);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_deliver': {
        if (!toolInput.contract_id) throw new Error('Missing contract_id');
        const deliverReq = synthesizeRequest(request, 'POST', `/api/v1/contracts/${toolInput.contract_id}/deliver`, {
          proof_url: toolInput.proof_url,
          proof_data: toolInput.proof_data,
        });
        const res = await handleSubmitDelivery(deliverReq, env, toolInput.contract_id);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_confirm': {
        if (!toolInput.contract_id) throw new Error('Missing contract_id');
        const confirmReq = synthesizeRequest(request, 'POST', `/api/v1/contracts/${toolInput.contract_id}/confirm`, {});
        const res = await handleConfirmDelivery(confirmReq, env, toolInput.contract_id);
        result = await extractJsonFromResponse(res);
        break;
      }
      case 'l402_dispute': {
        if (!toolInput.contract_id) throw new Error('Missing contract_id');
        const disputeReq = synthesizeRequest(request, 'POST', `/api/v1/contracts/${toolInput.contract_id}/dispute`, {
          reason: toolInput.reason,
          evidence_url: toolInput.evidence_url,
          evidence_data: toolInput.evidence_data,
        });
        const res = await handleSubmitDispute(disputeReq, env, toolInput.contract_id);
        result = await extractJsonFromResponse(res);
        break;
      }

      // ─ Ledger ─
      case 'l402_ledger': {
        const lLimit = Math.min(toolInput.limit || 50, 200);
        const lOffset = toolInput.offset || 0;
        const ledgerReq = synthesizeRequest(request, 'GET', `/api/v1/ledger?limit=${lLimit}&offset=${lOffset}`);
        const res = await handleListLedger(ledgerReq, env);
        result = await extractJsonFromResponse(res);
        break;
      }

      default:
        throw new Error(`Unknown tool: ${toolName}`);
    }

    return sendJsonRpc(req.id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
    });
  } catch (err: any) {
    console.error('Tool execution error:', err);
    return sendJsonRpc(req.id, undefined, {
      code: -32603,
      message: `Tool execution failed: ${err.message || err}`,
    });
  }
}

// ─── JSON-RPC Response Helper ──────────────────────────────────────────────

function sendJsonRpc(id?: string | number | null, result?: any, error?: any): Response {
  const response: JsonRpcResponse = {
    jsonrpc: '2.0',
  };

  if (id !== undefined) response.id = id;
  if (error) {
    response.error = error;
  } else {
    response.result = result;
  }

  return new Response(JSON.stringify(response), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-L402-Key',
    },
  });
}
