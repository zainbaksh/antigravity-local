# Antigravity -- Local

Local-Ollama IDE clone with a real terminal and web-aware agent.

---

## Quick Start

### 1. Install dependencies

```bash
npm install
```

`ws` is pure JS and installs cleanly. `node-pty` is native and may fail to build
on some systems (Windows without VS Build Tools, some Node versions). **That is
fine** -- the terminal still works via a `child_process` fallback. See below.

### 2. Start Ollama

```bash
ollama serve
```

Pull a coding model if you don't have one:
```bash
ollama pull qwen2.5-coder
# or: ollama pull codellama
# or: ollama pull deepseek-coder
```

### 3. Start Antigravity

```bash
npm start
```

Open: **http://localhost:3579**

---

## Features

| Feature | Description |
|---------|-------------|
| Agent | Chat with local Ollama, streams code live |
| Editor | Code editor with line numbers and multi-tab |
| Artifacts | Code blocks auto-extracted, copyable, openable |
| Real terminal | Full PTY via node-pty, or real shell via child_process fallback |
| Memory | Project context injected into every prompt |
| Tasks | Live task progress during agent runs |
| File tree | Workspace + generated files sidebar |
| Web access | Auto-search on time-sensitive prompts, plus `<search>` / `<fetch>` tool tags |

---

## Terminal Modes

On startup the server picks one of two paths based on whether `node-pty` loaded:

**Path A -- node-pty (full PTY)**
- Full bash/zsh, interactive programs (vim, top, htop, nano all work)
- Arrow keys, history, Ctrl+C, Ctrl+L, resize, etc.

**Path B -- child_process fallback (line-based real shell)**
- Activates automatically if node-pty failed to build
- Each line runs as `sh -c "..."` -- real `ls`, `git`, `npm`, `python`, `curl` all work
- Supports `cd` (persists), `export KEY=VAL`, up/down history, Ctrl+C to kill running child
- Does **not** support interactive TUIs (vim, top, nano) -- those need a real PTY

To upgrade from B to A: `npm install node-pty` (install OS build tools first if it fails) then restart.

---

## Giving the Agent Internet Access

Local Ollama models cannot reach the web from inside inference. Antigravity
gives them access in two ways:

**1. Auto pre-search (most reliable for small code models)**
When the user's prompt contains URLs, time-sensitive keywords (*latest, today,
current, recent, news, 2025, 2026, price of, weather*), or explicit search
intent (*"search for X", "look up X"*), the browser runs the web call
**before** the model sees the prompt and injects the results as context. Works
for models that don't know how to emit tool tags.

**2. Tool tags (for capable models)**
The system prompt teaches:
```
<search>your query</search>
<fetch>https://example.com</fetch>
```
Ollama is called with `stop: ["</search>", "</fetch>"]` so the model actually
halts at the closing tag instead of hallucinating fake results. The browser
then runs the call and feeds the real result back for the next turn. Up to 3
tool turns per reply.

Web activity is visible in the chat as `[web] Searching: ...` / `[web] Fetching: ...` lines,
and in the terminal as `[tool]` log entries. Toggle all web access on/off
with the **Web: ON / OFF** button in the agent header.

### Server endpoints powering this

- `GET /api/fetch?url=...` -- retrieves a URL, follows redirects, strips HTML to text, caps at 60 KB.
- `GET /api/search?q=...`  -- scrapes DuckDuckGo HTML, returns up to 8 results.
- `/api/ollama/*` -- transparent proxy to `http://localhost:11434` (override with `OLLAMA_BASE=...`). Avoids CORS.

---

## Troubleshooting

**Ollama not connecting**
- Run `ollama serve` in a separate terminal
- Check Settings, base URL should be `/api/ollama`
- Click Refresh

**Terminal shows the fallback banner**
- That means node-pty didn't build. Everything still works for non-interactive commands.
- To get full PTY: install OS build tools, then `npm install node-pty`
  - macOS: `xcode-select --install`
  - Windows: install Visual Studio Build Tools with the C++ workload
  - Linux: `sudo apt-get install build-essential python3`

**Agent ignores web tools**
- Small code-models (codellama, deepseek-coder) rarely emit tool tags. The auto pre-search covers this case -- use keywords like "latest" or "current" to trigger it.
- For tag-based tool use, try a larger instruction-tuned model (e.g. `llama3.1:8b-instruct`, `qwen2.5:7b-instruct`).

**Port 3579 in use**
- Edit `server.js`, change `const PORT = 3579;` to another port.
