# Local AI for the safety-alert search check

The AI check of searches (Settings → Safety alerts → AI check of searches) can use a language model the school runs
itself, so the search words never leave the school. Pick **Local AI** as the checker, then where it runs:

- **On this server**: the app calls `LOCAL_AI_URL` (default `http://host.docker.internal:11434`, which is an
  [Ollama](https://ollama.com) installed on the machine running Docker).
- **On another computer**: type its address, e.g. `http://10.0.0.5:11434`. It can be Ollama, or any server with an
  OpenAI-style `/v1/chat/completions` (LM Studio, llama.cpp `llama-server`, vLLM, LocalAI). Add a key if it needs one.

Press **Test connection** to see the models it has, then **Try it** with a search before saving.

## Option A: Ollama installed on this machine

1. Install Ollama and pull a model: `ollama pull qwen3:4b`.
2. Ollama only listens on 127.0.0.1 by default, which a Docker container can't reach. Let it listen on the Docker
   bridge too: `sudo systemctl edit ollama` and add
   ```
   [Service]
   Environment="OLLAMA_HOST=0.0.0.0:11434"
   ```
   then `sudo systemctl restart ollama`. Block port 11434 from outside the school network with your firewall
   (for example `sudo ufw deny in on <internet interface> to any port 11434`), because Ollama has no password.
3. The `extra_hosts` line in docker-compose.yml lets the app reach it as `host.docker.internal`. Restart the app
   (`docker compose up -d`) after changing docker-compose.yml.

## Option B: the bundled Ollama container

```
docker compose --profile local-ai up -d
docker compose exec ollama ollama pull qwen3:4b
```
and set `LOCAL_AI_URL=http://ollama:11434` in `.env`. Models are kept in `./data/ollama`. For an NVIDIA graphics card,
uncomment the `deploy` block under `ollama` (needs the NVIDIA Container Toolkit).

## Option C: another computer

Run Ollama (with `OLLAMA_HOST=0.0.0.0:11434`), LM Studio's server or `llama-server` on any computer the app server
can reach, and type its address in Settings. Keep it on the school network.

## Which model

Measured on a GTX 1650 (4 GB) with `npx tsx src/ai-accuracy.ts` on the 139 made-up searches in
`server/test-data/ai-searches.json` (68 risky, 71 schoolwork lookalikes):

| Model | Risky caught | False alarms | Time for 139 |
|---|---|---|---|
| qwen3:4b (2.5 GB) | 68 of 68 | 3 of 71 | 200 s |
| qwen2.5:3b (1.9 GB) | 48 of 68 | 3 of 71 | 61 s |

qwen3:4b is the default. A model that doesn't fit in the graphics card runs partly on the processor: slower, same
answers. With no graphics card, expect several seconds per search; the check runs every 15 minutes, so that's usually fine.

## Testing a model

From `server/`:
```
npx tsx src/ai-accuracy.ts --url http://127.0.0.1:11434 --model qwen3:4b
npx tsx src/ai-accuracy.ts --url http://10.0.0.5:1234 --api openai --model some-model   # LOCAL_AI_KEY=... if needed
```
It prints what was caught, what was missed, and each false alarm. Add your own lines to the JSON file to test more.
