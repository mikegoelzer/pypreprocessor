/**
 * foldingProvider.ts
 *
 * Folds expanded regions (`# [EXPANDED] TRACE_X(key)` → `# [/EXPANDED] …`)
 * so they collapse back to the single call line when the user folds.
 */

import * as vscode from 'vscode';
import { findMacroSites, isGeneratedFile } from './macroExpander';

export class MacroFoldingRangeProvider implements vscode.FoldingRangeProvider {
    provideFoldingRanges(document: vscode.TextDocument): vscode.FoldingRange[] {
        if (isGeneratedFile(document)) { return []; }
        const ranges: vscode.FoldingRange[] = [];
        for (const site of findMacroSites(document)) {
            if (site.beginLine === null || site.endLine === null) { continue; }
            const start = site.callLine ?? site.beginLine;
            ranges.push(new vscode.FoldingRange(start, site.endLine, vscode.FoldingRangeKind.Region));
        }
        return ranges;
    }
}
