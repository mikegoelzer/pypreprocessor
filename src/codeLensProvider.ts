/**
 * codeLensProvider.ts
 *
 * CodeLens actions above macro lines:
 *   - Expand  (on unexpanded `# TRACE_X(...)`)
 *   - Collapse (on an expanded region)
 *   - Registry status (click to open the trace_registry.py)
 *
 * Only renders when a parseable `trace_registry.py` is present in the same
 * directory as the document; otherwise returns nothing so the extension stays
 * silent in unrelated Python files.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { findMacroSites, isExpanded, isGeneratedFile, MacroSite } from './macroExpander';
import { loadRegistry, Registry } from './registryParser';

export class MacroCodeLensProvider implements vscode.CodeLensProvider {
    private _onDidChangeCodeLenses = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this._onDidChangeCodeLenses.event;

    refresh(): void {
        this._onDidChangeCodeLenses.fire();
    }

    provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
        const config = vscode.workspace.getConfiguration('pypreprocessor');
        if (!config.get<boolean>('enableCodeLens', true)) { return []; }
        if (isGeneratedFile(document)) { return []; }

        const registry = loadRegistry(document.uri.fsPath);
        if (!registry) { return []; }

        const sites = findMacroSites(document);
        if (sites.length === 0) { return []; }

        const lenses: vscode.CodeLens[] = [];
        for (const site of sites) {
            const anchor = site.callLine ?? site.beginLine;
            if (anchor === null) { continue; }
            const range = document.lineAt(anchor).range;
            this.addActionLens(lenses, range, document.uri, site);
            this.addRegistryLens(lenses, range, registry, site);
        }
        return lenses;
    }

    private addActionLens(
        lenses: vscode.CodeLens[],
        range: vscode.Range,
        uri: vscode.Uri,
        site: MacroSite
    ): void {
        if (isExpanded(site)) {
            lenses.push(
                new vscode.CodeLens(range, {
                    title: '$(fold) Collapse macro',
                    command: 'pypreprocessor.collapseMacro',
                    arguments: [uri, site.callLine ?? site.beginLine],
                })
            );
        } else if (site.callLine !== null) {
            lenses.push(
                new vscode.CodeLens(range, {
                    title: '$(arrow-right) Expand macro',
                    command: 'pypreprocessor.expandMacro',
                    arguments: [uri, site.callLine],
                })
            );
        }
    }

    private addRegistryLens(
        lenses: vscode.CodeLens[],
        range: vscode.Range,
        registry: Registry,
        site: MacroSite
    ): void {
        const mapKey = `${site.kind.toLowerCase()}:${site.key}`;
        const hasEntry = registry.entries.has(mapKey);
        const fileLabel = path.basename(registry.filePath);
        lenses.push(
            new vscode.CodeLens(range, {
                title: hasEntry
                    ? `$(check) Registry: ${fileLabel}`
                    : `$(warning) Not found in ${fileLabel}`,
                command: 'vscode.open',
                arguments: [vscode.Uri.file(registry.filePath)],
            })
        );
    }
}
