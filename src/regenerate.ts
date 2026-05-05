/**
 * regenerate.ts
 *
 * After a Python source file is saved, optionally invoke an external command
 * to regenerate its `*_generated.py` sibling (pyretire's `expand_module()`
 * or equivalent). The command is user-configured; we just spawn it,
 * substitute `${file}` with the saved file's absolute path, and tee output
 * into the PyPreprocessor Output channel.
 *
 * Writes are cheap-to-skip downstream — pyretire's `expand_module(force=True)`
 * only touches the output file when its bytes would change — so we can safely
 * invoke this on every save without flapping mtimes or file watchers.
 */

import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as path from 'path';
import * as log from './log';

/** In-flight regenerate PIDs per URI; skip re-entrant invocations. */
const inflight = new Map<string, cp.ChildProcess>();

/**
 * Fire the configured regenerate command for the saved document. Returns
 * immediately; stdout/stderr are streamed into the log channel.
 *
 * Silently does nothing if:
 *   - no `pypreprocessor.regenerateCommand` is configured,
 *   - the file is a `_generated.py` (would cause an infinite regen loop),
 *   - an identical regen for this URI is already running.
 */
export function regenerateForSavedDocument(document: vscode.TextDocument): void {
    if (document.languageId !== 'python') { return; }
    const fsPath = document.uri.fsPath;
    if (fsPath.endsWith('_generated.py')) { return; }

    const config = vscode.workspace.getConfiguration('pypreprocessor');
    const template = config.get<string>('regenerateCommand', '').trim();
    if (!template) { return; }

    const command = template.replace(/\$\{file\}/g, fsPath);
    const uriKey = document.uri.toString();

    const prior = inflight.get(uriKey);
    if (prior && prior.exitCode === null) {
        log.info(`regenerate: skipping — previous run for ${path.basename(fsPath)} still in flight`);
        return;
    }

    log.info(`regenerate: $ ${command}`);
    const cwd =
        vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath ??
        path.dirname(fsPath);

    const child = cp.spawn(command, {
        cwd,
        shell: true,
        env: process.env,
    });
    inflight.set(uriKey, child);

    child.stdout?.on('data', (d: Buffer) => {
        const s = d.toString().trimEnd();
        if (s) { log.info(`regenerate[out]: ${s}`); }
    });
    child.stderr?.on('data', (d: Buffer) => {
        const s = d.toString().trimEnd();
        if (s) { log.warn(`regenerate[err]: ${s}`); }
    });
    child.on('error', (err) => {
        log.error(`regenerate: failed to launch "${command}"`, err);
        inflight.delete(uriKey);
    });
    child.on('exit', (code, signal) => {
        inflight.delete(uriKey);
        if (code === 0) {
            log.info(`regenerate: done (${path.basename(fsPath)})`);
        } else {
            log.warn(
                `regenerate: exited with ${code ?? 'signal ' + signal} ` +
                `for ${path.basename(fsPath)}`
            );
        }
    });
}
