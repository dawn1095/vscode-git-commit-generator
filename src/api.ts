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
const MODELS_TIMEOUT_MS = 15_000;
// Rough characters-per-token ratio used to size prompts for backends whose
// exact tokenizer is unavailable.
const CHARS_PER_TOKEN = 3.5;

export interface ApiModelInfo {
  id: string;
  name?: string;
  owner?: string;
  contextLength?: number;
}

function stringField(record: object, key: string): string | undefined {
  if (!(key in record)) {
    return undefined;
  }
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Parse an OpenAI-compatible `/models` payload into a de-duplicated list.
 * Kept as a pure function so shape tolerance is testable without a gateway.
 */
export function parseModelListResponse(payload: unknown): ApiModelInfo[] {
  if (typeof payload !== 'object' || payload === null || !('data' in payload)) {
    return [];
  }

  const data = payload.data;
  if (!Array.isArray(data)) {
    return [];
  }

  const seen = new Set<string>();
  const models: ApiModelInfo[] = [];

  for (const entry of data) {
    if (typeof entry !== 'object' || entry === null || !('id' in entry)) {
      continue;
    }
    const id = stringField(entry, 'id');
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);

    let contextLength: number | undefined;
    if ('context_length' in entry && typeof entry.context_length === 'number') {
      contextLength = entry.context_length;
    } else if ('max_input_tokens' in entry && typeof entry.max_input_tokens === 'number') {
      contextLength = entry.max_input_tokens;
    }

    models.push({
      id,
      name: stringField(entry, 'display_name')
        ?? stringField(entry, 'name')
        ?? stringField(entry, 'magpie_label'),
      owner: stringField(entry, 'owned_by'),
      contextLength,
    });
  }

  return models;
}

interface ManifestConfigurationProperty {
  enum?: string[];
}

interface ManifestConfigurationSection {
  properties?: Record<string, ManifestConfigurationProperty>;
}

interface ExtensionManifest {
  contributes?: {
    configuration?: ManifestConfigurationSection | ManifestConfigurationSection[];
  };
}

/**
 * Rewrite the api.model enum inside a packaged manifest so the Settings
 * dropdown reflects the gateway's live list after a window reload.
 * Structural cast is safe: the shape is our own packaged manifest.
 */
export function applyModelEnumToManifest(
  manifestText: string,
  ids: string[]
): { text: string; changed: boolean } {
  const manifest = JSON.parse(manifestText) as ExtensionManifest;
  const configuration = manifest.contributes?.configuration;
  if (!configuration) {
    return { text: manifestText, changed: false };
  }

  const sections = Array.isArray(configuration) ? configuration : [configuration];
  let property: ManifestConfigurationProperty | undefined;
  for (const section of sections) {
    const candidate = section.properties?.['gitCommitGenerator.api.model'];
    if (candidate) {
      property = candidate;
      break;
    }
  }
  if (!property) {
    return { text: manifestText, changed: false };
  }

  const currentEnum = Array.isArray(property.enum) ? property.enum : [];
  if (currentEnum.length === ids.length && currentEnum.every((id, index) => id === ids[index])) {
    return { text: manifestText, changed: false };
  }

  property.enum = [...ids];
  return { text: `${JSON.stringify(manifest, null, 2)}\n`, changed: true };
}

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
   * List the models the configured gateway currently exposes.
   */
  static async listModels(
    settings: ApiSettings,
    cancellationToken?: vscode.CancellationToken
  ): Promise<ApiModelInfo[]> {
    const url = `${settings.baseUrl}/models`;
    const headers: Record<string, string> = {};
    if (settings.apiKey) {
      headers['Authorization'] = `Bearer ${settings.apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS);
    const cancellation = cancellationToken?.onCancellationRequested(() => controller.abort());

    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new ApiError(`API ${response.status}: ${detail.slice(0, 300)}`);
      }

      const models = parseModelListResponse(await response.json());
      if (models.length === 0) {
        throw new ApiError('API returned no models');
      }
      return models;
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
