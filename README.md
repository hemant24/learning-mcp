# learning-mcp

A hands-on Node.js MCP server that demonstrates all core Model Context Protocol concepts in a single project.

## Concepts covered

| # | Concept | Use case in this project |
|---|---|---|
| 1 | **Tools** | In-memory key-value store — `store_memory` and `get_memory` |
| 2 | **Resources** | Company policy document served as markdown |
| 3 | **Prompts** | Daily standup generator — no interaction, args provided upfront |
| 4 | **Elicitation** | Job application reviewer — server asks for missing details mid-execution |
| 5 | **Notifications** | Resume analysis pipeline — live progress updates during tool execution |
| 6 | **MCP Apps** | Interactive feedback form — star rating UI rendered inside the host |

---

## Project structure

```
learning-mcp/
├── server.js                   # All 6 concepts in one file
├── package.json
└── assets/
    ├── company-policy.md       # Policy document served as a Resource
    └── feedback-form.html      # HTML UI served as an MCP App
```

---

## Prerequisites

- Node.js 18+
- npm

---

## Setup

```bash
npm install
node server.js
# → MCP server running at http://localhost:3001/mcp
```

The server exposes three endpoints:

| Endpoint | Purpose |
|---|---|
| `POST /mcp` | All client → server requests (tool calls, resource reads, prompt invocations) |
| `GET /mcp` | SSE stream — server → client (notifications, elicitation forms) |
| `DELETE /mcp` | Session teardown |
| `GET /ext-apps.js` | Serves the MCP Apps client library for the feedback form iframe |

---

## Testing with MCP Inspector

MCP Inspector is the recommended tool for exploring and testing all concepts.

```bash
# Server must be running first
npx @modelcontextprotocol/inspector
```

Open the Inspector in your browser and connect to `http://localhost:3001/mcp`.

---

## Concept 1 — Tools

**What:** Tools are functions the server exposes for the LLM to call. They can perform actions, read/write data, or call external APIs.

**Implemented:** Two tools backed by a shared in-memory `Map`.

| Tool | Input | What it does |
|---|---|---|
| `store_memory` | `key`, `value` | Saves a key-value pair |
| `get_memory` | `key` | Retrieves a value by key |

**Test in Inspector → Tools tab:**
1. Call `store_memory` with `{ "key": "name", "value": "Alice" }`
2. Call `get_memory` with `{ "key": "name" }` → returns `"name" = "Alice"`
3. Call `get_memory` with `{ "key": "missing" }` → returns not found message

---

## Concept 2 — Resources

**What:** Resources expose data for the LLM to read and reason over. Unlike tools, the LLM reads resources as context — it doesn't "call" them to perform an action. Text content uses the `text` field; binary files (images, PDFs) use the `blob` field (base64-encoded).

**Implemented:** `company://policy` — serves `assets/company-policy.md` containing Talentica's employee handbook (leave policy, WFH rules, holidays, etc.).

**Test in Inspector → Resources tab:**
1. Click `company://policy`
2. The full markdown content is returned with `mimeType: text/markdown`
3. Ask the connected LLM *"How many days of annual leave do employees get?"* — it reads the policy and answers accurately

---

## Concept 3 — Prompts

**What:** Prompts are reusable, parameterized instruction templates. The client (or user) invokes them — all arguments must be provided upfront. They return a pre-built message array ready to be sent to the LLM.

**Implemented:** `daily_standup` — takes `name` and `team`, returns a structured standup template.

**Test in Inspector → Prompts tab:**
1. Select `daily_standup`
2. Provide `{ "name": "Hemant", "team": "Platform" }`
3. The returned messages contain a filled-in standup prompt ready for the LLM

---

## Concept 4 — Elicitation

**What:** Elicitation allows the server to **pause mid-execution** and ask the user for missing information through a structured form. The server sends an `elicitation/create` request back to the client over the SSE stream, the user fills the form, and execution continues.

> ⚠️ Requires session-based HTTP transport (not stateless). This server uses proper session management with `sessionIdGenerator`.

**Implemented:** `review_job_application` tool — accepts optional `candidateName`, `targetRole`, and `seniorityLevel`. Any missing fields trigger an elicitation form.

**Test in Inspector → Tools tab:**
1. Call `review_job_application` with **no arguments** `{}`
2. An elicitation form pops up with three fields
3. Fill in the details and accept
4. The tool returns a structured job review prompt with the provided data
5. Try again with one field pre-filled — only the missing fields appear in the form

**Flow diagram:**
```
Client calls tool (POST /mcp)
  → Server: missing fields detected
  → Server sends elicitation/create (GET /mcp SSE stream)
  → Inspector: shows form to user
  → User fills form + accepts
  → Server receives result
  → Tool returns job review prompt
```

---

## Concept 5 — Notifications

**What:** Notifications are server-to-client messages pushed **during** a tool's execution — without waiting for the tool to finish. They enable real-time progress updates for long-running operations.

**Note:** Notifications travel over the SSE stream and are visible in MCP Inspector's Notifications panel. Whether a host application surfaces them in its UI is a client-side decision.

**Implemented:** `analyze_resume` — simulates a 4-step resume analysis pipeline with ~3 seconds of fake processing.

| Step | Notification |
|---|---|
| 1 | `[1/4] Downloading resume from <url>...` |
| 2 | `[2/4] Parsing PDF content...` |
| 3 | `[3/4] Analyzing skills and experience...` |
| 4 | `[4/4] Analysis complete — Final result: PASS ✓ / FAIL ✗` |

**Test in Inspector → Tools tab:**
1. Call `analyze_resume` with `{ "resumeUrl": "https://example.com/resume.pdf" }`
2. Watch the **Notifications panel** — four messages appear one by one as the tool runs
3. After ~3 seconds the tool returns the final verdict

---

## Concept 6 — MCP Apps

**What:** MCP Apps let tools return an interactive HTML interface rendered directly inside the host application as a sandboxed iframe. The UI can communicate back to the server via the `App` class (postMessage protocol).

**Three things required by the protocol:**
1. `_meta.ui.resourceUri` in the **tool registration config** (not in the tool result)
2. Resource registered with MIME type `text/html;profile=mcp-app` (not plain `text/html`)
3. Session-based HTTP transport so the iframe can communicate with the server

**Implemented:**
- `open_feedback_form` tool — declares `_meta.ui.resourceUri: 'ui://feedback-form/app.html'`
- `ui://feedback-form/app.html` resource — serves `assets/feedback-form.html` with `text/html;profile=mcp-app`

**Feedback form features:**
- Star rating (1–5)
- Comment textarea
- On submit: shows thank-you screen, sends feedback back to host via `app.updateModelContext()`

**Test in Inspector → Apps tab:**
1. The `open_feedback_form` tool appears in the Apps tab
2. Click it — the feedback form renders in an iframe
3. Select a star rating, add a comment, and submit
4. The thank-you screen appears; the feedback data is sent back to the host context

---

## Architecture notes

### Why session-based HTTP (not stateless)?

Two concepts require a persistent server → client channel:

- **Elicitation** — server sends `elicitation/create` back to client over SSE
- **Notifications** — server pushes progress events during tool execution

Stateless HTTP (`sessionIdGenerator: undefined`) has no open SSE channel, so these requests are never delivered. This server uses `sessionIdGenerator: () => randomUUID()` and handles GET (SSE) and DELETE (teardown) alongside POST.

### Why both a tool and a resource for MCP Apps?

- **Tool** — entry point the LLM calls; its `_meta.ui.resourceUri` tells the host to render a UI
- **Resource** — the actual HTML content the host fetches via `resources/read` when it sees a `ui://` URI

Without the resource registration, the host calls `resources/read` for `ui://...` and gets "not found" — the iframe never renders.

---

## Dependencies

| Package | Purpose |
|---|---|
| `@modelcontextprotocol/sdk` | Core MCP server, transport, types |
| `@modelcontextprotocol/ext-apps` | `registerAppTool`, `registerAppResource`, `RESOURCE_MIME_TYPE` for MCP Apps |
| `express` | HTTP server |
| `cors` | Cross-origin headers (needed for the MCP Apps iframe) |
| `zod` | Schema validation for tool/prompt arguments |
