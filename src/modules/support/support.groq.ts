import { z } from 'zod';
import { env } from '../../config/env.js';
import { proxyFetch } from './proxy.js';
import { ProviderError, type StartConversation, SYSTEM_INSTRUCTION, TOOL_SPECS } from './support.model.js';

const URL = 'https://api.groq.com/openai/v1/chat/completions';

const replySchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.looseObject({
          content: z.string().nullish(),
          tool_calls: z.array(z.looseObject({ id: z.string(), function: z.looseObject({ name: z.string() }) })).nullish(),
        }),
      }),
    )
    .min(1),
});

const tools = TOOL_SPECS.map((spec) => ({ type: 'function', function: spec }));

export const groq =
  (send: typeof fetch = (proxyFetch() ?? fetch) as typeof fetch): StartConversation =>
  (prompt) => {
    const messages: object[] = [
      { role: 'system', content: SYSTEM_INSTRUCTION },
      { role: 'user', content: prompt },
    ];
    return {
      async next({ mustCallTool, signal }) {
        const response = await send(URL, {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
          body: JSON.stringify({
            model: env.GROQ_MODEL,
            messages,
            tools,
            tool_choice: mustCallTool ? 'required' : 'auto',
            temperature: 0.2,
          }),
        });
        if (!response.ok) {
          const retryAfter = Number(response.headers.get('retry-after'));
          throw new ProviderError(
            `Groq returned ${response.status}: ${(await response.text()).slice(0, 300)}`,
            response.status,
            retryAfter > 0 ? retryAfter * 1000 : undefined,
          );
        }
        const { message } = replySchema.parse(await response.json()).choices[0]!;
        const toolCalls = message.tool_calls ?? [];
        messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: message.tool_calls ?? undefined });
        return {
          calls: toolCalls.map((call) => ({ id: call.id, name: call.function.name })),
          text: message.content ?? undefined,
        };
      },
      addToolResults(results) {
        for (const { id, name, output } of results) {
          messages.push({ role: 'tool', tool_call_id: id, name, content: JSON.stringify(output) });
        }
      },
    };
  };
