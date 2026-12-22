// SPDX-License-Identifier: AGPL-3.0-or-later
// Optional in-app brainstorming with Claude while drafting a project.
//
// Off unless the owner installs the official SDK (`npm install @anthropic-ai/sdk`)
// and gives the SERVER credentials (`ant auth login`, or ANTHROPIC_API_KEY in its
// environment). The key never passes through the browser and is never stored by
// this app. The only outbound destination is the Anthropic API.
import * as S from './security.js';
import { HttpError } from './security.js';

const MODEL = process.env.EG_CLAUDE_MODEL || 'claude-opus-5-5';

const SYSTEM = `You are the design partner inside Enriched Gravity, an open-source, self-hosted hub for automated, energy-efficient hydroponic farms and off-grid systems. The owner is drafting a new project and wants help deciding how ambitious to make it and what to ask for.

Projects range from a single valve metering water out of a small tank to a fully automated off-grid tiny house with hydroponics, solar, batteries and smart-home functions. Help the owner find the scale that fits their space, budget, skills and time, and spark ideas they may not have considered (gravity-fed water, rainwater capture, heat reuse, fail-safe behaviour, manual overrides).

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

export function registerAi(route) {
  route('GET', '/api/ai/assistant', { auth: 'session' }, async () => ({ available: !!(await loadSdk()), model: MODEL }));

  route('POST', '/api/ai/brainstorm', { auth: 'session', limit: 160 * 1024 }, async (ctx) => {
    const Anthropic = await loadSdk();
    if (!Anthropic) throw new HttpError(409, 'assistant_unavailable', 'The Anthropic SDK is not installed on the server.');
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

    try {
      const client = new Anthropic();
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium' },
        system: draft ? `${SYSTEM}\n\nThe owner's current draft settings:\n${draft}` : SYSTEM,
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
