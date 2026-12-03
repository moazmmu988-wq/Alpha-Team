# Alpha Team

Atoms-style multi-agent team (Team Lead + 7 specialists) that builds a product from one prompt.
Runs on Cloudflare Workers. The browser orchestrates turns; the Worker makes one model call per turn.

- Roster and prompts: `src/agents.js`
- Models: `MODEL_MAP` (JSON, agent id to `gemini:<model>` or `openrouter:<model>`) and `DEFAULT_MODEL` vars
- Secrets: `GEMINI_KEYS` (comma separated, more keys = more quota), `OPENROUTER_API_KEY`
- Deploy: `npm i && npx wrangler deploy`
