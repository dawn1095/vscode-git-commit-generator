import * as vscode from 'vscode';
import { ConfigManager } from './config';
import { ApiClient, ApiModelInfo, applyModelEnumToManifest } from './api';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LLMManager } from './llm';
import { CommitStyle } from './types';
import { LogManager } from './logger';
import { NotificationManager } from './notifications';

async function syncApiModels(context: vscode.ExtensionContext): Promise<void> {
  const translation = ConfigManager.getTranslation();
  const config = vscode.workspace.getConfiguration('gitCommitGenerator');
  const settings = ApiClient.getSettings();

  if (!settings.baseUrl) {
    const openSettings = await vscode.window.showWarningMessage(
      translation.messages.apiBaseUrlMissing,
      translation.messages.openSettings
    );
    if (openSettings === translation.messages.openSettings) {
      await openExtensionSettings();
    }
    return;
  }

  let models: ApiModelInfo[] = [];
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: translation.messages.syncingApiModels,
      cancellable: false
    },
    async () => {
      try {
        models = await ApiClient.listModels(settings);
      } catch (error) {
        NotificationManager.showError(
          translation.messages.errorSyncingApiModels,
          'Syncing gateway models failed',
          error
        );
      }
    }
  );

  if (models.length === 0) {
    return;
  }

  // 当前配置值不在网关列表时一并并入 enum，避免设置 UI 报无效值
  const ids = [...models.map((model) => model.id)];
  if (settings.model && !ids.includes(settings.model)) {
    ids.push(settings.model);
  }

  if (context.extensionMode === vscode.ExtensionMode.Production) {
    try {
      const manifestPath = path.join(context.extensionPath, 'package.json');
      const { text, changed } = applyModelEnumToManifest(
        fs.readFileSync(manifestPath, 'utf8'),
        ids
      );
      if (changed) {
        fs.writeFileSync(manifestPath, text);
        const choice = await vscode.window.showInformationMessage(
          translation.messages.apiModelsSynced.replace('{0}', String(ids.length)),
          translation.messages.reloadWindow,
          translation.messages.selectApiModelNow
        );
        if (choice === translation.messages.reloadWindow) {
          await vscode.commands.executeCommand('workbench.action.reloadWindow');
          return;
        }
        if (choice !== translation.messages.selectApiModelNow) {
          return;
        }
      }
    } catch (error) {
      // 安装目录只读等场景：下拉无法改写，仍可继续用 QuickPick 选择
      LogManager.warn(`Cannot rewrite the installed manifest model enum: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const current = settings.model;
  const items = models.map((model) => ({
    label: model.name ?? model.id,
    description: model.id === current ? `$(check) ${model.id}` : model.id,
    detail: [model.owner, model.contextLength ? `${model.contextLength.toLocaleString()} tokens` : undefined]
      .filter(Boolean)
      .join(' · '),
    modelId: model.id
  }));

  const selected = await vscode.window.showQuickPick(items, {
    title: translation.messages.apiModelsTitle.replace('{0}', String(models.length)),
    placeHolder: translation.messages.selectApiModel,
    ignoreFocusOut: true,
    matchOnDescription: true,
    matchOnDetail: true
  });

  if (!selected) {
    LogManager.info(`Gateway model list synced (${models.length} models), no selection made`);
    return;
  }

  await config.update('api.model', selected.modelId, apiModelTarget(config));
  LogManager.info(`Gateway model selected (${selected.modelId})`);
}

export const EXTENSION_SETTINGS_QUERY = '@ext:dawn1095.vscode-llm-api-git-commit-generator';

async function openExtensionSettings(): Promise<void> {
  await vscode.commands.executeCommand(
    'workbench.action.openSettings',
    EXTENSION_SETTINGS_QUERY
  );
}

// Warn that no language models are available and offer follow-up actions
async function showNoModelsWarning(): Promise<void> {
  const translation = ConfigManager.getTranslation();
  const result = await vscode.window.showWarningMessage(
    translation.messages.noModelsWithCopilot,
    translation.messages.installCopilot,
    translation.messages.openSettings
  );

  if (result === translation.messages.installCopilot) {
    await vscode.commands.executeCommand(
      'vscode.open',
      vscode.Uri.parse('vscode:extension/GitHub.copilot')
    );
  } else if (result === translation.messages.openSettings) {
    await openExtensionSettings();
  }
}

function apiModelTarget(config: vscode.WorkspaceConfiguration): vscode.ConfigurationTarget {
  const inspected = config.inspect<string>('api.model');
  if (inspected?.workspaceFolderValue !== undefined) {
    return vscode.ConfigurationTarget.WorkspaceFolder;
  }
  if (inspected?.workspaceValue !== undefined) {
    return vscode.ConfigurationTarget.Workspace;
  }
  return vscode.ConfigurationTarget.Global;
}

// Style definitions with categories for QuickPick
interface StyleDefinition {
  id: CommitStyle;
  label: string;
  format: string;
  category: string;
}

const styles: StyleDefinition[] = [
  // Popular
  { id: 'conventional', label: 'Conventional Commits', format: 'type: description', category: 'popular' },
  { id: 'angular', label: 'Angular/Google', format: 'type(scope): description', category: 'popular' },
  { id: 'atom', label: 'Atom Editor', format: ':emoji: description', category: 'popular' },
  { id: 'eslint', label: 'ESLint', format: 'Tag: Description', category: 'popular' },
  // Framework
  { id: 'ember', label: 'Ember.js', format: '[TAG] short description', category: 'framework' },
  { id: 'graphql', label: 'GraphQL', format: 'description (type)', category: 'framework' },
  { id: 'rails', label: 'Ruby on Rails', format: '[Tag] description', category: 'framework' },
  { id: 'symfony', label: 'Symfony', format: '[Type] Description', category: 'framework' },
  // DevOps & Tools
  { id: 'bitbucket', label: 'Bitbucket', format: 'JIRA-123: description', category: 'devops' },
  { id: 'docker', label: 'Docker', format: 'scope: description', category: 'devops' },
  { id: 'karma', label: 'Karma Runner', format: 'type(scope): description', category: 'devops' },
  // System
  { id: 'jquery', label: 'jQuery', format: 'Component: Short description', category: 'system' },
  { id: 'linux', label: 'Linux Kernel', format: 'subsystem: description', category: 'system' },
  // Specialized
  { id: 'semantic', label: 'Semantic Versioning', format: 'type: description (closes #X)', category: 'specialized' },
  // Minimal
  { id: 'plain', label: 'Plain Simple', format: 'Description', category: 'minimal' },
];

// Group styles by category
function groupStylesByCategory(styles: StyleDefinition[]): Map<string, StyleDefinition[]> {
  const grouped = new Map<string, StyleDefinition[]>();
  const categoryOrder = ['popular', 'framework', 'devops', 'system', 'specialized', 'minimal'];
  
  categoryOrder.forEach(cat => {
    const categoryStyles = styles.filter(s => s.category === cat);
    if (categoryStyles.length > 0) {
      grouped.set(cat, categoryStyles);
    }
  });
  
  return grouped;
}

export function registerConfigCommands(context: vscode.ExtensionContext): void {
  // Command to select language model
  const selectModelDisposable = vscode.commands.registerCommand(
    'git-commit-generator.selectModel',
    async () => {
      const translation = ConfigManager.getTranslation();
      const config = vscode.workspace.getConfiguration('gitCommitGenerator');
      
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: translation.messages.fetchingModels,
          cancellable: false
        },
        async (progress) => {
          try {
            // Get all available models
            const allModels = await vscode.lm.selectChatModels({});
            
            if (allModels.length === 0) {
              await showNoModelsWarning();
              return;
            }

            progress.report({ increment: 50, message: translation.messages.buildingModelList });

            // Map models to QuickPick items
            const modelItems = allModels.map(model => ({
              label: model.name,
              description: `${model.vendor} · ${model.family}`,
              detail: `${model.maxInputTokens.toLocaleString()} input tokens`,
              model: model
            }));

            progress.report({ increment: 50, message: translation.messages.showingModelSelection });

            const selected = await vscode.window.showQuickPick(modelItems, {
              placeHolder: translation.messages.selectLanguageModel,
              title: translation.messages.modelsAvailableTitle.replace('{0}', String(allModels.length)),
              ignoreFocusOut: true,
              matchOnDescription: true,
              matchOnDetail: true
            });

            if (selected) {
              await config.update('modelFamily', selected.model.family, true);
              await ConfigManager.setModelId(selected.model.id);
              LLMManager.clearModelCache();
              LogManager.info(`Language model selected (${selected.model.vendor}:${selected.model.id})`);
            }
          } catch (error) {
            NotificationManager.showError(
              translation.messages.errorFetchingModels,
              'Fetching available language models failed',
              error
            );
          }
        }
      );
    }
  );

  // Command to open settings
  const openSettingsDisposable = vscode.commands.registerCommand(
    'git-commit-generator.openSettings',
    () => openExtensionSettings()
  );

  // Command to sync the gateway model list from the settings page
  const syncApiModelsDisposable = vscode.commands.registerCommand(
    'git-commit-generator.syncApiModels',
    () => syncApiModels(context)
  );

  // Command to refresh/check available models and open selector
  const refreshModelsDisposable = vscode.commands.registerCommand(
    'git-commit-generator.refreshModels',
    async () => {
      const translation = ConfigManager.getTranslation();
      // Clear the cache once to force a fresh model fetch
      LLMManager.clearModelCache();

      let refreshed = false;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: translation.messages.refreshingModels,
          cancellable: false
        },
        async () => {
          try {
            const models = await vscode.lm.selectChatModels({});

            if (models.length === 0) {
              await showNoModelsWarning();
              return;
            }

            // Populate the cache with the freshly fetched models
            LLMManager.cacheModels(models);
            refreshed = true;

            LogManager.info('Available language models refreshed');
          } catch (error) {
            NotificationManager.showError(
              translation.messages.errorRefreshingModels,
              'Refreshing available language models failed',
              error
            );
          }
        }
      );

      // Open the model selector after a successful refresh
      if (refreshed) {
        await vscode.commands.executeCommand('git-commit-generator.selectModel');
      }
    }
  );

  // Command to select commit style
  const selectStyleDisposable = vscode.commands.registerCommand(
    'git-commit-generator.selectStyle',
    async () => {
      const config = vscode.workspace.getConfiguration('gitCommitGenerator');
      const currentStyle = config.get<string>('style', 'conventional') as CommitStyle;
      const translation = ConfigManager.getTranslation();
      
      const groupedStyles = groupStylesByCategory(styles);
      const categoryNames: Record<string, string> = {
        popular: translation.categories.popular,
        framework: translation.categories.framework,
        devops: translation.categories.devops,
        system: translation.categories.system,
        specialized: translation.categories.specialized,
        minimal: translation.categories.minimal,
      };
      
      const quickPickItems: (vscode.QuickPickItem & { styleId?: CommitStyle })[] = [];
      
      groupedStyles.forEach((categoryStyles, categoryKey) => {
        // Add category header
        quickPickItems.push({
          label: categoryNames[categoryKey] || categoryKey,
          kind: vscode.QuickPickItemKind.Separator
        });
        
        // Add styles in this category
        categoryStyles.forEach(style => {
          quickPickItems.push({
            label: style.label,
            description: style.format,
            detail: style.id === currentStyle ? `$(check) ${translation.messages.currentStyle.replace('{0}', style.label)}` : '',
            styleId: style.id
          });
        });
      });
      
      const selected = await vscode.window.showQuickPick(quickPickItems, {
        placeHolder: translation.messages.selectStyle,
        title: translation.messages.selectStyleTitle,
        ignoreFocusOut: true,
        matchOnDescription: true
      });
      
      if (selected?.styleId) {
        await config.update('style', selected.styleId, true);
        LogManager.info(`Commit style selected (${selected.styleId})`);
      }
    }
  );

  // Command to toggle gitmojis
  const toggleGitmojisDisposable = vscode.commands.registerCommand(
    'git-commit-generator.toggleGitmojis',
    async () => {
      const config = vscode.workspace.getConfiguration('gitCommitGenerator');
      const currentValue = config.get<boolean>('useGitmojis', true);
      const translation = ConfigManager.getTranslation();
      
      const newValue = !currentValue;
      await config.update('useGitmojis', newValue, true);
      LogManager.info(`Gitmojis ${newValue ? 'enabled' : 'disabled'}`);
    }
  );

  context.subscriptions.push(
    selectModelDisposable,
    openSettingsDisposable,
    syncApiModelsDisposable,
    refreshModelsDisposable,
    selectStyleDisposable,
    toggleGitmojisDisposable
  );
}
