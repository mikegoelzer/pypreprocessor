/**
 * extension.ts — PyPreprocessor VS Code Extension
 *
 * Registers commands, providers, registry watchers, and the on-save sync
 * hook that mirrors edits inside `[EXPANDED]` regions back into
 * `trace_registry.py`.
 */

import * as vscode from 'vscode';
import * as path from 'path';

import { MacroFoldingRangeProvider } from './foldingProvider';
import { MacroCodeLensProvider } from './codeLensProvider';
import {
    findMacroSites,
    findSiteAtLine,
    expandMacroSite,
    collapseMacroSite,
    expandAllMacros,
    collapseAllMacros,
    isExpanded,
    isGeneratedFile,
    bypassSaveHooks,
} from './macroExpander';
import {
    invalidateRegistryCache,
    registryPathFor,
    watchRegistry,
} from './registryParser';
import { syncDocument } from './syncOnSave';
import { regenerateForSavedDocument } from './regenerate';
import * as log from './log';

export function activate(context: vscode.ExtensionContext): void {
    const version = (context.extension?.packageJSON?.version as string | undefined) ?? 'unknown';
    log.info(`PyPreprocessor ${version} activated`);

    const codeLensProvider = new MacroCodeLensProvider();
    const foldingProvider = new MacroFoldingRangeProvider();
    const PYTHON: vscode.DocumentSelector = { language: 'python' };

    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider(PYTHON, codeLensProvider),
        vscode.languages.registerFoldingRangeProvider(PYTHON, foldingProvider)
    );

    async function siteFromArgs(
        uri: vscode.Uri | undefined,
        lineArg: number | undefined
    ): Promise<{ document: vscode.TextDocument; line: number } | undefined> {
        const editor = vscode.window.activeTextEditor;
        const document = uri
            ? await vscode.workspace.openTextDocument(uri)
            : editor?.document;
        if (!document) { return undefined; }
        const line = lineArg ?? editor?.selection.active.line ?? 0;
        return { document, line };
    }

    context.subscriptions.push(
        vscode.commands.registerCommand(
            'pypreprocessor.expandMacro',
            async (uri?: vscode.Uri, lineArg?: number) => {
                const ctx = await siteFromArgs(uri, lineArg);
                if (!ctx) { return; }
                const site = findSiteAtLine(findMacroSites(ctx.document), ctx.line);
                if (!site) {
                    vscode.window.showWarningMessage('PyPreprocessor: No macro at cursor.');
                    return;
                }
                await expandMacroSite(ctx.document, site);
                codeLensProvider.refresh();
            }
        ),
        vscode.commands.registerCommand(
            'pypreprocessor.collapseMacro',
            async (uri?: vscode.Uri, lineArg?: number) => {
                const ctx = await siteFromArgs(uri, lineArg);
                if (!ctx) { return; }
                const site = findSiteAtLine(findMacroSites(ctx.document), ctx.line);
                if (!site) {
                    vscode.window.showWarningMessage('PyPreprocessor: No macro at cursor.');
                    return;
                }
                await collapseMacroSite(ctx.document, site);
                codeLensProvider.refresh();
            }
        ),
        vscode.commands.registerCommand('pypreprocessor.expandAllMacros', async () => {
            const doc = vscode.window.activeTextEditor?.document;
            if (!doc || doc.languageId !== 'python') {
                vscode.window.showWarningMessage('PyPreprocessor: Open a Python file first.');
                return;
            }
            await expandAllMacros(doc);
            codeLensProvider.refresh();
        }),
        vscode.commands.registerCommand('pypreprocessor.collapseAllMacros', async () => {
            const doc = vscode.window.activeTextEditor?.document;
            if (!doc || doc.languageId !== 'python') {
                vscode.window.showWarningMessage('PyPreprocessor: Open a Python file first.');
                return;
            }
            await collapseAllMacros(doc);
            codeLensProvider.refresh();
        }),
        vscode.commands.registerCommand('pypreprocessor.reloadRegistry', () => {
            invalidateRegistryCache();
            codeLensProvider.refresh();
            log.info('registry cache cleared');
            vscode.window.showInformationMessage('PyPreprocessor: Registry cache cleared.');
        }),
        vscode.commands.registerCommand('pypreprocessor.showLog', () => {
            log.show();
        })
    );

    // ── Registry file watching ────────────────────────────────────────
    const registryWatchers = new Map<string, vscode.Disposable>();

    function ensureRegistryWatcher(document: vscode.TextDocument): void {
        if (document.languageId !== 'python') { return; }
        const registryPath = registryPathFor(document.uri.fsPath);
        const dir = path.dirname(registryPath);
        if (registryWatchers.has(dir)) { return; }
        const watcher = watchRegistry(registryPath, () => codeLensProvider.refresh());
        registryWatchers.set(dir, watcher);
        context.subscriptions.push(watcher);
    }

    for (const doc of vscode.workspace.textDocuments) {
        ensureRegistryWatcher(doc);
    }

    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument(ensureRegistryWatcher),
        vscode.workspace.onDidCloseTextDocument((doc) => {
            const dir = path.dirname(registryPathFor(doc.uri.fsPath));
            const stillOpen = vscode.workspace.textDocuments.some(
                (d) =>
                    d !== doc &&
                    d.languageId === 'python' &&
                    path.dirname(registryPathFor(d.uri.fsPath)) === dir
            );
            if (!stillOpen) {
                const w = registryWatchers.get(dir);
                if (w) {
                    w.dispose();
                    registryWatchers.delete(dir);
                }
            }
        }),
        vscode.workspace.onDidChangeTextDocument((e) => {
            if (e.document.languageId === 'python') { codeLensProvider.refresh(); }
        }),
        // ── Strip [EXPANDED] blocks before save ────────────────────────
        // Sync edits to the registry while expansions are still in the
        // document, then provide TextEdits that strip the [EXPANDED]…
        // [/EXPANDED] blocks so the file on disk never contains them.
        // This prevents the external preprocessor from seeing duplicate
        // expansions.
        //
        // When `bypassSaveHooks` contains the URI, this is an internal
        // "silent save" from expand/collapse to clear the dirty indicator
        // — skip the strip so the expanded content persists on disk.
        vscode.workspace.onWillSaveTextDocument((e) => {
            if (e.document.languageId !== 'python') { return; }
            if (isGeneratedFile(e.document)) { return; }

            const uriKey = e.document.uri.toString();
            if (bypassSaveHooks.has(uriKey)) {
                // Internal save — don't strip or sync.
                return;
            }

            const sites = findMacroSites(e.document).filter(isExpanded);
            if (sites.length === 0) { return; }

            e.waitUntil(
                (async () => {
                    // Mirror edits back to registry while content is available
                    try {
                        await syncDocument(e.document);
                    } catch (err) {
                        log.error(`sync failed for ${e.document.uri.fsPath}`, err);
                    }

                    // Build delete edits for every [EXPANDED]…[/EXPANDED] block
                    const edits: vscode.TextEdit[] = [];
                    for (const site of sites) {
                        if (site.beginLine === null || site.endLine === null) { continue; }
                        edits.push(
                            vscode.TextEdit.delete(
                                new vscode.Range(
                                    new vscode.Position(site.beginLine, 0),
                                    new vscode.Position(site.endLine + 1, 0)
                                )
                            )
                        );
                    }
                    return edits;
                })()
            );
        }),
        // When `bypassSaveHooks` contains the URI, this is an internal
        // save — skip regeneration.
        vscode.workspace.onDidSaveTextDocument(async (doc) => {
            const uriKey = doc.uri.toString();
            if (bypassSaveHooks.has(uriKey)) {
                bypassSaveHooks.delete(uriKey);
                return;
            }
            try {
                regenerateForSavedDocument(doc);
            } catch (err) {
                log.error(`regenerate dispatch failed for ${doc.uri.fsPath}`, err);
            }
        })
    );
}

export function deactivate(): void {
    // Disposables in context.subscriptions are cleaned up automatically.
}
