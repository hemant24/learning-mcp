import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import cors from 'cors';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ════════════════════════════════════════════════════════════
// SHARED STATE (persists across sessions)
// ════════════════════════════════════════════════════════════

const kvStore = new Map();
const companyPolicy = readFileSync(join(__dirname, 'assets', 'company-policy.md'), 'utf8');
const feedbackFormHtml = readFileSync(join(__dirname, 'assets', 'feedback-form.html'), 'utf8');
const feedbackUri = 'ui://feedback-form/app.html';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ════════════════════════════════════════════════════════════
// SERVER FACTORY
// Each HTTP session gets its own McpServer instance.
// Required for elicitation — the server must send elicitation/create
// back to the client over the session's SSE (GET) connection.
// Stateless mode (sessionIdGenerator: undefined) has no persistent
// connection, so elicitation requests are never delivered.
// ════════════════════════════════════════════════════════════

function createServer() {
  const mcpServer = new McpServer(
    { name: 'learning-mcp-server', version: '1.0.0' },
    { capabilities: { logging: {} } }
  );

  // ── CONCEPT 1 — TOOLS ──────────────────────────────────────
  // Two tools backed by an in-memory Map (shared across sessions).
  // Tools are functions the LLM can call to perform actions or fetch data.

  mcpServer.registerTool(
    'store_memory',
    {
      description: 'Save a key-value pair to in-memory storage',
      inputSchema: {
        key: z.string().describe('The key to store'),
        value: z.string().describe('The value to store'),
      },
    },
    async ({ key, value }) => {
      kvStore.set(key, value);
      return { content: [{ type: 'text', text: `Stored: "${key}" = "${value}"` }] };
    }
  );

  mcpServer.registerTool(
    'get_memory',
    {
      description: 'Retrieve a value from in-memory storage by key',
      inputSchema: {
        key: z.string().describe('The key to look up'),
      },
    },
    async ({ key }) => {
      const value = kvStore.get(key);
      return {
        content: [{
          type: 'text',
          text: value !== undefined ? `"${key}" = "${value}"` : `Key "${key}" not found`,
        }],
      };
    }
  );

  // ── CONCEPT 2 — RESOURCE ───────────────────────────────────
  // Exposes the company policy markdown for the LLM to read and reason over.

  mcpServer.registerResource(
    'company-policy',
    'company://policy',
    {
      description: 'Talentica employee policy handbook — leave, WFH, working hours, holidays, and code of conduct',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: companyPolicy }],
    })
  );

  // ── CONCEPT 3a — PROMPT (no elicitation) ───────────────────
  // All args provided upfront — no interaction needed.

  mcpServer.registerPrompt(
    'daily_standup',
    {
      description: 'Generate a daily standup update for a team member',
      argsSchema: {
        name: z.string().describe('Engineer full name'),
        team: z.string().describe('Team name e.g. Platform, Frontend, Backend'),
      },
    },
    async ({ name, team }) => ({
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `You are ${name} from the ${team} team. Write a concise daily standup update with three sections:\n\n**Yesterday**: What you accomplished\n**Today**: What you plan to work on\n**Blockers**: Any impediments\n\nKeep it brief (2–3 sentences per section) and professional.`,
        },
      }],
    })
  );

  // ── CONCEPT 3b — PROMPT + ELICITATION ─────────────────────
  // Server pauses and sends an elicitation/create request BACK to the client
  // over the open SSE connection. The client shows a form; the user fills it;
  // the server receives the result and continues.
  //
  // FIX 1: mode: 'form' is required (was missing before)
  // FIX 2: sessions are required so the SSE channel exists for server→client requests
  // FIX 3: elicitInput is called inside a TOOL handler (more natural than a prompt)

  mcpServer.registerTool(
    'review_job_application',
    {
      description: 'Review a job application. Elicits any missing details (name, role, seniority) before generating the review.',
      inputSchema: {
        candidateName: z.string().optional().describe('Full name of the candidate'),
        targetRole: z.string().optional().describe('Job role being applied for'),
        seniorityLevel: z.enum(['junior', 'mid', 'senior', 'lead']).optional().describe('Seniority level'),
      },
    },
    async (args) => {
      let { candidateName, targetRole, seniorityLevel } = args;

      const missingProperties = {};
      if (!candidateName) missingProperties.candidateName = { type: 'string', title: 'Candidate Full Name' };
      if (!targetRole)    missingProperties.targetRole    = { type: 'string', title: 'Target Job Role' };
      if (!seniorityLevel) {
        missingProperties.seniorityLevel = {
          type: 'string', title: 'Seniority Level',
          oneOf: [
            { const: 'junior', title: 'Junior' },
            { const: 'mid',    title: 'Mid' },
            { const: 'senior', title: 'Senior' },
            { const: 'lead',   title: 'Lead' },
          ],
        };
      }

      if (Object.keys(missingProperties).length > 0) {
        const result = await mcpServer.server.elicitInput({
          mode: 'form',                                  // ← required, was missing
          message: 'Please fill in the missing job application details:',
          requestedSchema: {
            type: 'object',
            properties: missingProperties,
            required: Object.keys(missingProperties),
          },
        });

        if (result.action !== 'accept' || !result.content) {
          return { content: [{ type: 'text', text: 'Job application review was cancelled.' }] };
        }

        candidateName  = candidateName  ?? String(result.content.candidateName ?? '');
        targetRole     = targetRole     ?? String(result.content.targetRole ?? '');
        seniorityLevel = seniorityLevel ?? String(result.content.seniorityLevel ?? 'mid');
      }

      return {
        content: [{
          type: 'text',
          text: `Please review the job application for **${candidateName}** applying for the **${targetRole}** role (${seniorityLevel} level).\n\nProvide a structured evaluation covering:\n1. Technical skills assessment\n2. Experience relevance\n3. Culture fit indicators\n4. Final recommendation: **PASS** or **FAIL** with rationale`,
        }],
      };
    }
  );

  // ── CONCEPT 4 — NOTIFICATIONS ──────────────────────────────
  // Server pushes progress messages during a long-running tool call.

  mcpServer.registerTool(
    'analyze_resume',
    {
      description: 'Simulates a resume analysis pipeline with live progress notifications.',
      inputSchema: {
        resumeUrl: z.string().url().describe('URL of the resume PDF to analyze'),
      },
    },
    async ({ resumeUrl }, extra) => {
      const notify = (level, data) =>
        extra.sendNotification({ method: 'notifications/message', params: { level, data } });

      await notify('info', `[1/4] Downloading resume from ${resumeUrl}...`);
      await sleep(800);
      await notify('info', '[2/4] Parsing PDF content...');
      await sleep(1000);
      await notify('info', '[3/4] Analyzing skills and experience...');
      await sleep(1200);

      const passed = Math.random() > 0.4;
      const verdict = passed ? 'PASS ✓' : 'FAIL ✗';
      await notify(passed ? 'info' : 'warning', `[4/4] Analysis complete — Final result: ${verdict}`);

      return {
        content: [{ type: 'text', text: `Resume analysis complete.\nURL: ${resumeUrl}\nVerdict: ${verdict}` }],
      };
    }
  );

  // ── CONCEPT 5 — MCP APPS ───────────────────────────────────
  // _meta in REGISTRATION CONFIG (not result), mimeType = text/html;profile=mcp-app

  registerAppTool(
    mcpServer,
    'open_feedback_form',
    {
      description: 'Opens an interactive feedback form with star rating and comment field',
      _meta: {
        ui: {
          resourceUri: feedbackUri,
          csp: { scriptSrc: ['http://localhost:3001'] },
        },
      },
    },
    async () => ({
      content: [{ type: 'text', text: 'Opening feedback form...' }],
    })
  );

  registerAppResource(
    mcpServer,
    'feedback-form-ui',
    feedbackUri,
    {},
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: feedbackFormHtml }],
    })
  );

  return mcpServer;
}

// ════════════════════════════════════════════════════════════
// HTTP TRANSPORT — with session management
//
// Elicitation requires a persistent session:
//   POST /mcp  → tool/prompt calls (client → server)
//   GET  /mcp  → SSE stream (server → client) ← elicitation travels here
//   DELETE /mcp → session teardown
//
// Each session gets its own McpServer instance (createServer()).
// ════════════════════════════════════════════════════════════

const transports = {}; // sessionId → transport

const app = createMcpExpressApp();
app.use(cors());

// Serve the MCP Apps App class for the iframe
app.get('/ext-apps.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(
    join(__dirname, 'node_modules/@modelcontextprotocol/ext-apps/dist/src/app-with-deps.js')
  );
});

// POST — handles all client→server requests
app.post('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];

  try {
    let transport;

    if (sessionId && transports[sessionId]) {
      // Existing session — reuse transport
      transport = transports[sessionId];
    } else if (!sessionId && isInitializeRequest(req.body)) {
      // New session — create transport + server pair
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          transports[sid] = transport;
          console.error(`Session started: ${sid}`);
        },
      });
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && transports[sid]) {
          delete transports[sid];
          console.error(`Session closed: ${sid}`);
        }
      };
      const server = createServer();
      await server.connect(transport);
    } else {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad request: missing or invalid session' },
        id: null,
      });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('POST /mcp error:', err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

// GET — SSE stream for server→client messages (notifications, elicitation)
app.get('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

// DELETE — session teardown
app.delete('/mcp', async (req, res) => {
  const sessionId = req.headers['mcp-session-id'];
  if (!sessionId || !transports[sessionId]) {
    res.status(400).send('Invalid or missing session ID');
    return;
  }
  await transports[sessionId].handleRequest(req, res);
});

app.listen(3001, () => {
  console.error('MCP server running at http://localhost:3001/mcp');
});
