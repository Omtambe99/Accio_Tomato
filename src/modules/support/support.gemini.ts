import {
  ApiError,
  type Content,
  FunctionCallingConfigMode,
  type GenerateContentParameters,
  type GenerateContentResponse,
  GoogleGenAI,
} from '@google/genai';
import { env } from '../../config/env.js';
import { proxyFetch } from './proxy.js';
import { ProviderError, type StartConversation, SYSTEM_INSTRUCTION, TOOL_SPECS } from './support.model.js';

export type Generate = (
  request: GenerateContentParameters,
) => Promise<Pick<GenerateContentResponse, 'candidates' | 'functionCalls' | 'text'>>;

let client: GoogleGenAI | undefined;
const callGemini: Generate = (request) => {
  client ??= new GoogleGenAI({ apiKey: env.GEMINI_API_KEY!, httpOptions: { fetch: proxyFetch() } });
  return client.models.generateContent(request).catch((err: unknown) => {
    throw err instanceof ApiError ? new ProviderError(`Gemini: ${err.message.slice(0, 300)}`, err.status) : err;
  });
};

const functionDeclarations = TOOL_SPECS.map(({ name, description, parameters }) => ({
  name,
  description,
  parametersJsonSchema: parameters,
}));

export const gemini =
  (generate: Generate = callGemini): StartConversation =>
  (prompt) => {
    const contents: Content[] = [{ role: 'user', parts: [{ text: prompt }] }];
    return {
      async next({ mustCallTool, signal }) {
        const mode = mustCallTool ? FunctionCallingConfigMode.ANY : FunctionCallingConfigMode.AUTO;
        const response = await generate({
          model: env.GEMINI_MODEL,
          contents,
          config: {
            abortSignal: signal,
            systemInstruction: SYSTEM_INSTRUCTION,
            tools: [{ functionDeclarations }],
            toolConfig: { functionCallingConfig: { mode } },
          },
        });
        // The model's turn goes back unchanged, including any thought signatures it carries.
        const turn = response.candidates?.[0]?.content;
        if (turn) contents.push(turn);
        return {
          calls: (response.functionCalls ?? []).map(({ id, name }) => ({ id, name: name ?? '' })),
          text: response.text,
        };
      },
      addToolResults(results) {
        contents.push({
          role: 'user',
          parts: results.map(({ id, name, output }) => ({
            // Through JSON, so dates reach the model as text.
            functionResponse: { id, name, response: { output: JSON.parse(JSON.stringify(output)) as unknown } },
          })),
        });
      },
    };
  };
