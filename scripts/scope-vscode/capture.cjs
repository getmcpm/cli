// Disposable extension host only. The operator chooses trust, starts a
// server and invokes this command through the UI. Never automate consent.
const vscode = require('vscode');
const fs = require('node:fs');
exports.activate = context => {
  context.subscriptions.push(vscode.commands.registerCommand('migration.capture', async () => {
    const workspace = vscode.workspace;
    if (process.platform !== 'linux' || process.arch !== 'x64' || process.env.HOME !== '/home/node' ||
        vscode.version !== '1.141.0' || workspace.workspaceFolders?.length !== 1 ||
        workspace.workspaceFolders[0].uri.fsPath !== '/work/native-project') return;
    const read = file => fs.readFileSync('/work/' + file, 'utf8');
    const lines = file => read(file).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const { id, binding, nonce } = JSON.parse(read('fixture.json'));
    const { cases, checkReady, checkEcho } = await import('/app/migration.mjs');
    const { sources } = cases.find(c => c.id === id);
    const trace = () => ({ binding, nonce, starts: lines('starts.jsonl'), wire: lines('wire.jsonl') });
    const report = { id, binding, nonce, version: vscode.version, trusted: workspace.isTrusted, outcome: 'unknown' };
    const fd = fs.openSync('/work/editor.json', 'wx');
    try {
      if (!report.trusted) return;
      const tool = checkReady(sources, trace(), vscode.lm.tools);
      report.tool = tool;
      report.attempted = true;
      const result = await vscode.lm.invokeTool(tool, { toolInvocationToken: undefined, input: { text: nonce } });
      if (result.content.length !== 1) return;
      const text = result.content[0].value;
      report.source = checkEcho(sources, { ...trace(), text });
      report.text = text;
      report.outcome = 'echo';
    } finally {
      fs.writeFileSync(fd, JSON.stringify(report));
      fs.closeSync(fd);
    }
  }));
};
