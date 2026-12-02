import * as vscode from 'vscode';
import { LogManager } from './logger';

export interface ApiSettings {
  baseUrl: string;
  model: string;
  apiKey: string;
  maxInputTokens: number;
}

/**
 * Raised for OpenAI-compatible backend failures so the caller can surface a
 * readable message instead of the generic generation error.
 */
export class ApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

const CHAT_TIMEOUT_MS = 60_000;
// Rough characters-per-token ratio used to size prompts for backends whose
// exact tokenizer is unavailable.
const CHARS_PER_TOKEN = 3.5;

/**
 * Minimal OpenAI-compatible chat client (no extra dependencies).
 */
export class ApiClient {
  static getSettings(): ApiSettings {
    const config = vscode.workspace.getConfiguration('gitCommitGenerator');
    const baseUrl = (config.get<string>('api.baseUrl', '') ?? '').trim().replace(/\/+$/, '');
    return {
      baseUrl,
      model: (config.get<string>('api.model', '') ?? '').trim(),
      apiKey: config.get<string>('api.key', '') ?? '',
      maxInputTokens: config.get<number>('api.maxInputTokens', 128000) || 128000,
    };
  }

  /**
   * The HTTP backend is used whenever both a base URL and a model are set.
   */
  static isEnabled(settings: ApiSettings = ApiClient.getSettings()): boolean {
    return settings.baseUrl.length > 0 && settings.model.length > 0;
  }

  /**
   * Approximate token counter compatible with the prompt-compression budget.
   */
  static tokenCounter(settings: ApiSettings): {
    maxInputTokens: number;
    countTokens(
      content: string | vscode.LanguageModelChatMessage,
      token?: vscode.CancellationToken
    ): Thenable<number>;
  } {
    return {
      maxInputTokens: settings.maxInputTokens,
      countTokens: (content: string | vscode.LanguageModelChatMessage) => {
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        return Promise.resolve(Math.ceil(text.length / CHARS_PER_TOKEN));
      },
    };
  }

  static async chat(
    userContent: string,
    settings: ApiSettings,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    cancellationToken?: vscode.CancellationToken
  ): Promise<string> {
    const url = `${settings.baseUrl}/chat/completions`;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (settings.apiKey) {
      headers['Authorization'] = `Bearer ${settings.apiKey}`;
    }

    const payload = {
      model: settings.model,
      messages: [{ role: 'user', content: userContent }],
      temperature: 0.2,
      stream: false,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CHAT_TIMEOUT_MS);
    const cancellation = cancellationToken?.onCancellationRequested(() => controller.abort());

    try {
      LogManager.info(`Requesting commit message from ${settings.baseUrl} (model: ${settings.model})`);

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new ApiError(`API ${response.status}: ${detail.slice(0, 300)}`);
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content;
      if (!content) {
        throw new ApiError('API returned an empty response');
      }

      progress?.report({ message: undefined });
      return content;
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      if (cancellationToken?.isCancellationRequested) {
        throw new vscode.CancellationError();
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new ApiError('API request timed out');
      }
      throw new ApiError(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
      cancellation?.dispose();
    }
  }
}
