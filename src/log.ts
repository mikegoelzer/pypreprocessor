/**
 * log.ts — shared OutputChannel for the extension.
 *
 * All diagnostics (info, warnings, errors) flow through here so the user can
 * inspect them from View → Output → "PyPreprocessor".
 */

import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;

export function getChannel(): vscode.OutputChannel {
    if (!channel) {
        channel = vscode.window.createOutputChannel('PyPreprocessor');
    }
    return channel;
}

function stamp(): string {
    return new Date().toISOString().slice(11, 23);
}

export function info(msg: string): void {
    getChannel().appendLine(`[${stamp()}] [info]  ${msg}`);
}

export function warn(msg: string): void {
    getChannel().appendLine(`[${stamp()}] [warn]  ${msg}`);
}

export function error(msg: string, err?: unknown): void {
    const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err ? String(err) : '';
    getChannel().appendLine(`[${stamp()}] [error] ${msg}${detail ? '\n' + detail : ''}`);
}

export function show(): void {
    getChannel().show(true);
}
