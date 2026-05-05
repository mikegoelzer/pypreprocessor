/**
 * Minimal `vscode` API stub for running parser tests under plain Node.
 *
 * Only implements the surface actually touched by registryParser + log +
 * macroExpander.expansionLines / resolveEntryBody. Anything not covered
 * throws loudly so the test fails instead of silently no-oping.
 */

type Disposable = { dispose(): void };

interface OutputChannel {
    appendLine(s: string): void;
    show(preserveFocus?: boolean): void;
    dispose(): void;
}

function outputChannel(): OutputChannel {
    return {
        appendLine: (s: string) => {
            if (process.env.PYPRE_TEST_VERBOSE) { console.log(s); }
        },
        show: () => { /* no-op */ },
        dispose: () => { /* no-op */ },
    };
}

export const window = {
    createOutputChannel: (_name: string) => outputChannel(),
    showWarningMessage: (_msg: string) => { /* no-op */ },
    showErrorMessage: (_msg: string) => { /* no-op */ },
    showInformationMessage: (_msg: string) => { /* no-op */ },
};

export const workspace = {
    getConfiguration: (_section?: string) => ({
        get: <T>(_key: string): T | undefined => undefined,
    }),
    createFileSystemWatcher: (_pattern: unknown): Disposable & {
        onDidChange: (_cb: () => void) => Disposable;
        onDidCreate: (_cb: () => void) => Disposable;
        onDidDelete: (_cb: () => void) => Disposable;
    } => {
        const noop: Disposable = { dispose: () => { /* no-op */ } };
        return {
            onDidChange: () => noop,
            onDidCreate: () => noop,
            onDidDelete: () => noop,
            dispose: () => { /* no-op */ },
        };
    },
};

export class RelativePattern {
    constructor(public base: string, public pattern: string) { /* store */ }
}

export class Position {
    constructor(public line: number, public character: number) { /* store */ }
}

export class Range {
    constructor(public start: Position, public end: Position) { /* store */ }
}

export class WorkspaceEdit {
    insert(_uri: unknown, _pos: Position, _text: string): void { /* no-op */ }
    delete(_uri: unknown, _range: Range): void { /* no-op */ }
    replace(_uri: unknown, _range: Range, _text: string): void { /* no-op */ }
}
