// Keep fixture values in CDP arguments so they never become renderer source text.
export async function callFixtureFunction(request, fn, ...values) {
  const global = await request('Runtime.evaluate', { expression: 'globalThis' });
  if (!global?.objectId) return;
  const result = await request('Runtime.callFunctionOn', {
    objectId: global.objectId,
    functionDeclaration: fn.toString(),
    arguments: values.map(value => ({ value })),
    returnByValue: true,
  });
  return result?.value;
}

function clickNamedDialog(text, label, includeAria) {
  const dialogSelector = includeAria ? '.monaco-dialog-box,[role=dialog]' : '.monaco-dialog-box';
  const buttonSelector = includeAria ? '.monaco-button,button' : '.monaco-button';
  const dialog = Array.from(document.querySelectorAll(dialogSelector)).find(entry => entry.innerText === text);
  const button = dialog && Array.from(dialog.querySelectorAll(buttonSelector)).find(entry => entry.innerText === label);
  if (!button || button.getAttribute('aria-disabled') === 'true') return false;
  button.click();
  return true;
}

export function clickFixtureDialog(request, text, label, includeAria = false) {
  return callFixtureFunction(request, clickNamedDialog, text, label, includeAria);
}
