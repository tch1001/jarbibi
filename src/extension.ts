// Extension entry point. Wires the LayoutStore (persistent), registers all
// commands, and disposes of them at deactivation.
//
// Activation is implicit: VS Code activates the first time the user runs one
// of our commands. We deliberately do NOT set startup-side activation events
// — the extension does no work until the user asks for a diagram.

import * as vscode from 'vscode';
import { setExtensionUri as setTsExtensionUri } from './graph/treeSitterRuntime.js';
import { log, showChannel } from './log.js';
import { showCallGraph } from './commands/showCallGraph.js';
import { showClassHierarchy } from './commands/showClassHierarchy.js';
import { showTypeRelations } from './commands/showTypeRelations.js';
import { showSequenceDiagram } from './commands/showSequenceDiagram.js';
import { showCodeMap } from './commands/showCodeMap.js';
import { diagnoseLsp } from './commands/diagnoseLsp.js';
import { viewLayoutCache, clearLayoutCache } from './commands/cacheCommands.js';
import { LayoutStore } from './storage/LayoutStore.js';

export function activate(context: vscode.ExtensionContext): void {
  const extensionUri = context.extensionUri;
  const layoutStore = new LayoutStore(context.globalState);
  setTsExtensionUri(extensionUri);
  log('ext', `activated. extensionUri=${extensionUri.fsPath}`);

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'jarbibi.showOutgoingCallGraph',
      () => showCallGraph(extensionUri, layoutStore, 'outgoing'),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showIncomingCallGraph',
      () => showCallGraph(extensionUri, layoutStore, 'incoming'),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showClassHierarchy',
      () => showClassHierarchy(extensionUri, layoutStore),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showTypeRelations',
      () => showTypeRelations(extensionUri, layoutStore),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showSequenceDiagram',
      () => showSequenceDiagram(extensionUri),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showCodeMap',
      () => showCodeMap(extensionUri, layoutStore),
    ),
    vscode.commands.registerCommand(
      'jarbibi.diagnoseLsp',
      () => diagnoseLsp(),
    ),
    vscode.commands.registerCommand(
      'jarbibi.viewLayoutCache',
      () => viewLayoutCache(layoutStore),
    ),
    vscode.commands.registerCommand(
      'jarbibi.clearLayoutCache',
      () => clearLayoutCache(layoutStore),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showLogs',
      () => showChannel(),
    ),
  );
}

export function deactivate(): void {
  // Webview panels' lifetimes are tracked via context.subscriptions; nothing extra to do.
}
