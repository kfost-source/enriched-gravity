// SPDX-License-Identifier: AGPL-3.0-or-later
// Optional in-app brainstorming with Claude or ChatGPT while drafting a project.
// Both are off until the owner sets them up on the SERVER:
//  - Claude: install the official SDK (`npm install --no-save @anthropic-ai/sdk`) and give the
//    server credentials (`ant auth login`, or ANTHROPIC_API_KEY in its environment).
//  - ChatGPT: set EG_OPENAI_API_KEY in the server's environment. The name is this
//    app's own, so a key set for some other tool never switches the feature on.
// Keys never pass through the browser and are never stored by this app. The only
// outbound destinations are the APIs of the services that are set up.
import * as S from './security.js';
import { HttpError } from './security.js';

const MODEL = process.env.EG_CLAUDE_MODEL || 'claude-opus-5-5';
const OPENAI_URL = 'https://api.openai.com/v1/responses';
const OPENAI_KEY = (process.env.EG_OPENAI_API_KEY || '').trim();
const OPENAI_MODEL = process.env.EG_OPENAI_MODEL || 'gpt-6.2-sol';

const SYSTEM = `You are the design partner inside Enriched Gravity, an open-source, self-hosted hub for the owner's own automated systems, whatever they do. The owner is drafting a new project and wants help deciding how ambitious to make it and what to ask for.

Projects range from a single valve on a small tank, through complete machines and workshops, to a fully automated off-grid home with solar, batteries and smart-home functions. Do not assume a purpose the owner has not mentioned. Help the owner find the scale that fits their space, budget, skills and time, and spark ideas they may not have considered (fail-safe behaviour, manual overrides, energy metering, heat reuse, letting gravity do the work of a pump).

The owner values open hardware and right to repair (ESP32 or Raspberry Pi class controllers, standard fittings, parts available from several suppliers), low energy use, and safety (low-voltage DC where possible, electronics kept away from water, mains work left to a qualified person). Give rough costs as ranges and say they are estimates.

Keep replies short and conversational: react to what they said, offer two or three concrete options, and ask at most two questions. When the owner has settled on a direction, or asks for it, write a complete project brief they can save: put it after a line containing only "BRIEF:" and write it as plain text addressed to the AI agent that will design the digital twin, the channels and the build guide.`;

let sdk; // undefined = not looked up yet, null = not installed
async function loadSdk() {
  if (sdk === undefined) {
    try {
      sdk = (await import('@anthropic-ai/sdk')).default;
    } catch {
      sdk = null;
    }
  }
  return sdk;
}

/** One turn through OpenAI's Responses API. No SDK: a single HTTPS request, nothing kept by the hub. */
async function askOpenAI(instructions, messages) {
  let res;
  let out;
  try {
    res = await fetch(OPENAI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({ model: OPENAI_MODEL, instructions, input: messages, max_output_tokens: 16_000, store: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(180_000),
    });
    out = await res.json().catch(() => null);
  } catch {
    // The cause is left out on purpose: nothing from the request belongs in a reply or a log.
    throw new HttpError(502, 'assistant_offline', 'The server could not reach the OpenAI API.');
  }
  if (res.status === 401) throw new HttpError(502, 'assistant_auth', 'OpenAI did not accept the key in EG_OPENAI_API_KEY on the server.');
  if (res.status === 403 || res.status === 404) throw new HttpError(502, 'assistant_auth', `The OpenAI key on the server cannot use the model ${OPENAI_MODEL}.`);
  if (res.status === 429) throw new HttpError(502, 'assistant_busy', 'OpenAI rate limit or spending limit reached. Try again later.');
  if (!res.ok || !Array.isArray(out?.output)) throw new HttpError(502, 'assistant_error', `OpenAI API error ${res.status}`);
  const parts = out.output.filter((o) => o?.type === 'message' && Array.isArray(o.content)).flatMap((o) => o.content);
  const reply = parts.filter((p) => p?.type === 'output_text' && typeof p.text === 'string').map((p) => p.text).join('\n').trim();
  if (!reply && (parts.some((p) => p?.type === 'refusal') || out.incomplete_details?.reason === 'content_filter')) {
    return { reply: 'ChatGPT declined to answer that. Try rephrasing what you want to build.', refused: true };
  }
  return { reply: reply || '(No text came back. Try again.)', truncated: out.incomplete_details?.reason === 'max_output_tokens', model: String(out.model || OPENAI_MODEL).slice(0, 80) };
}

export function registerAi(route) {
  route('GET', '/api/ai/assistant', { auth: 'session' }, async () => {
    const providers = [];
    if (await loadSdk()) providers.push({ id: 'claude', name: 'Claude', model: MODEL, account: 'Anthropic' });
    if (OPENAI_KEY) providers.push({ id: 'chatgpt', name: 'ChatGPT', model: OPENAI_MODEL, account: 'OpenAI' });
    return { available: providers.length > 0, providers };
  });

  route('POST', '/api/ai/brainstorm', { auth: 'session', limit: 160 * 1024 }, async (ctx) => {
    const provider = ctx.body.provider ?? 'claude';
    if (provider !== 'claude' && provider !== 'chatgpt') throw new HttpError(400, 'bad_request', 'Choose claude or chatgpt.');
    const Anthropic = provider === 'claude' ? await loadSdk() : null;
    if (provider === 'claude' && !Anthropic) throw new HttpError(409, 'assistant_unavailable', 'The Anthropic SDK is not installed on the server.');
    if (provider === 'chatgpt' && !OPENAI_KEY) throw new HttpError(409, 'assistant_unavailable', 'ChatGPT is not set up on the server.');
    if (!S.rateLimit('brainstorm', 40, 3_600_000)) throw new HttpError(429, 'rate_limited', 'Brainstorm limit reached for this hour.');

    const input = Array.isArray(ctx.body.messages) ? ctx.body.messages : [];
    if (!input.length || input.length > 40) throw new HttpError(400, 'bad_request', 'Send between 1 and 40 messages.');
    const messages = input.map((m) => {
      if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string' || !m.content.trim() || m.content.length > 12_000) {
        throw new HttpError(400, 'bad_request', 'Each message needs a role and up to 12,000 characters of text.');
      }
      return { role: m.role, content: m.content };
    });
    if (messages[0].role !== 'user' || messages.at(-1).role !== 'user') throw new HttpError(400, 'bad_request', 'The conversation must start and end with your message.');
    const draft = S.cleanText(ctx.body.draft, 6000, '');
    const system = draft ? `${SYSTEM}\n\nThe owner's current draft settings:\n${draft}` : SYSTEM;
    if (provider === 'chatgpt') return askOpenAI(system, messages);

    try {
      const client = new Anthropic();
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium' },
        system,
        messages,
      });
      if (response.stop_reason === 'refusal') {
        return { reply: 'Claude declined to answer that. Try rephrasing what you want to build.', refused: true };
      }
      const reply = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      return { reply: reply || '(No text came back. Try again.)', truncated: response.stop_reason === 'max_tokens', model: response.model };
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) throw new HttpError(502, 'assistant_auth', 'The server has no valid Anthropic credentials. Run `ant auth login` on the server or set ANTHROPIC_API_KEY for it.');
      if (e instanceof Anthropic.PermissionDeniedError) throw new HttpError(502, 'assistant_auth', 'The Anthropic credentials on the server are not allowed to use this model.');
      if (e instanceof Anthropic.RateLimitError) throw new HttpError(502, 'assistant_busy', 'Anthropic rate limit reached. Try again in a minute.');
      if (e instanceof Anthropic.APIConnectionError) throw new HttpError(502, 'assistant_offline', 'The server could not reach the Anthropic API.');
      if (e instanceof Anthropic.APIError) throw new HttpError(502, 'assistant_error', `Anthropic API error ${e.status ?? ''}`.trim());
      // A missing credential surfaces as a plain Error from the client constructor.
      throw new HttpError(502, 'assistant_auth', 'The server has no Anthropic credentials. Run `ant auth login` on the server or set ANTHROPIC_API_KEY for it.');
    }
  });
}
