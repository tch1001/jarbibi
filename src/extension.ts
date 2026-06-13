// Extension entry point. Registers commands and disposes of them at deactivation.
//
// Activation is implicit: VS Code activates the extension the first time the
// user runs one of our commands. We deliberately do NOT set startup-side
// activation events — the extension does no work until the user asks for a
// diagram.

import * as vscode from 'vscode';
import { showCallGraph } from './commands/showCallGraph.js';
import { showClassHierarchy } from './commands/showClassHierarchy.js';
import { showTypeRelations } from './commands/showTypeRelations.js';
import { diagnoseLsp } from './commands/diagnoseLsp.js';

export function activate(context: vscode.ExtensionContext): void {
  const extensionUri = context.extensionUri;

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'jarbibi.showOutgoingCallGraph',
      () => showCallGraph(extensionUri, 'outgoing'),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showIncomingCallGraph',
      () => showCallGraph(extensionUri, 'incoming'),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showClassHierarchy',
      () => showClassHierarchy(extensionUri),
    ),
    vscode.commands.registerCommand(
      'jarbibi.showTypeRelations',
      () => showTypeRelations(extensionUri),
    ),
    vscode.commands.registerCommand(
      'jarbibi.diagnoseLsp',
      () => diagnoseLsp(),
    ),
  );
}

export function deactivate(): void {
  // Webview panels and their disposables are tracked in DiagramPanel and torn
  // down via context.subscriptions; nothing extra to do here.
}
